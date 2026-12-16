// Free, keyless address lookups.
// NYC addresses use NYC Planning GeoSearch; fallbacks use rate-limited Nominatim.
const GEOSEARCH = "https://geosearch.planninglabs.nyc/v2";
const NOMINATIM = "https://nominatim.openstreetmap.org";
const STORAGE_KEY = "mural_address_coords_v2";
const RETRY_FAILED_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const NYC = { south: 40.4, north: 41.0, west: -74.3, east: -73.6 };

// Load the generated offline coordinate cache once so map startup can avoid repeat lookups.
let bundledCoordinates = {};
try {
  const response = await fetch("./geocodes.json");
  if (!response.ok) throw new Error(`Coordinate cache failed to load: ${response.status}`);
  const data = await response.json();
  bundledCoordinates = data?.coordinates ?? data;
  if (!bundledCoordinates || typeof bundledCoordinates !== "object" || Array.isArray(bundledCoordinates)) {
    throw new Error("Coordinate cache has an invalid format");
  }
} catch (error) {
  console.warn("Bundled mural coordinates are unavailable", error);
}

function insideNyc(point) {
  return point.lat > NYC.south && point.lat < NYC.north && point.lng > NYC.west && point.lng < NYC.east;
}

// Remove country suffixes that add clutter to labels shown in the interface.
function tidyLabel(label) {
  return label.replace(/, USA$/, "").replace(/, United States$/, "");
}

// Convert a GeoJSON point (longitude, latitude) into the app's coordinate shape.
function featureToPlace(feature) {
  const coords = feature?.geometry?.coordinates;
  if (!coords) return null;
  return { lat: coords[1], lng: coords[0], label: tidyLabel(feature?.properties?.label ?? "") };
}

async function getJson(url, signal) {
  const response = await fetch(url, signal ? { signal } : {});
  if (!response.ok) throw new Error(`Lookup failed: ${response.status}`);
  return response.json();
}

// Serialize Nominatim calls to respect its public-service rate limit.
let nominatimQueue = Promise.resolve();
function nominatim(path) {
  const run = nominatimQueue.then(() => getJson(`${NOMINATIM}${path}`));
  nominatimQueue = run
    .catch(() => undefined)
    .then(() => new Promise((resolve) => setTimeout(resolve, 1100)));
  return run;
}

async function nominatimSearch(query, nycOnly) {
  const bounds = nycOnly
    ? `&countrycodes=us&bounded=1&viewbox=${NYC.west},${NYC.north},${NYC.east},${NYC.south}`
    : "";
  const results = await nominatim(
    `/search?format=json&limit=1${bounds}&q=${encodeURIComponent(query)}`,
  );
  const first = results[0];
  if (!first) return null;
  return { lat: Number(first.lat), lng: Number(first.lon), label: tidyLabel(first.display_name) };
}

// Prefer the NYC-specific geocoder and reject results outside the map's target area.
async function geosearch(query) {
  const data = await getJson(`${GEOSEARCH}/search?size=1&text=${encodeURIComponent(query)}`);
  const place = featureToPlace(data.features?.[0]);
  return place && insideNyc(place) ? place : null;
}

export function parseCoordinates(text) {
  const match = /^\s*(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*$/.exec(text);
  if (!match) return null;
  return { lat: Number(match[1]), lng: Number(match[2]) };
}

// Normalize addresses so cached geocodes can be matched consistently.
export function addressKey(address) {
  return address.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function readStored() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// Persist successful and recently failed lookups without breaking private-browsing sessions.
function writeStored(entries) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch (error) {
    console.warn("Could not save mural coordinates in this browser", error);
  }
}

/** Coordinates already known for mural addresses, shipped with the app or found on earlier visits. */
export function knownCoordinates() {
  const known = { ...bundledCoordinates };
  for (const [address, entry] of Object.entries(readStored())) {
    if ("lat" in entry) known[address] = entry;
  }
  return known;
}

/** Looks up a mural address that is not known yet. Remembers the answer in this browser. */
export async function geocodeMuralAddress(address) {
  const direct = parseCoordinates(address);
  if (direct) return direct;

  const stored = readStored();
  const previous = stored[address];
  if (previous) {
    if ("lat" in previous) return previous;
    if (Date.now() - previous.failedAt < RETRY_FAILED_AFTER_MS) return null;
  }

  let place = null;
  try {
    const looksLikeNewYork = /,\s*NY\b/i.test(address);
    if (looksLikeNewYork) place = await geosearch(address);
    if (!place) place = await nominatimSearch(address, false);
  } catch (error) {
    console.warn(`Address lookup failed for "${address}"`, error);
    return null;
  }

  const latest = readStored();
  latest[address] = place ? { lat: place.lat, lng: place.lng } : { failedAt: Date.now() };
  writeStored(latest);
  return place ? { lat: place.lat, lng: place.lng } : null;
}

/** Finds the place a visitor typed (address, neighborhood or zip code) in New York City. */
export async function searchAddress(query) {
  const text = query.trim();
  if (!text) return null;
  const direct = parseCoordinates(text);
  if (direct) return { ...direct, label: text };

  if (/^\d{5}$/.test(text)) {
    return nominatimSearch(`${text}, New York, NY`, true);
  }
  try {
    const place = await geosearch(text);
    if (place) return place;
  } catch (error) {
    console.warn("NYC address search failed, trying OpenStreetMap", error);
  }
  return nominatimSearch(`${text}, New York, NY`, true);
}

/** Address suggestions while typing. */
export async function suggestAddresses(query, signal) {
  const text = query.trim();
  if (text.length < 3 || /^\d+$/.test(text)) return [];
  const data = await getJson(
    `${GEOSEARCH}/autocomplete?size=5&text=${encodeURIComponent(text)}`,
    signal,
  );
  return (data.features ?? [])
    .map((feature) => featureToPlace(feature))
    .filter((place) => place !== null && place.label !== "");
}

const reverseCache = new Map();

/** Nearest street address for a point, or null when none is found. */
export async function reverseGeocode(lat, lng) {
  const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = reverseCache.get(key);
  if (cached !== undefined) return cached;
  let label = null;
  try {
    if (insideNyc({ lat, lng })) {
      const data = await getJson(
        `${GEOSEARCH}/reverse?size=1&point.lat=${lat}&point.lon=${lng}`,
      );
      label = featureToPlace(data.features?.[0])?.label || null;
    }
    if (!label) {
      const result = await nominatim(`/reverse?format=json&zoom=18&lat=${lat}&lon=${lng}`);
      label = result.display_name ? tidyLabel(result.display_name) : null;
    }
  } catch (error) {
    console.warn("Reverse address lookup failed", error);
    return null;
  }
  reverseCache.set(key, label);
  return label;
}
