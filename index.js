import express from "express";
import fetch from "node-fetch";
import * as turf from "@turf/turf";

const app = express();
const PORT = 3000;

app.use(express.json());

// --- CONFIG ---
const FLANDERS_BBOX = [2.5, 50.5, 5.5, 51.5]; // Bounding box for Flanders
const NEARBY_RADIUS_METERS = 50; // Search radius around address point
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";

// Helper: Geocode address to lat/lon using Nominatim
async function geocodeAddress(address) {
  const params = new URLSearchParams({
    q: address,
    format: "json",
    limit: 1,
    countrycodes: "be", // Restrict to Belgium
    addressdetails: 1,
  });

  const url = `${NOMINATIM_URL}?${params}`;
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Nominatim error: ${response.status}`);
  }

  const data = await response.json();

  if (data.length === 0) {
    throw new Error("Address not found. Please check spelling or try a different one.");
  }

  const result = data[0];
  return {
    lat: parseFloat(result.lat),
    lon: parseFloat(result.lon),
    display_name: result.display_name,
    boundingbox: result.boundingbox,
  };
}

// Helper: Fetch nearby buildings via Overpass API around a point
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
    } else if (elem.type === "node") {
      // Nodes are points — skip unless you want point buildings (rare)
      continue;
    }
  }

  return features;
}

// Convert point + radius to GeoJSON circle (for filtering)
function createCircle(center, radiusMeters) {
  return turf.circle(center, radiusMeters / 1000, { steps: 32, units: "kilometers" });
}

// Analyze border status of target building against neighbors
function analyzeBorderStatus(targetBuilding, allBuildings) {
  let neighbors = 0;
  let totalOverlapArea = 0;

  // Create buffer around target building (to simulate boundary contact)
  const bufferedTarget = turf.buffer(targetBuilding, 0.00002, { units: "degrees" }); // ~2m

  for (const other of allBuildings) {
    if (other.properties.id === targetBuilding.properties.id) continue;

    const intersection = turf.intersect(bufferedTarget, other);

    if (intersection) {
      neighbors++;
      totalOverlapArea += turf.area(intersection);
    }
  }

  // Heuristic logic:
  if (neighbors === 0) return { status: 0, neighbors: 0, message: "Isolated building (open)" };
  if (neighbors >= 3) return { status: 2, neighbors, message: "Fully surrounded by neighbors (closed)" };
  return { status: 1, neighbors, message: "Partially bordered by neighbors (half-open)" };
}

// Main route: Accept address and return border status
app.post("/api/building-border-status", async (req, res) => {
  try {
    const { address } = req.body;

    if (!address || typeof address !== "string" || address.trim() === "") {
      return res.status(400).json({ error: "Address is required and must be a non-empty string." });
    }

    console.log(`Geocoding address: ${address}`);

    // Step 1: Geocode address
    const location = await geocodeAddress(address);

    const center = [location.lon, location.lat];
    console.log(`Geocoded to: ${center}`);

    // Step 2: Fetch all nearby buildings
    const nearbyBuildings = await fetchNearbyBuildings(location.lat, location.lon, NEARBY_RADIUS_METERS);

    if (nearbyBuildings.length === 0) {
      return res.json({
        address,
        coordinates: center,
        status: 0,
        neighbors: 0,
        message: "No nearby buildings found. Possibly isolated or rural area.",
      });
    }

    // Step 3: Find the target building among nearby ones (closest match)
    // We assume the geocoded point lies inside one of the buildings.
    let targetBuilding = null;

    for (const building of nearbyBuildings) {
      if (turf.booleanPointInPolygon(center, building)) {
        targetBuilding = building;
        break;
      }
    }

    // If no building contains the point, pick the nearest one
    if (!targetBuilding) {
      console.log("No building contains the point. Using nearest building.");
      const distances = nearbyBuildings.map(b => {
        const centroid = turf.centroid(b);
        return {
          building: b,
          distance: turf.distance(center, centroid.coordinates, { units: "meters" }),
        };
      });
      distances.sort((a, b) => a.distance - b.distance);
      targetBuilding = distances[0].building;
    }

    // Step 4: Analyze border status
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

// Test endpoint
app.get("/api/test", (req, res) => {
  res.json({
    message: "✅ Address-based building border API is running!",
    endpoint: "/api/building-border-status (POST)",
    example: {
      address: "Sint-Pietersnieuwstraat 45, 9000 Gent, Belgium",
      expectedResponse: {
        status: 2,
        neighbors: 4,
        message: "Fully surrounded by neighbors (closed)"
      }
    }
  });
});

app.listen(PORT, () => {
  console.log(`🚀 Server running at http://localhost:${PORT}`);
});
