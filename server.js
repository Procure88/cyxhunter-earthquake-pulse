const express = require("express");
const path = require("path");
const dnsModule = require("node:dns");
dnsModule.setDefaultResultOrder("ipv4first");
const dns = dnsModule.promises;
const https = require("node:https");

const app = express();
const PORT = process.env.PORT || 3000;

const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const HISTORY_CACHE_TTL_MS = 60 * 60 * 1000;
const PATTERN_CACHE_TTL_MS = 60 * 60 * 1000;
const TIMELINE_CACHE_TTL_MS = 60 * 60 * 1000;
const INTELLIGENCE_CACHE_TTL_MS = 60 * 60 * 1000;
const NCR_CACHE_TTL_MS = 5 * 60 * 1000;

const cache = new Map();

// V1.8.0 worldwide historical catalog job (in-memory; free USGS source).
let globalCatalogJob = null;
const GLOBAL_CATALOG_YEARS = 30;
const GLOBAL_CATALOG_MIN_MAG = 5.0;
const GLOBAL_CATALOG_PAGE_SIZE = 20000;


// ==========================================
// V1.7 OFFICIAL-BOUNDARY GEOGRAPHIC ENGINE
// Boundary files: faeldon/philippines-json-maps
// Based on NAMRIA/PSA boundaries via OCHA COD-AB.
// PSGC 3Q 2026. Boundary data is fetched and cached.
// ==========================================
const BOUNDARY_BASE = "https://raw.githubusercontent.com/faeldon/philippines-json-maps/master/latest/geojson";
const BOUNDARY_TTL_MS = 24 * 60 * 60 * 1000;
let boundaryCache = null;
let boundaryPromise = null;

function pointInRing(point, ring) {
  const x = point[0], y = point[1];
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersects = ((yi > y) !== (yj > y)) &&
      (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-15) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}
function pointInPolygon(lon, lat, polygon) {
  if (!Array.isArray(polygon) || !polygon.length) return false;
  if (!pointInRing([lon, lat], polygon[0])) return false;
  for (let i = 1; i < polygon.length; i++) {
    if (pointInRing([lon, lat], polygon[i])) return false;
  }
  return true;
}
function pointInGeometry(lon, lat, geometry) {
  if (!geometry) return false;
  if (geometry.type === "Polygon") return pointInPolygon(lon, lat, geometry.coordinates);
  if (geometry.type === "MultiPolygon") return geometry.coordinates.some(poly => pointInPolygon(lon, lat, poly));
  return false;
}
function featureName(feature, level) {
  const p = feature.properties || {};
  return p[`adm${level}_en`] || p[`adm${level}_name`] || p.name || p.NAME_1 || p.NAME_2 || "Unnamed area";
}
function featureCode(feature, level) {
  const p = feature.properties || {};
  return p[`adm${level}_psgc`] ?? feature.id ?? null;
}
async function fetchGeoJson(url) {
  const response = await fetch(url, { headers: { Accept: "application/geo+json, application/json" } });
  if (!response.ok) throw new Error(`Boundary data request failed (${response.status}): ${url}`);
  const data = await response.json();
  if (!data || !Array.isArray(data.features)) throw new Error("Boundary dataset did not return a GeoJSON FeatureCollection.");
  return data;
}
function normalizePsgcCode(value) {
  if (value === null || value === undefined || value === "") return null;
  const digits = String(value).replace(/\D/g, "");
  if (!digits) return null;
  return digits.replace(/^0+(?=\d)/, "");
}

async function loadBoundaryData(force = false) {
  if (!force && boundaryCache && Date.now() - boundaryCache.loadedAt < BOUNDARY_TTL_MS) return boundaryCache;
  if (boundaryPromise) return boundaryPromise;
  boundaryPromise = (async () => {
    const country = await fetchGeoJson(`${BOUNDARY_BASE}/country/lowres/country.0.001.json`);
    const regionFeatures = country.features || [];
    if (!regionFeatures.length) throw new Error("No Philippine region polygons were found in the boundary dataset.");

    const regionLookup = new Map();
    for (const feature of regionFeatures) {
      const code = normalizePsgcCode(featureCode(feature, 1));
      if (code) regionLookup.set(code, { name: featureName(feature, 1), code });
    }

    const provinceResults = await Promise.all(regionFeatures.map(async regionFeature => {
      const code = featureCode(regionFeature, 1);
      if (code == null) return [];
      const url = `${BOUNDARY_BASE}/regions/lowres/provdists-region-${code}.0.001.json`;
      try {
        const data = await fetchGeoJson(url);
        return (data.features || []).map(feature => ({ feature, requestedRegionCode: normalizePsgcCode(code) }));
      } catch (error) {
        console.warn("Unable to load province/district boundary", code, error.message);
        return [];
      }
    }));

    const loaded = provinceResults.flat();
    if (!loaded.length) throw new Error("Philippine province/district boundary polygons could not be loaded.");

    const allAreas = loaded.map(({ feature: f, requestedRegionCode }) => {
      const parentCode = normalizePsgcCode(f.properties?.adm1_psgc);
      const parent = parentCode ? regionLookup.get(parentCode) : null;
      const requestedParentMatches = !parentCode || parentCode === requestedRegionCode;
      if (!requestedParentMatches) {
        console.warn("Boundary parent-region mismatch", { requestedRegionCode, parentCode, area: featureName(f, 2) });
      }
      const isNcr = parentCode === normalizePsgcCode("1300000000") || /national capital region|\bncr\b/i.test(parent?.name || f.properties?.adm1_en || "");
      return {
        region: parent?.name || f.properties?.adm1_en || "Unassigned region",
        regionCode: parentCode || requestedRegionCode || null,
        province: featureName(f, 2),
        provinceCode: featureCode(f, 2),
        geometry: f.geometry,
        isNcr,
        parentRegionMatched: Boolean(parent && requestedParentMatches)
      };
    }).filter(a => a.geometry);

    const ncrAreas = allAreas.filter(a => a.isNcr);
    if (!ncrAreas.length) throw new Error("NCR district polygons were not found in the boundary dataset.");
    let minLon=Infinity,maxLon=-Infinity,minLat=Infinity,maxLat=-Infinity;
    function visit(coords) {
      if (!Array.isArray(coords)) return;
      if (coords.length >= 2 && typeof coords[0] === "number" && typeof coords[1] === "number") {
        minLon=Math.min(minLon,coords[0]); maxLon=Math.max(maxLon,coords[0]);
        minLat=Math.min(minLat,coords[1]); maxLat=Math.max(maxLat,coords[1]);
      } else coords.forEach(visit);
    }
    ncrAreas.forEach(a => visit(a.geometry.coordinates));
    NCR_BOUNDS = { minlatitude:minLat, maxlatitude:maxLat, minlongitude:minLon, maxlongitude:maxLon };
    const unmatchedParentCodes = [...new Set(allAreas.filter(a => !a.parentRegionMatched).map(a => a.regionCode))];
    boundaryCache = {
      loadedAt: Date.now(), quarter: "PSGC 3Q 2026", regions: regionFeatures,
      regionLookupCount: regionLookup.size, areas: allAreas, ncrAreas,
      unmatchedParentCodes,
      source: "NAMRIA and PSA administrative boundaries via OCHA COD-AB, distributed by Philippines JSON Maps"
    };
    console.log(`V1.7.4 geographic boundaries loaded: ${regionLookup.size} regions, ${allAreas.length} province/district polygons, ${unmatchedParentCodes.length} unmatched parent codes.`);
    return boundaryCache;
  })();
  try { return await boundaryPromise; }
  finally { boundaryPromise = null; }
}
function locateAdministrativeArea(lon, lat, boundaries) {
  const area = boundaries.areas.find(a => !a.isNcr && pointInGeometry(lon, lat, a.geometry));
  if (area) return { region: area.region, province: area.province, regionCode: area.regionCode, provinceCode: area.provinceCode, classification: "inside_administrative_polygon" };
  const district = boundaries.ncrAreas.find(a => pointInGeometry(lon, lat, a.geometry));
  if (district) return { region: "National Capital Region", province: district.province, regionCode: district.regionCode, provinceCode: district.provinceCode, classification: "inside_ncr_district_polygon" };
  return { region: null, province: null, regionCode: null, provinceCode: null, classification: "outside_mapped_land_administrative_boundaries" };
}
function buildGeographicIntelligence(features, boundaries) {
  const regions = new Map(), provinces = new Map();
  let insideLand = 0, outsideMapped = 0, missingCoordinates = 0;
  const enriched = [];
  for (const feature of features) {
    const c = getCoordinates(feature);
    if (!c || c.lat < -90 || c.lat > 90 || c.lon < -180 || c.lon > 180) {
      missingCoordinates++;
      continue;
    }
    const a = locateAdministrativeArea(c.lon, c.lat, boundaries);
    if (!a.region) {
      outsideMapped++;
      continue;
    }
    insideLand++;
    regions.set(a.region, (regions.get(a.region)||0)+1);
    provinces.set(a.province, (provinces.get(a.province)||0)+1);
    enriched.push({ id:feature.id, magnitude:getMagnitude(feature), place:feature.properties?.place || "Unknown", time:feature.properties?.time || null, latitude:c.lat, longitude:c.lon, ...a });
  }
  const regionalCounts = [...regions].map(([region,count])=>({region,count})).sort((a,b)=>b.count-a.count);
  const provinceCounts = [...provinces].map(([province,count])=>({province,count})).sort((a,b)=>b.count-a.count).slice(0,100);
  return {
    totalEvents: features.length,
    classifiedEvents: insideLand,
    unclassifiedEvents: outsideMapped + missingCoordinates,
    insideLandAdministrativePolygons: insideLand,
    outsideMappedAdministrativePolygons: outsideMapped,
    missingOrInvalidCoordinates: missingCoordinates,
    offshoreOrUnassignedEvents: outsideMapped,
    regions: regionalCounts,
    provinces: provinceCounts,
    regionalCounts,
    provinceCounts,
    boundaryVersion: boundaries.quarter,
    boundarySource: boundaries.source,
    boundaryDiagnostics: { regionLookupCount: boundaries.regionLookupCount, polygonCount: boundaries.areas.length, unmatchedParentCodes: boundaries.unmatchedParentCodes },
    classificationNote: "Epicenters are assigned only when their coordinates fall inside a mapped administrative polygon. Events outside mapped polygons are not automatically classified as offshore; this category can include offshore events, boundary gaps, and locations outside the supplied polygons. Events with missing or invalid coordinates are counted separately. Counts are catalog event counts, not earthquake-risk rankings."
  };
}
function buildSpatialClusters(features, radiusKm = 50, windowDays = 7, minPoints = 3, maxClusters = 50) {
  const valid = features.map(f => {
    const c = getCoordinates(f), p=f.properties||{};
    const time = Number(p.time);
    return c && Number.isFinite(time) ? { feature:f, ...c, time, mag:getMagnitude(f) } : null;
  }).filter(Boolean).sort((a,b)=>a.time-b.time);

  const visited = new Set();
  const assigned = new Set();
  const clusters = [];
  const timeLimit = windowDays * 86400000;

  function neighbors(index) {
    const point = valid[index];
    const found = [];
    let low = index;
    while (low > 0 && point.time - valid[low - 1].time <= timeLimit) low--;
    for (let j=low;j<valid.length && valid[j].time - point.time <= timeLimit;j++) {
      if (j === index) continue;
      if (haversineKm(point.lat,point.lon,valid[j].lat,valid[j].lon) <= radiusKm) found.push(j);
    }
    return found;
  }

  for (let i=0;i<valid.length;i++) {
    if (visited.has(i)) continue;
    visited.add(i);
    const near = neighbors(i);
    if (near.length + 1 < minPoints) continue;

    const memberIndexes = new Set([i]);
    const queued = new Set(near);
    const queue = [...near];
    let queuePosition = 0;
    while (queuePosition < queue.length) {
      const j = queue[queuePosition++];
      if (!visited.has(j)) {
        visited.add(j);
        const adjacent = neighbors(j);
        if (adjacent.length + 1 >= minPoints) {
          for (const k of adjacent) {
            if (!queued.has(k)) { queued.add(k); queue.push(k); }
          }
        }
      }
      if (!assigned.has(j)) memberIndexes.add(j);
    }

    const memberList = [...memberIndexes];
    const points = memberList.map(index=>valid[index]);
    if (points.length < minPoints) continue;
    memberList.forEach(index => assigned.add(index));
    const strongest=points.reduce((best,p)=>p.mag!==null && (best===null || p.mag>best.mag)?p:best,null);
    const lat=points.reduce((sum,p)=>sum+p.lat,0)/points.length;
    const lon=points.reduce((sum,p)=>sum+p.lon,0)/points.length;
    clusters.push({
      eventCount:points.length,
      eventIds:points.map(p=>p.feature.id).filter(Boolean),
      strongestMagnitude:strongest?.mag ?? null,
      strongestEventPlace:strongest?.feature.properties?.place || "Unknown",
      startTime:Math.min(...points.map(p=>p.time)),
      endTime:Math.max(...points.map(p=>p.time)),
      center:{latitude:Number(lat.toFixed(4)),longitude:Number(lon.toFixed(4))},
      method:`DBSCAN-style density expansion: neighboring epicenters within ${radiusKm} km and ${windowDays} days; minimum ${minPoints} events. Connected chains can span longer than ${windowDays} overall. Descriptive screening only.`
    });
  }
  return clusters.sort((a,b)=>b.eventCount-a.eventCount).slice(0,maxClusters);
}


app.disable("x-powered-by");
app.use(express.static(path.join(__dirname, "public")));

// ==========================================
// PHILIPPINES GEOGRAPHIC BOUNDARIES
// ==========================================

const REGIONS = {
  philippines: {
    minlatitude: 4.5,
    maxlatitude: 21.5,
    minlongitude: 116,
    maxlongitude: 127
  }
};

// Approximate NCR screening envelope.
// This is NOT an official administrative boundary.
let NCR_BOUNDS = {
  minlatitude: 14.35,
  maxlatitude: 14.85,
  minlongitude: 120.85,
  maxlongitude: 121.15
};

// NCR city reference coordinates.
// Nearest-city labels are estimates, not official
// administrative assignment of earthquake epicenters.
const NCR_CITIES = [
  { name: "Manila", lat: 14.5995, lon: 120.9842 },
  { name: "Quezon City", lat: 14.6760, lon: 121.0437 },
  { name: "Makati", lat: 14.5547, lon: 121.0244 },
  { name: "Pasig", lat: 14.5764, lon: 121.0851 },
  { name: "Taguig", lat: 14.5176, lon: 121.0509 },
  { name: "Mandaluyong", lat: 14.5794, lon: 121.0359 },
  { name: "San Juan", lat: 14.6019, lon: 121.0355 },
  { name: "Pasay", lat: 14.5378, lon: 120.9896 },
  { name: "Parañaque", lat: 14.4793, lon: 121.0198 },
  { name: "Las Piñas", lat: 14.4445, lon: 120.9939 },
  { name: "Muntinlupa", lat: 14.4081, lon: 121.0415 },
  { name: "Marikina", lat: 14.6507, lon: 121.1029 },
  { name: "Caloocan", lat: 14.6488, lon: 120.9660 },
  { name: "Malabon", lat: 14.6625, lon: 120.9567 },
  { name: "Navotas", lat: 14.6667, lon: 120.9417 },
  { name: "Valenzuela", lat: 14.7011, lon: 120.9830 },
  { name: "Pateros", lat: 14.5453, lon: 121.0683 }
];

// ==========================================
// INPUT VALIDATION
// ==========================================

function validDays(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : 7;
}

function validMagnitude(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 9.9 ? n : fallback;
}

function validYears(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : 10;
}

function validWindowDays(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 7 && n <= 90 ? n : 30;
}

function validClusterRadius(value) {
  const n = Number(value);
  return [25, 50, 100].includes(n) ? n : 50;
}

function validSequenceDays(value) {
  const n = Number(value);
  return [1, 3, 7, 14].includes(n) ? n : 7;
}

function validClusterMinEvents(value) {
  const n = Number(value);
  return [3, 5, 10].includes(n) ? n : 3;
}

function validLimit(value, fallback = 20000) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 20000
    ? n
    : fallback;
}

// ==========================================
// CACHE HELPERS
// ==========================================

function getCached(key) {
  const item = cache.get(key);

  if (!item) return null;

  if (Date.now() > item.expiresAt) {
    cache.delete(key);
    return null;
  }

  return item.value;
}

function setCached(key, value, ttl) {
  cache.set(key, {
    value,
    expiresAt: Date.now() + ttl
  });

  return value;
}

// ==========================================
// USGS EARTHQUAKE DATA SERVICE
// ==========================================

async function fetchCatalog({
  start,
  end,
  minmag,
  region = "philippines",
  limit = 20000,
  timeoutMs = 30000
}) {
  const params = new URLSearchParams({
    format: "geojson",
    starttime: start.toISOString(),
    endtime: end.toISOString(),
    minmagnitude: String(minmag),
    orderby: "time",
    limit: String(limit)
  });

  if (region === "philippines") {
    Object.entries(REGIONS.philippines).forEach(([key, value]) => {
      params.set(key, String(value));
    });
  }

  if (region === "ncr") {
    Object.entries(NCR_BOUNDS).forEach(([key, value]) => {
      params.set(key, String(value));
    });
  }

  const url =
    "https://earthquake.usgs.gov/fdsnws/event/1/query?" +
    params.toString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/geo+json"
      }
    });

    if (!response.ok) {
      throw new Error(`USGS returned HTTP ${response.status}`);
    }

    const data = await response.json();

    if (!data || !Array.isArray(data.features)) {
      throw new Error("Invalid response received from USGS.");
    }

    return {
      data,
      source: "USGS FDSN Event Web Service",
      mayBeCapped: data.features.length >= limit,
      responseLimit: limit
    };
  } finally {
    clearTimeout(timeout);
  }
}

// ==========================================
// GENERAL HELPERS
// ==========================================

function getMagnitude(feature) {
  const value = feature?.properties?.mag;
  return Number.isFinite(value) ? value : null;
}

function getCoordinates(feature) {
  const coordinates = feature?.geometry?.coordinates;

  if (!Array.isArray(coordinates) || coordinates.length < 2) {
    return null;
  }

  const lon = Number(coordinates[0]);
  const lat = Number(coordinates[1]);
  const depth = Number(coordinates[2] ?? 0);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }

  return { lat, lon, depth };
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = value => value * Math.PI / 180;
  const R = 6371;

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) *
    Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) ** 2;

  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function nearestNcrCity(lat, lon) {
  let nearest = null;
  let shortest = Infinity;

  for (const city of NCR_CITIES) {
    const distance = haversineKm(
      lat,
      lon,
      city.lat,
      city.lon
    );

    if (distance < shortest) {
      shortest = distance;
      nearest = city.name;
    }
  }

  return {
    city: nearest,
    distanceKm: Number(shortest.toFixed(2))
  };
}

function inNcrBounds(lat, lon) {
  return (
    lat >= NCR_BOUNDS.minlatitude &&
    lat <= NCR_BOUNDS.maxlatitude &&
    lon >= NCR_BOUNDS.minlongitude &&
    lon <= NCR_BOUNDS.maxlongitude
  );
}

function getMonthKey(timestamp) {
  const date = new Date(timestamp);

  return (
    date.getUTCFullYear() +
    "-" +
    String(date.getUTCMonth() + 1).padStart(2, "0")
  );
}

function getMonthLabel(key) {
  const [year, month] = key.split("-").map(Number);

  return new Date(Date.UTC(year, month - 1, 1))
    .toLocaleDateString("en-US", {
      month: "short",
      year: "numeric",
      timeZone: "UTC"
    });
}

