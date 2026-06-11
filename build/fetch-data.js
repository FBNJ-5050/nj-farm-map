#!/usr/bin/env node
/**
 * NJ Farm Map — data builder.
 *
 * Pulls farm locations from three real, public sources, merges + dedupes them,
 * derives each farm's county (point-in-polygon), and writes two browser-loadable
 * data files:
 *
 *   data/counties.js  ->  window.NJ_COUNTIES  (GeoJSON FeatureCollection)
 *   data/farms.js     ->  window.NJ_FARMS     (array of {name,type,town,county,source,lat,lng})
 *
 * Sources:
 *   1. NJGIN Open Data  — official NJ county boundaries (GeoJSON)
 *   2. Overpass API     — OpenStreetMap farms across NJ (breadth)
 *   3. NJFPP ArcGIS     — official NJ preserved farms (accurate, named)
 *
 * Run:  node build/fetch-data.js
 * Re-run anytime to refresh. No external npm packages required (Node 18+).
 */

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data");

// ---- small helpers ---------------------------------------------------------

function log(...args) {
  console.log(...args);
}

async function getJSON(url, opts = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": "nj-farm-map/1.0 (data builder)" },
    ...opts,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

// Overpass: POST raw query as text/plain. Public mirrors are picky about
// headers and frequently rate-limit, so callers retry across mirrors.
async function overpassPost(url, query) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      Accept: "application/json",
    },
    body: query,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    // mirrors sometimes return a rate-limit/error page with status 200
    throw new Error("non-JSON response (rate-limited?)");
  }
  return json;
}

// Title-case a noisy ALL-CAPS or messy name for display.
function tidyName(s) {
  if (!s) return null;
  s = String(s).trim();
  if (!s) return null;
  // If it's mostly uppercase, title-case it.
  const letters = s.replace(/[^a-z]/gi, "");
  const upper = s.replace(/[^A-Z]/g, "");
  if (letters.length && upper.length / letters.length > 0.7) {
    s = s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
  }
  return s;
}

// ---- geometry: centroid + point-in-polygon --------------------------------

// Average all coordinates in a GeoJSON geometry -> rough centroid [lng,lat].
function geomCentroid(geom) {
  let sx = 0, sy = 0, n = 0;
  const walk = (coords) => {
    if (typeof coords[0] === "number") {
      sx += coords[0];
      sy += coords[1];
      n += 1;
    } else {
      for (const c of coords) walk(c);
    }
  };
  if (geom && geom.coordinates) walk(geom.coordinates);
  return n ? [sx / n, sy / n] : null;
}

