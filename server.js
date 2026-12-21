const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map();

app.disable("x-powered-by");
app.use(express.static(path.join(__dirname, "public")));

const REGIONS = {
  philippines: { minlatitude: 4.5, maxlatitude: 21.5, minlongitude: 116, maxlongitude: 127 },
  world: {}
};

function validDays(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : 7;
}

function validMagnitude(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 9.9 ? n : 1;
}

async function getEarthquakes({ region, days, minmag }) {
  const key = `${region}:${days}:${minmag}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.savedAt < CACHE_TTL_MS) {
    return { ...cached.data, cached: true };
  }

  const end = new Date();
  const start = new Date(end.getTime() - days * 86400000);
  const params = new URLSearchParams({
    format: "geojson",
    starttime: start.toISOString(),
    endtime: end.toISOString(),
    minmagnitude: String(minmag),
    orderby: "time",
    limit: "20000"
  });

  if (region === "philippines") {
    Object.entries(REGIONS.philippines).forEach(([k, v]) => params.set(k, String(v)));
  }

  const url = `https://earthquake.usgs.gov/fdsnws/event/1/query?${params.toString()}`;
  const response = await fetch(url, {
    headers: { "User-Agent": "CyxhunterEarthquakePulse/1.0 (public seismic information dashboard)" },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error(`USGS service returned HTTP ${response.status}`);
  }

  const raw = await response.json();
  const features = Array.isArray(raw.features) ? raw.features : [];
  const data = {
    source: "USGS FDSN Event Web Service",
    sourceUrl: url,
    generatedAt: new Date().toISOString(),
    query: { region, days, minMagnitude: minmag },
    count: features.length,
    features
  };

  cache.set(key, { savedAt: Date.now(), data });
  return { ...data, cached: false };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, app: "Cyxhunter Earthquake Pulse", version: "1.0.0", time: new Date().toISOString() });
});

app.get("/api/earthquakes", async (req, res) => {
  const region = req.query.region === "world" ? "world" : "philippines";
  const days = validDays(req.query.days);
  const minmag = validMagnitude(req.query.minmag);

  try {
    const data = await getEarthquakes({ region, days, minmag });
    res.set("Cache-Control", "public, max-age=60");
    res.json(data);
  } catch (error) {
    res.status(502).json({
      error: "Earthquake data is temporarily unavailable.",
      detail: process.env.NODE_ENV === "development" ? error.message : undefined
    });
  }
});

app.get("/api/summary", async (req, res) => {
  const days = validDays(req.query.days);
  try {
    const data = await getEarthquakes({ region: "philippines", days, minmag: 0 });
    const events = data.features.map(f => f.properties || {});
    const magnitudes = events.map(e => Number(e.mag)).filter(Number.isFinite);
    const average = magnitudes.length ? magnitudes.reduce((a, b) => a + b, 0) / magnitudes.length : null;
    const largest = events.reduce((best, e) => !best || Number(e.mag) > Number(best.mag) ? e : best, null);

    const byDay = {};
    events.forEach(e => {
      if (!e.time) return;
      const day = new Date(e.time).toISOString().slice(0, 10);
      byDay[day] = (byDay[day] || 0) + 1;
    });

    res.json({
      periodDays: days,
      totalEvents: events.length,
      averageMagnitude: average === null ? null : Number(average.toFixed(2)),
      largestEvent: largest ? {
        magnitude: largest.mag,
        place: largest.place,
        time: largest.time,
        url: largest.url
      } : null,
      dailyCounts: Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)),
      note: "This is a summary of recorded events, not a prediction of future earthquakes.",
      generatedAt: new Date().toISOString()
    });
  } catch (error) {
    res.status(502).json({ error: "Unable to calculate the seismic activity summary." });
  }
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`Cyxhunter Earthquake Pulse running on port ${PORT}`);
});