function average(values) {
  if (!values.length) return 0;

  return values.reduce((sum, value) => sum + value, 0) /
    values.length;
}

// ==========================================
// REGIONAL AND PROVINCE CLASSIFICATION
// ==========================================

// These assignments use text in USGS place descriptions.
// They are indicative only and are not official
// geographic or administrative classifications.

const REGION_KEYWORDS = [
  {
    region: "Northern Luzon",
    keywords: [
      "ilocos", "cagayan", "batanes", "isabela",
      "abra", "kalinga", "apayao", "mountain province",
      "benguet", "la union", "pangasinan"
    ]
  },
  {
    region: "Central Luzon",
    keywords: [
      "aurora", "bataan", "bulacan", "nueva ecija",
      "pampanga", "tarlac", "zambales"
    ]
  },
  {
    region: "NCR",
    keywords: [
      "metro manila", "national capital region",
      "manila", "quezon city", "makati", "pasig",
      "taguig", "mandaluyong", "pasay", "paranaque",
           "las pinas", "muntinlupa", "marikina",
      "caloocan", "malabon", "navotas",
      "valenzuela", "pateros", "san juan"
    ]
  },
  {
    region: "CALABARZON",
    keywords: [
      "cavite", "laguna", "batangas", "rizal",
      "quezon province"
    ]
  },
  {
    region: "MIMAROPA",
    keywords: [
      "occidental mindoro", "oriental mindoro",
      "marinduque", "romblon", "palawan"
    ]
  },
  {
    region: "Bicol Region",
    keywords: [
      "albay", "camarines norte", "camarines sur",
      "catanduanes", "masbate", "sorsogon"
    ]
  },
  {
    region: "Western Visayas",
    keywords: [
      "aklan", "antique", "capiz", "guimaras",
      "iloilo", "negros occidental"
    ]
  },
  {
    region: "Central Visayas",
    keywords: [
      "bohol", "cebu", "negros oriental", "siquijor"
    ]
  },
  {
    region: "Eastern Visayas",
    keywords: [
      "biliran", "eastern samar", "leyte",
      "northern samar", "samar", "southern leyte"
    ]
  },
  {
    region: "Zamboanga Peninsula",
    keywords: [
      "zamboanga del norte", "zamboanga del sur",
      "zamboanga sibugay"
    ]
  },
  {
    region: "Northern Mindanao",
    keywords: [
      "bukidnon", "camiguin", "lanao del norte",
      "misamis occidental", "misamis oriental"
    ]
  },
  {
    region: "Davao Region",
    keywords: [
      "davao de oro", "davao del norte",
      "davao del sur", "davao oriental",
      "davao occidental"
    ]
  },
  {
    region: "SOCCSKSARGEN",
    keywords: [
      "cotabato", "sarangani", "south cotabato",
      "sultan kudarat", "general santos"
    ]
  },
  {
    region: "Caraga",
    keywords: [
      "agus an", "agusan del norte",
      "agusan del sur", "dinagat",
      "surigao del norte", "surigao del sur"
    ]
  },
  {
    region: "BARMM",
    keywords: [
      "basilan", "lanao del sur", "maguindanao",
      "sulu", "tawi-tawi", "bangsamoro"
    ]
  }
];

function classifyRegion(place) {
  if (!place || typeof place !== "string") {
    return "Unclassified";
  }

  const normalized = place.toLowerCase();

  for (const item of REGION_KEYWORDS) {
    if (item.keywords.some(keyword => normalized.includes(keyword))) {
      return item.region;
    }
  }

  return "Unclassified";
}

function extractProvinceMention(place) {
  if (!place || typeof place !== "string") {
    return "Unclassified";
  }

  const normalized = place.toLowerCase();

  const provinces = [
    "Abra", "Agusan del Norte", "Agusan del Sur",
    "Aklan", "Albay", "Antique", "Apayao",
    "Aurora", "Basilan", "Bataan", "Batanes",
    "Batangas", "Benguet", "Biliran", "Bohol",
    "Bukidnon", "Bulacan", "Cagayan", "Camarines Norte",
    "Camarines Sur", "Camiguin", "Capiz", "Catanduanes",
    "Cavite", "Cebu", "Cotabato", "Davao de Oro",
    "Davao del Norte", "Davao del Sur",
    "Davao Occidental", "Davao Oriental",
    "Dinagat Islands", "Eastern Samar", "Guimaras",
    "Ifugao", "Ilocos Norte", "Ilocos Sur",
    "Iloilo", "Isabela", "Kalinga", "La Union",
    "Laguna", "Lanao del Norte", "Lanao del Sur",
    "Leyte", "Maguindanao", "Marinduque",
    "Masbate", "Misamis Occidental", "Misamis Oriental",
    "Mountain Province", "Negros Occidental",
    "Negros Oriental", "Northern Samar",
    "Nueva Ecija", "Nueva Vizcaya", "Occidental Mindoro",
    "Oriental Mindoro", "Palawan", "Pampanga",
    "Pangasinan", "Quezon", "Quirino", "Rizal",
    "Romblon", "Samar", "Sarangani", "Siquijor",
    "Sorsogon", "South Cotabato", "Southern Leyte",
    "Sultan Kudarat", "Sulu", "Surigao del Norte",
    "Surigao del Sur", "Tarlac", "Tawi-Tawi",
    "Zambales", "Zamboanga del Norte",
    "Zamboanga del Sur", "Zamboanga Sibugay"
  ];

  for (const province of provinces) {
    if (normalized.includes(province.toLowerCase())) {
      return province;
    }
  }

  return "Unclassified";
}

// ==========================================
// HISTORICAL ANALYSIS
// ==========================================

function buildHistoricalAnalysis(features) {
  const monthly = new Map();
  const magnitude = {
    "0.0-1.9": 0,
    "2.0-2.9": 0,
    "3.0-3.9": 0,
    "4.0-4.9": 0,
    "5.0-5.9": 0,
    "6.0+": 0
  };

  const depth = {
    "0-10 km": 0,
    "10-35 km": 0,
    "35-70 km": 0,
    "70-300 km": 0,
    "300+ km": 0,
    "Unknown": 0
  };

  const places = new Map();
  const magnitudes = [];

  for (const feature of features) {
    const properties = feature.properties || {};
    const mag = getMagnitude(feature);

    if (mag !== null) {
      magnitudes.push(mag);

      if (mag < 2) magnitude["0.0-1.9"]++;
      else if (mag < 3) magnitude["2.0-2.9"]++;
      else if (mag < 4) magnitude["3.0-3.9"]++;
      else if (mag < 5) magnitude["4.0-4.9"]++;
      else if (mag < 6) magnitude["5.0-5.9"]++;
      else magnitude["6.0+"]++;
    }

    const coordinates = getCoordinates(feature);

    if (coordinates) {
      const km = coordinates.depth;

      if (km < 10) depth["0-10 km"]++;
      else if (km < 35) depth["10-35 km"]++;
      else if (km < 70) depth["35-70 km"]++;
      else if (km < 300) depth["70-300 km"]++;
      else depth["300+ km"]++;
    } else {
      depth.Unknown++;
    }

    if (properties.time) {
      const key = getMonthKey(properties.time);
      monthly.set(key, (monthly.get(key) || 0) + 1);
    }

    const place = properties.place || "Unknown";
    places.set(place, (places.get(place) || 0) + 1);
  }

  const monthlyCounts = Array.from(monthly.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, count]) => ({
      month,
      label: getMonthLabel(month),
      count
    }));

  const frequentPlaces = Array.from(places.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([place, count]) => ({ place, count }));

  return {
    returnedEvents: features.length,
    averageMagnitude: Number(average(magnitudes).toFixed(2)),
    monthlyCounts,
    magnitudeDistribution: magnitude,
    depthDistribution: depth,
    frequentPlaces
  };
}

// ==========================================
// SEISMIC PATTERN ANALYSIS
// ==========================================

function buildPatternAnalysis(features, windowDays, boundaries = null, periodDays = null) {
  const now = Date.now();
  const recentStart = now - windowDays * 86400000;
  const previousStart = now - 2 * windowDays * 86400000;
  const validTimed = features.filter(f => Number.isFinite(Number(f.properties?.time)));
  const recent = validTimed.filter(f => Number(f.properties.time) >= recentStart && Number(f.properties.time) <= now);
  const previous = validTimed.filter(f => Number(f.properties.time) >= previousStart && Number(f.properties.time) < recentStart);
  const recentMags = recent.map(getMagnitude).filter(v => v !== null);
  const rateRatio = previous.length > 0 ? recent.length / previous.length : null;
  let status = "Insufficient comparison data";
  if (previous.length >= 5) status = rateRatio > 1.5 ? "Higher than previous equal-length window" : rateRatio < 0.7 ? "Lower than previous equal-length window" : "Similar to previous equal-length window";

  // The long-term rate excludes BOTH comparison windows. The previous
  // implementation accidentally used the elapsed time since the start of
  // the previous window (about 30-60 days), producing an inflated rate.
  const requestedPeriodDays = Number.isFinite(Number(periodDays)) && Number(periodDays) > 0
    ? Number(periodDays)
    : Math.max(0, (now - Math.min(...validTimed.map(f => Number(f.properties.time)))) / 86400000);
  const longTermDays = Math.max(0, requestedPeriodDays - (2 * windowDays));
  const longTermEvents = validTimed.filter(f => Number(f.properties.time) < previousStart).length;
  const longTermDailyRate = longTermDays > 0 ? longTermEvents / longTermDays : null;

  function regionKey(feature) {
    const c = getCoordinates(feature);
    if (!c) return "Missing or invalid coordinates";
    const a = boundaries ? locateAdministrativeArea(c.lon,c.lat,boundaries) : null;
    return a?.region || "Outside mapped administrative polygons";
  }
  const regionCounts = new Map(), previousRegionCounts = new Map();
  for (const f of recent) { const key=regionKey(f); regionCounts.set(key,(regionCounts.get(key)||0)+1); }
  for (const f of previous) { const key=regionKey(f); previousRegionCounts.set(key,(previousRegionCounts.get(key)||0)+1); }

  const monthly = new Map();
  let eventsWithoutTimestamp = features.length - validTimed.length;
  for (const f of validTimed) {
    const key = getMonthKey(Number(f.properties.time));
    monthly.set(key,(monthly.get(key)||0)+1);
  }
  const monthlyCounts = [...monthly].sort((a,b)=>a[0].localeCompare(b[0])).map(([month,count])=>({month,label:getMonthLabel(month),count}));
  const monthlyEventCount = monthlyCounts.reduce((sum,item)=>sum+item.count,0);
  const clusters = buildSpatialClusters(recent,50,7);
  const regionalCounts = [...new Set([...regionCounts.keys(),...previousRegionCounts.keys()])]
    .map(region=>({region,recentEvents:regionCounts.get(region)||0,baselineEvents:previousRegionCounts.get(region)||0}))
    .sort((a,b)=>b.recentEvents-a.recentEvents);

  return {
    periodYears:null, minimumMagnitude:null, windowDays,
    returnedEvents:features.length,
    recentWindowEvents:recent.length,
    previousWindowEvents:previous.length,
    clusterCount:clusters.length,
    averageRecentMagnitude:recentMags.length?Number(average(recentMags).toFixed(2)):null,
    activity:{
      status,
      recentCount:recent.length,
      baselineCount:previous.length,
      previousWindowEvents:previous.length,
      expectedCount:previous.length,
      rateRatio:rateRatio===null?null:Number(rateRatio.toFixed(2)),
      zScore:null,
      comparisonMethod:"Recent window compared with the immediately preceding equal-length window.",
      longTermDailyRate:longTermDailyRate===null?null:Number(longTermDailyRate.toFixed(3)),
      longTermEvents,
      longTermDays:Number(longTermDays.toFixed(1)),
      longTermRateMethod:"Events before the two comparison windows divided by the requested historical period days minus both comparison windows.",
      explanation:"Descriptive comparison of catalog counts in two adjacent equal-length windows. The long-term daily rate uses only the earlier portion of the requested historical period and excludes both comparison windows. It is not an earthquake forecast or prediction."
    },
    clusters, regionalCounts, monthlyCounts, monthlyEventCount, eventsWithoutTimestamp,
    limitations:[
      "Cluster screening uses DBSCAN-style expansion between recorded epicenters within 50 km and 7 days, with at least 3 events. Connected chains can span longer than 7 days; this is descriptive screening, not a forecast.",
      "Regional assignments use mapped administrative polygons. Events outside mapped polygons are not automatically confirmed offshore.",
      "USGS catalog completeness, magnitude thresholds and reporting practices affect counts.",
      "A change in recorded activity does not establish that a larger earthquake is imminent."
    ]
  };
}

// ==========================================
// PHILIPPINE INTELLIGENCE SUMMARY
// ==========================================

function buildIntelligence(features) {
  const regionCounts = new Map();
  const provinceCounts = new Map();
  let classified = 0;

  for (const feature of features) {
    const place = feature.properties?.place || "";

    const region = classifyRegion(place);
    const province = extractProvinceMention(place);

    regionCounts.set(
      region,
      (regionCounts.get(region) || 0) + 1
    );

    provinceCounts.set(
      province,
      (provinceCounts.get(province) || 0) + 1
    );

    if (region !== "Unclassified") classified++;
  }

  const regions = Array.from(regionCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([region, count]) => ({
      region,
      count
    }));

  const provinces = Array.from(provinceCounts.entries())
    .filter(([province]) => province !== "Unclassified")
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([province, count]) => ({
      province,
      count
    }));

  return {
    totalEvents: features.length,
    classifiedEvents: classified,
    unclassifiedEvents: features.length - classified,
    regions,
    provinces,
    classificationNote:
      "Regional and province counts are based on USGS textual place descriptions. They are approximate and are not official administrative assignments or earthquake-risk rankings."
  };
}

// ==========================================
// NCR EARTHQUAKE ANALYSIS
// ==========================================

function buildNcrAnalysis(features) {
  const events = [];
  const monthly = new Map();
  const magnitudes = [];

  for (const feature of features) {
    const coordinates = getCoordinates(feature);

    if (!coordinates) continue;

    if (!inNcrBounds(coordinates.lat, coordinates.lon)) {
      continue;
    }

    const properties = feature.properties || {};
    const nearest = nearestNcrCity(
      coordinates.lat,
      coordinates.lon
    );

    const event = {
      id: feature.id,
      magnitude: getMagnitude(feature),
      place: properties.place || "Unknown location",
      time: properties.time || null,
      updated: properties.updated || null,
      url: properties.url || null,
      depthKm: coordinates.depth,
      latitude: coordinates.lat,
      longitude: coordinates.lon,
      nearestNcrCity: nearest.city,
      estimatedDistanceKm: nearest.distanceKm
    };

    events.push(event);

    if (event.magnitude !== null) {
      magnitudes.push(event.magnitude);
    }

    if (event.time) {
      const key = getMonthKey(event.time);
      monthly.set(key, (monthly.get(key) || 0) + 1);
    }
  }

  events.sort((a, b) => (b.time || 0) - (a.time || 0));

  return {
    totalEvents: events.length,
    averageMagnitude: Number(average(magnitudes).toFixed(2)),
    latestEvent: events[0] || null,
    events,
    monthlyCounts: Array.from(monthly.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([month, count]) => ({
        month,
        label: getMonthLabel(month),
        count
      })),
    geographicNote:
      "NCR results use an approximate rectangular coordinate envelope, not an official NCR boundary polygon. Nearest-city values are estimates based on reference city coordinates. Events outside the envelope may be excluded, and events inside it are not proof of an epicenter within a particular city."
  };
}

// ==========================================
// CSV EXPORT
// ==========================================

