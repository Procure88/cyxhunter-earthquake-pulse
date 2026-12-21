const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const HISTORY_CACHE_TTL_MS = 60 * 60 * 1000;
const cache = new Map();

app.disable("x-powered-by");
app.use(express.static(path.join(__dirname, "public")));

const REGIONS = {
  philippines: { minlatitude: 4.5, maxlatitude: 21.5, minlongitude: 116, maxlongitude: 127 }
};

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

async function fetchCatalog({ start, end, minmag, region = "philippines", limit = 20000, timeoutMs = 30000 }) {
  const params = new URLSearchParams({
    format: "geojson", starttime: start.toISOString(), endtime: end.toISOString(),
    minmagnitude: String(minmag), orderby: "time", limit: String(limit)
  });
  if (region === "philippines") {
    Object.entries(REGIONS.philippines).forEach(([key, value]) => params.set(key, String(value)));
  }
  const url = `https://earthquake.usgs.gov/fdsnws/event/1/query?${params.toString()}`;
  const response = await fetch(url, {
    headers: { "User-Agent": "CyxhunterEarthquakePulse/1.2 (public seismic information dashboard)" },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`USGS service returned HTTP ${response.status}`);
  const raw = await response.json();
  return { url, features: Array.isArray(raw.features) ? raw.features : [] };
}

async function getEarthquakes({ region, days, minmag }) {
  const key = `live:${region}:${days}:${minmag}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.savedAt < LIVE_CACHE_TTL_MS) return { ...cached.data, cached: true };
  const end = new Date();
  const start = new Date(end.getTime() - days * 86400000);
  const result = await fetchCatalog({ start, end, minmag, region });
  const data = {
    source: "USGS FDSN Event Web Service", sourceUrl: result.url,
    generatedAt: new Date().toISOString(), query: { region, days, minMagnitude: minmag },
    count: result.features.length, features: result.features
  };
  cache.set(key, { savedAt: Date.now(), data });
  return { ...data, cached: false };
}

function buildHistoricalAnalysis(features, years, minmag) {
  const monthly = new Map();
  const magnitudeBands = { "0.0–1.9": 0, "2.0–2.9": 0, "3.0–3.9": 0, "4.0–4.9": 0, "5.0–5.9": 0, "6.0+": 0 };
  const depthBands = { "0–10 km": 0, "10–35 km": 0, "35–70 km": 0, "70–300 km": 0, "300+ km": 0, "Unknown": 0 };
  const places = new Map();
  let magnitudeTotal = 0, magnitudeCount = 0, deepest = null, shallowest = null;

  for (const feature of features) {
    const props = feature.properties || {};
    const coords = feature.geometry?.coordinates || [];
    const mag = Number(props.mag);
    const depth = Number(coords[2]);
    if (Number.isFinite(mag)) {
      magnitudeTotal += mag; magnitudeCount++;
      if (mag < 2) magnitudeBands["0.0–1.9"]++;
      else if (mag < 3) magnitudeBands["2.0–2.9"]++;
      else if (mag < 4) magnitudeBands["3.0–3.9"]++;
      else if (mag < 5) magnitudeBands["4.0–4.9"]++;
      else if (mag < 6) magnitudeBands["5.0–5.9"]++;
      else magnitudeBands["6.0+"]++;
    }
    if (Number.isFinite(depth)) {
      const band = depth <= 10 ? "0–10 km" : depth <= 35 ? "10–35 km" : depth <= 70 ? "35–70 km" : depth <= 300 ? "70–300 km" : "300+ km";
      depthBands[band]++;
      if (deepest === null || depth > deepest.depth) deepest = { depth, place: props.place || "Unknown" };
      if (shallowest === null || depth < shallowest.depth) shallowest = { depth, place: props.place || "Unknown" };
    } else depthBands.Unknown++;
    if (props.time) {
      const date = new Date(props.time);
      const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth()+1).padStart(2,"0")}`;
      monthly.set(month, (monthly.get(month) || 0) + 1);
    }
    if (props.place) places.set(props.place, (places.get(props.place) || 0) + 1);
  }

  const sortedPlaces = [...places.entries()].sort((a,b) => b[1]-a[1]).slice(0,10).map(([place,count]) => ({ place,count }));
  const monthlyCounts = [...monthly.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([month,count]) => ({ month,count }));
  return {
    periodYears: years, minimumMagnitude: minmag, returnedEvents: features.length,
    averageMagnitude: magnitudeCount ? Number((magnitudeTotal / magnitudeCount).toFixed(2)) : null,
    magnitudeBands: Object.entries(magnitudeBands).map(([band,count]) => ({ band,count })),
    depthBands: Object.entries(depthBands).map(([band,count]) => ({ band,count })),
    monthlyCounts, mostFrequentCatalogPlaceLabels: sortedPlaces,
    deepestRecordedEvent: deepest, shallowestRecordedEvent: shallowest,
    note: "Descriptive analysis of events returned by the USGS catalog. Place labels are catalog descriptions, not fault or hazard zones. Results may be incomplete when the query reaches the 20,000-event response cap. Historical frequency does not predict the timing, location, or magnitude of a future earthquake."
  };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, app: "Cyxhunter Earthquake Pulse", version: "1.2.0", time: new Date().toISOString() });
});

