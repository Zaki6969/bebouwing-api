import express from "express";
import fetch from "node-fetch";
import * as turf from "@turf/turf";

const app = express();
const PORT = process.env.PORT || 3000;

const ADRESMATCH_V2 = "https://api.basisregisters.vlaanderen.be/v2/adresmatch";
const GRB_WFS = "https://geoservices.informatievlaanderen.be/overdrachtdiensten/GRB/wfs";

app.use(express.json());

/**
 * Helper: veilige fetch + JSON
 */
async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Fetch failed ${res.status} ${res.statusText} for ${url}\n${text}`);
  }
  return res.json();
}

/**
 * Adres → (gebouwId?, coords?)
 * Eerst met postcode; lukt dat niet en er is een gemeente meegegeven, probeer nog eens met gemeentenaam.
 */
async function resolveAdres({ postcode, gemeente, straat, huisnummer }) {
  const qs = new URLSearchParams({ straatnaam: straat, huisnummer: String(huisnummer) });
  if (postcode) qs.set("postcode", String(postcode));
  if (!postcode && gemeente) qs.set("gemeentenaam", gemeente);

  const url = `${ADRESMATCH_V2}?${qs.toString()}`;
  const data = await getJson(url);

  const a = data?.adressen?.[0];
  if (!a) return { gebouwId: null, coords: null };

  const gebouwId = a?.gebouw?.id ? a.gebouw.id.split("/").pop() : null;
  const coords = a?.positie?.point?.coordinates || null; // [lon,lat]
  return { gebouwId, coords };
}

/**
 * Haal gebouw-geometry via GRB op basis van gebouwId
 */
async function fetchGebouwGeomById(gebouwId) {
  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&CQL_FILTER=ID='${encodeURIComponent(gebouwId)}'`;

  const data = await getJson(url);
  return data?.features?.[0]?.geometry || null;
}

/**
 * Zoek dichtstbijzijnde gebouw rond een punt (coords = [lon,lat])
 */
async function fetchNearestGebouwByPoint(coords, radiusMeters = 60) {
  if (!coords) return null;
  const pt = turf.point(coords);

  // bouw een bbox rond het punt (radiusMeters → graden via buffer in km)
  const radiusKm = Math.max(radiusMeters / 1000, 0.04); // min ~40 m
  const buffered = turf.buffer(pt, radiusKm, { units: "kilometers" });
  const [minX, minY, maxX, maxY] = turf.bbox(buffered);
  const bboxStr = `${minX},${minY},${maxX},${maxY}`;

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&bbox=${bboxStr}`;

  const data = await getJson(url);
  const feats = data?.features || [];
  if (feats.length === 0) return null;

  // kies dichtstbijzijnde polygoon tot het punt
  let best = null;
  let bestDist = Infinity;
  for (const f of feats) {
    try {
      const geom = f.geometry;
      const poly = turf.geometry(geom.type, geom.coordinates);
      const d = turf.distance(pt, turf.point(turf.centerOfMass(poly).geometry.coordinates), { units: "meters" });
      if (d < bestDist) {
        bestDist = d;
        best = geom;
      }
    } catch {
      // skip on geometry issues
    }
  }
  return best;
}

/**
 * Stap 1: gebouw ophalen bij adres
 * - probeer via gebouwId
 * - zoniet: via dichtstbijzijnde gebouw bij coördinaten
 */
async function getGebouwGeom({ postcode, gemeente, straat, huisnummer }) {
  const { gebouwId, coords } = await resolveAdres({ postcode, gemeente, straat, huisnummer });

  // 1) via gebouwId
  if (gebouwId) {
    const geom = await fetchGebouwGeomById(gebouwId);
    if (geom) return { gebouwId, gebouwGeom: geom };
  }

  // 2) fallback via coördinaten → dichtstbijzijnde gebouw
  const nearGeom = await fetchNearestGebouwByPoint(coords);
  if (nearGeom) return { gebouwId: null, gebouwGeom: nearGeom };

  return null;
}

/**
 * Stap 2: buren ophalen (bbox rond doel-gebouw)
 */
async function getBuren(gebouwGeom, bufferMeters = 50) {
  const radiusKm = Math.max(bufferMeters / 1000, 0.04);
  const bbox = turf.bbox(turf.buffer(gebouwGeom, radiusKm, { units: "kilometers" }));
  const bboxStr = bbox.join(",");

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&bbox=${bboxStr}`;

  const data = await getJson(url);
  const target = turf.geometry(gebouwGeom.type, gebouwGeom.coordinates);

  // filter jezelf eruit
  return (data?.features || [])
    .map(f => f.geometry)
    .filter(g => !turf.booleanEqual(target, turf.geometry(g.type, g.coordinates)));
}