function csvEscape(value) {
  if (value === null || value === undefined) return "";

  const text = String(value);

  return '"' + text.replace(/"/g, '""') + '"';
}

function buildCsv(features) {
  const headers = [
    "ID",
    "Magnitude",
    "Place",
    "Time UTC",
    "Updated UTC",
    "Depth km",
    "Latitude",
    "Longitude",
    "USGS URL"
  ];

  const rows = [headers.map(csvEscape).join(",")];

  for (const feature of features) {
    const properties = feature.properties || {};
    const coordinates = getCoordinates(feature);

    const row = [
      feature.id || "",
      properties.mag ?? "",
      properties.place || "",
      properties.time
        ? new Date(properties.time).toISOString()
        : "",
      properties.updated
        ? new Date(properties.updated).toISOString()
        : "",
      coordinates?.depth ?? "",
      coordinates?.lat ?? "",
      coordinates?.lon ?? "",
      properties.url || ""
    ];

    rows.push(row.map(csvEscape).join(","));
  }

  return rows.join("\r\n");
}

// ==========================================
// V1.8.0 WORLDWIDE HISTORICAL CATALOG INGESTION
// Annual UTC partitions + pagination + ID deduplication.
// ==========================================
function utcDateString(date) {
  return date.toISOString().slice(0, 10);
}

async function fetchGlobalCatalogPage(start, end, offset, limit = GLOBAL_CATALOG_PAGE_SIZE) {
  const params = new URLSearchParams({
    format: "geojson",
    starttime: start.toISOString(),
    endtime: end.toISOString(),
    minmagnitude: String(GLOBAL_CATALOG_MIN_MAG),
    eventtype: "earthquake",
    orderby: "time-asc",
    limit: String(limit),
    offset: String(offset),
    jsonerror: "true"
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(`https://earthquake.usgs.gov/fdsnws/event/1/query?${params}`, {
      signal: controller.signal,
      headers: { Accept: "application/geo+json" }
    });
    if (!response.ok) throw new Error(`USGS HTTP ${response.status} for ${utcDateString(start)} to ${utcDateString(end)}`);
    const data = await response.json();
    if (!data || !Array.isArray(data.features)) throw new Error("USGS returned an invalid GeoJSON catalog response.");
    return data.features;
  } finally {
    clearTimeout(timeout);
  }
}

function summarizeGlobalCatalog(features, start, end) {
  const valid = features.filter(f => Number.isFinite(Number(f?.properties?.mag)) && Number.isFinite(Number(f?.properties?.time)) && Array.isArray(f?.geometry?.coordinates) && f.geometry.coordinates.length >= 2);
  const countAt = threshold => valid.filter(f => Number(f.properties.mag) >= threshold).length;
  const ph = valid.filter(f => {
    const c = f.geometry.coordinates;
    return c[1] >= REGIONS.philippines.minlatitude && c[1] <= REGIONS.philippines.maxlatitude && c[0] >= REGIONS.philippines.minlongitude && c[0] <= REGIONS.philippines.maxlongitude;
  });
  const years = Math.max((end.getTime() - start.getTime()) / 31557600000, 0.01);
  const annual = new Map();
  for (const f of valid) {
    const year = new Date(Number(f.properties.time)).getUTCFullYear();
    annual.set(year, (annual.get(year) || 0) + 1);
  }
  return {
    periodStart: start.toISOString(), periodEnd: end.toISOString(), periodYears: Number(years.toFixed(2)),
    totalEvents: valid.length, magnitude5Plus: countAt(5), magnitude6Plus: countAt(6), magnitude7Plus: countAt(7),
    philippinesBoundingBoxEvents: ph.length,
    philippinesM5Plus: ph.filter(f => Number(f.properties.mag) >= 5).length,
    annualCounts: Array.from(annual.entries()).sort((a,b)=>a[0]-b[0]).map(([year,count])=>({year,count})),
    uniqueEventIds: new Set(valid.map(f => String(f.id || "")).filter(Boolean)).size,
    recordsMissingEventId: valid.filter(f => !f.id).length,
    magnitudeTypes: Array.from(new Set(valid.map(f=>f.properties.magType).filter(Boolean))).sort()
  };
}

async function runGlobalCatalogJob(jobId) {
  const job = globalCatalogJob;
  if (!job || job.id !== jobId) return;
  try {
    const end = new Date();
    const start = new Date(end);
    start.setUTCFullYear(start.getUTCFullYear() - GLOBAL_CATALOG_YEARS);
    const byId = new Map();
    const cursor = new Date(start);
    let completedYears = 0;
    while (cursor < end) {
      const chunkStart = new Date(cursor);
      const next = new Date(cursor);
      next.setUTCFullYear(next.getUTCFullYear() + 1);
      const chunkEnd = next < end ? new Date(next.getTime() - 1) : end;
      let offset = 1;
      let pageCount = 0;
      while (true) {
        const page = await fetchGlobalCatalogPage(chunkStart, chunkEnd, offset);
        pageCount += page.length;
        for (const feature of page) {
          if (feature && feature.id) byId.set(String(feature.id), feature);
        }
        if (page.length < GLOBAL_CATALOG_PAGE_SIZE) break;
        offset += page.length;
      }
      completedYears++;
      job.progress = {
        completedPartitions: completedYears,
        totalPartitions: GLOBAL_CATALOG_YEARS,
        partition: `${utcDateString(chunkStart)} to ${utcDateString(chunkEnd)}`,
        partitionEvents: pageCount,
        uniqueEvents: byId.size,
        percent: Math.min(99, Math.round(completedYears / GLOBAL_CATALOG_YEARS * 100))
      };
      cursor.setTime(next.getTime());
      // Small pause between partitions to avoid an unnecessarily aggressive request pattern.
      await new Promise(resolve => setTimeout(resolve, 180));
    }
    const features = Array.from(byId.values()).sort((a,b)=>(a.properties?.time||0)-(b.properties?.time||0));
    job.features = features;
    job.summary = summarizeGlobalCatalog(features, start, end);
    job.status = "completed";
    job.completedAt = new Date().toISOString();
    job.progress = { ...job.progress, percent: 100, uniqueEvents: features.length };
  } catch (error) {
    job.status = "error";
    job.error = error.message;
    job.completedAt = new Date().toISOString();
  }
}

app.post("/api/global/catalog/start", (_req, res) => {
  if (globalCatalogJob && globalCatalogJob.status === "running") {
    return res.json({ ok: true, jobId: globalCatalogJob.id, status: globalCatalogJob.status, alreadyRunning: true });
  }
  const id = `global-${Date.now()}`;
  globalCatalogJob = {
    id, status: "running", startedAt: new Date().toISOString(),
    source: "USGS FDSN Event Web Service", minimumMagnitude: GLOBAL_CATALOG_MIN_MAG,
    requestedYears: GLOBAL_CATALOG_YEARS, progress: { completedPartitions: 0, totalPartitions: GLOBAL_CATALOG_YEARS, percent: 0 },
    features: [], summary: null, error: null
  };
  setImmediate(() => runGlobalCatalogJob(id));
  res.status(202).json({ ok: true, jobId: id, status: "running" });
});

app.get("/api/global/catalog/status", (_req, res) => {
  if (!globalCatalogJob) return res.json({ status: "not_started", message: "Worldwide historical catalog has not been downloaded in this server session." });
  const { features, ...publicJob } = globalCatalogJob;
  res.json(publicJob);
});

app.get("/api/global/catalog/export.csv", (_req, res) => {
  if (!globalCatalogJob || globalCatalogJob.status !== "completed") return res.status(409).json({ error: "Complete the worldwide catalog download before exporting." });
  const rows = [["USGS Event ID","Date and Time UTC","Magnitude","Magnitude Type","Latitude","Longitude","Depth km","Place","Event Type","USGS URL"].map(csvEscape).join(",")];
  for (const f of globalCatalogJob.features) {
    const p = f.properties || {}; const c = f.geometry?.coordinates || [];
    rows.push([f.id || "", Number.isFinite(Number(p.time)) ? new Date(Number(p.time)).toISOString() : "", p.mag ?? "", p.magType || "", c[1] ?? "", c[0] ?? "", c[2] ?? "", p.place || "", p.type || "", p.url || ""].map(csvEscape).join(","));
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="cyxhunter-worldwide-earthquakes-30years-M5plus.csv"');
  res.setHeader("X-Returned-Events", String(globalCatalogJob.features.length));
  res.send("\uFEFF" + rows.join("\r\n"));
});



// ==========================================
// V2.0.0 MAGNITUDE SCALE & CATALOG QUALITY DIAGNOSTICS
// These diagnostics describe the retrieved M5+ catalog. They do not
// establish completeness below M5 or convert magnitudes to Mw.
// ==========================================
function buildMagnitudeQualityAnalysis(features) {
  const valid = (features || []).filter(f => {
    const p = f?.properties || {}; const c = f?.geometry?.coordinates || [];
    return Number.isFinite(Number(p.mag)) && Number.isFinite(Number(p.time)) &&
      Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1]));
  });
  const typeCounts = new Map();
  const annual = new Map();
  const momentTypes = new Set(["mw", "mww", "mwc", "mwb", "mwr", "mwp"]);
  let momentFamily = 0, otherScales = 0, missingType = 0;
  for (const f of valid) {
    const p = f.properties || {};
    const raw = String(p.magType || "").trim();
    const type = raw ? raw.toLowerCase() : "unknown";
    typeCounts.set(type, (typeCounts.get(type) || 0) + 1);
    if (!raw) missingType++;
    else if (momentTypes.has(type)) momentFamily++;
    else otherScales++;
    const year = new Date(Number(p.time)).getUTCFullYear();
    if (!annual.has(year)) annual.set(year, { year, total: 0, momentFamily: 0, otherScales: 0 });
    const row = annual.get(year); row.total++;
    if (momentTypes.has(type)) row.momentFamily++; else row.otherScales++;
  }
  const years = Array.from(annual.values()).sort((a,b)=>a.year-b.year);
  const firstYear = years.length ? years[0].year : null;
  const lastYear = years.length ? years[years.length-1].year : null;
  const countByThreshold = threshold => valid.filter(f => Number(f.properties.mag) >= threshold).length;
  return {
    generatedAt: new Date().toISOString(), source: "USGS FDSN Event Web Service",
    catalogThreshold: "M5.0+ reported magnitude; mixed magnitude scales",
    totalValidEvents: valid.length, uniqueEventIds: new Set(valid.map(f=>String(f.id || "")).filter(Boolean)).size,
    firstYear, lastYear, annualYearBuckets: years.length, annualCounts: years,
    magnitudeTypes: Array.from(typeCounts.entries()).map(([type,count])=>({type,count,sharePercent:Number((count/Math.max(valid.length,1)*100).toFixed(2))})).sort((a,b)=>b.count-a.count),
    momentMagnitudeFamily: { count: momentFamily, sharePercent: Number((momentFamily/Math.max(valid.length,1)*100).toFixed(2)), types: Array.from(momentTypes) },
    otherOrNonMomentScales: { count: otherScales, sharePercent: Number((otherScales/Math.max(valid.length,1)*100).toFixed(2)) },
    missingMagnitudeType: missingType,
    reportedMagnitudeThresholds: [5,5.5,6,6.5,7,7.5,8].map(magnitude=>({magnitude,count:countByThreshold(magnitude)})),
    diagnostics: { duplicateIds: valid.length - new Set(valid.map(f=>String(f.id || "")).filter(Boolean)).size, invalidRowsExcluded: (features || []).length-valid.length, yearsWithRecords: years.length },
    limitations: [
      "This catalog contains only events with reported magnitude M5.0 or greater; it cannot determine completeness below M5.0.",
      "Magnitude types are mixed. The Mw family is identified for separate inspection, not treated as a calibrated conversion of mb, Ms, ML, or other scales.",
      "The Mw-family subset is not a complete or unbiased substitute for a homogenized moment-magnitude catalog.",
      "Annual count changes can reflect seismicity, network coverage, catalog practices, and magnitude-type availability; they are not by themselves proof of catalog completeness.",
      "A defensible completeness magnitude (Mc) requires magnitude-frequency analysis using a sufficiently complete lower-magnitude catalog, region-specific assessment, and sensitivity checks."
    ],
    interpretation: "V2.0.0 Phase 1 diagnostic only. Do not fit or publish a Gutenberg–Richter b-value from this M5+ mixed-scale catalog as if it were a complete, homogenized catalog."
  };
}

app.get("/api/global/catalog/quality", (_req, res) => {
  if (!globalCatalogJob || globalCatalogJob.status !== "completed" || !Array.isArray(globalCatalogJob.features)) {
    return res.status(409).json({ ok: false, error: "Complete the worldwide M5+ catalog download in this server session before running magnitude diagnostics." });
  }
  try { res.json({ ok: true, analysis: buildMagnitudeQualityAnalysis(globalCatalogJob.features) }); }
  catch (error) { res.status(500).json({ ok: false, error: error.message || "Unable to analyze catalog quality." }); }
});


// ==========================================
// V2.3.0 CONDITIONAL MAGNITUDE-FREQUENCY ANALYSIS + BIN RECONCILIATION
// Uses only reported Mw-family events from the M5+ catalog.
// The M5 threshold is a selection threshold, NOT an estimated Mc.
// ==========================================
function isMomentMagnitudeType(value) {
  return ["mw", "mww", "mwc", "mwb", "mwr", "mwp"].includes(String(value || "").trim().toLowerCase());
}
function calculateBValue(magnitudes, minMagnitude = 5, binWidth = 0.1) {
  const values = magnitudes.filter(Number.isFinite).filter(v => v >= minMagnitude);
  if (values.length < 30) return { status: "insufficient_sample", sampleSize: values.length, minimumRequired: 30 };
  const mean = average(values);
  const denominator = mean - (minMagnitude - binWidth / 2);
  if (!(denominator > 0)) return { status: "not_estimable", sampleSize: values.length };
  const b = Math.LOG10E / denominator;
  // Nonparametric bootstrap interval for sampling uncertainty, conditional on the selected sample.
  let seed = (values.length * 2654435761) >>> 0;
  const random = () => { seed = (1664525 * seed + 1013904223) >>> 0; return seed / 4294967296; };
  const boot = [];
  for (let k = 0; k < 400; k++) {
    let sum = 0;
    for (let j = 0; j < values.length; j++) sum += values[Math.floor(random() * values.length)];
    const d = sum / values.length - (minMagnitude - binWidth / 2);
    if (d > 0) boot.push(Math.LOG10E / d);
  }
  boot.sort((a,b)=>a-b);
  const quantile = q => boot[Math.min(boot.length - 1, Math.max(0, Math.floor(q * (boot.length - 1))))];
  return {
    status: "conditional_estimate",
    sampleSize: values.length,
    minimumMagnitudeUsed: minMagnitude,
    binWidthAssumed: binWidth,
    bValue: Number(b.toFixed(3)),
    bootstrap95: boot.length ? [Number(quantile(0.025).toFixed(3)), Number(quantile(0.975).toFixed(3))] : null,
    meanMagnitude: Number(mean.toFixed(3)),
    method: "Aki-Utsu maximum-likelihood estimate with 0.1 magnitude-bin correction; percentile bootstrap interval (400 resamples)."
  };
}
function buildMagnitudeFrequencyAnalysis(features) {
  const valid = (features || []).filter(f => f?.id && Number.isFinite(Number(f.properties?.mag)) &&
    Number.isFinite(Number(f.properties?.time)) && Array.isArray(f.geometry?.coordinates) &&
    Number.isFinite(Number(f.geometry.coordinates[0])) && Number.isFinite(Number(f.geometry.coordinates[1])));
  const mw = valid.filter(f => isMomentMagnitudeType(f.properties?.magType));
  const thresholds = [5,5.5,6,6.5,7,7.5,8];
  const cumulative = thresholds.map(m => ({
    threshold: m,
    allReportedScales: valid.filter(f=>Number(f.properties.mag)>=m).length,
    mwFamily: mw.filter(f=>Number(f.properties.mag)>=m).length
  }));
  const regions = [...PROVISIONAL_SEISMIC_REGIONS.map(r=>r.name), "Other / unassigned"].map(name => {
    const rows = mw.filter(f=>classifyProvisionalRegion(f)===name);
    const mags = rows.map(f=>Number(f.properties.mag));
    const fit = calculateBValue(mags,5,0.1);
    return {name, classification:name==="Other / unassigned"?"unassigned":"provisional_screening_region",
      eventCount:rows.length, ...fit};
  }).sort((a,b)=>b.eventCount-a.eventCount);
  const allFit = calculateBValue(mw.map(f=>Number(f.properties.mag)),5,0.1);
  // Use half-open bins through M7.5–7.9, then an open-ended M8.0+ bin.
  // This ensures high-magnitude events (including M8.5+) are not silently omitted.
  const binDefinitions = [
    { min: 5.0, max: 5.5, range: "5.0–5.4" },
    { min: 5.5, max: 6.0, range: "5.5–5.9" },
    { min: 6.0, max: 6.5, range: "6.0–6.4" },
    { min: 6.5, max: 7.0, range: "6.5–6.9" },
    { min: 7.0, max: 7.5, range: "7.0–7.4" },
    { min: 7.5, max: 8.0, range: "7.5–7.9" },
    { min: 8.0, max: Infinity, range: "8.0+" }
  ];
  const countInBin = (rows, bin) => rows.filter(f => {
    const mag = Number(f.properties.mag);
    return mag >= bin.min && mag < bin.max;
  }).length;
  const bins = binDefinitions.map(bin => ({
    range: bin.range,
    allReportedScales: countInBin(valid, bin),
    mwFamily: countInBin(mw, bin)
  }));
  const allBinTotal = bins.reduce((sum, bin) => sum + bin.allReportedScales, 0);
  const mwBinTotal = bins.reduce((sum, bin) => sum + bin.mwFamily, 0);
  const binReconciliation = {
    status: allBinTotal === valid.length && mwBinTotal === mw.length ? "passed" : "failed",
    allReportedScales: { catalogTotal: valid.length, magnitudeBinTotal: allBinTotal, difference: valid.length - allBinTotal },
    mwFamily: { catalogTotal: mw.length, magnitudeBinTotal: mwBinTotal, difference: mw.length - mwBinTotal },
    note: "The final 8.0+ bin includes all events with reported magnitude >= 8.0, including M8.5+ events."
  };
  return {
    generatedAt:new Date().toISOString(), source:"USGS FDSN Event Web Service",
    catalogThreshold:"M5.0+ reported magnitude", totalValidRecords:valid.length,
    mwFamilyRecords:mw.length, mwFamilySharePercent:Number((mw.length/Math.max(valid.length,1)*100).toFixed(2)),
    overall:allFit, cumulative, bins, binReconciliation, regions,
    completeness:{status:"not_estimated", selectedMinimum:5, note:"The catalog was downloaded with a reported M5.0+ threshold. This truncation cannot establish the true magnitude of completeness (Mc)."},
    interpretation:"The b-value is conditional on reported Mw-family events in this M5+ catalog. It is an exploratory magnitude-frequency slope, not a validated regional hazard forecast.",
    limitations:[
      "Only USGS records whose reported magnitude type is in the Mw family (Mw, Mww, Mwc, Mwb, Mwr, Mwp) are fitted. Other scales are not converted.",
      "The dataset starts at reported M5.0; Mc cannot be estimated from a catalog truncated at M5.0.",
      "The M5.0 fitting threshold is a data-selection threshold, not a claim that each region is complete above M5.0.",
      "Regional groups are provisional rectangular screening regions, not official tectonic source zones.",
      "The current event-level bootstrap resamples earthquakes as if they were independent. Earthquake sequences are dependent, so this interval may understate uncertainty; a sequence-aware or space-time block bootstrap is a future improvement.",
      "The bootstrap interval also excludes catalog completeness, magnitude uncertainty, and model uncertainty.",
      "The simple Gutenberg–Richter relationship may not fit every region or magnitude range. Results require sensitivity analysis and independent validation.",
      "No output predicts the date, time, epicenter, or magnitude of the next earthquake."
    ]
  };
}
app.get("/api/global/catalog/magnitude-frequency", (_req,res)=>{
  if(!globalCatalogJob || globalCatalogJob.status!=="completed" || !Array.isArray(globalCatalogJob.features))
    return res.status(409).json({ok:false,error:"Complete the worldwide M5+ catalog download in this Render session first."});
  try { res.json({ok:true,analysis:buildMagnitudeFrequencyAnalysis(globalCatalogJob.features)}); }
  catch(error) { res.status(500).json({ok:false,error:error.message||"Magnitude-frequency analysis failed."}); }
});


// ==========================================
// V2.3.0 SPACE-TIME BLOCK BOOTSTRAP + SENSITIVITY ANALYSIS
// Exploratory uncertainty analysis; not a forecast.
// Blocks preserve local event groups within coarse spatial/temporal tiles.
// ==========================================
function percentile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))];
}
function calculateSpaceTimeBlockBootstrap(features, options = {}) {
  const minMagnitude = Number(options.minMagnitude || 5);
  const blockDays = Number(options.blockDays || 30);
  const spatialCellDegrees = Number(options.spatialCellDegrees || 5);
  const replicates = 400;
  const rows = (features || []).filter(f => isMomentMagnitudeType(f.properties?.magType) &&
    Number.isFinite(Number(f.properties?.mag)) && Number(f.properties.mag) >= minMagnitude &&
    Number.isFinite(Number(f.properties?.time)) && Array.isArray(f.geometry?.coordinates) &&
    Number.isFinite(Number(f.geometry.coordinates[0])) && Number.isFinite(Number(f.geometry.coordinates[1])));
  if (rows.length < 30) return { status:"insufficient_sample", sampleSize:rows.length, minimumRequired:30 };
  const start = Math.min(...rows.map(f=>Number(f.properties.time)));
  const blocks = new Map();
  for (const f of rows) {
    const lon = Number(f.geometry.coordinates[0]), lat = Number(f.geometry.coordinates[1]);
    const t = Math.floor((Number(f.properties.time)-start)/(blockDays*86400000));
    const x = Math.floor((lon+180)/spatialCellDegrees);
    const y = Math.floor((lat+90)/spatialCellDegrees);
    const key = `${t}|${x}|${y}`;
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key).push(Number(f.properties.mag));
  }
  const blockArrays = [...blocks.values()];
  const blockCount = blockArrays.length;
  let seed = (rows.length * 2246822519 + blockCount * 3266489917) >>> 0;
  const random = () => { seed = (1664525 * seed + 1013904223) >>> 0; return seed / 4294967296; };
  const estimates = [];
  for (let r=0; r<replicates; r++) {
    const sample=[];
    for (let j=0; j<blockCount; j++) {
      const block=blockArrays[Math.floor(random()*blockCount)];
      sample.push(...block);
    }
    if (sample.length < 30) continue;
    const mean=average(sample);
    const denom=mean-(minMagnitude-0.05);
    if (denom>0) estimates.push(Math.LOG10E/denom);
  }
  estimates.sort((a,b)=>a-b);
  const observed=calculateBValue(rows.map(f=>Number(f.properties.mag)),minMagnitude,0.1);
  return {
    status: estimates.length >= 100 ? "conditional_block_bootstrap" : "insufficient_bootstrap_replicates",
    sampleSize: rows.length, blockCount, blockDays, spatialCellDegrees,
    replicateCount: estimates.length,
    bValue: observed.bValue,
    bootstrap95: estimates.length ? [Number(percentile(estimates,0.025).toFixed(3)),Number(percentile(estimates,0.975).toFixed(3))] : null,
    method: "Space-time tile bootstrap: resamples 30-day by 5-degree latitude/longitude tiles with replacement; all events within each selected tile are retained together.",
    caveat: "Tiles are a coarse dependence-preserving approximation, not physically identified earthquake sequences. Results depend on block dimensions and are not a validated hazard forecast."
  };
}
function buildSequenceAwareAnalysis(features) {
  const thresholds=[5,5.5,6];
  const sensitivity=thresholds.map(minMagnitude=>{
    const subset=(features||[]).filter(f=>isMomentMagnitudeType(f.properties?.magType) &&
      Number.isFinite(Number(f.properties?.mag)) && Number(f.properties.mag)>=minMagnitude);
    const iid=calculateBValue(subset.map(f=>Number(f.properties.mag)),minMagnitude,0.1);
    const block=calculateSpaceTimeBlockBootstrap(subset,{minMagnitude,blockDays:30,spatialCellDegrees:5});
    return {minimumMagnitude:minMagnitude,sampleSize:subset.length,eventLevel:{bValue:iid.bValue,bootstrap95:iid.bootstrap95},spaceTimeBlock:block};
  });
  return {
    generatedAt:new Date().toISOString(),
    source:"USGS FDSN Event Web Service",
    status:"exploratory_sensitivity_analysis",
    primary:calculateSpaceTimeBlockBootstrap(features,{minMagnitude:5,blockDays:30,spatialCellDegrees:5}),
    sensitivity,
    interpretation:"The space-time block interval resamples coarse geographic-temporal tiles rather than individual earthquakes. It is a dependence-aware sensitivity check, not a definitive sequence model.",
    limitations:[
      "A 30-day by 5-degree tile is a coarse statistical block, not a verified aftershock sequence or tectonic source zone.",
      "Results depend on block duration and spatial cell size; the sensitivity table only samples selected magnitude thresholds.",
      "The catalog is truncated at reported M5.0, so magnitude completeness is not established.",
      "The intervals do not account for all catalog, magnitude-scale, model, or source-zone uncertainties.",
      "No output predicts the date, time, epicenter, or magnitude of the next earthquake."
    ]
  };
}
app.get("/api/global/catalog/sequence-aware", (_req,res)=>{
  if(!globalCatalogJob || globalCatalogJob.status!=="completed" || !Array.isArray(globalCatalogJob.features))
    return res.status(409).json({ok:false,error:"Complete the worldwide M5+ catalog download in this Render session first."});
  try { res.json({ok:true,analysis:buildSequenceAwareAnalysis(globalCatalogJob.features)}); }
  catch(error) { res.status(500).json({ok:false,error:error.message||"Sequence-aware analysis failed."}); }
});