// Ray-casting point-in-ring test. point = [lng,lat], ring = [[lng,lat],...]
function pointInRing(point, ring) {
  const [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygon(point, geom) {
  if (!geom) return false;
  const polys =
    geom.type === "Polygon"
      ? [geom.coordinates]
      : geom.type === "MultiPolygon"
      ? geom.coordinates
      : [];
  for (const poly of polys) {
    if (!poly.length) continue;
    if (pointInRing(point, poly[0])) {
      // outer ring hit; not subtracting holes (county data has none meaningful)
      return true;
    }
  }
  return false;
}

// Build a county lookup: returns county name for a [lng,lat] point, or null.
function makeCountyLocator(countiesFC) {
  const feats = countiesFC.features || [];
  // try to find the county-name property key
  const nameKeys = ["COUNTY", "COUNTY_LABEL", "NAME", "COUNTY_NAME", "name"];
  return function locate(point) {
    for (const f of feats) {
      if (pointInPolygon(point, f.geometry)) {
        const p = f.properties || {};
        for (const k of nameKeys) {
          if (p[k]) return tidyName(p[k]);
        }
        return null;
      }
    }
    return null;
  };
}

// ---- haversine distance (meters) for dedupe --------------------------------

function distMeters(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ============================================================================
// SOURCE 1: NJ county boundaries (NJGIN Open Data, ArcGIS hosted FeatureServer)
// ============================================================================

async function fetchCounties() {
  // NJGIN "County Boundaries of NJ" hosted layer, returned as GeoJSON in WGS84.
  const url =
    "https://services2.arcgis.com/XVOqAjTOJ5P6ngMu/arcgis/rest/services/County_Boundaries_of_NJ/FeatureServer/0/query" +
    "?where=1%3D1&outFields=*&outSR=4326&f=geojson";
  log("• Counties: fetching NJGIN boundaries…");
  try {
    const fc = await getJSON(url);
    if (fc && fc.features && fc.features.length) {
      log(`  ✓ ${fc.features.length} counties`);
      return fc;
    }
    throw new Error("empty feature collection");
  } catch (e) {
    log(`  ! NJGIN failed (${e.message}); trying Census TIGER fallback…`);
    // Fallback: US Census TIGERweb counties filtered to NJ (STATE = 34)
    const tiger =
      "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/13/query" +
      "?where=STATE%3D'34'&outFields=NAME,BASENAME&outSR=4326&f=geojson";
    const fc = await getJSON(tiger);
    log(`  ✓ ${fc.features.length} counties (Census fallback)`);
    return fc;
  }
}

// ============================================================================
// SOURCE 2: OpenStreetMap farms via Overpass API
// ============================================================================

async function fetchOSMFarms(locate) {
  // NJ bounding box (south,west,north,east)
  const NJ_BBOX = "38.78,-75.6,41.36,-73.88";
  // Named/business-like farm features only — avoids the noise of unnamed crop fields.
  const query =
    `[out:json][timeout:120];` +
    `(` +
    `nwr["place"="farm"](${NJ_BBOX});` +
    `nwr["shop"="farm"](${NJ_BBOX});` +
    `nwr["landuse"="farmland"]["name"](${NJ_BBOX});` +
    `nwr["landuse"="farmyard"]["name"](${NJ_BBOX});` +
    `nwr["amenity"="marketplace"]["name"~"farm",i](${NJ_BBOX});` +
    `nwr["shop"="greengrocer"]["name"~"farm",i](${NJ_BBOX});` +
    `);out center tags;`;

  // mail.ru mirror is the most reliable for our header style; others fall back.
  const endpoints = [
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass-api.de/api/interpreter",
  ];

  log("• OSM: querying Overpass for NJ farms…");
  let data = null;
  for (const ep of endpoints) {
    try {
      data = await overpassPost(ep, query);
      if (data && Array.isArray(data.elements)) break;
    } catch (e) {
      log(`  ! ${ep.split("/")[2]} failed (${e.message})`);
      data = null;
    }
  }
  if (!data) {
    log("  ! Overpass unavailable — skipping OSM source.");
    return [];
  }

  const farms = [];
  for (const el of data.elements || []) {
    const lat = el.lat ?? (el.center && el.center.lat);
    const lng = el.lon ?? (el.center && el.center.lon);
    if (lat == null || lng == null) continue;
    const tags = el.tags || {};
    const name = tidyName(tags.name);
    if (!name) continue; // require a name (we already mostly filtered)

    let type = "Farm";
    if (tags.shop === "farm" || tags.shop === "greengrocer") type = "Farm shop";
    else if (tags.amenity === "marketplace") type = "Farm market";
    else if (tags.produce) type = `Produce: ${tags.produce}`;
    else if (tags.landuse === "farmyard") type = "Farmyard";
    else if (tags.place === "farm") type = "Farm";

    const county = locate([lng, lat]);
    farms.push({
      name,
      type,
      town: tidyName(tags["addr:city"]) || null,
      county,
      source: "OpenStreetMap",
      lat: +lat.toFixed(6),
      lng: +lng.toFixed(6),
    });
  }
  log(`  ✓ ${farms.length} named OSM farms`);
  return farms;
}

// ============================================================================
// SOURCE 3: NJ preserved farms (NJFPP ArcGIS FeatureServer)
// ============================================================================

async function fetchPreservedFarms(locate) {
  const base =
    "https://services.arcgis.com/gzSkSfQGxyX6dicF/arcgis/rest/services/NJFPP_Preserved_Farms/FeatureServer/0/query";
  log("• NJFPP: fetching official preserved farms…");

  const farms = [];
  let offset = 0;
  const pageSize = 1000;
  // paginate to grab everything
  for (let page = 0; page < 20; page++) {
    const url =
      `${base}?where=1%3D1&outFields=*&outSR=4326&f=geojson` +
      `&resultRecordCount=${pageSize}&resultOffset=${offset}`;
    let fc;
    try {
      fc = await getJSON(url);
    } catch (e) {
      log(`  ! page ${page} failed (${e.message})`);
      break;
    }
    const feats = fc.features || [];
    if (!feats.length) break;

    for (const f of feats) {
      const c = geomCentroid(f.geometry);
      if (!c) continue;
      const [lng, lat] = c;
      const p = f.properties || {};
      // NME_COMMON is the farm's common name; fall back to owner names.
      const rawName =
        p.NME_COMMON || p.ORIG_OWNER || p.LATEST_LANDOWNER || null;
      // MUNICIPALITY looks like "Sus - Montague Twp." — strip the county prefix.
      const town = p.MUNICIPALITY
        ? tidyName(String(p.MUNICIPALITY).replace(/^[A-Za-z]{2,4}\s*-\s*/, ""))
        : null;
      const county = tidyName(p.COUNTY) || locate([lng, lat]);
      const farmName = tidyName(rawName);
      farms.push({
        name: farmName || (town ? `Preserved Farm — ${town}` : "Preserved Farm"),
        type: "Preserved farm (NJ SADC)",
        town,
        county,
        source: "NJ Preserved Farmland",
        lat: +lat.toFixed(6),
        lng: +lng.toFixed(6),
      });
    }
    log(`  … page ${page + 1}: +${feats.length} (total ${farms.length})`);
    if (feats.length < pageSize) break;
    offset += pageSize;
  }
  log(`  ✓ ${farms.length} preserved farms`);
  return farms;
}

// ============================================================================
// DEDUPE: collapse farms that are the same place from different sources
// ============================================================================

function normKey(name) {
  return (name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(farm|farms|llc|inc|the|preserved)\b/g, "")
    .trim();
}

function dedupe(farms) {
  const kept = [];
  // simple spatial bucketing for speed (~0.02 deg ~ 2km cells)
  const grid = new Map();
  const cell = (f) => `${Math.round(f.lat / 0.02)}_${Math.round(f.lng / 0.02)}`;

  // Prefer richer sources first: named OSM + Jersey Fresh, then preserved.
  const order = { OpenStreetMap: 0, "Jersey Fresh": 0, "NJ Preserved Farmland": 1 };
  farms.sort((a, b) => (order[a.source] ?? 2) - (order[b.source] ?? 2));

  for (const f of farms) {
    const k = normKey(f.name);
    const neighbors = [];
    const [ci, cj] = cell(f).split("_").map(Number);
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++) {
        const arr = grid.get(`${ci + di}_${cj + dj}`);
        if (arr) neighbors.push(...arr);
      }
    const dup = neighbors.find((g) => {
      const d = distMeters(f, g);
      const sameName = k && normKey(g.name) === k;
      // merge: same farm name within 1.5km (adjacent parcels of one farm),
      // OR near-identical coordinates regardless of name (same point, 2 sources).
      return (sameName && d < 1500) || d < 40;
    });
    if (dup) continue;
    kept.push(f);
    const ck = cell(f);
    if (!grid.has(ck)) grid.set(ck, []);
    grid.get(ck).push(f);
  }
  return kept;
}

// ============================================================================
// MAIN
// ============================================================================

async function main() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  // 1. Counties first (needed for point-in-polygon county tagging).
  const counties = await fetchCounties();
  const locate = makeCountyLocator(counties);

  // 2 + 3. Farm sources.
  const [osm, preserved] = await Promise.all([
    fetchOSMFarms(locate),
    fetchPreservedFarms(locate),
  ]);

  let all = [...osm, ...preserved];

  // Normalize county names ("Sussex County" -> "Sussex") so the two sources
  // agree, then drop anything not inside an NJ county (out-of-state OSM noise).
  for (const f of all) {
    if (f.county) f.county = f.county.replace(/\s+County$/i, "").trim();
  }
  const inNJ = all.filter((f) => f.county);
  log(`\n• In-NJ filter: ${all.length} → ${inNJ.length} (dropped ${all.length - inNJ.length} out-of-state/untagged)`);
  all = inNJ;

  const before = all.length;
  all = dedupe(all);
  log(`• Dedupe: ${before} → ${all.length} unique farms`);

  // per-source breakdown (post-dedupe)
  const bySource = {};
  for (const f of all) bySource[f.source] = (bySource[f.source] || 0) + 1;
  log("• By source:", JSON.stringify(bySource));

  const withCounty = all.filter((f) => f.county).length;
  log(`• County-tagged: ${withCounty}/${all.length}`);

  // ---- write browser data files ----
  // Round county coords to 5 decimals (~1m precision) — TIGER source ships
  // with 14 decimals which bloats the file ~10×. Visually identical.
  const roundCoords = (c) => {
    if (typeof c[0] === "number") return [+c[0].toFixed(5), +c[1].toFixed(5)];
    return c.map(roundCoords);
  };
  for (const f of counties.features) {
    if (f.geometry && f.geometry.coordinates) {
      f.geometry.coordinates = roundCoords(f.geometry.coordinates);
    }
  }
  const countiesOut =
    "window.NJ_COUNTIES = " + JSON.stringify(counties) + ";\n";
  fs.writeFileSync(path.join(DATA_DIR, "counties.js"), countiesOut);

  const farmsOut = "window.NJ_FARMS = " + JSON.stringify(all) + ";\n";
  fs.writeFileSync(path.join(DATA_DIR, "farms.js"), farmsOut);

  log(`\n✓ Wrote data/counties.js (${counties.features.length} counties)`);
  log(`✓ Wrote data/farms.js (${all.length} farms)`);
  log("\nDone. Open index.html in your browser.");
}

main().catch((e) => {
  console.error("\n✗ Build failed:", e);
  process.exit(1);
});
