import express from "express";
import fetch from "node-fetch";
import * as turf from "@turf/turf";

const app = express();
const PORT = 3000;

app.use(express.json());

const FLANDERS_BBOX = [2.5, 50.5, 5.5, 51.5];
const NEARBY_RADIUS_METERS = 50;

// --- PHOTON: ZERO-SHIT GEOCODING (NO HEADERS NEEDED) ---
async function geocodeAddress(address) {
  const url = new URL('https://photon.komoot.io/api/');
  url.searchParams.append('q', address);
  url.searchParams.append('limit', '1');
  url.searchParams.append('country', 'BE');

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Photon error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();

  if (!data.features || data.features.length === 0) {
    throw new Error("Address not found. Please check spelling or try a different one.");
  }

  const feature = data.features[0];
  const [lon, lat] = feature.geometry.coordinates;

  return {
    lat: lat,
    lon: lon,
    display_name: feature.properties.name || feature.properties.osm_value,
    boundingbox: feature.properties.boundingbox,
  };
}

// --- OVERPASS: Fetch nearby buildings ---
async function fetchNearbyBuildings(lat, lon, radiusMeters) {
  const query = `
[out:json][timeout:25];
(
  way["building"](${lat - 0.001},${lon - 0.001},${lat + 0.001},${lon + 0.001});
  node["building"](${lat - 0.001},${lon - 0.001},${lat + 0.001},${lon + 0.001});
);
out body;
>;
out skel qt;
`;

  const response = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    body: query,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

  if (!response.ok) throw new Error(`Overpass error: ${response.status}`);

  const data = await response.json();
  const features = [];

  for (const elem of data.elements) {
    if (elem.type === "way" && elem.geometry) {
      const polygon = turf.polygon([elem.geometry.map(p => [p.lon, p.lat])], {
        id: elem.id,
        type: "building",
      });
      features.push(polygon);
    }
  }

  return features;
}

// --- ANALYSIS ---
function createCircle(center, radiusMeters) {
  return turf.circle(center, radiusMeters / 1000, { steps: 32, units: "kilometers" });
}

function analyzeBorderStatus(targetBuilding, allBuildings) {
  let neighbors = 0;
  const bufferedTarget = turf.buffer(targetBuilding, 0.00002, { units: "degrees" });

  for (const other of allBuildings) {
    if (other.properties.id === targetBuilding.properties.id) continue;
    const intersection = turf.intersect(bufferedTarget, other);
    if (intersection) neighbors++;
  }

  if (neighbors === 0) return { status: 0, neighbors, message: "Isolated building (open)" };
  if (neighbors >= 3) return { status: 2, neighbors, message: "Fully surrounded by neighbors (closed)" };
  return { status: 1, neighbors, message: "Partially bordered by neighbors (half-open)" };
}

// --- MAIN ROUTE ---
app.post("/api/building-border-status", async (req, res) => {
  try {
    const { address } = req.body;

    if (!address || typeof address !== "string" || address.trim() === "") {
      return res.status(400).json({ error: "Address is required." });
    }

    console.log(`Geocoding: ${address}`);
    const location = await geocodeAddress(address);
    const center = [location.lon, location.lat];

    const nearbyBuildings = await fetchNearbyBuildings(location.lat, location.lon, NEARBY_RADIUS_METERS);

    if (nearbyBuildings.length === 0) {
      return res.json({
        address,
        coordinates: center,
        status: 0,
        neighbors: 0,
        message: "No nearby buildings found.",
      });
    }

    let targetBuilding = null;
    for (const b of nearbyBuildings) {
      if (turf.booleanPointInPolygon(center, b)) {
        targetBuilding = b;
        break;
      }
    }

    if (!targetBuilding) {
      const distances = nearbyBuildings.map(b => ({
        building: b,
        distance: turf.distance(center, turf.centroid(b).geometry.coordinates, { units: "meters" }),
      }));
      distances.sort((a, b) => a.distance - b.distance);
      targetBuilding = distances[0].building;
    }

    const analysis = analyzeBorderStatus(targetBuilding, nearbyBuildings);

    res.json({
      address: address.trim(),
      coordinates: center,
      status: analysis.status,
      neighbors: analysis.neighbors,
      message: analysis.message,
      targetBuildingId: targetBuilding.properties.id,
      nearbyBuildingsCount: nearbyBuildings.length,
    });

  } catch (error) {
    console.error("Error:", error.message);
    res.status(500).json({
      error: "Failed to process request",
      details: error.message,
    });
  }
});

app.get("/api/test", (req, res) => {
  res.json({
    message: "✅ API running with PHOTON (zero-shit geocoding)",
    endpoint: "/api/building-border-status (POST)",
    example: {
      address: "Sint-Pietersnieuwstraat 45, 9000 Gent, Belgium",
      status: 2,
      note: "No User-Agent needed. No emails. No 403s."
    }
  });
});

app.listen(PORT, () => {
  console.log(`🚀 Server running at http://localhost:${PORT}`);
});
