import express from "express";
import fetch from "node-fetch";
import * as turf from "@turf/turf";

const app = express();
const PORT = 3000;

const ADRES_API = "https://api.basisregisters.vlaanderen.be/v1/adressen";
const GRB_WFS = "https://geoservices.informatievlaanderen.be/overdrachtdiensten/GRB/wfs";

// --- Stap 1: gebouw ophalen bij adres ---
async function getGebouwGeom(gemeente, straat, huisnummer) {
  const adresUrl = `${ADRES_API}?gemeente=${gemeente}&straatnaam=${straat}&huisnummer=${huisnummer}`;
  const adresRes = await fetch(adresUrl);
  const adresData = await adresRes.json();

  if (!adresData.adressen || adresData.adressen.length === 0) {
    return null;
  }
  const gebouwId = adresData.adressen[0].gebouwId;

  const gebouwUrl =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&CQL_FILTER=ID='${gebouwId}'`;

  const gebouwRes = await fetch(gebouwUrl);
  const gebouwData = await gebouwRes.json();
  const gebouwGeom = gebouwData.features[0].geometry;

  return { gebouwId, gebouwGeom };
}

// --- Stap 2: buren ophalen ---
async function getBuren(gebouwGeom, buffer = 0.0005) { // ~50m
  const bbox = turf.bbox(turf.buffer(gebouwGeom, buffer));
  const bboxStr = bbox.join(",");

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&bbox=${bboxStr}`;

  const res = await fetch(url);
  const data = await res.json();

  return data.features
    .map(f => f.geometry)
    .filter(g => !turf.booleanEqual(
      turf.geometry(gebouwGeom.type, gebouwGeom.coordinates),
      turf.geometry(g.type, g.coordinates)
    ));
}

// --- Stap 3: bepalen type ---
async function bepaalType(gemeente, straat, huisnummer) {
  const gebouw = await getGebouwGeom(gemeente, straat, huisnummer);
  if (!gebouw) {
    return { adres: `${straat} ${huisnummer}, ${gemeente}`, type: "Onbekend" };
  }

  const gebouwGeom = gebouw.gebouwGeom;
  const buren = await getBuren(gebouwGeom);

  let touchesCount = 0;
  for (const buur of buren) {
    if (turf.booleanTouches(
      turf.geometry(gebouwGeom.type, gebouwGeom.coordinates),
      turf.geometry(buur.type, buur.coordinates)
    )) {
      touchesCount++;
    }
  }

  let typ;
  if (touchesCount === 0) typ = "Open bebouwing";
  else if (touchesCount === 1) typ = "Halfopen bebouwing";
  else typ = "Gesloten bebouwing";

  return { adres: `${straat} ${huisnummer}, ${gemeente}`, type: typ };
}

// --- Endpoint: enkel adres ---
app.get("/bebouwing", async (req, res) => {
  const { gemeente, straat, huisnummer } = req.query;
  if (!gemeente || !straat || !huisnummer) {
    return res.status(400).json({ error: "gemeente, straat en huisnummer verplicht" });
  }
  const result = await bepaalType(gemeente, straat, huisnummer);
  res.json(result);
});

// --- Endpoint: meerdere adressen in batch ---
app.use(express.json());
app.post("/bebouwing/batch", async (req, res) => {
  const adressen = req.body; // verwacht lijst [{gemeente, straat, huisnummer}, ...]
  const results = [];
  for (const a of adressen) {
    results.push(await bepaalType(a.gemeente, a.straat, a.huisnummer));
  }
  res.json(results);
});

// --- Start server ---
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
