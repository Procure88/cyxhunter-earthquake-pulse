
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const HISTORY_CACHE_TTL_MS = 60 * 60 * 1000;
const PATTERN_CACHE_TTL_MS = 60 * 60 * 1000;
const TIMELINE_CACHE_TTL_MS = 60 * 60 * 1000;

const cache = new Map();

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

  const url =
    `https://earthquake.usgs.gov/fdsnws/event/1/query?${params.toString()}`;

  const response = await fetch(url, {
    headers: {
      "User-Agent": "CyxhunterEarthquakePulse/1.3 (public seismic monitoring, heatmap, and timeline dashboard)"
    },
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    throw new Error(`USGS service returned HTTP ${response.status}`);
  }

  const raw = await response.json();

  return {
    url,
    features: Array.isArray(raw.features) ? raw.features : []
  };
}

// ==========================================
// LIVE EARTHQUAKE DATA
// ==========================================

async function getEarthquakes({ region, days, minmag }) {
  const key = `live:${region}:${days}:${minmag}`;

  const cached = cache.get(key);

  if (cached && Date.now() - cached.savedAt < LIVE_CACHE_TTL_MS) {
    return { ...cached.data, cached: true };
  }

  const end = new Date();
  const start = new Date(end.getTime() - days * 86400000);

  const result = await fetchCatalog({
    start,
    end,
    minmag,
    region
  });

  const data = {
    source: "USGS FDSN Event Web Service",
    sourceUrl: result.url,
    generatedAt: new Date().toISOString(),
    query: {
      region,
      days,
      minMagnitude: minmag
    },
    count: result.features.length,
    features: result.features
  };

  cache.set(key, {
    savedAt: Date.now(),
    data
  });

  return { ...data, cached: false };
}

// ==========================================
// HISTORICAL EARTHQUAKE ANALYSIS
// ==========================================

