# Thrive-Mural-Map-Lightweight

## Mural data

This is a lightweight version of the Thrive Collective Map, as seen on their website showcasing it. This exists as a backup, just in case the Google Maps API powering the main one fails.

The deployment workflow refreshes `ThriveFullScrape_2026.csv` from Google Sheets
on pushes to `main` and every 15 minutes. Scheduled runs can be delayed by GitHub,
so sheet changes may take a little longer to appear.
Store the sheet link in a GitHub Actions secret named `SHEET_LINK` (also supports
the legacy names `SHEETS_LINK` and `Sheets link`).
GitHub Actions will fall back to the checked-in CSV if the sheet cannot be downloaded
or is missing required columns. For a local run, set `SHEET_LINK` in the environment.