// ==========================================
// V1.9.1 PROVISIONAL REGIONAL RATE SCREENING
// Rectangular geographic screening regions only; not official seismic source zones.
// ==========================================
const PROVISIONAL_SEISMIC_REGIONS = [
  { id: "philippines_adjacent", name: "Philippines & nearby", test: (lat, lon) => lat >= 0 && lat <= 25 && lon >= 115 && lon <= 135 },
  { id: "japan_kuril", name: "Japan-Kuril", test: (lat, lon) => lat >= 25 && lat <= 55 && lon >= 135 && lon <= 165 },
  { id: "indonesia_sunda", name: "Indonesia-Sunda", test: (lat, lon) => lat >= -15 && lat <= 10 && lon >= 90 && lon <= 135 },
  { id: "tonga_kermadec", name: "Tonga-Kermadec", test: (lat, lon) => lat >= -40 && lat <= -10 && (lon >= 165 || lon <= -150) },
  { id: "alaska_aleutian", name: "Alaska-Aleutian", test: (lat, lon) => lat >= 45 && lat <= 66 && lon >= -180 && lon <= -130 },
  { id: "central_america", name: "Central America-Caribbean", test: (lat, lon) => lat >= 5 && lat <= 30 && lon >= -110 && lon <= -55 },
  { id: "andes", name: "South America-Andes", test: (lat, lon) => lat >= -60 && lat <= 15 && lon >= -82 && lon <= -60 },
  { id: "mediterranean", name: "Mediterranean-Alpine", test: (lat, lon) => lat >= 30 && lat <= 48 && lon >= -10 && lon <= 45 },
  { id: "himalaya", name: "Himalaya-Tibet", test: (lat, lon) => lat >= 25 && lat <= 40 && lon >= 65 && lon <= 105 },
  { id: "mid_atlantic", name: "Mid-Atlantic Ridge", test: (lat, lon) => lat >= -60 && lat <= 70 && lon >= -45 && lon <= -5 }
];

function classifyProvisionalRegion(feature) {
  const c = feature?.geometry?.coordinates || [];
  const lon = Number(c[0]), lat = Number(c[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return "Other / unassigned";
  const found = PROVISIONAL_SEISMIC_REGIONS.find(r => r.test(lat, lon));
  return found ? found.name : "Other / unassigned";
}

function poissonProbability(count, years, windowDays) {
  const exposureYears = Math.max(Number(years) || 0, 0.0001);
  const rate = count / exposureYears;
  const t = windowDays / 365.2425;
  const expectedEvents = rate * t;
  const p = 1 - Math.exp(-expectedEvents);
  // Normal approximation to the historical Poisson rate interval; not forecast uncertainty.
  const seRate = Math.sqrt(Math.max(count, 0)) / exposureYears;
  const lowRate = Math.max(0, rate - 1.96 * seRate);
  const highRate = rate + 1.96 * seRate;
  return {
    probability: Number((p * 100).toFixed(4)),
    lower95: Number(((1 - Math.exp(-lowRate * t)) * 100).toFixed(4)),
    upper95: Number(((1 - Math.exp(-highRate * t)) * 100).toFixed(4)),
    annualRate: Number(rate.toFixed(3)),
    expectedEvents: Number(expectedEvents.toFixed(3)),
    expectedEventsLower95: Number((lowRate * t).toFixed(3)),
    expectedEventsUpper95: Number((highRate * t).toFixed(3))
  };
}

function formatProbabilityWindow(days) {
  if (days === 7) return '7 days';
  if (days === 30) return '30 days';
  if (days === 365) return '1 year';
  if (days === 3652.425) return '10 years';
  return `${days} days`;
}

function buildGlobalRegionalAnalysis(features) {
  const valid = features.filter(f => f?.properties && Number.isFinite(Number(f.properties.mag)) && Number.isFinite(Number(f.properties.time)) && Array.isArray(f.geometry?.coordinates));
  const times = valid.map(f => Number(f.properties.time));
  const start = Math.min(...times), end = Math.max(...times);
  const years = Math.max((end - start) / 31557600000, 0.01);
  const windows = [7, 30, 365, 3652.425];
  const thresholds = [5, 6, 7];
  const buckets = new Map();
  for (const f of valid) {
    const region = classifyProvisionalRegion(f);
    if (!buckets.has(region)) buckets.set(region, []);
    buckets.get(region).push(f);
  }
  const regionNames = [...PROVISIONAL_SEISMIC_REGIONS.map(r => r.name), "Other / unassigned"];
  const regions = regionNames.map(name => {
    const rows = buckets.get(name) || [];
    const isUnassigned = name === "Other / unassigned";
    const byMagnitude = {};
    for (const threshold of thresholds) {
      const count = rows.filter(f => Number(f.properties.mag) >= threshold).length;
      byMagnitude[`m${threshold}`] = {
        count,
        annualRate: Number((count / years).toFixed(3)),
        probabilities: Object.fromEntries(windows.map(days => [String(days), poissonProbability(count, years, days)]))
      };
    }
    return {
      name,
      classification: isUnassigned ? "unassigned" : "provisional_screening_region",
      isUnassigned,
      eventsM5Plus: rows.length,
      m5: byMagnitude.m5, m6: byMagnitude.m6, m7: byMagnitude.m7
    };
  }).sort((a,b) => {
    if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
    return b.eventsM5Plus - a.eventsM5Plus;
  });
  const total = {};
  for (const threshold of thresholds) {
    const count = valid.filter(f => Number(f.properties.mag) >= threshold).length;
    total[`m${threshold}`] = { count, annualRate: Number((count / years).toFixed(3)), probabilities: Object.fromEntries(windows.map(days => [String(days), poissonProbability(count, years, days)])) };
  }
  const annualCounts = {};
  for (const f of valid) {
    const year = new Date(Number(f.properties.time)).getUTCFullYear();
    annualCounts[year] = (annualCounts[year] || 0) + 1;
  }
  return {
    generatedAt: new Date().toISOString(), source: "USGS FDSN Event Web Service", periodStart: new Date(start).toISOString(), periodEnd: new Date(end).toISOString(),
    exposureYears: Number(years.toFixed(2)), totalEventsM5Plus: valid.length, total, regions,
    annualCounts: Object.entries(annualCounts).map(([year,count])=>({year:Number(year),count})).sort((a,b)=>a.year-b.year),
    windowsDays: windows,
    windowLabels: Object.fromEntries(windows.map(days => [String(days), formatProbabilityWindow(days)])),
    thresholds,
    namedRegionCount: regions.filter(r => !r.isUnassigned).length,
    unassignedEventsM5Plus: regions.find(r => r.isUnassigned)?.eventsM5Plus || 0,
    regionMethod: "Named rows are provisional hand-defined rectangular geographic screening regions with priority-order assignment; Other / unassigned is a separate residual category and is not a source region. None are official tectonic source-zone polygons.",
    limitations: [
      "Probabilities use a stationary Poisson baseline and assume independent events; earthquake clustering and aftershock sequences violate this assumption.",
      "The 95% intervals are approximate normal intervals for the historical rate, not full forecast uncertainty intervals.",
      "USGS catalog completeness varies by region, magnitude, time, network, and magnitude type.",
      "Magnitude types are mixed and have not been homogenized to moment magnitude.",
      "Named rectangular screening regions are provisional geographic groupings, not official tectonic source zones or hazard maps.",
      "Other / unassigned is a residual category, not a defined source region, and must not be compared as a tectonic source zone.",
      "Philippines & nearby is a broad screening region and differs from the application's narrower Philippines bounding-box count.",
      "Expected event counts are long-run averages under the stationary-rate assumption, not guaranteed counts.",
      "These are retrospective frequency illustrations, not earthquake warnings or exact predictions."
    ]
  };
}

app.get("/api/global/analysis", (_req, res) => {
  if (!globalCatalogJob || globalCatalogJob.status !== "completed" || !Array.isArray(globalCatalogJob.features)) {
    return res.status(409).json({ ok: false, error: "Complete the V1.8.0 worldwide catalog download in this server session before running regional analysis." });
  }
  try {
    res.json({ ok: true, analysis: buildGlobalRegionalAnalysis(globalCatalogJob.features) });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message || "Unable to build regional analysis." });
  }
});

// ==========================================
// V2.1.0 CATALOG SNAPSHOT RECONCILIATION
// Compares a user-supplied prior CSV snapshot with the current in-memory USGS catalog.
// The uploaded snapshot is read for this request only and never replaces current data.
// ==========================================
function parseCsvRecords(text) {
  const rows = []; let row = []; let field = ""; let quoted = false;
  const input = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ""; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) throw new Error("The uploaded CSV is empty.");
  const headers = rows.shift().map(h => h.trim());
  const required = ["USGS Event ID", "Date and Time UTC", "Magnitude", "Magnitude Type", "Latitude", "Longitude", "Depth km", "Place", "Event Type"];
  const index = Object.fromEntries(required.map(h => [h, headers.indexOf(h)]));
  const missing = required.filter(h => index[h] < 0);
  if (missing.length) throw new Error(`CSV is missing required columns: ${missing.join(", ")}`);
  const records = new Map();
  for (const values of rows) {
    const id = String(values[index["USGS Event ID"]] || "").trim();
    if (!id) continue;
    const get = h => String(values[index[h]] ?? "").trim();
    const record = {
      time: get("Date and Time UTC"), magnitude: get("Magnitude"), magnitudeType: get("Magnitude Type").toLowerCase(),
      latitude: get("Latitude"), longitude: get("Longitude"), depth: get("Depth km"), place: get("Place"), eventType: get("Event Type")
    };
    records.set(id, record);
  }
  return records;
}
function normalizedComparable(value) {
  const n = Number(value);
  return value !== "" && Number.isFinite(n) ? String(Number(n.toFixed(5))) : String(value || "").trim();
}
app.post("/api/global/catalog/reconcile", express.text({ type: ["text/csv", "application/csv"], limit: "20mb" }), (req, res) => {
  if (!globalCatalogJob || globalCatalogJob.status !== "completed" || !Array.isArray(globalCatalogJob.features)) {
    return res.status(409).json({ ok: false, error: "Download the current worldwide catalog in this Render session before reconciliation." });
  }
  try {
    const prior = parseCsvRecords(req.body);
    const current = new Map();
    for (const f of globalCatalogJob.features) {
      if (!f?.id) continue;
      const p = f.properties || {}; const c = f.geometry?.coordinates || [];
      current.set(String(f.id), {
        time: Number.isFinite(Number(p.time)) ? new Date(Number(p.time)).toISOString() : "",
        magnitude: p.mag ?? "", magnitudeType: String(p.magType || "").toLowerCase(),
        latitude: c[1] ?? "", longitude: c[0] ?? "", depth: c[2] ?? "", place: p.place || "", eventType: p.type || ""
      });
    }
    const added = [], removed = [], modified = [];
    const fields = ["time", "magnitude", "magnitudeType", "latitude", "longitude", "depth", "place", "eventType"];
    for (const [id, now] of current) {
      if (!prior.has(id)) { added.push(id); continue; }
      const before = prior.get(id); const changes = {};
      for (const field of fields) {
        const a = field === "time" || field === "place" || field === "eventType" || field === "magnitudeType" ? String(before[field] || "").trim() : normalizedComparable(before[field]);
        const b = field === "time" || field === "place" || field === "eventType" || field === "magnitudeType" ? String(now[field] || "").trim() : normalizedComparable(now[field]);
        if (a !== b) changes[field] = { previous: before[field], current: now[field] };
      }
      if (Object.keys(changes).length) modified.push({ id, changes });
    }
    for (const id of prior.keys()) if (!current.has(id)) removed.push(id);
    const countByField = {};
    for (const item of modified) for (const field of Object.keys(item.changes)) countByField[field] = (countByField[field] || 0) + 1;
    res.json({ ok: true, generatedAt: new Date().toISOString(), previousRecords: prior.size, currentRecords: current.size,
      addedCount: added.length, removedCount: removed.length, modifiedCount: modified.length,
      unchangedCount: Math.max(0, current.size - added.length - modified.length), changedFieldCounts: countByField,
      addedSample: added.slice(0, 100), removedSample: removed.slice(0, 100), modifiedSample: modified.slice(0, 100),
      note: "Comparison is between the uploaded prior CSV snapshot and the current USGS catalog loaded in this server session. Differences may reflect catalog revisions, query-window changes, or retrieval timing; they do not by themselves identify why a record changed." });
  } catch (error) { res.status(400).json({ ok: false, error: error.message || "Unable to reconcile the uploaded CSV." }); }
});


// ==========================================
// V2.4.3 TECTONIC CONNECTIVITY DIAGNOSTICS + REGIONAL RECURRENCE
// Diagnostics distinguish DNS, HTTPS/TLS transport, HTTP, ArcGIS and timeout failures.
const TECTONIC_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
let tectonicFeatureCache = null;
function classifyNetworkError(error) {
  const cause = error?.cause || error;
  const code = cause?.code || error?.code || null;
  const message = String(cause?.message || error?.message || "Unknown network error");
  if (error?.name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT" || /timed? ?out/i.test(message)) return { category:"timeout", code, message };
  if (["ENOTFOUND","EAI_AGAIN","ENODATA"].includes(code)) return { category:"dns_failure", code, message };
  if (["CERT_HAS_EXPIRED","DEPTH_ZERO_SELF_SIGNED_CERT","UNABLE_TO_VERIFY_LEAF_SIGNATURE","ERR_TLS_CERT_ALTNAME_INVALID","ERR_SSL_WRONG_VERSION_NUMBER"].includes(code) || /certificate|tls|ssl/i.test(message)) return { category:"tls_or_certificate_failure", code, message };
  if (["ECONNREFUSED","ECONNRESET","EHOSTUNREACH","ENETUNREACH","EPIPE"].includes(code)) return { category:"connection_failure", code, message };
  return { category:"network_or_fetch_failure", code, message };
}
async function timedFetchJson(url, timeoutMs=12000) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers:{Accept:"application/json"}, signal:controller.signal });
    const elapsedMs = Date.now()-started;
    if (!response.ok) return { ok:false, category:"http_error", httpStatus:response.status, elapsedMs, error:`HTTP ${response.status} ${response.statusText}` };
    let data;
    try { data = await response.json(); }
    catch (error) { return {ok:false,category:"invalid_json",httpStatus:response.status,elapsedMs,error:error.message}; }
    if (data?.error) return {ok:false,category:"arcgis_error",httpStatus:response.status,elapsedMs,error:data.error.message || JSON.stringify(data.error),arcgisError:data.error};
    return {ok:true,httpStatus:response.status,elapsedMs,data};
  } catch (error) {
    return {ok:false,...classifyNetworkError(error),elapsedMs:Date.now()-started};
  } finally { clearTimeout(timer); }
}
async function diagnoseArcgisCandidate(candidate, label) {
  const host = new URL(candidate.url).hostname;
  const dnsStarted = Date.now();
  let dnsResult;
  try {
    const addresses = await dns.lookup(host,{all:true,verbatim:true});
    dnsResult = {status:"resolved",addresses:addresses.map(x=>({address:x.address,family:x.family})),elapsedMs:Date.now()-dnsStarted};
  } catch(error) {
    const detail=classifyNetworkError(error);
    dnsResult={status:"failed",...detail,elapsedMs:Date.now()-dnsStarted};
    return {url:candidate.url,sourceUrl:candidate.sourceUrl,status:"unavailable",failureStage:"dns",dns:dnsResult,metadata:{status:"not_tested"},featureCountCheck:{status:"not_tested"},error:detail.message};
  }
  const metadataUrl=`${candidate.url}?f=pjson`;
  const metadataCheck=await timedFetchJson(metadataUrl,12000);
  if (!metadataCheck.ok) return {url:candidate.url,sourceUrl:candidate.sourceUrl,status:"unavailable",failureStage:"metadata_https_or_arcgis",dns:dnsResult,metadata:{status:"failed",...metadataCheck},featureCountCheck:{status:"not_tested"},error:metadataCheck.error||metadataCheck.message};
  const countUrl=`${candidate.url}/query?where=1%3D1&returnCountOnly=true&f=pjson`;
  const countCheck=await timedFetchJson(countUrl,12000);
  if (!countCheck.ok) return {url:candidate.url,sourceUrl:candidate.sourceUrl,status:"partial",failureStage:"feature_count",dns:dnsResult,metadata:{status:"available",httpStatus:metadataCheck.httpStatus,elapsedMs:metadataCheck.elapsedMs,layerName:metadataCheck.data.name||metadataCheck.data.mapName||label,geometryType:metadataCheck.data.geometryType||null,spatialReference:metadataCheck.data.extent?.spatialReference?.latestWkid||metadataCheck.data.extent?.spatialReference?.wkid||null},featureCountCheck:{status:"failed",...countCheck},error:countCheck.error||countCheck.message};
  if (!Number.isFinite(Number(countCheck.data.count))) return {url:candidate.url,sourceUrl:candidate.sourceUrl,status:"partial",failureStage:"invalid_feature_count",dns:dnsResult,metadata:{status:"available",httpStatus:metadataCheck.httpStatus,elapsedMs:metadataCheck.elapsedMs,layerName:metadataCheck.data.name||label},featureCountCheck:{status:"failed",category:"invalid_response",httpStatus:countCheck.httpStatus,elapsedMs:countCheck.elapsedMs,error:"ArcGIS response did not contain a numeric count"}};
  return {url:candidate.url,sourceUrl:candidate.sourceUrl,status:"available",dns:dnsResult,metadata:{status:"available",httpStatus:metadataCheck.httpStatus,elapsedMs:metadataCheck.elapsedMs,layerName:metadataCheck.data.name||metadataCheck.data.mapName||label,geometryType:metadataCheck.data.geometryType||null,spatialReference:metadataCheck.data.extent?.spatialReference?.latestWkid||metadataCheck.data.extent?.spatialReference?.wkid||null},featureCountCheck:{status:"available",httpStatus:countCheck.httpStatus,elapsedMs:countCheck.elapsedMs,featureCount:Number(countCheck.data.count)}};
}
async function loadTectonicFeatures(force=false) {
  if (!force && tectonicFeatureCache && Date.now()-tectonicFeatureCache.loadedAt < TECTONIC_CACHE_TTL_MS) return tectonicFeatureCache.data;
  const sources=[
    {key:"philippineActiveFaults",name:"PHIVOLCS Active Faults (2025 layer)",scope:"Philippines",candidates:[
      {url:"https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCS/ActiveFaultGeneric/MapServer/0",sourceUrl:"https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCS/ActiveFaultGeneric/MapServer"},
      {url:"https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCSPublic/ActiveFault/MapServer/0",sourceUrl:"https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCSPublic/ActiveFault/MapServer"}]},
    {key:"philippineTrenches",name:"PHIVOLCS Philippine Trenches",scope:"Philippines",candidates:[
      {url:"https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCS/Trench/MapServer/0",sourceUrl:"https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCS/Trench/MapServer"}]},
    {key:"globalPlateBoundaries",name:"USGS Tectonic Plate Boundaries",scope:"Worldwide",candidates:[
      {url:"https://earthquake.usgs.gov/arcgis/rest/services/eq/map_plateboundaries/MapServer/1",sourceUrl:"https://earthquake.usgs.gov/arcgis/rest/services/eq/map_plateboundaries/MapServer"}]}
  ];
  const results=await Promise.all(sources.map(async source=>{
    const candidateResults=[];
    for (const candidate of source.candidates) {
      const result=await diagnoseArcgisCandidate(candidate,source.name);
      candidateResults.push(result);
      if (result.status==="available") break;
    }
    const selected=candidateResults.find(x=>x.status==="available")||candidateResults[candidateResults.length-1];
    return {key:source.key,name:source.name,scope:source.scope,status:selected.status==="available"?"available":"unavailable",url:selected.url,sourceUrl:selected.sourceUrl,
      featureCount:selected.featureCountCheck?.featureCount??null,dns:selected.dns,metadata:selected.metadata,featureCountCheck:selected.featureCountCheck,
      failureStage:selected.failureStage||null,error:selected.error||null,candidatesTested:candidateResults.length,candidateResults};
  }));
  const data={generatedAt:new Date().toISOString(),sources:results,summary:{available:results.filter(x=>x.status==="available").length,unavailable:results.filter(x=>x.status!=="available").length},
    diagnosticMethod:"DNS lookup, HTTPS JSON metadata request, and separate ArcGIS feature-count request. Each HTTP stage has a 12-second timeout. TLS and low-level network codes are reported when exposed by Node fetch.",
    retrievalNote:"This endpoint checks metadata and feature counts only. It does not download feature geometries or add tectonic features to the map.",
    caveat:"Faults, trenches and plate-boundary traces are tectonic context features. They are not interchangeable with complete, validated earthquake source-zone polygons."};
  tectonicFeatureCache={loadedAt:Date.now(),data}; return data;
}
app.get("/api/tectonic/features",async(req,res)=>{
  try { const data=await loadTectonicFeatures(req.query.refresh==="1"); res.json({ok:true,...data}); }
  catch(error) { res.status(502).json({ok:false,error:error.message||"Tectonic feature diagnostics failed."}); }
});
app.get("/api/tectonic/features/diagnostic.csv",async(req,res)=>{
  try {
    const data=await loadTectonicFeatures(req.query.refresh==="1");
    const rows=[["key","name","scope","status","url","featureCount","failureStage","error","dnsStatus","metadataStatus","featureCountStatus"],...data.sources.map(s=>[s.key,s.name,s.scope,s.status,s.url,s.featureCount??"",s.failureStage??"",s.error??"",s.dns?.status??"",s.metadata?.status??"",s.featureCountCheck?.status??""])];
    const csv=rows.map(row=>row.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(",")).join("\n");
    res.setHeader("Content-Type","text/csv; charset=utf-8");res.setHeader("Content-Disposition","attachment; filename=tectonic-source-diagnostic-v2.4.3.csv");res.send(csv);
  } catch(error) {res.status(502).json({ok:false,error:error.message||"Unable to export diagnostics."});}
});