function buildHistoricalAnalysis(features, years, minmag) {
  const monthly = new Map();

  const magnitudeBands = {
    "0.0–1.9": 0,
    "2.0–2.9": 0,
    "3.0–3.9": 0,
    "4.0–4.9": 0,
    "5.0–5.9": 0,
    "6.0+": 0
  };

  const depthBands = {
    "0–10 km": 0,
    "10–35 km": 0,
    "35–70 km": 0,
    "70–300 km": 0,
    "300+ km": 0,
    "Unknown": 0
  };

  const places = new Map();

  let magnitudeTotal = 0;
  let magnitudeCount = 0;
  let deepest = null;
  let shallowest = null;

  for (const feature of features) {
    const props = feature.properties || {};
    const coords = feature.geometry?.coordinates || [];

    const mag = Number(props.mag);
    const depth = Number(coords[2]);

    if (Number.isFinite(mag)) {
      magnitudeTotal += mag;
      magnitudeCount++;

      if (mag < 2) magnitudeBands["0.0–1.9"]++;
      else if (mag < 3) magnitudeBands["2.0–2.9"]++;
      else if (mag < 4) magnitudeBands["3.0–3.9"]++;
      else if (mag < 5) magnitudeBands["4.0–4.9"]++;
      else if (mag < 6) magnitudeBands["5.0–5.9"]++;
      else magnitudeBands["6.0+"]++;
    }

    if (Number.isFinite(depth)) {
      const band =
        depth <= 10 ? "0–10 km" :
        depth <= 35 ? "10–35 km" :
        depth <= 70 ? "35–70 km" :
        depth <= 300 ? "70–300 km" :
        "300+ km";

      depthBands[band]++;

      if (deepest === null || depth > deepest.depth) {
        deepest = {
          depth,
          place: props.place || "Unknown"
        };
      }

      if (shallowest === null || depth < shallowest.depth) {
        shallowest = {
          depth,
          place: props.place || "Unknown"
        };
      }
    } else {
      depthBands.Unknown++;
    }

    if (props.time) {
      const date = new Date(props.time);

      const month =
        `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;

      monthly.set(month, (monthly.get(month) || 0) + 1);
    }

    if (props.place) {
      places.set(
        props.place,
        (places.get(props.place) || 0) + 1
      );
    }
  }

  const sortedPlaces = [...places.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([place, count]) => ({ place, count }));

  const monthlyCounts = [...monthly.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, count]) => ({ month, count }));

  return {
    periodYears: years,
    minimumMagnitude: minmag,
    returnedEvents: features.length,

    averageMagnitude: magnitudeCount
      ? Number((magnitudeTotal / magnitudeCount).toFixed(2))
      : null,

    magnitudeBands: Object.entries(magnitudeBands)
      .map(([band, count]) => ({ band, count })),

    depthBands: Object.entries(depthBands)
      .map(([band, count]) => ({ band, count })),

    monthlyCounts,
    mostFrequentCatalogPlaceLabels: sortedPlaces,
    deepestRecordedEvent: deepest,
    shallowestRecordedEvent: shallowest,

    note: "Descriptive analysis of events returned by the USGS catalog. Place labels are catalog descriptions, not fault or hazard zones. Results may be incomplete when the query reaches the 20,000-event response cap. Historical frequency does not predict the timing, location, or magnitude of a future earthquake."
  };
}

// ==========================================
// DISTANCE CALCULATION
// ==========================================

function haversineKm(a, b) {
  const rad = d => d * Math.PI / 180;

  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);

  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) *
    Math.cos(rad(b.lat)) *
    Math.sin(dLon / 2) ** 2;

  return 6371 * 2 * Math.atan2(
    Math.sqrt(x),
    Math.sqrt(1 - x)
  );
}

// ==========================================
// NORMALIZE EARTHQUAKE RECORDS
// ==========================================

function getEventRows(features) {
  return features.map(f => {
    const p = f.properties || {};
    const c = f.geometry?.coordinates || [];

    return {
      id: String(
        f.id ||
        p.code ||
        `${p.time}-${c[1]}-${c[0]}`
      ),

      time: Number(p.time),
      mag: Number(p.mag),
      lat: Number(c[1]),
      lon: Number(c[0]),
      depth: Number(c[2]),
      place: String(p.place || "Unknown location"),
      url: p.url || "https://earthquake.usgs.gov/"
    };
  }).filter(e =>
    Number.isFinite(e.time) &&
    Number.isFinite(e.mag) &&
    Number.isFinite(e.lat) &&
    Number.isFinite(e.lon)
  );
}

// ==========================================
// V1.3 SEISMIC PATTERN DETECTION ENGINE
// ==========================================

function analyzePatterns(features, windowDays, years, minmag) {
  const events = getEventRows(features)
    .sort((a, b) => a.time - b.time);

  const now = Date.now();
  const windowMs = windowDays * 86400000;
  const recentStart = now - windowMs;

  const recent = events.filter(e => e.time >= recentStart);
  const baseline = events.filter(e => e.time < recentStart);

  const baselineDays = Math.max(
    1,
    years * 365.2425 - windowDays
  );

  const expectedRecent =
    baseline.length / baselineDays * windowDays;

  const rateRatio = expectedRecent > 0
    ? recent.length / expectedRecent
    : null;

  const poissonZ = expectedRecent > 0
    ? (recent.length - expectedRecent) / Math.sqrt(expectedRecent)
    : null;

  // ----------------------------------------
  // UNUSUAL ACTIVITY SCREENING
  // ----------------------------------------

  let activityStatus = "Insufficient baseline";

  let activityExplanation =
    "Not enough baseline events are available to compare the selected recent window.";

  if (baseline.length >= 30 && expectedRecent >= 5) {
    if (poissonZ >= 3 && rateRatio >= 1.5) {
      activityStatus = "Higher-than-baseline frequency";

      activityExplanation =
        "The selected recent window contains more catalog events than the simple historical-rate baseline. This is a statistical flag, not a forecast or warning.";

    } else if (poissonZ <= -2) {
      activityStatus = "Lower-than-baseline frequency";

      activityExplanation =
        "The selected recent window contains fewer catalog events than the simple historical-rate baseline. This is descriptive and may reflect catalog completeness or reporting variation.";

    } else {
      activityStatus = "Within baseline range";

      activityExplanation =
        "The selected recent window does not cross the simple statistical flag thresholds used by this release.";
    }
  }

  // ----------------------------------------
  // EARTHQUAKE CLUSTER DETECTION
  // ----------------------------------------

  // Screening rule:
  // At least 3 events within 50 km and 7 days
  // of a seed event.

  const clusterCandidates = recent
    .slice()
    .sort((a, b) => b.mag - a.mag);

  const clusters = [];
  const assigned = new Set();

  for (const seed of clusterCandidates) {
    if (assigned.has(seed.id)) continue;

    const members = recent.filter(e =>
      !assigned.has(e.id) &&
      Math.abs(e.time - seed.time) <= 7 * 86400000 &&
      haversineKm(seed, e) <= 50
    );

    if (members.length < 3) continue;

    members.forEach(e => assigned.add(e.id));

    const maxEvent = members.reduce(
      (best, e) => e.mag > best.mag ? e : best,
      members[0]
    );

    clusters.push({
      eventCount: members.length,

      strongestMagnitude: Number(
        maxEvent.mag.toFixed(1)
      ),

      strongestEventPlace: maxEvent.place,

      startTime: new Date(
        Math.min(...members.map(e => e.time))
      ).toISOString(),

      endTime: new Date(
        Math.max(...members.map(e => e.time))
      ).toISOString(),

      center: {
        latitude: Number(
          (
            members.reduce((s, e) => s + e.lat, 0) /
            members.length
          ).toFixed(3)
        ),

        longitude: Number(
          (
            members.reduce((s, e) => s + e.lon, 0) /
            members.length
          ).toFixed(3)
        )
      },

      method:
        "At least 3 catalog events within 50 km and 7 days of the seed event"
    });
  }

  // ----------------------------------------
  // REGIONAL ACTIVITY COMPARISON
  // ----------------------------------------

  const regions = [
    {
      name: "Northern Luzon",
      minLat: 16.0,
      maxLat: 21.6,
      minLon: 119.0,
      maxLon: 127.1
    },
    {
      name: "Central Luzon",
      minLat: 13.0,
      maxLat: 16.0,
      minLon: 119.0,
      maxLon: 124.5
    },
    {
      name: "Southern Luzon & Bicol",
      minLat: 11.5,
      maxLat: 13.0,
      minLon: 120.0,
      maxLon: 127.1
    },
    {
      name: "Visayas",
      minLat: 9.0,
      maxLat: 11.5,
      minLon: 122.0,
      maxLon: 127.1
    },
    {
      name: "Mindanao",
      minLat: 4.5,
      maxLat: 9.0,
      minLon: 119.0,
      maxLon: 127.1
    },
    {
      name: "West Philippine Sea & Palawan",
      minLat: 4.5,
      maxLat: 13.0,
      minLon: 116.0,
      maxLon: 122.0
    }
  ];

  const regionalCounts = regions.map(r => ({
    region: r.name,

    recentEvents: recent.filter(e =>
      e.lat >= r.minLat &&
      e.lat < r.maxLat &&
      e.lon >= r.minLon &&
      e.lon < r.maxLon
    ).length,

    baselineEvents: baseline.filter(e =>
      e.lat >= r.minLat &&
      e.lat < r.maxLat &&
      e.lon >= r.minLon &&
      e.lon < r.maxLon
    ).length
  }));

  // ----------------------------------------
  // MONTHLY EARTHQUAKE FREQUENCY
  // ----------------------------------------

  const monthly = new Map();

  for (const e of events) {
    const d = new Date(e.time);

    const key =
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;

    monthly.set(
      key,
      (monthly.get(key) || 0) + 1
    );
  }

  const monthlyCounts = [...monthly.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, count]) => ({
      month,
      count
    }));

  // ----------------------------------------
  // RECENT MAGNITUDE ANALYSIS
  // ----------------------------------------

  const recentMagnitudes = recent.map(e => e.mag);

  const meanRecentMagnitude = recentMagnitudes.length
    ? recentMagnitudes.reduce((s, n) => s + n, 0) /
      recentMagnitudes.length
    : null;

  // ----------------------------------------
  // FINAL ANALYSIS RESULT
  // ----------------------------------------

  return {
    periodYears: years,
    windowDays,
    minimumMagnitude: minmag,

    returnedEvents: events.length,
    recentWindowEvents: recent.length,
    baselineEvents: baseline.length,

    activity: {
      status: activityStatus,
      recentCount: recent.length,

      expectedCount: Number(
        expectedRecent.toFixed(2)
      ),

      rateRatio: rateRatio === null
        ? null
        : Number(rateRatio.toFixed(2)),

      zScore: poissonZ === null
        ? null
        : Number(poissonZ.toFixed(2)),

      explanation: activityExplanation,

      method:
        "Simple Poisson-rate comparison against the earlier part of the selected catalog period; minimum 30 baseline events and 5 expected recent events."
    },

    clusters: clusters.slice(0, 15),
    clusterCount: clusters.length,

    regionalCounts,
    monthlyCounts,

    averageRecentMagnitude:
      meanRecentMagnitude === null
        ? null
        : Number(meanRecentMagnitude.toFixed(2)),

    limitations: [
      "Clusters are screening groups defined by this dashboard's 50 km / 7 day rule; they are not official aftershock sequences or fault segments.",

      "Regional boundaries are broad rectangular dashboard bins, not PHIVOLCS tectonic, fault, or administrative hazard zones.",

      "The activity flag is a simple statistical comparison, not a validated earthquake forecast, warning, or prediction.",

      "USGS catalog completeness, magnitude thresholds, reporting practices, and the 20,000-event response cap can affect results."
    ]
  };
}

// ==========================================
// HEALTH CHECK
// ==========================================

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    app: "Cyxhunter Earthquake Pulse",
    version: "1.4.0",
    time: new Date().toISOString()
  });
});

// ==========================================
// LIVE EARTHQUAKE API
// ==========================================

app.get("/api/earthquakes", async (req, res) => {
  const region =
    req.query.region === "world"
      ? "world"
      : "philippines";

  const days = validDays(req.query.days);
  const minmag = validMagnitude(req.query.minmag, 0);

  try {
    const data = await getEarthquakes({
      region,
      days,
      minmag
    });

    res.set("Cache-Control", "public, max-age=60");
    res.json(data);

  } catch (error) {
    console.error(
      "Live earthquake request failed:",
      error.message
    );

    res.status(502).json({
      error: "Earthquake data is temporarily unavailable."
    });
  }
});

// ==========================================
// HISTORICAL ANALYSIS API
// ==========================================

app.get("/api/history", async (req, res) => {
  const years = validYears(req.query.years);
  const minmag = validMagnitude(req.query.minmag, 2.5);

  const key = `history:${years}:${minmag}`;

  const cached = cache.get(key);

  if (
    cached &&
    Date.now() - cached.savedAt < HISTORY_CACHE_TTL_MS
  ) {
    return res.json({
      ...cached.data,
      cached: true
    });
  }

  try {
    const end = new Date();
    const start = new Date(end);

    start.setUTCFullYear(
      start.getUTCFullYear() - years
    );

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region: "philippines",
      limit: 20000,
      timeoutMs: 60000
    });

    const analysis = buildHistoricalAnalysis(
      result.features,
      years,
      minmag
    );

    const data = {
      source: "USGS FDSN Event Web Service",
      sourceUrl: result.url,
      generatedAt: new Date().toISOString(),
      cached: false,
      responseLimit: 20000,
      mayBeCapped: result.features.length >= 20000,
      analysis
    };

    cache.set(key, {
      savedAt: Date.now(),
      data
    });

    res.set("Cache-Control", "public, max-age=300");
    res.json(data);

  } catch (error) {
    console.error(
      "Historical earthquake request failed:",
      error.message
    );

    res.status(502).json({
      error:
        "Historical earthquake analysis is temporarily unavailable. Try a shorter period or a higher minimum magnitude."
    });
  }
});

// ==========================================
// V1.3 SEISMIC PATTERN ANALYSIS API
// ==========================================

app.get("/api/patterns", async (req, res) => {
  const years = validYears(req.query.years);
  const minmag = validMagnitude(req.query.minmag, 2.5);
  const windowDays = validWindowDays(req.query.windowDays);

  const key =
    `patterns:${years}:${minmag}:${windowDays}`;

  const cached = cache.get(key);

  if (
    cached &&
    Date.now() - cached.savedAt < PATTERN_CACHE_TTL_MS
  ) {
    return res.json({
      ...cached.data,
      cached: true
    });
  }

  try {
    const end = new Date();
    const start = new Date(end);

    start.setUTCFullYear(
      start.getUTCFullYear() - years
    );

    const result = await fetchCatalog({
      start,
      end,
      minmag,
      region: "philippines",
      limit: 20000,
      timeoutMs: 60000
    });

    const analysis = analyzePatterns(
      result.features,
      windowDays,
      years,
      minmag
    );

    const data = {
      source: "USGS FDSN Event Web Service",
      generatedAt: new Date().toISOString(),
      cached: false,
      responseLimit: 20000,
      mayBeCapped: result.features.length >= 20000,
      analysis
    };

    cache.set(key, {
      savedAt: Date.now(),
      data
    });

    res.set("Cache-Control", "public, max-age=300");
    res.json(data);

  } catch (error) {
    console.error(
      "Seismic pattern analysis failed:",
      error.message
    );

    res.status(502).json({
      error:
        "Seismic pattern analysis is temporarily unavailable. Try a shorter period or a higher minimum magnitude."
    });
  }
});

// ==========================================
// V1.4 HISTORICAL TIMELINE / HEATMAP API
// ==========================================

app.get("/api/timeline", async (req, res) => {
  const years = validYears(req.query.years);
  const minmag = validMagnitude(req.query.minmag, 2.5);
  const key = `timeline:${years}:${minmag}`;
  const cached = cache.get(key);

  if (cached && Date.now() - cached.savedAt < TIMELINE_CACHE_TTL_MS) {
    return res.json({ ...cached.data, cached: true });
  }

  try {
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

    const monthly = new Map();

    for (const feature of result.features) {
      const props = feature.properties || {};
      if (!props.time) continue;

      const date = new Date(props.time);

      const month =
        `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;

      monthly.set(month, (monthly.get(month) || 0) + 1);
    }

    const data = {
      source: "USGS FDSN Event Web Service",
      generatedAt: new Date().toISOString(),
      cached: false,
      periodYears: years,
      minimumMagnitude: minmag,
      responseLimit: 20000,
      mayBeCapped: result.features.length >= 20000,
      returnedEvents: result.features.length,

      monthlyCounts: [...monthly.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, count]) => ({ month, count })),

      features: result.features
    };

    cache.set(key, { savedAt: Date.now(), data });

    res.set("Cache-Control", "public, max-age=300");
    res.json(data);

  } catch (error) {
    console.error(
      "Earthquake timeline request failed:",
      error.message
    );

    res.status(502).json({
      error:
        "Historical earthquake timeline is temporarily unavailable. Try a shorter period or a higher minimum magnitude."
    });
  }
});

