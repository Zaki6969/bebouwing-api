// index.js — New API based only on v2 Adresmatch + GRB WFS

import express from "express";
import fetch from "node-fetch";
import * as turf from "@turf/turf";

const app = express();
const PORT = process.env.PORT || 3000;

// External APIs (new only)
const ADRESMATCH_V2 =
  "https://api.basisregisters.vlaanderen.be/v2/adresmatch";
const GRB_WFS =
  "https://geoservices.informatievlaanderen.be/overdrachtdiensten/GRB/wfs";

// Tunables
const SEARCH_RADIUS_M = 400;   // bbox radius around address point to find buildings
const NEIGHBOUR_RADIUS_M = 70; // bbox radius around building to find neighbours
const TOUCH_BUFFER_CM = 8;     // mini buffer to compensate tiny gaps
const REQ_TIMEOUT_MS = 12000;

app.use(express.json());

// ---------- utils ----------
function withTimeout(ms, p) {
  const t = new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout ${ms}ms`)), ms));
  return Promise.race([t, p]);
}

async function getJson(url) {
  const res = await withTimeout(REQ_TIMEOUT_MS, fetch(url, { headers: { Accept: "application/json" } }));
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} on ${url}\n${body}`);
  }
  return res.json();
}

const mToKm = m => m / 1000;

// ---------- step 1: adres → coords (v2/adresmatch) ----------
async function adresToCoords({ postcode, gemeente, straat, huisnummer }) {
  if ((!postcode && !gemeente) || !straat || !huisnummer) return null;

  const qs = new URLSearchParams({
    straatnaam: String(straat),
    huisnummer: String(huisnummer),
  });
  if (postcode) qs.set("postcode", String(postcode));
  else qs.set("gemeentenaam", String(gemeente));

  const url = `${ADRESMATCH_V2}?${qs.toString()}`;
  const data = await getJson(url);
  return data?.adressen?.[0]?.positie?.point?.coordinates || null; // [lon, lat]
}

// ---------- step 2: coords → gebouw polygon (GRB WFS, bbox) ----------
async function gebouwGeomByPoint(coords, radiusM = SEARCH_RADIUS_M) {
  if (!coords) return { geom: null, dbg: { reason: "no_coords" } };

  const pt = turf.point(coords);
  const buffered = turf.buffer(pt, mToKm(radiusM), { units: "kilometers" });
  const [minX, minY, maxX, maxY] = turf.bbox(buffered);
  const bboxStr = `${minX},${minY},${maxX},${maxY}`; // plain bbox + srsName

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326&bbox=${bboxStr}`;

  const data = await getJson(url);
  const feats = data?.features || [];
  if (feats.length === 0) return { geom: null, dbg: { reason: "no_features", bbox: bboxStr } };

  // 1) prefer polygon containing the point
  for (const f of feats) {
    const g = f.geometry;
    if (!g) continue;
    const poly = turf.geometry(g.type, g.coordinates);
    if (turf.booleanPointInPolygon(pt, poly)) {
      return { geom: g, dbg: { chosen: "contains_point", bbox: bboxStr, found: feats.length } };
    }
  }

  // 2) else pick nearest centroid
  let best = null, bestDist = Infinity;
  for (const f of feats) {
    const g = f.geometry;
    if (!g) continue;
    const poly = turf.geometry(g.type, g.coordinates);
    const c = turf.centerOfMass(poly).geometry.coordinates;
    const d = turf.distance(pt, turf.point(c), { units: "meters" });
    if (d < bestDist) { bestDist = d; best = g; }
  }
  return { geom: best, dbg: { chosen: "nearest_centroid", bbox: bboxStr, found: feats.length, nearestDistM: bestDist } };
}

// ---------- step 3: find neighbours around building ----------
async function getNeighbours(gebouwGeom, radiusM = NEIGHBOUR_RADIUS_M) {
  const target = turf.geometry(gebouwGeom.type, gebouwGeom.coordinates);
  const buffered = turf.buffer(target, mToKm(radiusM), { units: "kilometers" });
  const [minX, minY, maxX, maxY] = turf.bbox(buffered);
  const bboxStr = `${minX},${minY},${maxX},${maxY}`;

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326&bbox=${bboxStr}`;

  const data = await getJson(url);
  const all = (data?.features || []).map(f => f.geometry).filter(Boolean);

  // remove the same polygon
  const neighbours = all.filter(g => !turf.booleanEqual(target, turf.geometry(g.type, g.coordinates)));

  return { neighbours, bbox: bboxStr, count: neighbours.length };
}