// ==========================================
// V2.4.4 GENERAL OUTBOUND HTTPS CONNECTIVITY DIAGNOSTICS
// These probes do not alter tectonic data or recurrence calculations.
function httpsProbe(url, family=null, timeoutMs=10000) {
  return new Promise(resolve => {
    const started=Date.now();
    let settled=false;
    const finish=result=>{if(settled)return;settled=true;resolve({...result,elapsedMs:Date.now()-started});};
    let parsed;
    try { parsed=new URL(url); } catch(error) { return finish({status:"failed",category:"invalid_url",error:error.message}); }
    const options={protocol:parsed.protocol,hostname:parsed.hostname,port:parsed.port||443,path:parsed.pathname+parsed.search,method:"GET",headers:{Accept:"application/json,text/html,*/*","User-Agent":"Cyxhunter-Earthquake-Pulse/2.4.5"},...(family?{family}:{}),timeout:timeoutMs};
    const req=https.request(options,res=>{
      res.resume();
      finish({status:"responded",httpStatus:res.statusCode,category:res.statusCode>=200&&res.statusCode<400?"http_success":"http_error",tlsAuthorized:!!res.socket.authorized,tlsProtocol:res.socket.getProtocol?.()||null});
    });
    req.on("timeout",()=>req.destroy(Object.assign(new Error(`HTTPS request timed out after ${timeoutMs}ms`),{code:"ETIMEDOUT"})));
    req.on("error",error=>{
      const code=error.code||null;
      let category="network_or_tls_failure";
      if(code==="ETIMEDOUT"||code==="UND_ERR_CONNECT_TIMEOUT")category="timeout";
      else if(code&&/CERT|SSL|TLS/.test(code)||/certificate|tls|ssl/i.test(error.message))category="tls_or_certificate_failure";
      else if(["ECONNREFUSED","ECONNRESET","EHOSTUNREACH","ENETUNREACH","EPIPE"].includes(code))category="connection_failure";
      finish({status:"failed",category,code,error:error.message});
    });
    req.end();
  });
}
async function runNetworkConnectivityDiagnostics() {
  const probes=[
    {key:"usgs_homepage",name:"USGS HTTPS homepage",url:"https://earthquake.usgs.gov/"},
    {key:"usgs_fdsn_api",name:"USGS FDSN event API",url:"https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&limit=1"},
    {key:"phivolcs_homepage",name:"PHIVOLCS HTTPS homepage",url:"https://www.phivolcs.dost.gov.ph/"},
    {key:"phivolcs_gis",name:"PHIVOLCS GIS HTTPS host",url:"https://gisweb.phivolcs.dost.gov.ph/"}
  ];
  const results=[];
  for(const probe of probes){
    let addresses=[];
    try{addresses=await dns.lookup(new URL(probe.url).hostname,{all:true,verbatim:true});}
    catch(error){results.push({...probe,dns:{status:"failed",code:error.code||null,error:error.message},https:{status:"not_tested"}});continue;}
    const families=[...new Set(addresses.map(x=>x.family))].sort();
    const familyResults=[];
    for(const family of families){familyResults.push({family,...await httpsProbe(probe.url,family,10000)});}
    results.push({...probe,dns:{status:"resolved",addresses:addresses.map(x=>({address:x.address,family:x.family}))},https:{status:familyResults.some(x=>x.status==="responded")?"responded":"failed",familyResults}});
  }
  return {generatedAt:new Date().toISOString(),method:"DNS lookup followed by direct Node HTTPS requests using available address families; 10-second timeout per family.",
    outboundResolutionPreference:"IPv4 first (Node DNS default result order). IPv6 probes remain visible in diagnostics; an unavailable IPv6 route is not treated as a service outage.",probes:results,summary:{responded:results.filter(x=>x.https.status==="responded").length,failed:results.filter(x=>x.https.status==="failed").length},caveat:"A successful homepage or API probe does not guarantee that a particular ArcGIS layer query is available. HTTP responses, including non-2xx statuses, demonstrate that an HTTPS server responded."};
}
app.get("/api/tectonic/network-diagnostics",async(_req,res)=>{
  try{res.json({ok:true,...await runNetworkConnectivityDiagnostics()});}
  catch(error){res.status(502).json({ok:false,error:error.message||"Network diagnostics failed."});}
});


// ==========================================
// V2.4.6 PINNED-IPv4 ARCGIS STAGE DIAGNOSTICS
// Separates host reachability, REST service metadata, layer metadata and query.
// Requests connect to a resolved IPv4 address while preserving Host and TLS SNI.
function httpsPinnedJsonProbe(url, ip, timeoutMs=6500, maxBytes=1024*1024) {
  return new Promise(resolve => {
    const started=Date.now(); let settled=false; let body=''; let tooLarge=false;
    const finish=result=>{if(settled)return;settled=true;resolve({...result,elapsedMs:Date.now()-started,connectedAddress:ip});};
    let parsed; try{parsed=new URL(url);}catch(error){return finish({status:'failed',category:'invalid_url',error:error.message});}
    const options={protocol:'https:',hostname:ip,port:parsed.port||443,path:parsed.pathname+parsed.search,method:'GET',servername:parsed.hostname,
      headers:{Host:parsed.host,Accept:'application/json,text/html,*/*','User-Agent':'Cyxhunter-Earthquake-Pulse/2.4.6','Connection':'close'},agent:false,timeout:timeoutMs};
    const req=https.request(options,res=>{
      res.on('data',chunk=>{if(body.length<maxBytes)body+=chunk.toString('utf8');else tooLarge=true;});
      res.on('end',()=>{
        const statusCode=res.statusCode||0; let json=null; let parseError=null;
        const trimmed=body.trim();
        if(trimmed.startsWith('{')||trimmed.startsWith('[')){try{json=JSON.parse(trimmed);}catch(error){parseError=error.message;}}
        const arcgisError=json?.error||null;
        finish({status:'responded',httpStatus:statusCode,httpCategory:statusCode>=200&&statusCode<400?'http_success':'http_error',tlsAuthorized:!!res.socket.authorized,tlsAuthorizationError:res.socket.authorizationError||null,tlsProtocol:res.socket.getProtocol?.()||null,
          contentType:res.headers['content-type']||null,bodyBytes:Buffer.byteLength(body),bodyTruncated:tooLarge,jsonParsed:!!json,arcgisError:arcgisError?{code:arcgisError.code||null,message:arcgisError.message||JSON.stringify(arcgisError)}:null,parseError});
      });
    });
    req.on('timeout',()=>req.destroy(Object.assign(new Error(`Pinned IPv4 HTTPS request timed out after ${timeoutMs}ms`),{code:'ETIMEDOUT'})));
    req.on('error',error=>{const code=error.code||null;let category='network_or_tls_failure';
      if(code==='ETIMEDOUT')category='timeout';else if(code&&/CERT|SSL|TLS/.test(code)||/certificate|tls|ssl/i.test(error.message))category='tls_or_certificate_failure';
      else if(['ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ENETUNREACH','EPIPE'].includes(code))category='connection_failure';
      finish({status:'failed',category,code,error:error.message});});
    req.end();
  });
}
async function runPinnedArcgisDiagnostics(){
  const sources=[
    {key:'phivolcs_active_faults',name:'PHIVOLCS Active Faults',service:'https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCSPublic/ActiveFault/MapServer',layer:0},
    {key:'phivolcs_trenches',name:'PHIVOLCS Trenches',service:'https://gisweb.phivolcs.dost.gov.ph/arcgis/rest/services/PHIVOLCS/Trench/MapServer',layer:0},
    {key:'usgs_plate_boundaries',name:'USGS Plate Boundaries',service:'https://earthquake.usgs.gov/arcgis/rest/services/eq/map_plateboundaries/MapServer',layer:1}
  ];
  const results=await Promise.all(sources.map(async source=>{
    const host=new URL(source.service).hostname; let addresses=[];
    try{addresses=await dns.lookup(host,{all:true,verbatim:true});}catch(error){return {key:source.key,name:source.name,host,dns:{status:'failed',code:error.code||null,error:error.message},addressesTested:[],tests:[]};}
    const ipv4=[...new Set(addresses.filter(a=>a.family===4).map(a=>a.address))].slice(0,2);
    if(!ipv4.length)return {key:source.key,name:source.name,host,dns:{status:'resolved',addresses:addresses.map(a=>({address:a.address,family:a.family}))},addressesTested:[],tests:[],status:'no_ipv4_address'};
    const tests=[];
    const paths=[
      {stage:'host_root',url:`https://${host}/`},
      {stage:'arcgis_service_root',url:source.service},
      {stage:'service_metadata',url:`${source.service}?f=pjson`},
      {stage:'layer_metadata',url:`${source.service}/${source.layer}?f=pjson`},
      {stage:'feature_count_query',url:`${source.service}/${source.layer}/query?where=1%3D1&returnCountOnly=true&f=pjson`}
    ];
    for(const ip of ipv4){
      const addressTests=await Promise.all(paths.map(async p=>({stage:p.stage,url:p.url,...await httpsPinnedJsonProbe(p.url,ip)})));
      tests.push({address:ip,stages:addressTests});
    }
    const successes=tests.flatMap(a=>a.stages).filter(t=>t.status==='responded');
    const arcgis=tests.flatMap(a=>a.stages).filter(t=>['service_metadata','layer_metadata','feature_count_query'].includes(t.stage));
    return {key:source.key,name:source.name,host,dns:{status:'resolved',addresses:addresses.map(a=>({address:a.address,family:a.family}))},addressesTested:ipv4,
      status:arcgis.some(t=>t.status==='responded'&&t.httpStatus>=200&&t.httpStatus<400&&!t.arcgisError)?'arcgis_responded':successes.length?'host_responded_arcgis_unconfirmed':'unreachable',tests};
  }));
  return {generatedAt:new Date().toISOString(),method:'DNS lookup followed by direct HTTPS connections pinned to up to two resolved IPv4 addresses. Original hostname is retained for HTTP Host and TLS SNI. Tests separate host root, ArcGIS service root, service metadata, layer metadata and feature-count query. Each request has a 6.5-second timeout.',sources:results,
    summary:{sources:results.length,arcgisResponded:results.filter(x=>x.status==='arcgis_responded').length,hostRespondedArcgisUnconfirmed:results.filter(x=>x.status==='host_responded_arcgis_unconfirmed').length,unreachable:results.filter(x=>x.status==='unreachable'||x.status==='no_ipv4_address').length},
    limitations:['A host response is not proof that ArcGIS REST works.','An ArcGIS HTTP response may still contain an ArcGIS JSON error; inspect arcgisError and stage.','Only up to two IPv4 addresses per host are tested; IPv6 is intentionally excluded from this diagnostic.','This endpoint diagnoses access only; it does not download or publish tectonic geometries.','A successful fault, trench or plate-boundary trace is context data, not a complete validated earthquake source-zone model.']};
}
app.get('/api/tectonic/pinned-arcgis-diagnostics',async(_req,res)=>{
  try{res.json({ok:true,...await runPinnedArcgisDiagnostics()});}
  catch(error){res.status(502).json({ok:false,error:error.message||'Pinned IPv4 ArcGIS diagnostics failed.'});}
});

function poissonRecurrenceSummary(count, exposureYears, threshold) {
  const years=Math.max(Number(exposureYears)||0,0.01), rate=count/years;
  const z=1.96, denom=1+z*z/Math.max(count,1);
  const center=(rate+z*z/(2*years))/denom;
  const half=z*Math.sqrt((rate/years)+(z*z/(4*years*years)))/denom;
  const low=Math.max(0,center-half), high=center+half;
  const windows=[1,5,10].map(windowYears=>({windowYears,expectedEvents:Number((rate*windowYears).toFixed(3)),probabilityAtLeastOne:Number((1-Math.exp(-rate*windowYears)).toFixed(4)),approxProbability95:[Number((1-Math.exp(-low*windowYears)).toFixed(4)),Number((1-Math.exp(-high*windowYears)).toFixed(4))]}));
  return {threshold,count,exposureYears:Number(years.toFixed(2)),annualRate:Number(rate.toFixed(4)),approxAnnualRate95:[Number(low.toFixed(4)),Number(high.toFixed(4))],windows,status:count>=20?"screening_estimate":count>0?"low_sample_caution":"no_events_observed"};
}
function buildRegionalRecurrenceV24(features) {
  const valid=(features||[]).filter(f=>Number.isFinite(Number(f.properties?.mag)) && Number.isFinite(Number(f.properties?.time)) && Array.isArray(f.geometry?.coordinates) && Number.isFinite(Number(f.geometry.coordinates[0])) && Number.isFinite(Number(f.geometry.coordinates[1])));
  const times=valid.map(f=>Number(f.properties.time));
  const exposureYears=valid.length ? (Math.max(...times)-Math.min(...times))/(365.2425*86400000) : GLOBAL_CATALOG_YEARS;
  const thresholds=[5,6,7];
  const regions=[...PROVISIONAL_SEISMIC_REGIONS.map(r=>r.name),"Other / unassigned"];
  const results=regions.map(name=>{
    const rows=valid.filter(f=>classifyProvisionalRegion(f)===name);
    return {name,classification:name==="Other / unassigned"?"residual_unassigned_group":"provisional_rectangular_screening_region",eventCounts:thresholds.map(threshold=>poissonRecurrenceSummary(rows.filter(f=>Number(f.properties.mag)>=threshold).length,exposureYears,threshold))};
  }).sort((a,b)=>(b.eventCounts[0]?.count||0)-(a.eventCounts[0]?.count||0));
  return {generatedAt:new Date().toISOString(),source:"USGS FDSN Event Web Service",catalogRecords:valid.length,period:{start:new Date(Math.min(...times)).toISOString(),end:new Date(Math.max(...times)).toISOString(),exposureYears:Number(exposureYears.toFixed(2))},regions:results,
    method:"Historical rate = observed threshold count divided by the catalog's elapsed exposure period. Poisson probability = 1 - exp(-rate × window). Rate intervals use an approximate normal/Wald-style interval and are illustrative only.",
    limitations:["These are provisional rectangular screening regions, not official tectonic source zones.","The M5+ catalog truncation does not establish regional magnitude completeness.","Poisson calculations assume a stationary rate and independent events; earthquake clustering violates this assumption.","Approximate intervals do not include catalog revisions, magnitude-scale uncertainty, completeness, fault slip rates, or source-zone model uncertainty.","A zero count means no qualifying events were present in this catalog and region during the selected period; it does not mean zero hazard.","These summaries are historical recurrence illustrations, not forecasts or official hazard assessments."]};
}
app.get("/api/global/catalog/regional-recurrence", (_req,res)=>{
  if(!globalCatalogJob || globalCatalogJob.status!=="completed" || !Array.isArray(globalCatalogJob.features)) return res.status(409).json({ok:false,error:"Complete the worldwide M5+ catalog download in this Render session first."});
  try { res.json({ok:true,analysis:buildRegionalRecurrenceV24(globalCatalogJob.features)}); }
  catch(error) { res.status(500).json({ok:false,error:error.message||"Regional recurrence analysis failed."}); }
});