// ==========================================
// EARTHQUAKE SUMMARY API
// ==========================================

app.get("/api/summary", async (req, res) => {
  const days = validDays(req.query.days);

  try {
    const data = await getEarthquakes({
      region: "philippines",
      days,
      minmag: 0
    });

    const events = data.features.map(
      f => f.properties || {}
    );

    const magnitudes = events
      .map(e => Number(e.mag))
      .filter(Number.isFinite);

    const average = magnitudes.length
      ? magnitudes.reduce((a, b) => a + b, 0) /
        magnitudes.length
      : null;

    const largest = events.reduce(
      (best, e) =>
        !best || Number(e.mag) > Number(best.mag)
          ? e
          : best,
      null
    );

    const byDay = {};

    events.forEach(e => {
      if (e.time) {
        const day = new Date(e.time)
          .toISOString()
          .slice(0, 10);

        byDay[day] = (byDay[day] || 0) + 1;
      }
    });

    res.json({
      periodDays: days,
      totalEvents: events.length,

      averageMagnitude: average === null
        ? null
        : Number(average.toFixed(2)),

      largestEvent: largest
        ? {
            magnitude: largest.mag,
            place: largest.place,
            time: largest.time,
            url: largest.url
          }
        : null,

      dailyCounts: Object.entries(byDay)
        .sort(([a], [b]) => a.localeCompare(b)),

      note:
        "This is a summary of recorded events, not a prediction of future earthquakes.",

      generatedAt: new Date().toISOString()
    });

  } catch (error) {
    res.status(502).json({
      error:
        "Unable to calculate the seismic activity summary."
    });
  }
});

// ==========================================
// WEBSITE ROUTE
// ==========================================

app.get("*", (_req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

// ==========================================
// START SERVER
// ==========================================

app.listen(PORT, () => {
  console.log(
    `Cyxhunter Earthquake Pulse v1.4.0 running on port ${PORT}`
  );
});
