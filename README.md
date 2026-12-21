# Cyxhunter Earthquake Pulse v1.2

Free public earthquake monitoring and descriptive historical seismic analysis for the Philippines, using the USGS FDSN Event Web Service.

## Features
- Live earthquake catalog map and filters.
- Historical USGS catalog analysis for 1, 5, 10, 20, or 30 years.
- Monthly event counts, magnitude bands, depth bands, and frequent catalog place labels.
- Server-side caching to reduce repeated requests.
- No API key, paid AI API, or paid data subscription required.

## Run locally
Requires Node.js 20 or newer.
```bash
npm install
npm start
```
Open http://localhost:3000.

## Render
Build command: `npm install`
Start command: `npm start`
No environment variables required. Keep Root Directory blank when the repository root contains `server.js`, `package.json`, and `public/`.

## Data and limitations
Historical results are queried from the USGS FDSN Event Web Service when requested and cached in server memory for up to one hour. This is not a permanent historical database. Each history query is capped at 20,000 returned events; the interface warns when that limit is reached. The default minimum magnitude is M2.5 to keep long-period queries manageable. Catalog completeness varies by time, location, magnitude, and reporting practices. Place labels are catalog descriptions, not fault zones or risk rankings.

Historical frequency, clusters, and magnitude distributions are descriptive only. They cannot reliably predict the date, time, location, or magnitude of a future earthquake. This is not an official warning system. Follow DOST-PHIVOLCS and local authorities for official information.

## Sources
- USGS FDSN Event Web Service: https://earthquake.usgs.gov/fdsnws/event/1/
- DOST-PHIVOLCS: https://www.phivolcs.dost.gov.ph/
