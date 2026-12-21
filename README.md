# Cyxhunter Earthquake Pulse v1.0

A free, public earthquake-monitoring dashboard using the USGS FDSN Earthquake Catalog.

## Included in v1.0

- Philippine and worldwide earthquake catalog queries
- Interactive Leaflet map
- Magnitude, time-period, and region filters
- Event list with magnitude, location, depth, time, and USGS detail links
- Basic descriptive statistics
- Five-minute server-side data cache
- No API key and no paid AI service required

## Important scientific limitation

This version monitors recorded earthquakes and summarizes observed activity. It does **not** predict future earthquake dates, times, epicenters, or magnitudes. A later forecasting release must use validated statistical methods and clearly communicate uncertainty. Event clustering alone must never be presented as proof that a major earthquake is imminent.

## Run locally

Requirements: Node.js 20 or newer.

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Deploy to Render

1. Create a new GitHub repository and upload the contents of this folder.
2. In Render, create a new **Web Service** connected to that repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Runtime: Node.js.
6. No environment variables or API keys are required.

Free hosting availability and sleep/resource limits depend on Render's current plan.

## Data source

USGS FDSN Event Web Service:
https://earthquake.usgs.gov/fdsnws/event/1/

USGS GeoJSON feeds:
https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php

Philippine official earthquake information:
https://www.phivolcs.dost.gov.ph/

## Next planned development

- Persistent historical event database
- PHIVOLCS bulletin ingestion, subject to permitted access and source validation
- Fault and seismic hazard layers from authoritative geospatial datasets
- Regional baseline-rate and probability models
- Validated aftershock forecasting
- Alert configuration and public bulletin generator