// V2.5.7 HISTORICAL-RATE REPORT CLARITY (retains V2.5.6 calculations; not an earthquake forecast).
function buildHistoricalRateEstimateReport(features) {
  const valid=(features||[]).filter(f=>Number.isFinite(Number(f?.properties?.mag)) && Number.isFinite(Number(f?.properties?.time)) && Array.isArray(f?.geometry?.coordinates) && Number.isFinite(Number(f.geometry.coordinates[0])) && Number.isFinite(Number(f.geometry.coordinates[1])));
  if(!valid.length) throw new Error("The worldwide catalog contains no usable event records.");
  const times=valid.map(f=>Number(f.properties.time));
  const start=Math.min(...times), end=Math.max(...times);
  const exposureYears=Math.max((end-start)/31557600000,0.01);
  const thresholds=[5,6,7,8], windows=[{label:"7 days",days:7},{label:"30 days",days:30},{label:"1 year",days:365.2425},{label:"10 years",days:3652.425}];
  const phBounds=REGIONS.philippines;
  const inPhilippines=f=>{const c=f.geometry.coordinates,lon=Number(c[0]),lat=Number(c[1]);return lat>=phBounds.minlatitude&&lat<=phBounds.maxlatitude&&lon>=phBounds.minlongitude&&lon<=phBounds.maxlongitude;};
  const geographicScopes={
    philippinesBoundingBox:{name:"Philippines broad bounding-box screening area",south:phBounds.minlatitude,north:phBounds.maxlatitude,west:phBounds.minlongitude,east:phBounds.maxlongitude,definition:"Catalog epicenters inside 4.5–21.5°N and 116–127°E. This is a broad rectangle, not the national coastline or an official seismic source zone."},
    philippinesAndNearby:{name:"Philippines & nearby provisional regional box",south:0,north:25,west:115,east:135,definition:"Catalog epicenters inside 0–25°N and 115–135°E. This wider box includes offshore areas and neighboring parts of the region; it is a separate screening group, not a Philippines-only count."}
  };
  const definitions=[
    {name:"Philippines (bounding-box screening area)",classification:"philippines_bounding_box",lat:13.0,lon:121.5,filter:inPhilippines},
    ...PROVISIONAL_SEISMIC_REGIONS.map(r=>({name:r.name,classification:"provisional_rectangular_screening_region",lat:({"Philippines & nearby":[12.5,125],"Japan-Kuril":[40,150],"Indonesia-Sunda":[-4,112],"Tonga-Kermadec":[-25,-175],"Alaska-Aleutian":[55,-155],"Central America-Caribbean":[18,-85],"South America-Andes":[-20,-72],"Mediterranean-Alpine":[39,18],"Himalaya-Tibet":[32,85],"Mid-Atlantic Ridge":[0,-25]})[r.name][0],lon:({"Philippines & nearby":[12.5,125],"Japan-Kuril":[40,150],"Indonesia-Sunda":[-4,112],"Tonga-Kermadec":[-25,-175],"Alaska-Aleutian":[55,-155],"Central America-Caribbean":[18,-85],"South America-Andes":[-20,-72],"Mediterranean-Alpine":[39,18],"Himalaya-Tibet":[32,85],"Mid-Atlantic Ridge":[0,-25]})[r.name][1],filter:f=>classifyProvisionalRegion(f)===r.name})),
    {name:"Other / unassigned",classification:"residual_unassigned_group",lat:0,lon:0,filter:f=>classifyProvisionalRegion(f)==="Other / unassigned"}
  ];
  const estimate=(rows,threshold)=>{
    const count=rows.filter(f=>Number(f.properties.mag)>=threshold).length;
    const rate=count/exposureYears;
    // Approximate 95% Poisson count limits; use the standard zero-count upper bound.
    const lowCount=count===0?0:Math.max(0,count-1.96*Math.sqrt(count));
    const highCount=count===0?3.69:count+1.96*Math.sqrt(count)+0.5;
    const windowsOut=windows.map(w=>{const t=w.days/365.2425,expected=rate*t,lo=lowCount/exposureYears*t,hi=highCount/exposureYears*t;return {label:w.label,days:w.days,expectedEvents:Number(expected.toFixed(3)),approximateCountRange95:[Number(lo.toFixed(3)),Number(hi.toFixed(3))],probabilityAtLeastOnePercent:Number(((1-Math.exp(-expected))*100).toFixed(3)),approximateProbabilityRange95Percent:[Number(((1-Math.exp(-lo))*100).toFixed(3)),Number(((1-Math.exp(-hi))*100).toFixed(3))]};});
    return {threshold,count,annualRate:Number(rate.toFixed(4)),windows:windowsOut,sampleStatus:count>=30?"larger_historical_sample":count>0?"small_sample_caution":"zero_observed_events"};
  };
  const worldwide=thresholds.map(t=>estimate(valid,t));
  const philippinesRows=valid.filter(inPhilippines);
  const philippines=thresholds.map(t=>estimate(philippinesRows,t));
  const regions=definitions.map(d=>{const rows=valid.filter(d.filter);return {name:d.name,classification:d.classification,center:{lat:d.lat,lon:d.lon},eventCount:rows.length,estimates:thresholds.map(t=>estimate(rows,t))};});
  const rankedByThreshold=thresholds.map(t=>({threshold:t,regions:regions.filter(r=>r.classification!=="residual_unassigned_group").map(r=>({name:r.name,classification:r.classification,center:r.center,count:r.estimates.find(e=>e.threshold===t).count,annualRate:r.estimates.find(e=>e.threshold===t).annualRate})).sort((a,b)=>b.annualRate-a.annualRate).slice(0,5)}));
  return {generatedAt:new Date().toISOString(),source:"USGS FDSN Event Web Service",catalog:{records:valid.length,start:new Date(start).toISOString(),end:new Date(end).toISOString(),exposureYears:Number(exposureYears.toFixed(3)),downloadThreshold:"M5.0+",magnitudeScales:"USGS reported magnitude values; mixed scales are not converted"},thresholds,windows,worldwide,philippines,philippinesBoundingBox:phBounds,geographicScopes,regions,rankedByThreshold,method:"For each magnitude threshold and geographic screening area, the historical annual rate is the number of catalog events divided by the catalog's elapsed exposure years. Expected counts are rate multiplied by the requested window; the Poisson probability of at least one event is 1 − exp(−expected count). The displayed 95% ranges use an approximate normal/Wald-style count interval (with a zero-count upper bound) and reflect count-sampling uncertainty only.",limitations:["This is a retrospective historical-rate illustration, not a prediction, forecast, warning, or estimate of a specific future epicenter.","The worldwide catalog is downloaded at M5.0+, so M5+ through M8+ are represented; events below M5 are not available in this catalog.","Reported magnitude scales are mixed and are not converted to a common scale. Results are conditional on the USGS reported magnitude values.","Poisson estimates assume a stationary rate and independent events. Earthquake clustering, changing detection capability, catalog revisions and time-varying seismicity violate or weaken these assumptions.","Approximate 95% ranges are sampling illustrations only; they do not include magnitude uncertainty, catalog completeness, tectonic-source uncertainty, or model uncertainty.","The main Philippines estimate uses the broad rectangle 4.5–21.5°N, 116–127°E. It is not the exact national coastline or an official source zone.","The separate Philippines & nearby regional ranking uses a wider rectangle 0–25°N, 115–135°E. Its counts include a larger offshore/neighboring area and must not be compared as if it were the same Philippines-only population.","The named regional boxes are provisional and are assigned by priority-order classification; they may overlap geographically as rectangles, but each event is assigned to only the first matching region in the ranking dataset. Regional counts are therefore not additive; the residual group is not a defined region.","A zero observed count means no qualifying event was present in this catalog and screening area during the exposure period. It does not mean zero hazard; the upper sampling interval remains nonzero.","A displayed probability rounded to 100% is a rounded Poisson baseline value, not certainty. Expected counts are long-run averages, not guaranteed event counts.","Regional ranking shows where historical catalog events were concentrated in these broad screening boxes; it does not identify where a future earthquake will happen.","The global catalog is stored in server memory and must be downloaded again after a Render restart or redeploy."]};
}
app.get("/api/global/catalog/historical-rate-estimates",(_req,res)=>{
  if(!globalCatalogJob||globalCatalogJob.status!=="completed"||!Array.isArray(globalCatalogJob.features)) return res.status(409).json({ok:false,error:"Download the worldwide M5+ catalog in this Render session first, then run the historical-rate estimate report."});
  try {res.json({ok:true,analysis:buildHistoricalRateEstimateReport(globalCatalogJob.features)});} catch(error){res.status(500).json({ok:false,error:error.message||"Historical-rate estimate report failed."});}
});

// ==========================================
// API: HEALTH CHECK
// ==========================================

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    app: "Cyxhunter Earthquake Pulse",
    version: "2.5.13",
    time: new Date().toISOString(),
    source: "USGS FDSN Event Web Service",
    features: [
      "Live earthquake monitoring",
      "Region-aware live earthquake monitoring (Philippines and Worldwide)",
      "Historical analysis",
      "Seismic pattern screening",
      "Earthquake timeline",
      "Philippine regional intelligence",
      "NCR earthquake screening",
      "CSV export",
      "Historical earthquake CSV export",
      "Historical earthquake sequence identification",
      "Worldwide 30-year M5+ catalog ingestion with annual partitions and deduplication",
      "Worldwide historical catalog CSV export",
      "Provisional worldwide and Philippine-adjacent regional recurrence screening",
      "Poisson baseline probability illustrations with approximate rate intervals",
      "Expected event counts alongside probability of at least one event",
      "Unassigned events separated from named provisional screening regions",
      "Magnitude-type distribution and catalog-quality diagnostics (M5+ dataset; no unsupported completeness claim)",
      "Prior-versus-current worldwide catalog reconciliation by USGS event ID",
      "Conditional Mw-family magnitude-frequency analysis with bootstrap intervals",
      "Regional Gutenberg-Richter b-value screening with explicit completeness limitations",
      "Open-ended M8.0+ magnitude bin and automatic magnitude-bin reconciliation",
      "Explicit warning that event-level bootstrap intervals do not preserve earthquake-sequence dependence",
      "Space-time block bootstrap and magnitude-threshold sensitivity analysis",
      "Browser-loaded global tectonic plate-boundary context overlay (external HIFLD GeoJSON source)",
      "DNS, HTTPS, TLS/network, HTTP and ArcGIS-stage tectonic source diagnostics with CSV export",
      "General outbound HTTPS connectivity diagnostics for USGS and PHIVOLCS with IPv4/IPv6 comparison",
      "Pinned-IPv4 ArcGIS diagnostics separating host, service root, metadata, layer and feature-count stages",
      "Regional M5+, M6+, and M7+ historical recurrence screening with Poisson illustrations",
      "V2.5.7 report scope clarification, geographic overlays and probability interpretation; retains V2.5.6 aftershock data-quality flags for extreme depth, magnitude-order anomalies and unstable fits" ,
      "Worldwide and Philippines M5+, M6+, M7+ and M8+ historical-rate estimate report with explicit geographic scope definitions, bounding-box coordinates, probability display guidance and sampling-interval caveats",
      "V2.5.8 front-page historical-rate outlook card and tabbed dashboard navigation",
      "V2.5.10 automatically starts worldwide M5+ catalog ingestion when no catalog is loaded and resumes progress polling when already running",
      "V2.5.11 animated Refresh Outlook loading indicator and button gated until worldwide M5+ catalog completion",
      "V2.5.12 atmospheric dark seismic-grid background with subtle teal and blue glow styling",
      "V2.5.13 optional low-volume synthesized ambient background sound with user-controlled on/off toggle",
      "V2.5.9 front-page Refresh outlook button generates and opens the full estimate report automatically"
    ]
  });
});

// ==========================================
// API: LIVE EARTHQUAKES
// ==========================================

app.get("/api/earthquakes", async (req, res) => {
  try {
    const days = validDays(req.query.days);
    const minmag = validMagnitude(req.query.minmag, 0);
    const requestedRegion = String(req.query.region || "philippines").toLowerCase();

    // Keep the accepted values explicit. Unknown values must never silently
    // fall back to a different geographic dataset.
    if (!["philippines", "world"].includes(requestedRegion)) {
      return res.status(400).json({
        error: "Invalid geographic scope. Use region=philippines or region=world.",
        allowedRegions: ["philippines", "world"]
      });
    }

    const region = requestedRegion;
    const end = new Date();
    const start = new Date(end.getTime() - days * 86400000);
    const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";

    // Geographic scope is part of the cache key so Worldwide and Philippines
    // can never receive each other's cached responses.
    const key = `live:${region}:${days}:${minmag}`;
    const cached = forceRefresh ? null : getCached(key);
    if (cached) {
      return res.json({
        ...cached,
        cached: true
      });
    }

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region,
      limit: 20000
    });

    const payload = {
      source: result.source,
      generatedAt: new Date().toISOString(),
      region,
      geographicScope: region === "world" ? "Worldwide" : "Philippines bounding box",
      queryBounds: region === "philippines" ? { ...REGIONS.philippines } : null,
      periodDays: days,
      minimumMagnitude: minmag,
      returnedEvents: result.data.features.length,
      responseLimit: result.responseLimit,
      mayBeCapped: result.mayBeCapped,
      features: result.data.features
    };

    setCached(key, payload, LIVE_CACHE_TTL_MS);

    res.json({
      ...payload,
      cached: false
    });
  } catch (error) {
    console.error("Earthquake API error:", error.message);

    res.status(502).json({
      error: "Unable to retrieve earthquake data from USGS.",
      details: error.message
    });
  }
});

// ==========================================
// API: HISTORICAL ANALYSIS
// ==========================================

app.get("/api/history", async (req, res) => {
  try {
    const years = validYears(req.query.years);
    const minmag = validMagnitude(req.query.minmag, 4);
    const end = new Date();
    const start = new Date(end);

    start.setUTCFullYear(start.getUTCFullYear() - years);

    const key = `history:${years}:${minmag}`;
    const cached = getCached(key);

    if (cached) {
      return res.json({
        ...cached,
        cached: true
      });
    }

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region: "philippines",
      limit: 20000,
      timeoutMs: 60000
    });

    const analysis = buildHistoricalAnalysis(
      result.data.features
    );

    // Compact map payload: retain up to 5,000 epicenters, prioritizing larger events.
    const mapEvents = result.data.features
      .map(feature => {
        const properties = feature.properties || {};
        const coordinates = getCoordinates(feature);
        if (!coordinates ||
            !Number.isFinite(Number(coordinates.lat)) ||
            !Number.isFinite(Number(coordinates.lon))) return null;
        return {
          id: feature.id || "",
          magnitude: getMagnitude(feature),
          latitude: Number(coordinates.lat),
          longitude: Number(coordinates.lon),
          depthKm: Number.isFinite(Number(coordinates.depth)) ? Number(coordinates.depth) : null,
          place: properties.place || "Unknown location",
          time: properties.time || null,
          url: properties.url || null
        };
      })
      .filter(Boolean)
      .sort((a, b) => (Number(b.magnitude) || 0) - (Number(a.magnitude) || 0))
      .slice(0, 5000);

    const payload = {
      source: result.source,
      generatedAt: new Date().toISOString(),
      periodYears: years,
      minimumMagnitude: minmag,
      responseLimit: result.responseLimit,
      mayBeCapped: result.mayBeCapped,
      returnedEvents: result.data.features.length,
      mapEvents,
      mapEventsReturned: mapEvents.length,
      analysis
    };

    setCached(key, payload, HISTORY_CACHE_TTL_MS);

    res.json({
      ...payload,
      cached: false
    });
  } catch (error) {
    console.error("History API error:", error.message);

    res.status(502).json({
      error: "Unable to retrieve historical earthquake data.",
      details: error.message
    });
  }
});

// ==========================================
// API: HISTORICAL CATALOG CSV EXPORT
// ==========================================