// ---------- primary + alternative mapping ----------
function typesFromTouches(touches) {
  if (touches === 0) return ["Open bebouwing", "Halfopen bebouwing"];
  if (touches === 1) return ["Halfopen bebouwing", "Gesloten bebouwing"];
  return ["Gesloten bebouwing", "Open bebouwing"];
}

// ---------- core ----------
async function bepaalType({ postcode, gemeente, straat, huisnummer, debug }) {
  const label = `${straat} ${huisnummer}, ${postcode ?? gemeente ?? ""}`.trim();

  const coords = await adresToCoords({ postcode, gemeente, straat, huisnummer });
  if (!coords) return debug
    ? { adres: label, types: ["Onbekend"], debug: { step: "adres_to_coords_failed" } }
    : { adres: label, types: ["Onbekend"] };

  const { geom, dbg: gDbg } = await gebouwGeomByPoint(coords, SEARCH_RADIUS_M);
  if (!geom) return debug
    ? { adres: label, types: ["Onbekend"], debug: { step: "no_building_in_bbox", ...gDbg } }
    : { adres: label, types: ["Onbekend"] };

  // small buffer to avoid missing touching edges due to tiny gaps
  const cmToKm = TOUCH_BUFFER_CM / 100000; // e.g. 8 cm -> 0.00008 km
  const target = turf.geometry(geom.type, geom.coordinates);
  const targetBuf = turf.buffer(target, cmToKm, { units: "kilometers" });

  const { neighbours, bbox: neighBBox, count } = await getNeighbours(geom, NEIGHBOUR_RADIUS_M);

  let touches = 0;
  for (const n of neighbours) {
    const otherBuf = turf.buffer(turf.geometry(n.type, n.coordinates), cmToKm, { units: "kilometers" });
    if (turf.booleanIntersects(targetBuf, otherBuf)) touches++;
  }

  const types = typesFromTouches(touches);
  return debug
    ? { adres: label, types, debug: { coords, buildingBBox: gDbg?.bbox, neighboursBBox: neighBBox, neighbours: count, touches } }
    : { adres: label, types };
}

// ---------- routes ----------
app.get("/", (_req, res) => res.send("Bebouwing API (new: v2 adresmatch + GRB WFS) ✅"));

/**
 * GET /bebouwing?postcode=3450&straat=Kwadestraat&huisnummer=10[&debug=1]
 *  or /bebouwing?gemeente=Geetbets&straat=Kwadestraat&huisnummer=10
 */
app.get("/bebouwing", async (req, res) => {
  try {
    const { postcode, gemeente, straat, huisnummer, debug } = req.query;
    if ((!postcode && !gemeente) || !straat || !huisnummer) {
      return res.status(400).json({ error: "vereist: (postcode OF gemeente) + straat + huisnummer" });
    }
    const out = await bepaalType({
      postcode: postcode || undefined,
      gemeente: gemeente || undefined,
      straat: String(straat),
      huisnummer: String(huisnummer),
      debug: String(debug) === "1",
    });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/bebouwing/batch", async (req, res) => {
  try {
    const list = Array.isArray(req.body) ? req.body : [];
    const out = [];
    for (const it of list) {
      // eslint-disable-next-line no-await-in-loop
      out.push(await bepaalType({
        postcode: it.postcode || undefined,
        gemeente: it.gemeente || undefined,
        straat: String(it.straat),
        huisnummer: String(it.huisnummer),
        debug: Boolean(it.debug),
      }));
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// ---------- start ----------
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