/**
 * Stap 3: bepaal type + alternatief
 * - gebruikt 'touches' met mini-buffer om slivers/gaps te compenseren
 */
async function bepaalType({ postcode, gemeente, straat, huisnummer }) {
  const geb = await getGebouwGeom({ postcode, gemeente, straat, huisnummer });
  const adresLabel = `${straat} ${huisnummer}, ${postcode ?? gemeente ?? ""}`.trim();

  if (!geb?.gebouwGeom) {
    return { adres: adresLabel, types: ["Onbekend"] };
  }

  const target = turf.geometry(geb.gebouwGeom.type, geb.gebouwGeom.coordinates);

  // buren ophalen
  const buren = await getBuren(geb.gebouwGeom);

  // maak een heel kleine buffer zodat grens-touches niet gemist worden
  const targetBuf = turf.buffer(target, 0.0001, { units: "kilometers" }); // ~10 cm
  let touchesCount = 0;

  for (const g of buren) {
    const other = turf.geometry(g.type, g.coordinates);
    const otherBuf = turf.buffer(other, 0.0001, { units: "kilometers" });
    // intersectie na mini-buffer ≈ “aanrakend/zeer dicht”
    if (turf.booleanIntersects(targetBuf, otherBuf)) {
      touchesCount++;
    }
  }

  let types;
  if (touchesCount === 0) types = ["Open bebouwing", "Halfopen bebouwing"];
  else if (touchesCount === 1) types = ["Halfopen bebouwing", "Gesloten bebouwing"];
  else types = ["Gesloten bebouwing", "Open bebouwing"];

  return { adres: adresLabel, types };
}

/* --------------------- ROUTES --------------------- */

// Health
app.get("/", (_req, res) => res.send("Bebouwing API ✅"));

// Enkel adres
// Ondersteunt beide: ?postcode=...&straat=...&huisnummer=...
// of               : ?gemeente=...&straat=...&huisnummer=...
app.get("/bebouwing", async (req, res) => {
  try {
    const { postcode, gemeente, straat, huisnummer } = req.query;
    if ((!postcode && !gemeente) || !straat || !huisnummer) {
      return res
        .status(400)
        .json({ error: "vereist: (postcode OF gemeente), straat, huisnummer" });
    }
    const result = await bepaalType({
      postcode: postcode || undefined,
      gemeente: gemeente || undefined,
      straat: String(straat),
      huisnummer: String(huisnummer),
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: String(err?.message || err) });
  }
});

// Batch: [{postcode?, gemeente?, straat, huisnummer}]
app.post("/bebouwing/batch", async (req, res) => {
  try {
    const items = Array.isArray(req.body) ? req.body : [];
    const out = [];
    for (const it of items) {
      // eslint-disable-next-line no-await-in-loop
      out.push(
        await bepaalType({
          postcode: it.postcode || undefined,
          gemeente: it.gemeente || undefined,
          straat: String(it.straat),
          huisnummer: String(it.huisnummer),
        })
      );
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: String(err?.message || err) });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