app.get("/api/earthquakes", async (req, res) => {
  const region = req.query.region === "world" ? "world" : "philippines";
  const days = validDays(req.query.days);
  const minmag = validMagnitude(req.query.minmag, 0);
  try {
    const data = await getEarthquakes({ region, days, minmag });
    res.set("Cache-Control", "public, max-age=60");
    res.json(data);
  } catch (error) {
    console.error("Live earthquake request failed:", error.message);
    res.status(502).json({ error: "Earthquake data is temporarily unavailable." });
  }
});

app.get("/api/history", async (req, res) => {
  const years = validYears(req.query.years);
  const minmag = validMagnitude(req.query.minmag, 2.5);
  const key = `history:${years}:${minmag}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.savedAt < HISTORY_CACHE_TTL_MS) {
    return res.json({ ...cached.data, cached: true });
  }
  try {
    const end = new Date();
    const start = new Date(end);
    start.setUTCFullYear(start.getUTCFullYear() - years);
    const result = await fetchCatalog({ start, end, minmag, region: "philippines", limit: 20000, timeoutMs: 60000 });
    const analysis = buildHistoricalAnalysis(result.features, years, minmag);
    const data = {
      source: "USGS FDSN Event Web Service", sourceUrl: result.url,
      generatedAt: new Date().toISOString(), cached: false,
      responseLimit: 20000, mayBeCapped: result.features.length >= 20000,
      analysis
    };
    cache.set(key, { savedAt: Date.now(), data });
    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (error) {
    console.error("Historical earthquake request failed:", error.message);
    res.status(502).json({ error: "Historical earthquake analysis is temporarily unavailable. Try a shorter period or a higher minimum magnitude." });
  }
});

app.get("/api/summary", async (req, res) => {
  const days = validDays(req.query.days);
  try {
    const data = await getEarthquakes({ region: "philippines", days, minmag: 0 });
    const events = data.features.map(f => f.properties || {});
    const magnitudes = events.map(e => Number(e.mag)).filter(Number.isFinite);
    const average = magnitudes.length ? magnitudes.reduce((a,b) => a+b,0) / magnitudes.length : null;
    const largest = events.reduce((best,e) => !best || Number(e.mag) > Number(best.mag) ? e : best, null);
    const byDay = {};
    events.forEach(e => { if (e.time) { const day = new Date(e.time).toISOString().slice(0,10); byDay[day]=(byDay[day]||0)+1; } });
    res.json({ periodDays: days, totalEvents: events.length, averageMagnitude: average === null ? null : Number(average.toFixed(2)),
      largestEvent: largest ? { magnitude: largest.mag, place: largest.place, time: largest.time, url: largest.url } : null,
      dailyCounts: Object.entries(byDay).sort(([a],[b]) => a.localeCompare(b)),
      note: "This is a summary of recorded events, not a prediction of future earthquakes.", generatedAt: new Date().toISOString() });
  } catch (error) { res.status(502).json({ error: "Unable to calculate the seismic activity summary." }); }
});

app.get("*", (_req,res) => res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT, () => console.log(`Cyxhunter Earthquake Pulse v1.2.0 running on port ${PORT}`));
