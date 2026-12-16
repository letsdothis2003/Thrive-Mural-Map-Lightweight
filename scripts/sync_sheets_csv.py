import csv
import io
import os
import re
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parent.parent
OUTPUT_PATH = ROOT / "ThriveFullScrape_2026.csv"
CONFIG_PATH = ROOT / "config.js"
REQUIRED_COLUMNS = {"mural_title", "borough", "latitude", "longitude"}
LOCATION_COLUMNS = ("street_address", "latitude", "longitude")


def export_csv_url(link):
    """Convert supported Google Sheets links into downloadable CSV export URLs."""
    link = link.strip()
    if not link:
        return None

    parsed = urlparse(link)
    published_match = re.search(r"/spreadsheets/d/e/([a-zA-Z0-9_-]+)", parsed.path)
    if published_match:
        published_id = published_match.group(1)
        gid = parse_qs(parsed.query).get("gid", ["0"])[0]
        return (
            "https://docs.google.com/spreadsheets/d/e/"
            f"{published_id}/pub?" + urlencode({"output": "csv", "gid": gid})
        )

    match = re.search(r"/spreadsheets/d/([a-zA-Z0-9_-]+)", parsed.path)
    if match:
        spreadsheet_id = match.group(1)
        gid = parse_qs(parsed.query).get("gid", ["0"])[0]
        if "output=csv" in link:
            return link
        if parsed.fragment.startswith("gid="):
            gid = parsed.fragment.split("=", 1)[1]
        return (
            "https://docs.google.com/spreadsheets/d/"
            f"{spreadsheet_id}/export?" + urlencode({"format": "csv", "gid": gid})
        )

    if "docs.google.com" in parsed.netloc:
        return link
    return None


def validate_csv(content):
    """Decode a downloaded sheet and reject missing columns or an empty data table."""
    text = content.decode("utf-8-sig")
    reader = csv.DictReader(io.StringIO(text))
    columns = set(reader.fieldnames or [])
    missing = REQUIRED_COLUMNS - columns
    if missing:
        raise ValueError("missing required columns: " + ", ".join(sorted(missing)))
    if sum(1 for _ in reader) == 0:
        raise ValueError("sheet contains no mural rows")
    return text


def configured_csv_url():
    """Read the public CSV URL from config.js when no workflow variable is set."""
    try:
        config = CONFIG_PATH.read_text(encoding="utf-8")
    except OSError as error:
        raise SystemExit(f"Could not read the configured sheet URL: {error}") from error
    match = re.search(r'\bCSV_URL\s*:\s*["\']([^"\']+)["\']', config)
    return match.group(1).strip() if match else ""


def valid_coordinate(value, coordinate_type):
    """Check coordinate bounds and reject zero values used as missing-data placeholders."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return False
    limits = (-90, 90) if coordinate_type == "latitude" else (-180, 180)
    return number != 0 and limits[0] <= number <= limits[1]


def preserve_existing_location_data(text):
    """Keep hand-maintained addresses and coordinates when refreshing sheet rows."""
    reader = csv.DictReader(io.StringIO(text))
    existing_rows = []
    existing_by_mural = {}
    existing_by_title = {}
    if OUTPUT_PATH.is_file():
        with OUTPUT_PATH.open(encoding="utf-8-sig", newline="") as csv_file:
            existing_rows = list(csv.DictReader(csv_file))
    if existing_rows:
        existing_by_mural = {
            (row.get("mural_title", "").strip(), row.get("site_name", "").strip()): row
            for row in existing_rows
        }
        existing_by_title = {}
        for row in existing_rows:
            existing_by_title.setdefault(row.get("mural_title", "").strip(), row)

    output = io.StringIO(newline="")
    writer = csv.DictWriter(
        output,
        fieldnames=reader.fieldnames,
        extrasaction="ignore",
        lineterminator="\n",
    )
    writer.writeheader()
    for row in reader:
        key = (row.get("mural_title", "").strip(), row.get("site_name", "").strip())
        existing = existing_by_mural.get(key)
        if not existing:
            existing = existing_by_title.get(row.get("mural_title", "").strip())
        if existing:
            for field in LOCATION_COLUMNS:
                if not (row.get(field) or "").strip() and (existing.get(field) or "").strip():
                    row[field] = existing[field]
            for field in ("latitude", "longitude"):
                if not valid_coordinate(row.get(field), field):
                    row[field] = existing.get(field, "")
        writer.writerow(row)
    return output.getvalue()


def main():
    """Download, validate, and save the current mural sheet for the geocoding job."""
    link = (
        os.environ.get("SHEET_LINK", "").strip()
        or os.environ.get("SHEETS_LINK", "").strip()
        or os.environ.get("SHEETS_LINK_FALLBACK", "").strip()
        or configured_csv_url()
    )
    if not link:
        raise SystemExit("No Google Sheets CSV URL is configured")

    export_url = export_csv_url(link)
    if not export_url:
        raise SystemExit("Configured URL is not a recognized Google Sheets URL")

    try:
        request = Request(export_url, headers={"User-Agent": "ThriveMuralMap/1.0"})
        with urlopen(request, timeout=30) as response:
            content = response.read()
        text = validate_csv(content)
        text = preserve_existing_location_data(text)
        OUTPUT_PATH.write_text(text, encoding="utf-8")
        print("Updated mural CSV from Google Sheets.")
        return 0
    except (OSError, ValueError, csv.Error) as error:
        raise SystemExit(f"Could not download or validate the Google Sheets CSV: {error}") from error


if __name__ == "__main__":
    raise SystemExit(main())
