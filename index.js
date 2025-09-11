import express from "express";
import fetch from "node-fetch";
import * as turf from "@turf/turf";

const app = express();
const PORT = process.env.PORT || 3000;

const ADRESMATCH_V2 = "https://api.basisregisters.vlaanderen.be/v2/adresmatch";
const GRB_WFS = "https://geoservices.informatievlaanderen.be/overdrachtdiensten/GRB/wfs";

app.use(express.json());

// ---- helpers ----
async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} on ${url}\n${t}`);
  }
  return res.json();
}

// Adres → coords ([lon,lat]); we negeren gebouwId om mismatches te vermijden
async function adresToCoords({ postcode, gemeente, straat, huisnummer }) {
  const qs = new URLSearchParams({ straatnaam: straat, huisnummer: String(huisnummer) });
  if (postcode) qs.set("postcode", String(postcode));
  else if (gemeente) qs.set("gemeentenaam", String(gemeente));
  const url = `${ADRESMATCH_V2}?${qs.toString()}`;
  const data = await getJson(url);
  const a = data?.adressen?.[0];
  return a?.positie?.point?.coordinates || null; // [lon, lat] (WGS84)
}

// Haal gebouwen uit GRB binnen een bbox rond punt; kies voorkeur: bevat punt → anders dichtstbij
async function gebouwGeomByPoint(coords, radiusMeters = 150) {
  if (!coords) return null;
  const pt = turf.point(coords);

  // buffer in km → bbox in EPSG:4326
  const radiusKm = Math.max(radiusMeters / 1000, 0.05);
  const buffered = turf.buffer(pt, radiusKm, { units: "kilometers" });
  const [minX, minY, maxX, maxY] = turf.bbox(buffered);
  const bboxStr = `${minX},${minY},${maxX},${maxY},EPSG:4326`; // sommige servers willen de SRS in bbox

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&bbox=${bboxStr}`;

  const data = await getJson(url);
  const feats = data?.features || [];
  if (feats.length === 0) return null;

  // 1) probeer polygon dat het punt bevat
  for (const f of feats) {
    const geom = f.geometry;
    if (!geom) continue;
    const poly = turf.geometry(geom.type, geom.coordinates);
    if (turf.booleanPointInPolygon(pt, poly)) {
      return geom;
    }
  }

  // 2) anders: neem dichtstbijzijnde centroid
  let best = null;
  let bestDist = Infinity;
  for (const f of feats) {
    const geom = f.geometry;
    if (!geom) continue;
    const poly = turf.geometry(geom.type, geom.coordinates);
    const c = turf.centerOfMass(poly).geometry.coordinates;
    const d = turf.distance(pt, turf.point(c), { units: "meters" });
    if (d < bestDist) {
      bestDist = d;
      best = geom;
    }
  }
  return best;
}

// Buren binnen bbox rond doel-gebouw; filter zelfde poly eruit
async function getBuren(gebouwGeom, bufferMeters = 60) {
  const target = turf.geometry(gebouwGeom.type, gebouwGeom.coordinates);
  const buffered = turf.buffer(target, Math.max(bufferMeters / 1000, 0.05), { units: "kilometers" });
  const [minX, minY, maxX, maxY] = turf.bbox(buffered);
  const bboxStr = `${minX},${minY},${maxX},${maxY},EPSG:4326`;

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&bbox=${bboxStr}`;

  const data = await getJson(url);
  return (data?.features || [])
    .map(f => f.geometry)
    .filter(g => g && !turf.booleanEqual(target, turf.geometry(g.type, g.coordinates)));
}

// Hoofdtype + alternatief
function typesFromTouches(touchesCount) {
  if (touchesCount === 0) return ["Open bebouwing", "Halfopen bebouwing"];
  if (touchesCount === 1) return ["Halfopen bebouwing", "Gesloten bebouwing"];
  return ["Gesloten bebouwing", "Open bebouwing"];
}

// Kern
async function bepaalType({ postcode, gemeente, straat, huisnummer }) {
  const coords = await adresToCoords({ postcode, gemeente, straat, huisnummer });
  const adresLabel = `${straat} ${huisnummer}, ${postcode ?? gemeente ?? ""}`.trim();

  const gebouwGeom = await gebouwGeomByPoint(coords);
  if (!gebouwGeom) {
    return { adres: adresLabel, types: ["Onbekend"] };
  }

  const target = turf.geometry(gebouwGeom.type, gebouwGeom.coordinates);

  // mini-buffer om minuscule gaps te compenseren
  const targetBuf = turf.buffer(target, 0.00008, { units: "kilometers" }); // ~8 cm
  const buren = await getBuren(gebouwGeom);

  let touches = 0;
  for (const g of buren) {
    const other = turf.geometry(g.type, g.coordinates);
    const otherBuf = turf.buffer(other, 0.00008, { units: "kilometers" });
    if (turf.booleanIntersects(targetBuf, otherBuf)) touches++;
  }

  return { adres: adresLabel, types: typesFromTouches(touches) };
}

/* ------------------- ROUTES ------------------- */

app.get("/", (_req, res) => res.send("Bebouwing API ✅"));

app.get("/bebouwing", async (req, res) => {
  try {
    const { postcode, gemeente, straat, huisnummer } = req.query;
    if ((!postcode && !gemeente) || !straat || !huisnummer) {
      return res.status(400).json({ error: "vereist: (postcode OF gemeente), straat, huisnummer" });
    }
    const result = await bepaalType({
      postcode: postcode || undefined,
      gemeente: gemeente || undefined,
      straat: String(straat),
      huisnummer: String(huisnummer),
    });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/bebouwing/batch", async (req, res) => {
  try {
    const items = Array.isArray(req.body) ? req.body : [];
    const out = [];
    for (const it of items) {
      // eslint-disable-next-line no-await-in-loop
      out.push(await bepaalType({
        postcode: it.postcode || undefined,
        gemeente: it.gemeente || undefined,
        straat: String(it.straat),
        huisnummer: String(it.huisnummer),
      }));
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

