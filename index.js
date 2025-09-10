import express from "express";
import fetch from "node-fetch";
import * as turf from "@turf/turf";

const app = express();
const PORT = process.env.PORT || 3000;

const ADRES_API = "https://api.basisregisters.vlaanderen.be/v2/adresmatch";
const GRB_WFS = "https://geoservices.informatievlaanderen.be/overdrachtdiensten/GRB/wfs";

// --- Stap 1: gebouw ophalen bij adres ---
async function getGebouwGeom(postcode, straat, huisnummer) {
  const url = `${ADRES_API}?straatnaam=${encodeURIComponent(
    straat
  )}&huisnummer=${huisnummer}&postcode=${postcode}`;
  const adresRes = await fetch(url);
  const adresData = await adresRes.json();

  if (!adresData.adressen || adresData.adressen.length === 0) {
    return null;
  }

  const adres = adresData.adressen[0];
  const gebouwId = adres.gebouw ? adres.gebouw.id.split("/").pop() : null;

  if (!gebouwId) return null;

  const gebouwUrl =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&CQL_FILTER=ID='${gebouwId}'`;

  const gebouwRes = await fetch(gebouwUrl);
  const gebouwData = await gebouwRes.json();
  const gebouwGeom = gebouwData.features[0]?.geometry;

  if (!gebouwGeom) return null;

  return { gebouwId, gebouwGeom };
}

// --- Stap 2: buren ophalen ---
async function getBuren(gebouwGeom, buffer = 0.0005) {
  const bbox = turf.bbox(turf.buffer(gebouwGeom, buffer));
  const bboxStr = bbox.join(",");

  const url =
    `${GRB_WFS}?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=GRB:GBG&outputFormat=application/json&srsName=EPSG:4326` +
    `&bbox=${bboxStr}`;

  const res = await fetch(url);
  const data = await res.json();

  return data.features
    .map((f) => f.geometry)
    .filter(
      (g) =>
        !turf.booleanEqual(
          turf.geometry(gebouwGeom.type, gebouwGeom.coordinates),
          turf.geometry(g.type, g.coordinates)
        )
    );
}

// --- Stap 3: bepalen type + alternatief ---
async function bepaalType(postcode, straat, huisnummer) {
  const gebouw = await getGebouwGeom(postcode, straat, huisnummer);
  if (!gebouw) {
    return {
      adres: `${straat} ${huisnummer}, ${postcode}`,
      types: ["Onbekend"],
    };
  }

  const gebouwGeom = gebouw.gebouwGeom;
  const buren = await getBuren(gebouwGeom);

  let touchesCount = 0;
  for (const buur of buren) {
    if (
      turf.booleanTouches(
        turf.geometry(gebouwGeom.type, gebouwGeom.coordinates),
        turf.geometry(buur.type, buur.coordinates)
      )
    ) {
      touchesCount++;
    }
  }

  let types;
  if (touchesCount === 0) {
    types = ["Open bebouwing", "Halfopen bebouwing"];
  } else if (touchesCount === 1) {
    types = ["Halfopen bebouwing", "Gesloten bebouwing"];
  } else {
    types = ["Gesloten bebouwing", "Open bebouwing"];
  }

  return { adres: `${straat} ${huisnummer}, ${postcode}`, types };
}

// --- Endpoint: enkel adres ---
app.get("/bebouwing", async (req, res) => {
  const { postcode, straat, huisnummer } = req.query;
  if (!postcode || !straat || !huisnummer) {
    return res
      .status(400)
      .json({ error: "postcode, straat en huisnummer verplicht" });
  }
  const result = await bepaalType(postcode, straat, huisnummer);
  res.json(result);
});

// --- Endpoint: meerdere adressen in batch ---
app.use(express.json());
app.post("/bebouwing/batch", async (req, res) => {
  const adressen = req.body; // [{postcode, straat, huisnummer}]
  const results = [];
  for (const a of adressen) {
    results.push(await bepaalType(a.postcode, a.straat, a.huisnummer));
  }
  res.json(results);
});

// --- Start server ---
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