app.get("/api/history/export.csv", async (req, res) => {
  try {
    const years = validYears(req.query.years);
    const minmag = validMagnitude(req.query.minmag, 4);
    const end = new Date();
    const start = new Date(end);
    start.setUTCFullYear(start.getUTCFullYear() - years);

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region: "philippines",
      limit: 20000,
      timeoutMs: 60000
    });

    const headers = [
      "USGS Event ID",
      "Date and Time UTC",
      "Magnitude",
      "Magnitude Type",
      "Latitude",
      "Longitude",
      "Depth km",
      "Place",
      "Event Type",
      "Review Status",
      "USGS Source Network",
      "USGS Event URL"
    ];
    const rows = [headers.map(csvEscape).join(",")];

    for (const feature of result.data.features) {
      const p = feature.properties || {};
      const coordinates = getCoordinates(feature);
      const timestamp = Number(p.time);
      const updated = Number(p.updated);
      const row = [
        feature.id || "",
        Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : "",
        p.mag ?? "",
        p.magType || "",
        coordinates?.lat ?? "",
        coordinates?.lon ?? "",
        coordinates?.depth ?? "",
        p.place || "",
        p.type || "",
        p.status || "",
        p.net || "",
        p.url || ""
      ];
      rows.push(row.map(csvEscape).join(","));
    }

    const filename = `cyxhunter-historical-earthquakes-${years}years-M${String(minmag).replace(".", "_")}-plus.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Data-Source", "USGS FDSN Event Web Service");
    res.setHeader("X-Returned-Events", String(result.data.features.length));
    res.setHeader("X-Response-Limit", String(result.responseLimit));
    res.setHeader("X-May-Be-Capped", String(result.mayBeCapped));
    res.setHeader("X-Period-Years", String(years));
    res.setHeader("X-Minimum-Magnitude", String(minmag));
    res.send("\uFEFF" + rows.join("\r\n"));
  } catch (error) {
    console.error("Historical CSV export error:", error.message);
    res.status(502).json({
      error: "Unable to generate historical earthquake CSV export.",
      details: error.message
    });
  }
});

// ==========================================
// API: HISTORICAL EARTHQUAKE SEQUENCES
// ==========================================

app.get("/api/history/sequences", async (req, res) => {
  try {
    const years = validYears(req.query.years);
    const minmag = validMagnitude(req.query.minmag, 4);
    const radiusKm = validClusterRadius(req.query.radiusKm);
    const windowDays = validSequenceDays(req.query.windowDays);
    const minEvents = validClusterMinEvents(req.query.minEvents);
    const end = new Date();
    const start = new Date(end);
    start.setUTCFullYear(start.getUTCFullYear() - years);

    const key = `history-sequences-v175:${years}:${minmag}:${radiusKm}:${windowDays}:${minEvents}`;
    const cached = getCached(key);
    if (cached) return res.json({ ...cached, cached: true });

    const result = await fetchCatalog({
      start, end, minmag, region: "philippines", limit: 20000, timeoutMs: 60000
    });

    const features = result.data.features;
    const validEvents = features.filter(feature => {
      const c = getCoordinates(feature);
      return c && Number.isFinite(Number(feature.properties?.time));
    }).length;
    const clusters = buildSpatialClusters(features, radiusKm, windowDays, minEvents, 10000);
    const clusteredEventCount = clusters.reduce((sum, cluster) => sum + cluster.eventCount, 0);
    const displayedSequences = clusters.slice(0, 100).map((cluster, index) => {
      const { eventIds, ...summary } = cluster;
      return { sequenceNumber: index + 1, ...summary };
    });
    const payload = {
      source: result.source,
      generatedAt: new Date().toISOString(),
      periodYears: years,
      minimumMagnitude: minmag,
      returnedEvents: features.length,
      validEvents,
      radiusKm,
      windowDays,
      minimumEventsPerSequence: minEvents,
      sequenceCount: clusters.length,
      sequencesReturned: displayedSequences.length,
      clusteredEventCount,
      unclusteredValidEvents: Math.max(0, validEvents - clusteredEventCount),
      mayBeCapped: result.mayBeCapped,
      sequences: displayedSequences,
      method: `DBSCAN-style density expansion. Events are connected when epicenters are within ${radiusKm} km and event times are within ${windowDays} days; a group must contain at least ${minEvents} events. Connected chains can span longer than ${windowDays} overall.`,
      limitations: [
        "A detected sequence is a statistical group of nearby recorded events, not a scientifically confirmed aftershock sequence.",
        "The time and distance rules are screening settings; changing them can change the number and size of groups.",
        "Connected chains can span longer than the selected time window from the first to last event.",
        "USGS catalog completeness, magnitude thresholds, location uncertainty and reporting practices affect the results.",
        "This analysis does not predict future earthquakes and is not an official warning."
      ]
    };
    setCached(key, payload, HISTORY_CACHE_TTL_MS);
    res.json({ ...payload, cached: false });
  } catch (error) {
    console.error("Historical sequence analysis error:", error.message);
    res.status(502).json({
      error: "Unable to identify historical earthquake sequences.",
      details: error.message
    });
  }
});


// ==========================================
// V2.5.4 EXPLORATORY AFTERSHOCK SEQUENCE SCREENING
// Exclusive event assignment and expanded, boundary-checked Omori search.
// Retrospective screening only; not an operational forecast.
// ==========================================
function fitOmoriAftershockTimes(timesDays, observationDays) {
  const T = Number(observationDays);
  const times = timesDays.filter(t => Number.isFinite(t) && t > 0 && t <= T).sort((a,b)=>a-b);
  const n = times.length;
  const span = n ? times[n-1] - times[0] : 0;
  if (n < 10 || span < Math.min(1, T * 0.1)) {
    return { status:"insufficient_data", eventCount:n, observationDays:T, eventSpanDays:Number(span.toFixed(3)), reason:`At least 10 subsequent events spanning at least ${Math.min(1,T*0.1).toFixed(1)} day(s) are required within the fully observed ${T}-day follow-up.` };
  }
  const sumLog = c => times.reduce((sum,t)=>sum+Math.log(t+c),0);
  const integral = (p,c,duration) => Math.abs(p-1)<1e-9 ? Math.log((duration+c)/c) : (Math.pow(duration+c,1-p)-Math.pow(c,1-p))/(1-p);
  const constantRate = n/T;
  const llConstant = n*Math.log(constantRate)-n;
  const evaluate = (p,c) => {
    const I=integral(p,c,T);
    if (!(I>0) || !Number.isFinite(I)) return null;
    const K=n/I;
    const ll=n*Math.log(K)-p*sumLog(c)-K*I;
    return Number.isFinite(ll)?{p,c,K,logLikelihood:ll}:null;
  };
  // Broad coarse search, then a local fine search around the best point.
  const pMin=0.2,pMax=3.0,cMin=0.001,cMax=30;
  let best=null;
  for(let pi=0;pi<=28;pi++) for(let ci=0;ci<=120;ci++) {
    const p=pMin+pi*0.1;
    const c=Math.exp(Math.log(cMin)+(Math.log(cMax)-Math.log(cMin))*ci/120);
    const candidate=evaluate(p,c);
    if(candidate&&(!best||candidate.logLikelihood>best.logLikelihood)) best=candidate;
  }
  if(!best) return {status:"insufficient_data",eventCount:n,observationDays:T,reason:"The model fit could not find a valid parameter combination."};
  const coarse={...best};
  const pLow=Math.max(pMin,coarse.p-0.12),pHigh=Math.min(pMax,coarse.p+0.12);
  const logLow=Math.max(Math.log(cMin),Math.log(coarse.c)-0.6),logHigh=Math.min(Math.log(cMax),Math.log(coarse.c)+0.6);
  for(let pi=0;pi<=48;pi++) for(let ci=0;ci<=60;ci++) {
    const p=pLow+(pHigh-pLow)*pi/48;
    const c=Math.exp(logLow+(logHigh-logLow)*ci/60);
    const candidate=evaluate(p,c);
    if(candidate&&candidate.logLikelihood>best.logLikelihood) best=candidate;
  }
  const pBoundary=best.p<=pMin+1e-8||best.p>=pMax-1e-8;
  const cBoundary=best.c<=cMin*(1+1e-6)||best.c>=cMax*(1-1e-6);
  const boundaryLimited=pBoundary||cBoundary;
  const aicOmori=2*3-2*best.logLikelihood;
  const aicConstant=2*1-2*llConstant;
  const deltaAic=aicConstant-aicOmori;
  const preference=deltaAic>=6?"omori_preferred":deltaAic<=-6?"constant_rate_preferred":"no_clear_model_preference";
  return {
    status:boundaryLimited?"boundary_limited":preference,
    modelPreference:preference,
    boundaryLimited,
    boundaryFlags:{p:pBoundary,c:cBoundary},
    parameterSearch:{pRange:[pMin,pMax],cDaysRange:[cMin,cMax],method:"coarse-to-fine grid maximum likelihood"},
    eventCount:n, observationDays:T, eventSpanDays:Number(span.toFixed(3)),
    omori:{K:Number(best.K.toFixed(4)),cDays:Number(best.c.toFixed(5)),p:Number(best.p.toFixed(3)),aic:Number(aicOmori.toFixed(2))},
    constantRate:{eventsPerDay:Number(constantRate.toFixed(4)),aic:Number(aicConstant.toFixed(2))},
    deltaAicOmoriVsConstant:Number(deltaAic.toFixed(2)),
    reason:boundaryLimited?"The best-fit parameter reached a search boundary; treat the Omori parameters and model preference as unstable.":null,
    interpretation:boundaryLimited?"The best grid fit is boundary-limited. No reliable model preference should be inferred from this screening result.":deltaAic>=6?"The modified Omori model fits this selected event-time series better than a constant-rate model by the stated AIC screening threshold; this is not proof of a physical aftershock process.":deltaAic<=-6?"The constant-rate model is preferred over the modified Omori model for this selected event-time series.":"The available event-time series does not clearly distinguish the modified Omori model from a constant-rate model."
  };
}

function medianNumber(values) {
  const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);
  if(!sorted.length) return null;
  const mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
}

function clampScore(value) { return Math.max(0,Math.min(100,value)); }

function buildAftershockCandidates(features, radiusKm, associationWindowDays, observationDays, minAftershocks, analysisTime=Date.now()) {
  const valid=features.map(f=>{const c=getCoordinates(f),time=Number(f.properties?.time),mag=getMagnitude(f),coords=f.geometry?.coordinates;const depthKnown=Array.isArray(coords)&&coords.length>=3&&Number.isFinite(Number(coords[2]));return c&&Number.isFinite(time)&&mag!==null&&f.id?{feature:f,...c,depthKnown,time,mag}:null;}).filter(Boolean).sort((a,b)=>b.mag-a.mag);
  const byTime=[...valid].sort((a,b)=>a.time-b.time);
  const suppressedMainshockIds=new Set(), candidateMains=[];
  const associationMs=associationWindowDays*86400000, observationMs=observationDays*86400000;
  // Select local magnitude maxima as candidate mainshocks using the existing association rule.
  for(const main of valid) {
    if(suppressedMainshockIds.has(main.feature.id)) continue;
    const association=byTime.filter(e=>e.feature.id!==main.feature.id&&Math.abs(e.time-main.time)<=associationMs&&haversineKm(main.lat,main.lon,e.lat,e.lon)<=radiusKm);
    if(association.some(e=>e.mag>main.mag)) continue;
    [main,...association].forEach(e=>suppressedMainshockIds.add(e.feature.id));
    candidateMains.push({main,association});
  }
  // Reserve candidate-mainshock events; each remaining earthquake can be assigned once.
  const candidateMainIds=new Set(candidateMains.map(x=>x.main.feature.id));
  const assignedEventIds=new Set(candidateMainIds);
  const assignments=candidateMains.map(x=>({...x,after:[]}));
  for(const event of byTime) {
    if(assignedEventIds.has(event.feature.id)) continue;
    const eligible=[];
    for(let i=0;i<assignments.length;i++) {
      const main=assignments[i].main;
      const elapsed=(event.time-main.time)/86400000;
      if(elapsed<=0||elapsed>observationDays) continue;
      const distance=haversineKm(main.lat,main.lon,event.lat,event.lon);
      if(distance>radiusKm) continue;
      // Deterministic nearest normalized space-time candidate; tie-break by stronger mainshock.
      const score=(distance/radiusKm)+(elapsed/observationDays);
      eligible.push({i,score,mag:main.mag,time:main.time});
    }
    if(!eligible.length) continue;
    eligible.sort((a,b)=>a.score-b.score||b.mag-a.mag||b.time-a.time);
    assignments[eligible[0].i].after.push(event);
    assignedEventIds.add(event.feature.id);
  }
  const results=[];
  for(const item of assignments) {
    const {main,association,after}=item;
    if(after.length<minAftershocks) continue;
    after.sort((a,b)=>a.time-b.time);
    const fullyObserved=main.time+observationMs<=analysisTime;
    const times=after.map(e=>(e.time-main.time)/86400000);
    const fit=fullyObserved?fitOmoriAftershockTimes(times,observationDays):{status:"incomplete_observation",eventCount:times.length,observationDays,reason:`This candidate has not yet completed the selected ${observationDays}-day follow-up. Re-run after the observation period has elapsed.`};

    const eventDistances=after.map(e=>haversineKm(main.lat,main.lon,e.lat,e.lon));
    const depthPairs=after.filter(e=>main.depthKnown&&e.depthKnown&&Number.isFinite(main.depth)&&Number.isFinite(e.depth));
    const depthDifferences=depthPairs.map(e=>Math.abs(e.depth-main.depth));
    const depthOutlierCountOver20Km=depthDifferences.filter(d=>d>20).length;
    const depthOutlierCountOver50Km=depthDifferences.filter(d=>d>50).length;
    const depthOutlierPercentOver20Km=depthDifferences.length?Number((depthOutlierCountOver20Km/depthDifferences.length*100).toFixed(1)):null;
    const depthOutlierPercentOver50Km=depthDifferences.length?Number((depthOutlierCountOver50Km/depthDifferences.length*100).toFixed(1)):null;
    const depthOutlierWarning=depthOutlierCountOver50Km>0
      ? `${depthOutlierCountOver50Km} assigned event(s) differ from the candidate mainshock depth by more than 50 km; inspect depth quality and possible unrelated events.`
      : depthOutlierCountOver20Km>0
        ? `${depthOutlierCountOver20Km} assigned event(s) differ from the candidate mainshock depth by more than 20 km; interpret depth similarity cautiously.`
        : null;
    const medianDistanceKm=medianNumber(eventDistances);
    const medianDepthDifferenceKm=medianNumber(depthDifferences);
    const maxSubsequentMagnitude=Math.max(...after.map(e=>e.mag));
    const magnitudeDifference=main.mag-maxSubsequentMagnitude;
    const activeWeeks=new Set(times.map(t=>Math.floor((t-1e-9)/7))).size;
    const totalWeeks=Math.max(1,Math.ceil(observationDays/7));
    const eventSupportScore=clampScore(after.length/40*100);
    const temporalSupportScore=clampScore(activeWeeks/totalWeeks*100);
    const spatialConcentrationScore=medianDistanceKm===null?0:clampScore((1-medianDistanceKm/radiusKm)*100);
    const depthSimilarityScore=medianDepthDifferenceKm===null?50:clampScore(Math.exp(-medianDepthDifferenceKm/40)*100);
    const mainshockDominanceScore=clampScore(50+25*magnitudeDifference);
    const fitStabilityScore=fit.status==="boundary_limited"?0:fit.status==="incomplete_observation"?25:fit.status==="insufficient_data"?45:fit.status==="no_clear_model_preference"?75:100;
    const weightedScore=0.20*eventSupportScore+0.15*temporalSupportScore+0.25*spatialConcentrationScore+0.20*depthSimilarityScore+0.10*mainshockDominanceScore+0.10*fitStabilityScore;
    const associationScreeningScore=Math.round(weightedScore);
    const associationScreeningGrade=associationScreeningScore>=75?"higher":associationScreeningScore>=55?"moderate":"lower";

    results.push({
      mainshock:{id:main.feature.id,magnitude:main.mag,magnitudeType:main.feature.properties?.magType||null,time:new Date(main.time).toISOString(),place:main.feature.properties?.place||"Unknown",latitude:main.lat,longitude:main.lon,depthKm:main.depth},
      precedingNearbyEvents:association.filter(e=>e.time<main.time).length,
      aftershockCandidates:after.length,uniqueAssignedAftershockEvents:after.length,
      firstCandidateTime:new Date(after[0].time).toISOString(),lastCandidateTime:new Date(after[after.length-1].time).toISOString(),
      radiusKm,associationWindowDays,observationDays,fullyObserved,
      associationDiagnostics:{medianDistanceKm:medianDistanceKm===null?null:Number(medianDistanceKm.toFixed(2)),maximumDistanceKm:Number(Math.max(...eventDistances).toFixed(2)),medianAbsoluteDepthDifferenceKm:medianDepthDifferenceKm===null?null:Number(medianDepthDifferenceKm.toFixed(2)),maximumAbsoluteDepthDifferenceKm:depthDifferences.length?Number(Math.max(...depthDifferences).toFixed(2)):null,depthComparableEventCount:depthPairs.length,depthWithin20KmPercent:depthDifferences.length?Number((depthDifferences.filter(d=>d<=20).length/depthDifferences.length*100).toFixed(1)):null,depthOutlierCountOver20Km,depthOutlierCountOver50Km,depthOutlierPercentOver20Km,depthOutlierPercentOver50Km,depthOutlierWarning,maxSubsequentMagnitude:Number(maxSubsequentMagnitude.toFixed(2)),mainshockMagnitudeMinusMaxSubsequent:Number(magnitudeDifference.toFixed(2)),activeSevenDayBins:activeWeeks,totalSevenDayBins:totalWeeks},
      associationScreeningScore,associationScreeningGrade,
      associationScreeningComponents:{eventSupport:Number(eventSupportScore.toFixed(1)),temporalSupport:Number(temporalSupportScore.toFixed(1)),spatialConcentration:Number(spatialConcentrationScore.toFixed(1)),depthSimilarity:Number(depthSimilarityScore.toFixed(1)),mainshockMagnitudeDominance:Number(mainshockDominanceScore.toFixed(1)),fitStability:Number(fitStabilityScore.toFixed(1))},
      fit
    });
  }
  // V2.5.4: identify possible parent/related candidate-mainshock links across the
  // longer observation window. These are relationships for manual review, not
  // confirmed physical sequence membership.
  const mainById=new Map(candidateMains.map(x=>[x.main.feature.id,x.main]));
  for(const row of results) {
    const child=mainById.get(row.mainshock.id);
    const related=[];
    for(const candidate of candidateMains) {
      const other=candidate.main;
      if(other.feature.id===child.feature.id) continue;
      const deltaDays=(child.time-other.time)/86400000;
      if(Math.abs(deltaDays)>observationDays) continue;
      const distanceKm=haversineKm(child.lat,child.lon,other.lat,other.lon);
      if(distanceKm>radiusKm) continue;
      const possibleParent=deltaDays>0 && other.mag>child.mag;
      related.push({id:other.feature.id,magnitude:other.mag,place:other.feature.properties?.place||"Unknown",time:new Date(other.time).toISOString(),distanceKm:Number(distanceKm.toFixed(2)),timeOffsetDays:Number(deltaDays.toFixed(2)),relationship:possibleParent?"possible_parent_candidate":"nearby_related_candidate",timeRelation:deltaDays>0?"before":"after",timeOffsetAbsoluteDays:Number(Math.abs(deltaDays).toFixed(2))});
    }
    related.sort((a,b)=>Math.abs(a.timeOffsetDays)-Math.abs(b.timeOffsetDays)||a.distanceKm-b.distanceKm);
    const parents=related.filter(x=>x.relationship==="possible_parent_candidate").sort((a,b)=>b.magnitude-a.magnitude||a.distanceKm-b.distanceKm);
    row.possibleParentCandidates=parents.slice(0,5);
    row.relatedCandidateMainshocks=related.slice(0,5);
    row.relatedCandidateCount=related.length;
    row.sequenceRelationshipWarnings=[];
    if(parents.length) row.sequenceRelationshipWarnings.push(`${parents.length} earlier, larger nearby candidate mainshock(s) fall within the selected observation window; this sequence may be related to a broader episode.`);
    if(related.length>5) row.sequenceRelationshipWarnings.push(`${related.length} nearby candidate-mainshock relationships were found; only the five closest in time/distance are listed.`);
    if(row.associationDiagnostics.depthOutlierCountOver50Km>0) row.sequenceRelationshipWarnings.push(row.associationDiagnostics.depthOutlierWarning);
    else if(row.associationDiagnostics.depthOutlierCountOver20Km>0) row.sequenceRelationshipWarnings.push(row.associationDiagnostics.depthOutlierWarning);
  }
  results.sort((a,b)=>b.aftershockCandidates-a.aftershockCandidates);
  const returned=results.slice(0,50);
  const allAssignedIds=new Set(assignments.flatMap(x=>x.after.map(e=>e.feature.id)));
  const returnedUniqueAssignedAftershockEvents=returned.reduce((sum,s)=>sum+s.uniqueAssignedAftershockEvents,0);
  const totalAssignedAftershockEvents=assignments.reduce((sum,x)=>sum+x.after.length,0);
  const overlappingCandidateAssignments=Math.max(0,totalAssignedAftershockEvents-allAssignedIds.size);
  const possibleParentRelationshipCount=returned.filter(x=>x.possibleParentCandidates.length>0).length;
  const possibleParentLinkCount=returned.reduce((sum,x)=>sum+x.possibleParentCandidates.length,0);
  const relatedCandidateRelationshipCount=returned.reduce((sum,x)=>sum+x.relatedCandidateCount,0);
  const relatedCandidateSequenceCount=returned.filter(x=>x.relatedCandidateCount>0).length;
  const depthOutlierSequenceCount=returned.filter(x=>x.associationDiagnostics.depthOutlierCountOver20Km>0).length;
  return {sequences:returned,candidateMainshockCount:candidateMains.length,totalCandidateSequenceCount:results.length,returnedSequenceCount:returned.length,uniqueAssignedAftershockEvents:returnedUniqueAssignedAftershockEvents,uniqueAssignedAftershockEventsAllCandidateMainshocks:allAssignedIds.size,overlappingCandidateAssignments,exclusiveAssignment:overlappingCandidateAssignments===0,possibleParentRelationshipCount,possibleParentLinkCount,relatedCandidateRelationshipCount,relatedCandidateSequenceCount,depthOutlierSequenceCount};
}

app.get("/api/history/aftershock-analysis", async (req,res)=>{
  try {
    const years=validYears(req.query.years);
    const minmag=validMagnitude(req.query.minmag,3.5);
    const radiusKm=validClusterRadius(req.query.radiusKm);
    const associationWindowDays=validSequenceDays(req.query.windowDays);
    const observationDays=[7,14,30,60].includes(Number(req.query.observationDays))?Number(req.query.observationDays):30;
    const minAftershocks=[3,5,10].includes(Number(req.query.minAftershocks))?Number(req.query.minAftershocks):5;
    const key=`aftershock-screen-v256:${years}:${minmag}:${radiusKm}:${associationWindowDays}:${observationDays}:${minAftershocks}`;
    const cached=getCached(key);
    if(cached) return res.json({...cached,cached:true});
    const end=new Date(),start=new Date(end);start.setUTCFullYear(start.getUTCFullYear()-years);
    const result=await fetchCatalog({start,end,minmag,region:"philippines",limit:20000,timeoutMs:60000});
    const built=buildAftershockCandidates(result.data.features,radiusKm,associationWindowDays,observationDays,minAftershocks,end.getTime());
    const sequences=built.sequences;
    for (const sequence of sequences) {
      const flags=[];
      const mainDepth=Number(sequence.mainshock?.depthKm);
      if (Number.isFinite(mainDepth) && (mainDepth < 0 || mainDepth > 300)) flags.push("Mainshock depth exceeds 300 km (deep-focus event); inspect depth and avoid assuming shallow-sequence comparability.");
      if (Number.isFinite(Number(sequence.associationDiagnostics?.maxSubsequentMagnitude)) && Number(sequence.associationDiagnostics.maxSubsequentMagnitude) > Number(sequence.mainshock?.magnitude)) flags.push("A subsequent assigned event is larger than the selected candidate mainshock; candidate-mainshock selection may be questionable.");
      if (Number(sequence.associationDiagnostics?.depthOutlierPercentOver50Km || 0) >= 20) flags.push("At least 20% of assigned events differ in depth by more than 50 km; association quality requires review.");
      if (sequence.fit?.boundaryLimited) flags.push("Omori fit is boundary-limited; do not interpret its parameters or model preference.");
      sequence.qualityFlags=flags;
      sequence.qualityClass=flags.some(x=>x.includes("larger than" ) || x.includes("exceeds 300 km")) ? "low_screening_support" : flags.length ? "review_recommended" : sequence.associationScreeningGrade==="higher" ? "stronger_screening_match" : "review_recommended";
    }
    const fitReady=sequences.filter(s=>["omori_preferred","constant_rate_preferred","no_clear_model_preference","boundary_limited"].includes(s.fit.status)).length;
    const incomplete=sequences.filter(s=>s.fit.status==="incomplete_observation").length;
    const boundaryLimited=sequences.filter(s=>s.fit.boundaryLimited).length;
    const payload={ok:true,version:"2.5.6",source:result.source,generatedAt:new Date().toISOString(),periodYears:years,minimumMagnitude:minmag,returnedEvents:result.data.features.length,mayBeCapped:result.mayBeCapped,radiusKm,associationWindowDays,observationDays,minimumAftershocks:minAftershocks,candidateMainshockCount:built.candidateMainshockCount,candidateSequenceCount:built.totalCandidateSequenceCount,returnedSequenceCount:built.returnedSequenceCount,uniqueAssignedAftershockEvents:built.uniqueAssignedAftershockEvents,uniqueAssignedAftershockEventsAllCandidateMainshocks:built.uniqueAssignedAftershockEventsAllCandidateMainshocks,overlappingCandidateAssignments:built.overlappingCandidateAssignments,exclusiveAssignment:built.exclusiveAssignment,fitReadySequenceCount:fitReady,incompleteObservationCount:incomplete,boundaryLimitedFitCount:boundaryLimited,associationScreeningGrades:{higher:sequences.filter(s=>s.associationScreeningGrade==="higher").length,moderate:sequences.filter(s=>s.associationScreeningGrade==="moderate").length,lower:sequences.filter(s=>s.associationScreeningGrade==="lower").length},possibleParentRelationshipCount:built.possibleParentRelationshipCount,possibleParentLinkCount:built.possibleParentLinkCount,relatedCandidateRelationshipCount:built.relatedCandidateRelationshipCount,relatedCandidateSequenceCount:built.relatedCandidateSequenceCount,depthOutlierSequenceCount:built.depthOutlierSequenceCount,sequences,
      method:`Retrospective screening: candidate mainshocks are local magnitude maxima within ${associationWindowDays} days before/after and ${radiusKm} km. Subsequent events within ${observationDays} days and ${radiusKm} km are assigned exclusively to one eligible candidate using the smallest normalized space-time score (distance/radius + elapsed time/follow-up); candidate-mainshock events are reserved and are not reassigned as aftershocks. Each candidate receives a heuristic association screening score (0–100), not a probability or statistical confidence value. The weighted components are event support 20%, temporal coverage 15%, spatial concentration 25%, depth similarity 20%, mainshock magnitude dominance 10% and fit stability 10%; grades are higher (75–100), moderate (55–74) and lower (0–54). Depth diagnostics compare each assigned event with the candidate mainshock. Only complete follow-ups are eligible for exploratory modified Omori rate n(t)=K/(t+c)^p versus constant-rate Poisson comparison using AIC. V2.5.6 adds data-quality flags for extreme depth, magnitude-order anomalies and unstable fits, and adds historical-rate estimate reporting with explicit before/after direction, depth-outlier counts and percentages, and clearer warnings for unstable boundary-limited model fits; these are review flags, not confirmed physical relationships.`,
      limitations:[
        "These are algorithmically selected candidate sequences, not verified foreshock-mainshock-aftershock classifications; the largest event in a local association window is selected as the candidate mainshock.",
        "Each catalog event is assigned to at most one displayed candidate sequence. Exclusive assignment is a transparent screening rule, not proof that the selected sequence is the physically correct parent sequence.",
        "The number of local candidate mainshocks is reported separately from eligible candidate sequences (which meet the minimum subsequent-event count). Unique assigned aftershock events are reported for the returned top 50 and across all candidate-mainshock assignments, including candidates that do not qualify as displayed sequences. Overlap is computed from event IDs and should be zero under exclusive assignment.",
        "Association screening scores are heuristic prioritization aids, not probabilities, confidence levels, validated sequence classifications or earthquake forecasts. Component weights and grade thresholds are analyst-selected; scores should not be interpreted as physical certainty. Event support saturates at 40 events; temporal support counts occupied seven-day bins; spatial concentration uses median epicentral distance; depth similarity decays with median absolute depth difference; magnitude dominance compares the mainshock with the strongest assigned subsequent event; fit stability penalizes boundary-limited or insufficient fits.",
        "Depth similarity is a simple absolute depth-difference diagnostic; it does not account for focal-depth uncertainty, fault geometry or three-dimensional rupture structure. Differences above 20 km and 50 km are flagged for review, not automatically rejected.",
        "Possible parent and related candidate-mainshock links are based only on selected time and epicentral-distance windows plus relative magnitude. They do not establish a causal relationship, shared fault rupture or a true aftershock sequence.",
        "Events outside the mainshock association window can be selected as separate candidate mainshocks even when they fall within another candidate’s longer observation period; candidate-mainshock events are reserved and not reassigned as aftershocks. This can split a broader physical sequence into multiple algorithmic candidates.",
        "The association window, radius, magnitude threshold, follow-up duration and assignment score are analyst-selected. Different settings or assignment rules change sequence membership and model results.",
        "A complete follow-up means the selected number of days has elapsed in the retrieved catalog; it does not guarantee catalog completeness or uniform detection.",
        "Omori and constant-rate fits are exploratory comparisons, not validated operational models. Parameter confidence intervals are not reported. Boundary-limited fits are flagged and should not be interpreted as stable model estimates; AIC preference is not proof of a physical aftershock process.",
        "Event detection thresholds, catalog completeness, magnitude types, location uncertainty and catalog revisions affect results. USGS FDSN records may be capped at 20,000 events.",
        "This analysis does not predict future earthquake times, locations or magnitudes and is not an earthquake warning."
      ]};
    setCached(key,payload,HISTORY_CACHE_TTL_MS);
    res.json({...payload,cached:false});
  } catch(error) {
    console.error("Aftershock analysis error:",error.message);
    res.status(502).json({ok:false,error:"Unable to run exploratory aftershock sequence analysis.",details:error.message});
  }
});

// ==========================================
// API: SEISMIC PATTERN ANALYSIS
// ==========================================

app.get("/api/patterns", async (req, res) => {
  try {
    const years = validYears(req.query.years, 20);
    const minmag = validMagnitude(req.query.minmag, 4);
    const windowDays = validWindowDays(req.query.windowDays);

    const end = new Date();
    const start = new Date(end);

    start.setUTCFullYear(start.getUTCFullYear() - years);

    const key = `patterns-v172:${years}:${minmag}:${windowDays}`;
    const cached = getCached(key);

    if (cached) {
      return res.json({
        ...cached,
        cached: true
      });
    }

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region: "philippines",
      limit: 20000,
      timeoutMs: 60000
    });

    const boundaries = await loadBoundaryData();
    const periodDays = (end.getTime() - start.getTime()) / 86400000;
    const analysis = buildPatternAnalysis(result.data.features, windowDays, boundaries, periodDays);
    analysis.periodYears = years;
    analysis.minimumMagnitude = minmag;

    const payload = {
      source: result.source,
      generatedAt: new Date().toISOString(),
      periodYears: years,
      minimumMagnitude: minmag,
      recentWindowDays: windowDays,
      returnedEvents: result.data.features.length,
      mayBeCapped: result.mayBeCapped,
      analysis
    };

    setCached(key, payload, PATTERN_CACHE_TTL_MS);

    res.json({
      ...payload,
      cached: false
    });
  } catch (error) {
    console.error("Patterns API error:", error.message);

    res.status(502).json({
      error: "Unable to analyze earthquake patterns.",
      details: error.message
    });
  }
});

// ==========================================
// API: EARTHQUAKE TIMELINE
// ==========================================

app.get("/api/timeline", async (req, res) => {
  try {
    const years = validYears(req.query.years, 5);
    const minmag = validMagnitude(req.query.minmag, 2.5);
    const end = new Date();
    const start = new Date(end);

    start.setUTCFullYear(start.getUTCFullYear() - years);

    const key = `timeline:${years}:${minmag}`;
    const cached = getCached(key);

    if (cached) {
      return res.json({
        ...cached,
        cached: true
      });
    }

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region: "philippines",
      limit: 20000,
      timeoutMs: 60000
    });

    const monthly = new Map();

    for (const feature of result.data.features) {
      const timestamp = feature.properties?.time;

      if (!timestamp) continue;

      const month = getMonthKey(timestamp);

      monthly.set(
        month,
        (monthly.get(month) || 0) + 1
      );
    }

    const monthlyCounts = Array.from(monthly.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([month, count]) => ({
        month,
        label: getMonthLabel(month),
        count
      }));

    const payload = {
      source: result.source,
      generatedAt: new Date().toISOString(),
      periodYears: years,
      minimumMagnitude: minmag,
      responseLimit: result.responseLimit,
      mayBeCapped: result.mayBeCapped,
      returnedEvents: result.data.features.length,
      monthlyCounts,
      features: result.data.features
    };

    setCached(key, payload, TIMELINE_CACHE_TTL_MS);

    res.json({
      ...payload,
      cached: false
    });
  } catch (error) {
    console.error("Timeline API error:", error.message);

    res.status(502).json({
      error: "Unable to retrieve timeline data.",
      details: error.message
    });
  }
});

// ==========================================
// API: SUMMARY
// ==========================================

app.get("/api/summary", async (req, res) => {
  try {
    const days = validDays(req.query.days);
    const minmag = validMagnitude(req.query.minmag, 0);

    const end = new Date();
    const start = new Date(end.getTime() - days * 86400000);

    const key = `summary:${days}:${minmag}`;
    const cached = getCached(key);

    if (cached) {
      return res.json({
        ...cached,
        cached: true
      });
    }

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region: "philippines",
      limit: 20000
    });

    const features = result.data.features;
    const magnitudes = features
      .map(getMagnitude)
      .filter(value => value !== null);

    const largest = features.reduce((best, feature) => {
      const mag = getMagnitude(feature);

      if (mag === null) return best;

      return !best || mag > getMagnitude(best)
        ? feature
        : best;
    }, null);

    const payload = {
      source: result.source,
      generatedAt: new Date().toISOString(),
      periodDays: days,
      minimumMagnitude: minmag,
      returnedEvents: features.length,
      averageMagnitude: Number(average(magnitudes).toFixed(2)),
      largestMagnitude: largest
        ? getMagnitude(largest)
        : null,
      largestEvent: largest,
      mayBeCapped: result.mayBeCapped
    };

    setCached(key, payload, LIVE_CACHE_TTL_MS);

    res.json({
      ...payload,
      cached: false
    });
  } catch (error) {
    console.error("Summary API error:", error.message);

    res.status(502).json({
      error: "Unable to retrieve earthquake summary.",
      details: error.message
    });
  }
});

// ==========================================
// API: NCR EARTHQUAKE MONITORING
// ==========================================

app.get("/api/ncr", async (req, res) => {
  try {
    const days = validDays(req.query.days);
    const minmag = validMagnitude(req.query.minmag, 0);
    const boundaries = await loadBoundaryData();
    const end = new Date();
    const start = new Date(end.getTime() - days * 86400000);
    const key = `ncr-v172:${days}:${minmag}`;
    const cached = getCached(key);
    if (cached) return res.json({ ...cached, cached: true });

    const result = await fetchCatalog({
      start, end, minmag, region: "ncr", limit: 20000
    });

    const districtCounts = new Map(
      boundaries.ncrAreas.map(area => [area.province, 0])
    );
    const events = [];
    let screenedEventsWithinBounds = 0;
    let eventsOutsideNcrDistrictPolygons = 0;

    for (const feature of result.data.features) {
      const coordinates = getCoordinates(feature);
      if (!coordinates) continue;
      screenedEventsWithinBounds++;
      const district = boundaries.ncrAreas.find(area =>
        pointInGeometry(coordinates.lon, coordinates.lat, area.geometry)
      );
      if (!district) {
        eventsOutsideNcrDistrictPolygons++;
        continue;
      }

      districtCounts.set(district.province, (districtCounts.get(district.province) || 0) + 1);
      const properties = feature.properties || {};
      events.push({
        type: "Feature",
        id: feature.id,
        geometry: feature.geometry,
        properties: {
          ...properties,
          ncrNearestCity: {
            name: district.province,
            distanceKm: null,
            labelType: "district, not nearest city"
          },
          ncrDistrict: district.province,
          administrativeMatch: "inside_ncr_district_polygon"
        }
      });
    }

    events.sort((a, b) => (b.properties.time || 0) - (a.properties.time || 0));
    const magnitudes = events.map(feature => Number(feature.properties.mag)).filter(Number.isFinite);
    const monthly = new Map();
    for (const feature of events) {
      const timestamp = feature.properties.time;
      if (Number.isFinite(Number(timestamp))) {
        const month = getMonthKey(Number(timestamp));
        monthly.set(month, (monthly.get(month) || 0) + 1);
      }
    }

    const districtCountsList = [...districtCounts.entries()]
      .map(([district, count]) => ({ district, count }))
      .sort((a, b) => a.district.localeCompare(b.district));

    const analysis = {
      totalEvents: events.length,
      averageMagnitude: magnitudes.length ? Number(average(magnitudes).toFixed(2)) : null,
      latestEvent: events[0] || null,
      events: events.map(feature => ({
        id: feature.id,
        magnitude: feature.properties.mag,
        place: feature.properties.place,
        time: feature.properties.time,
        updated: feature.properties.updated,
        url: feature.properties.url,
        depthKm: feature.geometry.coordinates[2],
        latitude: feature.geometry.coordinates[1],
        longitude: feature.geometry.coordinates[0],
        nearestNcrCity: feature.properties.ncrDistrict,
        ncrDistrict: feature.properties.ncrDistrict,
        estimatedDistanceKm: null
      })),
      monthlyCounts: [...monthly.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([month, count]) => ({ month, label: getMonthLabel(month), count })),
      districtCounts: districtCountsList,
      screenedEventsWithinBounds,
      eventsOutsideNcrDistrictPolygons,
      geographicNote: "NCR district counts include only epicenters inside PSGC 3Q 2026 district polygons. The USGS search first uses the polygons' outer rectangular envelope; events in that envelope but outside an NCR district polygon are counted separately and are not classified as NCR epicenters. A district label identifies the polygon containing the epicenter; it does not mean the earthquake source or impact is confined to that district."
    };

    const payload = {
      source: result.source,
      generatedAt: new Date().toISOString(),
      periodDays: days,
      minimumMagnitude: minmag,
      returnedEvents: events.length,
      responseLimit: result.responseLimit,
      mayBeCapped: result.mayBeCapped,
      geographicBounds: NCR_BOUNDS,
      boundaryVersion: boundaries.quarter,
      boundarySource: boundaries.source,
      days,
      analysis,
      features: events
    };
    setCached(key, payload, NCR_CACHE_TTL_MS);
    res.json({ ...payload, cached: false });
  } catch (error) {
    console.error("V1.7.4 NCR error:", error);
    res.status(503).json({
      error: "NCR geographic screening is temporarily unavailable.",
      details: error.message
    });
  }
});

// ==========================================
// API: PHILIPPINE REGIONAL INTELLIGENCE
// ==========================================

app.get("/api/intelligence", async (req, res) => {
  try {
    const years=validYears(req.query.years,5), minmag=validMagnitude(req.query.minmag,2.5);
    const end=new Date(), start=new Date(end); start.setUTCFullYear(start.getUTCFullYear()-years);
    const key=`intelligence-v171:${years}:${minmag}`, cached=getCached(key);
    if(cached) return res.json({...cached,cached:true});
    const [boundaries,result]=await Promise.all([
      loadBoundaryData(),
      fetchCatalog({start,end,minmag,region:"philippines",limit:20000,timeoutMs:60000})
    ]);
    const analysis=buildGeographicIntelligence(result.data.features,boundaries);
    const payload={source:result.source,generatedAt:new Date().toISOString(),periodYears:years,minimumMagnitude:minmag,responseLimit:result.responseLimit,returnedEvents:result.data.features.length,mayBeCapped:result.mayBeCapped,analysis,regionalCounts:analysis.regionalCounts,provinceCounts:analysis.provinceCounts,boundaryVersion:analysis.boundaryVersion,boundarySource:analysis.boundarySource,classificationNote:analysis.classificationNote, boundaryDiagnostics:analysis.boundaryDiagnostics};
    setCached(key,payload,INTELLIGENCE_CACHE_TTL_MS); res.json({...payload,cached:false});
  } catch(error) { console.error("V1.7 intelligence error:",error); res.status(503).json({error:"Geographic intelligence is temporarily unavailable because boundary data could not be loaded.",details:error.message,boundarySource:"Philippines JSON Maps / NAMRIA / PSA / OCHA COD-AB"}); }
});

// ==========================================
// API: CSV EXPORT
// ==========================================

app.get("/api/export.csv", async (req, res) => {
  try {
    const days = validDays(req.query.days);
    const minmag = validMagnitude(req.query.minmag, 0);
    const region = req.query.region === "ncr"
      ? "ncr"
      : "philippines";

    const end = new Date();
    const start = new Date(end.getTime() - days * 86400000);

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region,
      limit: 20000
    });

    let features = result.data.features;

    if (region === "ncr") {
      const boundaries = await loadBoundaryData();
      features = features.filter(feature => {
        const coordinates = getCoordinates(feature);
        return coordinates && boundaries.ncrAreas.some(area => pointInGeometry(coordinates.lon, coordinates.lat, area.geometry));
      });
    }

    const csv = buildCsv(features);

    const filename = region === "ncr"
      ? "cyxhunter-ncr-earthquakes.csv"
      : "cyxhunter-philippines-earthquakes.csv";

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${filename}"`
    );

    res.setHeader("X-Data-Source", "USGS FDSN Event Web Service");
    res.setHeader(
      "X-Returned-Events",
      String(features.length)
    );
    res.setHeader(
      "X-May-Be-Capped",
      String(result.mayBeCapped)
    );

    res.send("\uFEFF" + csv);
  } catch (error) {
    console.error("CSV export error:", error.message);

    res.status(502).json({
      error: "Unable to generate earthquake CSV export.",
      details: error.message
    });
  }
});

// ==========================================
// FRONTEND FALLBACK
// ==========================================

app.get("*", (_req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

// ==========================================
// SERVER START
// ==========================================

app.listen(PORT, () => {
  console.log(
    `Cyxhunter Earthquake Pulse V2.5.7 running on port ${PORT}`
  );
});
