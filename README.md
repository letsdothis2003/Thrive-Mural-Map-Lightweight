# Thrive Collective Mural Map

A static, keyless mural map built with vanilla JavaScript, Leaflet, MapLibre GL, and OpenFreeMap. It can be deployed directly to GitHub Pages or another static host.

## Project layout

- `index.html`, `map.js`, `config.js`, and `style.css` make up the browser app.
- `scripts/geo.js` and `scripts/routing.js` provide address lookup and directions.
- The map reads the published Google Sheets CSV configured in `config.js`; the deployment workflow downloads a temporary CSV to refresh coordinates and removes it before publishing.
- `geocodes.json` contains cached mural coordinates. The browser also saves newly resolved addresses locally.
- `ThriveCollective_BlackLogoHorizontal.png` is a map asset.
- `scripts/` also contains the Python jobs used by `.github/workflows/deploy.yml` to sync the CSV and refresh coordinates. Configure the `ORS_API_KEY` GitHub Actions secret to geocode new addresses; the key is never sent to the browser.

## GitHub Pages deployments

The `main` branch workflow publishes the live site at the Pages root. The `Test` branch workflow publishes a separate preview under `/preview/`, leaving the root deployment and `main` branch unchanged. Open the preview by appending `/preview/` to the repository's Pages URL.

## Local development

Serve this directory over HTTP (ES modules and the JSON assets do not work reliably from `file://`), for example:

```sh
python3 -m http.server 8000
```

Then open `http://localhost:8000`.

On phones, swipe the bottom handle up to open the controls and down to collapse them; desktop sidebar controls are unchanged.

The map uses OpenFreeMap's public Liberty style (OpenStreetMap data), NYC Planning GeoSearch, Nominatim, and OpenStreetMap routing servers. These services do not require API keys; Nominatim requests are rate-limited in the app. Map attribution is displayed on the map.
