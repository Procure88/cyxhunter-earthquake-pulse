CYXHUNTER EARTHQUAKE PULSE V2.4.7

DEPLOYMENT
1. Download and extract this ZIP.
2. Replace the files in the GitHub repository with the matching files from this package.
3. Keep package.json unchanged.
4. Commit and push to the main branch.
5. Wait for Render to finish deploying.
6. Open /api/health and confirm version is 2.4.7.

V2.4.7 CHANGES
- Adds a browser-loaded global tectonic plate-boundary overlay using the HIFLD Next GeoJSON download.
- The overlay appears on the live earthquake map, timeline map and historical map.
- Adds controls to load or hide the overlay.
- Removes the old Render-side ArcGIS network diagnostic workflow from the visible panel.
- Existing earthquake monitoring, timeline, historical catalog, sequence identification, magnitude-frequency analysis, regional recurrence screening, CSV exports and maps are retained from V2.4.6.

DATA SOURCE AND LIMITATIONS
- Dataset title: Plate Boundaries; producer: U.S. Geological Survey (USGS); host: HIFLD Next / Public Environmental Data Partners.
- Published metadata reports 1,175 features, issue date 2024-08-27 and latest source activity 2025-04-08.
- Dataset page: https://hifld.publicenvirodata.org/collections/hifld/datasets/plate-boundaries/files/plate-boundaries
- Direct GeoJSON: https://hifld.publicenvirodata.org/storage/hifld/plate-boundaries/plate-boundaries/v1.0.0/geojson/plate-boundaries-geojson.geojson
- The GeoJSON is downloaded by each visitor's browser. Loading therefore depends on the external host being available and allowing browser cross-origin (CORS) access. If the browser blocks the request, the overlay will not load; all other dashboard functions remain available.
- Philippine active-fault and trench layers are not included. The V2.4.6 diagnostics showed these official GIS services timing out from Render, and no official replacement dataset has been obtained.
- Plate-boundary traces are tectonic context only, not active-fault mapping, complete earthquake source-zone polygons, hazard maps, or earthquake predictions.
- Regional recurrence summaries remain provisional geographic screening areas and are not forecasts.

RUNTIME
- Node.js >=20
- npm start
- Express dependency retained; package.json unchanged.


V2.5.0 - Earthquake Sequence & Aftershock Analysis
- Adds /api/history/aftershock-analysis for retrospective Philippine catalog screening.
- Adds dashboard controls for period, magnitude threshold, radius, time window and minimum subsequent events.
- Candidate mainshocks are local-window magnitude maxima; subsequent nearby events are counted as aftershock candidates.
- Modified Omori n(t)=K/(t+c)^p is fit by grid-search maximum likelihood for sufficiently populated sequences and compared with a constant-rate model using AIC.
- No parameter confidence intervals are claimed. This is exploratory retrospective analysis, not a forecast or warning.
- Existing package.json and dependencies remain unchanged.
