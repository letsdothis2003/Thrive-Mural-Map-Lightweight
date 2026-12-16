// Thrive Collective mural map: sidebar, filters, tours and the Leaflet map.
// Runs in the browser only; started from the home route after the page markup exists.
import { MURAL_MAP_CONFIG, MURAL_TOURS } from "./config.js";
import {
  addressKey,
  geocodeMuralAddress,
  knownCoordinates,
  parseCoordinates,
  reverseGeocode,
  searchAddress,
  suggestAddresses,
} from "./scripts/geo.js";
import { fetchRoutes } from "./scripts/routing.js";

const L = window.L;
const MarkerClusterGroup = L.MarkerClusterGroup;

// Lets every map layer be shown or hidden with layer.setMap(map | null).
L.Layer.include({
  setMap(target) {
    if (target) this.addTo(target);
    else this.remove();
    return this;
  },
});

// Shared app state: source murals, active filters, visible layers, and visitor selections.
let map;
let markers = [];
let infoWindow;
let allMurals = [];
let clusterer;
let currentVisibleMurals = [];
let activeFilters = {
  search: "",
  year: null,
  school: null,
  borough: null,
  setting: null,
  tour: null,
  muralView: 100
};
let narratorEnabled = localStorage.getItem('enableNarrator') === 'true';
let userLocation = null;
let userLocationMarker = null;
let userAccuracyCircle = null;
let curatedTours = [];
let searchInfoWindow = null;
let searchConnectionLines = [];
let curatedTourStops = new Map();
let activeTourPolyline = null;
let modalData = { schools: [], boroughs: [] };
let modalListenersBound = false;
let tourStopNumbers = new Map();
let tourMarkers = [];
let activeTourDefinition = null;
let activeTourCursor = 0;
let activeTourOrderedStops = [];
let zoomTimeout;
let lastZoomLevel = null;
let directionsRenderer = null; // kept for older call sites; routes are drawn as routeRenderers
let routeRenderers = [];
let muralHistory = JSON.parse(localStorage.getItem('mural_history') || '[]');
let savedMurals = [];
// Load saved murals with error handling
try {
  const stored = localStorage.getItem('saved_murals');
  if (stored) {
    savedMurals = JSON.parse(stored);
    if (!Array.isArray(savedMurals)) {
      savedMurals = [];
    }
  }
} catch (e) {
  console.error('Failed to load saved murals:', e);
  savedMurals = [];
}

let mobileMuralModal = null;
let mobileMuralModalOverlay = null;

// ── Theme Helper ─────────────────────────────────────────────────────────────
function getInitialThemeIsLight() {
  const savedTheme = localStorage.getItem('theme');
  if (savedTheme) {
    return savedTheme === 'light';
  }
  return window.matchMedia('(prefers-color-scheme: light)').matches;
}

document.documentElement.classList.toggle('light-mode', getInitialThemeIsLight());

// ── Reverse-geocoding ────────────────────────────────────────────────────────

function escapeHtml(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function getAddressFromLatLng(lat, lng) {
  const address = await reverseGeocode(parseFloat(lat), parseFloat(lng));
  return address || "Location coordinates only";
}

const CONFIG = MURAL_MAP_CONFIG;
const CSV_URL = CONFIG.CSV_URL || "";
const DEFAULT_CENTER = CONFIG.DEFAULT_CENTER || { lat: 40.7128, lng: -74.006 };
const DEFAULT_ZOOM = CONFIG.DEFAULT_ZOOM || 11;
const TOUR_DEFINITIONS = MURAL_TOURS;
const CURATED_TOUR_PREFIX = "curated:";
const LOCATION_OPTIONS = {
  enableHighAccuracy: true,
  timeout: 10000,
  maximumAge: 0
};

const REGEX_IMAGE_SPLIT = /[\n,]+/;
const REGEX_ARTIST_SPLIT = /,\s*/;
const REGEX_THEME_SPLIT = /,\s*/;

const DIRECTION_MODES = [
  { key: 'WALKING', label: 'Walk', color: '#60a5fa' },
  { key: 'DRIVING', label: 'Drive', color: '#f472b6' },
  { key: 'BICYCLING', label: 'Bike', color: '#fbbf24' }
];

function isDesktopLayout() {
  return window.matchMedia('(min-width: 901px)').matches;
}

// Creates a map marker whose look is an HTML element centred on the point.
function makeMarker({ position, content, title = '', zIndex = 0, interactive = true }) {
  return L.marker([position.lat, position.lng], {
    icon: L.divIcon({ html: content, className: 'mm-icon', iconSize: [0, 0] }),
    title,
    zIndexOffset: zIndex,
    interactive,
    keyboard: interactive
  });
}

// One shared popup for mural details.
function createInfoWindow(maxWidth) {
  const popup = L.popup({
    maxWidth,
    minWidth: Math.min(280, maxWidth),
    closeButton: false,
    className: 'mural-popup',
    offset: [0, -8],
    autoPanPaddingTopLeft: isDesktopLayout() ? [400, 20] : [10, 10],
    autoPanPaddingBottomRight: [20, 20]
  });
  let content = '';
  return {
    setContent(html) { content = html; },
    getContent() { return content; },
    openAt(position) {
      // Keep the popup clear of the sidebar, and of the directions panel when there is room.
      const besidePanels = directionsPanel && window.innerWidth >= 1260 ? 700 : 400;
      popup.options.autoPanPaddingTopLeft = isDesktopLayout() ? [besidePanels, 20] : [10, 10];
      popup.setLatLng([position.lat, position.lng]).setContent(content).openOn(map);
    },
    close() { if (map) map.closePopup(popup); }
  };
}

function calculateDistanceMeters(pointA, pointB) {
  const toRad = deg => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(pointB.lat - pointA.lat);
  const dLng = toRad(pointB.lng - pointA.lng);
  const lat1 = toRad(pointA.lat);
  const lat2 = toRad(pointB.lat);

  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function formatDistance(meters) {
  const miles = meters / 1609.344;
  return `${miles.toFixed(2)} mi`;
}

function getLocationKey(lat, lng) {
  return `${Math.round(lat * 100000) / 100000},${Math.round(lng * 100000) / 100000}`;
}

function groupByLocation(murals) {
  const locationMap = new Map();

  murals.forEach(mural => {
    if (mural.lat == null || mural.lng == null) return;
    const key = getLocationKey(mural.lat, mural.lng);
    if (!locationMap.has(key)) {
      locationMap.set(key, mural);
    }
  });

  return Array.from(locationMap.values());
}

// Curated tours are built from configured criteria, with duplicate mural locations collapsed.
function selectStopsForTour(definition) {
  const candidates = selectAllMatchingMurals(definition);
  const uniqueLocationStops = groupByLocation(candidates);

  if (definition.limit && uniqueLocationStops.length > definition.limit) {
    return uniqueLocationStops.slice(0, definition.limit);
  }

  return uniqueLocationStops;
}

// Build the sidebar tour list and lookup table used by map filters and itineraries.
function buildCuratedTours() {
  curatedTours = [];
  curatedTourStops = new Map();

  TOUR_DEFINITIONS.forEach(definition => {
    const allMatching = selectAllMatchingMurals(definition);
    const uniqueStops = selectStopsForTour(definition);

    const settings = allMatching.map(m => (m.setting || "").toLowerCase());
    const hasInterior = settings.some(s => s.includes("interior") || s.includes("indoor"));
    const hasExterior = settings.some(s => s.includes("exterior") || s.includes("outdoor") || s === "");

    let tourSetting = "Exterior";
    if (hasInterior && hasExterior) tourSetting = "Mixed (Public Accessible)";
    else if (hasInterior) tourSetting = "Interior";

    curatedTours.push({ ...definition, stops: uniqueStops, tourSetting });
    curatedTourStops.set(definition.id, {
      definition,
      stops: uniqueStops,
      allMurals: allMatching,
      uidSet: new Set(allMatching.map(m => m.uid)),
      tourSetting
    });
  });

  renderTourCards();
}

function selectAllMatchingMurals(definition) {
  if (!definition || !allMurals.length) return [];

  const boroughNeedle = definition.borough ? definition.borough.toLowerCase().trim() : null;
  const keywordNeedles = Array.isArray(definition.keywords)
    ? definition.keywords.map(k => k.toLowerCase())
    : [];

  let candidates = allMurals.filter(mural => {
    if (boroughNeedle) {
      const muralBorough = (mural.borough || "").toLowerCase().trim();
      if (muralBorough !== boroughNeedle) {
        return false;
      }
    }

    if (keywordNeedles.length > 0) {
      const haystack = `${mural.name} ${mural.school || ""} ${mural.theme || ""} ${mural.borough || ""}`.toLowerCase();
      return keywordNeedles.some(kw => haystack.includes(kw));
    }

    return true;
  });

  if (!candidates.length && boroughNeedle && keywordNeedles.length > 0) {
    candidates = allMurals.filter(mural => {
      const muralBorough = (mural.borough || "").toLowerCase().trim();
      return muralBorough === boroughNeedle;
    });
  }

  return candidates;
}

function renderTourCards() {
  const container = document.getElementById("tourCards");
  if (!container) return;

  container.innerHTML = "";

  const customTourId = `${CURATED_TOUR_PREFIX}custom-near-me`;
  const isCustomActive = activeFilters.tour === customTourId;
  const topBtn = document.getElementById("createCustomTourBtn");

  if (topBtn) {
    topBtn.innerHTML = isCustomActive
      ? '<span>🛑</span> End Custom Tour'
      : '<span>✨</span> Create Local Tour';
    topBtn.classList.toggle('active', isCustomActive);
  }

  if (!curatedTours.length) {
    const note = document.createElement("p");
    note.className = "tours-panel-subtitle";
    note.textContent = "Enjoy!";
    container.appendChild(note);
    return;
  }

  curatedTours.forEach(tour => {
    const card = document.createElement("article");
    card.className = "tour-card";

    const chipBg = tour.color ? `${tour.color}22` : "rgba(59, 130, 246, 0.15)";
    const chipBorder = tour.color || "rgba(59, 130, 246, 0.4)";
    const prefixedId = `${CURATED_TOUR_PREFIX}${tour.id}`;
    const isActive = activeFilters.tour === prefixedId;

    card.innerHTML = `
      <div class="tour-card-head">
        <h3 style="color: var(--heading-color)">${tour.name}</h3>
        <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 4px;">
          <span class="tour-chip" style="background:${chipBg}; border:1px solid ${chipBorder}; color: var(--text-main);">
            ${tour.stops.length || 0} stops
          </span>
          <span class="tour-chip" style="background: rgba(0,0,0,0.2); border: 1px solid ${
            tour.tourSetting.includes("Mixed") ? "var(--brand-pink)" :
            tour.tourSetting === "Interior" ? "var(--brand-blue)" : "var(--brand-green)"
          }; color: var(--text-main); font-size: 10px; padding: 2px 8px; white-space: nowrap;">
            ${tour.tourSetting}
          </span>
        </div>
      </div>
      <p style="color: var(--text-main); opacity: 0.8;">${tour.description || "Add a description in the tour settings"}</p>
      <footer>
        <span class="tour-card-meta">${tour.borough || "Multi-borough"}</span>
        <button type="button"
                data-tour-id="${tour.id}"
                class="${isActive ? 'end-tour' : ''}">
          ${isActive ? 'End tour' : 'Start tour'}
        </button>
      </footer>
    `;

    const btn = card.querySelector("button");
    btn?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (isActive) {
        activeFilters.tour = null;
        activeTourDefinition = null;
        tourStopNumbers.clear();
        if (activeTourPolyline) {
          activeTourPolyline.setMap(null);
          activeTourPolyline = null;
        }
        tourMarkers.forEach(m => m.setMap(null));
        tourMarkers = [];
        currentVisibleMurals = allMurals;
        createMarkers(allMurals);
      } else {
        activeFilters.tour = prefixedId;
        activeTourDefinition = tour;
        activeTourCursor = 0;
        activeTourOrderedStops = orderStopsForTour(tour.stops);
        applyFilters();
        renderTourItinerary();
      }

      renderTourCards();
      populateFilters();
    });

    container.appendChild(card);
  });
}

function orderStopsForTour(stops) {
  // Start in the north, then repeatedly choose the closest remaining stop for a simple route.
  if (stops.length <= 1) return stops;

  const sortedByLat = [...stops].sort((a, b) => b.lat - a.lat);
  const ordered = [sortedByLat[0]];
  const remaining = sortedByLat.slice(1);

  while (remaining.length > 0) {
    const current = ordered[ordered.length - 1];
    let nearestIndex = 0;
    let nearestDistance = calculateDistanceMeters(
      { lat: current.lat, lng: current.lng },
      { lat: remaining[0].lat, lng: remaining[0].lng }
    );

    for (let i = 1; i < remaining.length; i++) {
      const distance = calculateDistanceMeters(
        { lat: current.lat, lng: current.lng },
        { lat: remaining[i].lat, lng: remaining[i].lng }
      );
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestIndex = i;
      }
    }

    ordered.push(remaining[nearestIndex]);
    remaining.splice(nearestIndex, 1);
  }

  return ordered;
}

function updateTourPolyline() {
  if (activeTourPolyline) {
    activeTourPolyline.setMap(null);
    activeTourPolyline = null;
  }

  if (!map || !activeFilters.tour || !activeFilters.tour.startsWith(CURATED_TOUR_PREFIX)) {
    tourStopNumbers.clear();
    return;
  }

  const tourId = activeFilters.tour.replace(CURATED_TOUR_PREFIX, "");
  const entry = curatedTourStops.get(tourId);
  if (!entry) {
    tourStopNumbers.clear();
    return;
  }

  const color = entry.definition.color || "#3b82f6";

  // Use only visible tour stops so the line and stop numbers match current filters.
  const visibleUids = new Set(currentVisibleMurals.map(m => m.uid));
  const filteredStops = entry.stops.filter(stop => visibleUids.has(stop.uid));

  if (filteredStops.length < 2) {
    tourStopNumbers.clear();
    return;
  }

  const orderedStops = orderStopsForTour(filteredStops);

  tourStopNumbers.clear();
  orderedStops.forEach((stop, index) => {
    tourStopNumbers.set(stop.uid, index + 1);
  });

  const path = orderedStops.map(stop => ({ lat: stop.lat, lng: stop.lng }));
  activeTourPolyline = L.polyline(path.map(p => [p.lat, p.lng]), {
    color,
    opacity: 1,
    weight: 6,
    interactive: false
  }).addTo(map);

  map.fitBounds(L.latLngBounds(path.map(p => [p.lat, p.lng])), {
    paddingTopLeft: [isDesktopLayout() ? 400 : 40, 50],
    paddingBottomRight: [50, 50]
  });
}

function showLoading(show) {
  const el = document.getElementById("map-loading");
  if (!el) return;
  el.classList.toggle("hidden", !show);
}

function showError(show, message) {
  const el = document.getElementById("map-error");
  if (!el) return;
  if (message) {
    el.textContent = message;
  }
  el.classList.toggle("hidden", !show);
}

function parseCSV(text) {
  // Walk the CSV character by character so commas and newlines inside quoted cells stay intact.
  const rows = [];
  let current = "";
  let row = [];
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = i + 1 < text.length ? text[i + 1] : null;

    if (inQuotes) {
      if (char === '"') {
        if (nextChar === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ",") {
        row.push(current);
        current = "";
      } else if (char === "\r") {
      } else if (char === "\n") {
        row.push(current);
        rows.push(row);
        row = [];
        current = "";
      } else {
        current += char;
      }
    }
  }

  if (current.length > 0 || row.length > 0) {
    row.push(current);
    rows.push(row);
  }

  return rows;
}

function getColumnIndex(headerRow, possibleNames) {
  const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normalizedHeader = headerRow.map(h => normalize(h));

  for (const pName of possibleNames) {
    const target = normalize(pName);
    const idx = normalizedHeader.indexOf(target);
    if (idx !== -1) return idx;
  }
  return -1;
}

// Fills in coordinates we already know (shipped with the app or found on an earlier visit).
function applyKnownCoordinates(murals) {
  const known = knownCoordinates();
  murals.forEach(mural => {
    if (!mural.address || (mural.lat !== null && mural.lng !== null)) return;
    const hit = known[mural.address] || known[addressKey(mural.address)] || parseCoordinates(mural.address);
    if (hit) {
      mural.lat = hit.lat;
      mural.lng = hit.lng;
    }
  });
}

// Looks up addresses that are new in the sheet, a few at a time, and adds them to the map as they resolve.
async function geocodeMuralsWithAddresses(murals) {
  const byAddress = new Map();
  murals.forEach(mural => {
    if (!mural.address || (mural.lat !== null && mural.lng !== null)) return;
    if (!byAddress.has(mural.address)) byAddress.set(mural.address, []);
    byAddress.get(mural.address).push(mural);
  });
  if (byAddress.size === 0) return;

  const queue = Array.from(byAddress.entries());
  let foundSinceRefresh = 0;

  async function worker() {
    while (queue.length) {
      const [address, group] = queue.shift();
      const coords = await geocodeMuralAddress(address);
      if (!coords) {
        console.warn(`Could not find a map location for "${address}"`);
        continue;
      }
      group.forEach(mural => {
        mural.lat = coords.lat;
        mural.lng = coords.lng;
      });
      foundSinceRefresh++;
      if (foundSinceRefresh >= 10) {
        foundSinceRefresh = 0;
        applyFilters();
      }
    }
  }

  await Promise.all([worker(), worker(), worker()]);
  if (foundSinceRefresh > 0) applyFilters();
}

async function loadMuralsFromSheet() {
  if (!CSV_URL) {
    throw new Error("CSV_URL is not configured in config.js");
  }

  try {
    const response = await fetch(CSV_URL);
    if (!response.ok) {
      throw new Error(`Failed to fetch CSV: ${response.status} ${response.statusText}`);
    }

    const text = await response.text();
    const rows = parseCSV(text);

    if (!rows.length) {
      throw new Error("CSV appears to be empty");
    }

    const header = rows[0].map(h => h.trim());
    const dataRows = rows.slice(1);

    const idxName = getColumnIndex(header, ["mural_title", "mural_name", "name", "title"]);
    const idxBorough = getColumnIndex(header, ["borough"]);
    const idxYear = getColumnIndex(header, ["year"]);
    const idxSchool = getColumnIndex(header, ["site_name", "school_name", "school"]);
    const idxDetailUrl = getColumnIndex(header, ["detail_url", "url", "project_url"]);
    const idxImageUrl = getColumnIndex(header, ["image_url", "image_urls", "thumbnail_url"]);
    const idxArtistNames = getColumnIndex(header, ["artist_names", "artists"]);
    const idxTheme = getColumnIndex(header, ["theme", "tags"]);
    const idxStudents = getColumnIndex(header, ["students_involved", "students"]);
    const idxAddress = getColumnIndex(header, ["address", "street_address", "location_address"]);
    const idxSetting = getColumnIndex(header, ["location", "setting", "location_type", "interior_exterior", "placement"]);
    const idxNeighborhood = getColumnIndex(header, ["neighborhood", "area", "district"]);
    const idxDescription = getColumnIndex(header, ["tour_description", "historical_info", "mural_description", "description", "about"]);

    if (idxName === -1) {
      throw new Error("Could not find name column. Expected one of: mural_title, mural_name, name, title");
    }

    return dataRows
      .map((row, rowIndex) => {
        const val = index => (index >= 0 && index < row.length ? row[index].trim() : "");
        const nameValue = val(idxName);
        const uid = `${nameValue}-${val(idxAddress)}-${rowIndex}`;

        return {
          uid,
          name: nameValue,
          lat: null,
          lng: null,
          borough: val(idxBorough),
          year: val(idxYear),
          school: val(idxSchool),
          detail_url: val(idxDetailUrl),
          image_url: val(idxImageUrl),
          artist_names: val(idxArtistNames),
          theme: val(idxTheme),
          students_involved: val(idxStudents),
          setting: val(idxSetting),
          address: val(idxAddress),
          neighborhood: val(idxNeighborhood),
          description: val(idxDescription),
          searchableText: [
            nameValue,
            val(idxSchool),
            val(idxArtistNames),
            val(idxDescription),
            val(idxTheme),
            val(idxAddress),
            val(idxBorough),
            val(idxYear),
            val(idxNeighborhood)
          ].join(" ").toLowerCase()
        };
      })
      .filter(m => {
        return m.name && m.address;
      });
  } catch (err) {
    if (err.message.includes('Failed to fetch') || err.message.includes('CORS') || err.name === 'TypeError') {
      throw new Error('Could not reach the mural spreadsheet. Check that the Google Sheet is still published to the web as CSV.');
    }
    throw err;
  }
}

// Build compact DOM elements used for mural, tour, and cluster markers.
function createMarkerElement(type = 'marker-dot', color, label) {
  if (typeof type === 'string' && type.trim().startsWith('<')) {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = type.trim();
    return wrapper.firstElementChild || wrapper;
  }

  const el = document.createElement('div');
  el.className = type;
  el.style.touchAction = 'manipulation';
  el.style.pointerEvents = 'auto';
  el.style.webkitTapHighlightColor = 'transparent';
  el.style.cursor = 'pointer';
  el.style.userSelect = 'none';
  el.style.webkitUserSelect = 'none';
  el.style.msUserSelect = 'none';
  if (color) {
    el.style.setProperty('--marker-color', color);
  }

  if (label !== undefined && label !== null) {
    const labelEl = document.createElement('div');
    labelEl.textContent = label;
    labelEl.style.cssText = 'position:absolute; top:50%; left:50%; transform:translate(-50%, -50%); width:100%; text-align:center; font-size:inherit; font-weight:700; line-height:1; pointer-events:none;';
    el.appendChild(labelEl);
  }

  return el;
}

function createHighlightedMarkerContent(number, color = "#fbbf24") {
  return createMarkerElement('marker-highlight', color, number);
}

function createNumberedMarkerContent(number, color = "#22c55e") {
  return createMarkerElement('marker-number', color, number);
}

// Replace visible markers, offsetting overlapping points and wiring popup clicks.
function createMarkers(murals) {
  markers.forEach(marker => marker.setMap(null));
  markers = [];

  tourMarkers.forEach(marker => marker.setMap(null));
  tourMarkers = [];

  if (clusterer) {
    clusterer.clearLayers();
  }
  if (!map) return;

  const isTourActive = activeFilters.tour && activeFilters.tour.startsWith(CURATED_TOUR_PREFIX);

  let tourColor = "#22c55e";
  if (isTourActive) {
    const tourId = activeFilters.tour.replace(CURATED_TOUR_PREFIX, "");
    const entry = curatedTourStops.get(tourId);
    if (entry) {
      tourColor = entry.definition.color || "#3b82f6";
    }
  }

  if (isTourActive) {
    murals.forEach(mural => {
      const stopNumber = tourStopNumbers.get(mural.uid);
      if (stopNumber !== undefined) {
        const marker = makeMarker({
          position: { lat: mural.lat, lng: mural.lng },
          title: mural.name,
          content: createNumberedMarkerContent(stopNumber, tourColor),
          zIndex: 1000
        });
        marker.mural = mural;
        marker.on("click", () => showMuralPopup(marker));
        marker.addTo(map);
        tourMarkers.push(marker);
      }
    });
    return;
  }

  const validMurals = murals.filter(m => Number.isFinite(parseFloat(m.lat)) && Number.isFinite(parseFloat(m.lng)));

  const collisionMap = new Map();
  validMurals.forEach(m => {
    const coordKey = `${m.lat.toFixed(6)},${m.lng.toFixed(6)}`;
    if (!collisionMap.has(coordKey)) {
      collisionMap.set(coordKey, { count: 0, instance: 0 });
    }
    collisionMap.get(coordKey).count++;
  });

  validMurals.forEach(mural => {
    let lat = parseFloat(mural.lat);
    let lng = parseFloat(mural.lng);
    const coordKey = `${lat.toFixed(6)},${lng.toFixed(6)}`;
    const collision = collisionMap.get(coordKey);

    if (collision && collision.count > 1) {
      const angle = collision.instance * 1.5;
      const radius = 0.000025;
      lat += Math.cos(angle) * radius;
      lng += Math.sin(angle) * radius;
      collision.instance++;
    }

    const marker = makeMarker({
      position: { lat, lng },
      title: mural.name,
      content: createMarkerElement('marker-dot')
    });

    marker.mural = mural;
    marker.on("click", () => showMuralPopup(marker));

    markers.push(marker);
  });

  updateClusterer();
}

function updateClusterer() {
  if (!map) return;
  if (clusterer) {
    clusterer.clearLayers();
    map.removeLayer(clusterer);
  }

  // At the 25% view the map shows a few large groups; otherwise groups tighten as you zoom in.
  const sparseView = activeFilters.muralView === 25;

  clusterer = new MarkerClusterGroup({
    maxClusterRadius: sparseView
      ? 120
      : (zoom) => (zoom <= 11 ? 80 : zoom <= 13 ? 60 : zoom <= 14 ? 45 : 30),
    disableClusteringAtZoom: sparseView ? null : 16,
    showCoverageOnHover: false,
    iconCreateFunction: (cluster) => L.divIcon({
      html: createMarkerElement('marker-cluster', "#3b82f6", cluster.getChildCount()),
      className: 'mm-icon',
      iconSize: [0, 0]
    })
  });

  clusterer.addLayers(markers);
  map.addLayer(clusterer);
}

// Record mural visits for the Recently Viewed sidebar and restore them on later visits.
function addToRecents(mural) {
  if (!mural || !mural.uid) return;
  muralHistory = muralHistory.filter(m => m.uid !== mural.uid);
  muralHistory.unshift({
    uid: mural.uid,
    name: mural.name,
    school: mural.school,
    borough: mural.borough
  });
  if (muralHistory.length > 5) muralHistory.pop();
  localStorage.setItem('mural_history', JSON.stringify(muralHistory));
  renderRecents();
}

function renderRecents() {
  const container = document.getElementById('recentMuralsList');
  if (!container) return;
  container.innerHTML = '';

  if (muralHistory.length === 0) {
    container.innerHTML = '<p class="tours-panel-subtitle">No murals viewed yet.</p>';
    return;
  }

  const fragment = document.createDocumentFragment();
  muralHistory.forEach(m => {
    const card = document.createElement('div');
    card.className = 'recent-card';
    card.innerHTML = `<h4>${escapeHtml(m.name)}</h4><p>${escapeHtml(m.school || m.borough || '')}</p>`;
    card.onclick = () => focusOnMuralByUid(m.uid);
    fragment.appendChild(card);
  });
  container.appendChild(fragment);
}

function renderFeaturedMurals() {
  const container = document.getElementById('featuredMuralsList');
  if (!container || allMurals.length === 0) return;
  const refreshBtn = document.getElementById('refreshFeaturedMuralsBtn');

  container.innerHTML = '';

  const featured = [];
  const samplePool = [...allMurals];
  const targetCount = Math.min(3, samplePool.length);
  for (let i = 0; i < targetCount; i++) {
    const randomIndex = Math.floor(Math.random() * samplePool.length);
    featured.push(samplePool.splice(randomIndex, 1)[0]);
  }

  container.innerHTML = `
    <button id="surpriseMeBtn" class="primary-btn" style="margin-bottom: 12px; width: 100%; display: flex; align-items: center; justify-content: center; gap: 8px;">
      <span>🎲</span> Surprise Me!
    </button>
  `;

  const surpriseBtn = container.querySelector('#surpriseMeBtn');
  if (surpriseBtn) {
    surpriseBtn.onclick = () => {
      const viewedUids = new Set(muralHistory.map(m => m.uid));
      const unviewedMurals = allMurals.filter(m => m.uid && !viewedUids.has(m.uid));
      const pool = unviewedMurals.length > 0 ? unviewedMurals : allMurals;
      const randomMural = pool[Math.floor(Math.random() * pool.length)];
      clearAllFilters();
      setTimeout(() => focusOnMuralByUid(randomMural.uid), 350);
    };
  }

  if (refreshBtn) {
    refreshBtn.onclick = () => {
      renderFeaturedMurals();
    };
  }

  featured.forEach(m => {
    const card = document.createElement('div');
    card.className = 'recent-card featured-card';
    card.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
        <div style="min-width:0; flex:1;">
          <h4 style="margin:0; line-height:1.4; overflow-wrap:break-word; word-break:break-word;">${escapeHtml(m.name)}</h4>
          <p style="margin:4px 0 0; font-size:12px; color:var(--text-muted); line-height:1.4; overflow-wrap:break-word;">${escapeHtml(m.school || m.borough || '')}</p>
        </div>
        <span style="color:var(--brand-pink); flex-shrink:0; font-size:14px; margin-top:2px;">✨</span>
      </div>
    `;
    card.onclick = () => focusOnMuralByUid(m.uid);
    container.appendChild(card);
  });
}

function showToast(message) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.remove('hidden');
  setTimeout(() => {
    toast.classList.add('hidden');
  }, 3000);
}

// Save or remove a mural in browser storage, then refresh the Saved Murals list.
function toggleSaveMural(mural) {
  if (!mural || !mural.uid) {
    console.error('Invalid mural for save operation');
    showToast('Error: Cannot save this mural');
    return false;
  }

  try {
    const index = savedMurals.findIndex(m => m.uid === mural.uid);
    let isSaved = false;

    if (index === -1) {
      const savedMural = {
        uid: mural.uid,
        name: mural.name || 'Unnamed Mural',
        school: mural.school || '',
        borough: mural.borough || '',
        savedAt: new Date().toISOString()
      };
      savedMurals.unshift(savedMural);
      showToast(`✓ Saved "${mural.name}"`);
      isSaved = true;
    } else {
      const removedName = savedMurals[index].name;
      savedMurals.splice(index, 1);
      showToast(`✗ Removed "${removedName}"`);
      isSaved = false;
    }

    if (savedMurals.length > 50) {
      savedMurals = savedMurals.slice(0, 50);
    }

    localStorage.setItem('saved_murals', JSON.stringify(savedMurals));
    renderSavedMurals();

    return isSaved;
  } catch (error) {
    console.error('Error saving mural:', error);
    showToast('Error saving mural. Please try again.');
    return false;
  }
}

function renderSavedMurals() {
  const container = document.getElementById('savedMuralsList');
  if (!container) {
    console.warn('savedMuralsList container not found');
    return;
  }

  container.innerHTML = '';

  if (!savedMurals || savedMurals.length === 0) {
    container.innerHTML = '<p class="tours-panel-subtitle">No saved murals yet. Click the ♡ button on any mural to save it here.</p>';
    return;
  }

  const fragment = document.createDocumentFragment();

  savedMurals.forEach((m) => {
    const card = document.createElement('div');
    card.className = 'recent-card';
    card.style.cursor = 'pointer';
    card.style.transition = 'background 0.2s';

    card.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
        <div style="min-width:0; flex:1;">
          <h4 style="margin:0; line-height:1.4; overflow-wrap:break-word; font-size:14px;">${escapeHtml(m.name)}</h4>
          <p style="margin:4px 0 0; font-size:12px; color:var(--text-muted); line-height:1.4; overflow-wrap:break-word;">
            ${escapeHtml(m.school || m.borough || 'Mural')}
          </p>
        </div>
        <button class="remove-saved-btn" data-uid="${m.uid}"
          style="background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3);
                 border-radius:20px; color:#ef4444; cursor:pointer; font-size:11px;
                 padding:4px 10px; transition:all 0.2s;"
          onmouseover="this.style.background='rgba(239,68,68,0.2)'; this.style.borderColor='#ef4444'"
          onmouseout="this.style.background='rgba(239,68,68,0.1)'; this.style.borderColor='rgba(239,68,68,0.3)'">
          Remove
        </button>
      </div>
    `;

    card.addEventListener('click', (e) => {
      if (!e.target.classList.contains('remove-saved-btn')) {
        if (window.matchMedia("(max-width: 768px)").matches) {
          if (window.setSidebarVisibility) window.setSidebarVisibility(false);
        }
        focusOnMuralByUid(m.uid);
      }
    });

    const removeBtn = card.querySelector('.remove-saved-btn');
    if (removeBtn) {
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const muralToRemove = allMurals.find(mural => mural.uid === m.uid);
        if (muralToRemove) {
          toggleSaveMural(muralToRemove);
        } else {
          const index = savedMurals.findIndex(sm => sm.uid === m.uid);
          if (index !== -1) {
            savedMurals.splice(index, 1);
            localStorage.setItem('saved_murals', JSON.stringify(savedMurals));
            renderSavedMurals();
            showToast(`Removed "${m.name}"`);
          }
        }
      });
    }

    fragment.appendChild(card);
  });

  container.appendChild(fragment);
}

// Attach popup actions for image navigation, saving, directions, and address labels.
function setupMuralPopupContentListeners(mural, popupId, isMobile) {
  let containerEl = isMobile ? mobileMuralModal : infoWindow.getContent();

  if (!containerEl) return;

  let popupEl;
  if (typeof containerEl === 'string') {
    popupEl = document.getElementById(popupId);
    if (!popupEl) return;
  } else {
    popupEl = containerEl.querySelector(`#${popupId}`) || (isMobile ? containerEl : null);
    if (!popupEl) return;
  }

  const images = mural.image_url
    ? mural.image_url.split(REGEX_IMAGE_SPLIT).map(url => url.trim()).filter(url => url && url.toLowerCase().startsWith('http'))
    : [];

  if (images.length > 1) {
    const nextBtn = popupEl.querySelector(`#${popupId}-next`);
    const prevBtn = popupEl.querySelector(`#${popupId}-prev`);
    const imgEl = popupEl.querySelector(`#${popupId}-img`);

    if (nextBtn && prevBtn && imgEl) {
      let currentIndex = 0;

      const newNextBtn = nextBtn.cloneNode(true);
      const newPrevBtn = prevBtn.cloneNode(true);
      nextBtn.parentNode.replaceChild(newNextBtn, nextBtn);
      prevBtn.parentNode.replaceChild(newPrevBtn, prevBtn);

      newNextBtn.addEventListener('click', (e) => {
        e.preventDefault();
        currentIndex = (currentIndex + 1) % images.length;
        imgEl.src = images[currentIndex];
        imgEl.dataset.index = currentIndex;
      });

      newPrevBtn.addEventListener('click', (e) => {
        e.preventDefault();
        currentIndex = (currentIndex - 1 + images.length) % images.length;
        imgEl.src = images[currentIndex];
        imgEl.dataset.index = currentIndex;
      });
    }
  }

  const focusBtn = popupEl.querySelector(`#${popupId}-focus`);
  if (focusBtn) {
    const newFocusBtn = focusBtn.cloneNode(true);
    focusBtn.parentNode.replaceChild(newFocusBtn, focusBtn);
    newFocusBtn.addEventListener("click", () => {
      map.setView([mural.lat, mural.lng], Math.max(map.getZoom(), 15));
      if (isMobile) closeMobileMuralPopup();
    });
  }

  // Street View opens on Google Maps in a new tab (a plain link, no API key or billing).
  const streetViewBtn = popupEl.querySelector(`#${popupId}-streetview`);
  if (streetViewBtn) {
    const newStreetViewBtn = streetViewBtn.cloneNode(true);
    streetViewBtn.parentNode.replaceChild(newStreetViewBtn, streetViewBtn);
    newStreetViewBtn.addEventListener("click", () => {
      const url = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${mural.lat},${mural.lng}`;
      window.open(url, '_blank', 'noopener');
    });
  }

  const saveBtn = popupEl.querySelector(`#${popupId}-save`);
  if (saveBtn) {
    const newSaveBtn = saveBtn.cloneNode(true);
    saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);

    const updateSaveButtonUI = (isSaved) => {
      newSaveBtn.innerHTML = `<span style="font-size: 16px;">${isSaved ? '❤️' : '🤍'}</span> <span>${isSaved ? 'Saved' : 'Save'}</span>`;
      newSaveBtn.style.borderColor = isSaved ? '#ef4444' : 'var(--panel-border)';
      newSaveBtn.style.background = isSaved ? 'rgba(239, 68, 68, 0.1)' : 'transparent';
      newSaveBtn.style.color = isSaved ? '#ef4444' : 'var(--text-main)';
    };

    const isInitiallySaved = savedMurals.some(sm => sm.uid === mural.uid);
    updateSaveButtonUI(isInitiallySaved);

    newSaveBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const isNowSaved = toggleSaveMural(mural);
      updateSaveButtonUI(isNowSaved);
    });
  }

  const directionsBtn = popupEl.querySelector(`#${popupId}-directions`);
  if (directionsBtn) {
    const newDirectionsBtn = directionsBtn.cloneNode(true);
    directionsBtn.parentNode.replaceChild(newDirectionsBtn, directionsBtn);
    newDirectionsBtn.addEventListener("click", () => {
      if (!userLocation) {
        alert("Please set your starting location first.");
        return;
      }
      if (isMobile) closeMobileMuralPopup();
      window.calculateTransitDirections(mural.lat, mural.lng, mural.name);
    });
  }

  const addrText = popupEl.querySelector(`#${popupId}-address-text`);
  if (addrText) {
    if (mural.address) {
      addrText.textContent = mural.address;
    } else {
      getAddressFromLatLng(mural.lat, mural.lng).then(addr => {
        if (addrText) {
          addrText.textContent = addr === "Location coordinates only"
            ? (mural.neighborhood ? `${mural.neighborhood}, ${mural.borough || 'NY'}` : `${mural.borough || 'New York'}, NY`)
            : addr;
        }
      });
    }
  }
}

// The mobile popup is a separate bottom sheet so it can fill the narrow screen cleanly.
function openMobileMuralPopup(htmlContent) {
  if (!mobileMuralModal) {
    mobileMuralModalOverlay = document.createElement('div');
    mobileMuralModalOverlay.className = 'mobile-mural-modal-overlay';
    document.body.appendChild(mobileMuralModalOverlay);
    mobileMuralModal = document.createElement('div');
    mobileMuralModal.className = 'mobile-mural-modal';
    document.body.appendChild(mobileMuralModal);
    mobileMuralModalOverlay.addEventListener('click', closeMobileMuralPopup);
  }
  mobileMuralModal.innerHTML = htmlContent;
  mobileMuralModalOverlay.classList.add('active');
  mobileMuralModal.classList.add('active');
  document.body.classList.add('mobile-modal-open');
  if (infoWindow) infoWindow.close();
}

function closeMobileMuralPopup() {
  if (mobileMuralModal) {
    mobileMuralModalOverlay.classList.remove('active');
    mobileMuralModal.classList.remove('active');
    mobileMuralModal.classList.remove('street-view-active');
    document.body.classList.remove('mobile-modal-open');
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  }
}

// Build mural details and show them in a map popup or the mobile bottom sheet.
function showMuralPopup(markerOrMural) {
  const m = markerOrMural.mural || markerOrMural;
  const anchor = markerOrMural.mural ? markerOrMural : null;

  addToRecents(m);

  const popupId = 'popup-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);

  const images = m.image_url
    ? m.image_url.split(REGEX_IMAGE_SPLIT)
        .map(url => url.trim())
        .filter(url => url && url.toLowerCase().startsWith('http'))
    : [];

  const isSavedInitial = savedMurals.some(sm => sm.uid === m.uid);

  const distanceAway = userLocation && m.lat && m.lng
    ? formatDistance(calculateDistanceMeters(userLocation, { lat: m.lat, lng: m.lng }))
    : null;

  let tourNarrative = null;
  if (activeTourDefinition) {
    if (activeTourDefinition.detailedStops) {
      const detailedStop = activeTourDefinition.detailedStops.find(ds => ds.uid === m.uid);
      if (detailedStop) tourNarrative = detailedStop.narrative;
    }
    if (!tourNarrative) tourNarrative = m.description;
  }

  const html = `
    <div id="${popupId}" style="width:min(500px, calc(100vw - 32px)); min-width:0; max-width:calc(100vw - 32px); font-family: system-ui, sans-serif; color: var(--text-main); background: var(--panel-bg); padding: 16px; box-sizing: border-box; max-height: 80vh; overflow-y: auto; overflow-x: hidden; touch-action: pan-y; border-radius: 8px; flex-shrink: 0;">
      <div style="position: relative; margin-bottom: 16px;">
        <h2 style="margin: 0; font-size: 18px; font-weight: 600; color: var(--heading-color); text-align: center; padding-right: 30px;">
          ${escapeHtml(m.name)}${m.year ? ` (${m.year})` : ''}
        </h2>
        <button id="${popupId}-close"
                style="position: absolute; top: 0; right: 0; background: rgba(255,255,255,0.1); border: none; font-size: 26px; cursor: pointer; color: #9ca3af; padding: 0; width: 36px; height: 36px; min-width: 36px; min-height: 36px; display: flex; align-items: center; justify-content: center; line-height: 1; border-radius: 6px; transition: all 0.2s; touch-action: manipulation;"
                onmouseover="this.style.background='rgba(255,255,255,0.2)'; this.style.color='#ffffff';"
                onmouseout="this.style.background='rgba(255,255,255,0.1)'; this.style.color='#9ca3af';"
                title="Close">
          &times;
        </button>
      </div>
      ${distanceAway ? `<div style="display:flex; justify-content:center; margin-bottom:12px;">
          <span class="distance-pill" style="background:rgba(59,130,246,0.18); border:1px solid rgba(59,130,246,0.35); color:var(--text-main);">
            ${distanceAway} away
          </span>
        </div>` : ""}

      ${tourNarrative ? `
        <div class="tour-insight-box">
          <div style="color: var(--brand-pink); font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px;">
            Tour Insight
          </div>
          <div style="font-size: 14px; line-height: 1.5; color: var(--text-main); font-style: italic;">"${escapeHtml(tourNarrative)}"</div>
        </div>
      ` : ''}

      ${images.length > 0 ? `
        <div class="popup-image-card" style="position: relative; margin-bottom: 16px; border-radius: 8px; overflow: hidden; background: #f3f4f6;">
          <div style="position: relative; width: 100%; padding-top: 56.25%; background: #e5e7eb;">
            <img id="${popupId}-img" src="${images[0]}" alt="${escapeHtml(m.name)}"
                 style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; object-fit: cover;" loading="lazy">
            ${images.length > 1 ? `
              <button id="${popupId}-prev" style="position: absolute; left: 8px; top: 50%; transform: translateY(-50%); background: rgba(255,255,255,0.9); border: none; width: 36px; height: 36px; border-radius: 50%; cursor: pointer; font-size: 18px; color: #1f2937; display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 4px rgba(0,0,0,0.2); transition: all 0.2s;">
              &lt;
            </button>
            <button id="${popupId}-next" style="position: absolute; right: 8px; top: 50%; transform: translateY(-50%); background: rgba(255,255,255,0.9); border: none; width: 36px; height: 36px; border-radius: 50%; cursor: pointer; font-size: 18px; color: #1f2937; display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 4px rgba(0,0,0,0.2); transition: all 0.2s;">
              &gt;
            </button>
            ` : ''}
          </div>
        </div>
      ` : ''}

      <div class="popup-meta-grid" style="display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 20px;">
        <div style="display: flex; flex-direction: column; gap: 12px;">
          <div>
            <div style="color: #9ca3af; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Students:</div>
            <div style="color: var(--text-main); font-size: 14px; font-weight: 500;">${escapeHtml(m.students_involved || '—')}</div>
          </div>
          <div>
            <div style="color: #9ca3af; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Teaching Artist:</div>
            <div style="color: var(--text-main); font-size: 14px; font-weight: 500;">${escapeHtml(m.artist_names || '—')}</div>
          </div>
        </div>

        <div style="display: flex; flex-direction: column; gap: 12px;">
          <div>
            <div style="color: #9ca3af; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">School:</div>
            <div style="color: var(--text-main); font-size: 14px; font-weight: 500;">${escapeHtml(m.school || '—')}</div>
          </div>
          <div>
            <div style="color: #9ca3af; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Borough:</div>
            <div style="color: var(--text-main); font-size: 14px; font-weight: 500;">${escapeHtml(m.borough || '—')}</div>
          </div>
          <div>
            <div style="color: #9ca3af; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Location:</div>
            <div style="color: var(--text-main); font-size: 14px; font-weight: 500;">${escapeHtml(m.setting || '—')}</div>
          </div>
        </div>
      </div>

      <div style="margin-bottom: 16px;">
        <div style="display:flex; align-items:flex-start; gap:10px; padding:11px 14px; background:rgba(59,130,246,0.08); border-radius:10px; border:1px solid rgba(59,130,246,0.25);">
          <div style="min-width:0;">
            <div style="color:var(--brand-blue); font-size:11px; text-transform:uppercase; letter-spacing:0.6px; font-weight:600; margin-bottom:3px;">
              Address
            </div>
            <div id="${popupId}-address-text" style="color:var(--text-main); font-size:13.5px; line-height:1.4; font-weight:500;">
              Looking up address…
            </div>
          </div>
        </div>
      </div>

      ${(m.description || m.theme) && m.description !== tourNarrative ? `
      <div style="margin-bottom: 16px;">
        <h3 style="margin: 0 0 8px 0; font-size: 14px; font-weight: 600; color: var(--heading-color); text-align: center; text-transform: uppercase; letter-spacing: 0.5px;">Mural Description</h3>
        <div style="color: var(--text-main); font-size: 14px; line-height: 1.6;">
          ${escapeHtml(m.description || m.theme)}
        </div>
      </div>` : (!tourNarrative && !m.theme ? '<div style="margin-bottom:16px; font-size:14px; color:var(--text-muted); text-align:center;">No description available for this mural.</div>' : '')}

      <div class="popup-action-row" style="display:flex; gap:12px; flex-wrap:wrap; margin-top: 12px;">
        <button id="${popupId}-save"
          style="flex:1; border:1px solid ${isSavedInitial ? '#ef4444' : 'var(--panel-border)'}; border-radius:999px; background:${isSavedInitial ? 'rgba(239, 68, 68, 0.1)' : 'transparent'}; color:${isSavedInitial ? '#ef4444' : 'var(--text-main)'}; font-weight:600; padding:10px 18px; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px; font-family:system-ui,sans-serif;">
          <span style="font-size: 16px;">${isSavedInitial ? '❤️' : '🤍'}</span>
          <span>${isSavedInitial ? 'Saved' : 'Save'}</span>
        </button>
        <button id="${popupId}-directions"
          style="flex:1; border:none; border-radius:999px; background:#3b82f6; color:#0f172a; font-weight:600; padding:10px 18px; cursor:pointer; font-size:14px; font-family:system-ui,sans-serif;">
          Directions
        </button>
        <button id="${popupId}-streetview"
          style="flex:1; border:1px solid var(--panel-border); border-radius:999px; background:rgba(59,130,246,0.1); color:var(--text-main); font-weight:600; padding:10px 18px; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
          <span style="font-size: 16px;">🏙️</span>
          <span id="${popupId}-streetview-text">Street View ↗</span>
        </button>
        <button id="${popupId}-focus"
          style="flex:1; border:1px solid var(--panel-border); border-radius:999px; background:transparent; color:var(--text-main); font-weight:600; padding:10px 18px; cursor:pointer;">
          Center Map
        </button>
        ${m.detail_url ? `
        <a href="${m.detail_url}" target="_blank" rel="noopener"
          style="flex:1; text-align:center; text-decoration:none; border:none; border-radius:999px; background: linear-gradient(90deg, #34d399, #3b82f6); color:#0f172a; font-weight:600; padding:10px 18px; cursor:pointer; font-size: 14px; font-family: system-ui, sans-serif; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-width: 120px;">
          Portfolio ↗
        </a>` : ''}
      </div>
      <button id="${popupId}-close-bottom" style="width:100%; border:none; border-radius:999px; background: rgba(255,255,255,0.08); color: var(--text-main); font-weight:700; padding:14px 18px; cursor:pointer; font-size:14px; margin-top: 12px; text-transform:uppercase; letter-spacing:0.8px; touch-action: manipulation;">
        Back to Map
      </button>
    </div>
  `;

  const isMobilePopup = window.matchMedia('(max-width: 900px)').matches;
  infoWindow.setContent(html);

  if (isMobilePopup) {
    openMobileMuralPopup(html);
  } else if (anchor) {
    const anchorPosition = anchor.getLatLng();
    infoWindow.openAt({ lat: anchorPosition.lat, lng: anchorPosition.lng });
  } else if (m.lat && m.lng) {
    infoWindow.openAt({ lat: parseFloat(m.lat), lng: parseFloat(m.lng) });
  }

  if (narratorEnabled && window.speechSynthesis) {
    const speechDescription = tourNarrative && tourNarrative !== m.description ? tourNarrative : m.description;
    const narrationText = [m.name, speechDescription].filter(Boolean).join('. ');
    speakNarration(narrationText);
  }

  setTimeout(() => {
    const isNarrowPhone = window.matchMedia('(max-width: 420px)').matches;

    if (isNarrowPhone) {
      const popup = document.getElementById(popupId);
      if (popup) {
        popup.style.padding = '12px 10px';
        popup.style.width = 'calc(100vw - 20px)';
        popup.style.maxWidth = 'calc(100vw - 20px)';
      }

      const title = popup?.querySelector('h2');
      if (title) title.style.fontSize = '16px';

      const imgCard = popup?.querySelector('.popup-image-card');
      if (imgCard) {
        imgCard.style.marginBottom = '12px';
        const imgWrapper = imgCard.querySelector('div');
        if (imgWrapper) imgWrapper.style.paddingTop = '50%';
      }

      const metaGrid = popup?.querySelector('.popup-meta-grid');
      if (metaGrid) {
        metaGrid.style.gridTemplateColumns = '1fr';
        metaGrid.style.gap = '8px';
        metaGrid.style.marginBottom = '12px';
      }
      const actionRow = popup?.querySelector('.popup-action-row');
      if (actionRow) {
        actionRow.style.flexDirection = 'column';
        actionRow.style.gap = '8px';
      }
      const buttons = popup?.querySelectorAll('button, a');
      buttons?.forEach(el => {
        el.style.minHeight = '40px';
        el.style.fontSize = '12px';
      });
    }

    const customCloseBtn = document.getElementById(`${popupId}-close`);
    if (customCloseBtn) {
      customCloseBtn.addEventListener('click', () => {
        if (window.speechSynthesis) {
          window.speechSynthesis.cancel();
        }
        infoWindow.close();
        closeMobileMuralPopup();
      });
    }

    const customCloseBottomBtn = document.getElementById(`${popupId}-close-bottom`);
    if (customCloseBottomBtn) {
      customCloseBottomBtn.addEventListener('click', () => {
        if (window.speechSynthesis) {
          window.speechSynthesis.cancel();
        }
        infoWindow.close();
        closeMobileMuralPopup();
      });
    }

    setupMuralPopupContentListeners(m, popupId, isMobilePopup);
  }, 100);
}

// Render the selected tour's ordered stops and connect its navigation controls.
function renderTourItinerary() {
  const container = document.getElementById("tourCards");
  const subtitle = document.querySelector(".tours-panel-subtitle");
  if (!container || !activeTourDefinition) return;

  const tourColor = activeTourDefinition.color || "#3b82f6";
  if (subtitle) subtitle.style.display = 'none';

  if (!activeTourOrderedStops || activeTourOrderedStops.length === 0) {
    const tourEntryForOrdering = curatedTourStops.get(activeTourDefinition.id);
    if (tourEntryForOrdering) {
      activeTourOrderedStops = orderStopsForTour(tourEntryForOrdering.stops);
    }
    activeTourCursor = Math.max(0, Math.min(activeTourCursor, activeTourOrderedStops.length - 1));
  }

  const currentStop = activeTourOrderedStops[activeTourCursor] || { name: '' };
  const nextStop = activeTourOrderedStops[activeTourCursor + 1];

  let html = `
    <div class="tour-itinerary-wrapper">
      <div class="tour-itinerary-header" style="border-left: 4px solid ${tourColor};">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:12px;">
          <h3 style="margin:0; flex:1;">${escapeHtml(activeTourDefinition.name)}</h3>
          <button id="backToTours" style="background:#ef4444; color:white; border:none; padding:8px 16px; border-radius:4px; font-weight:600; cursor:pointer; font-size:12px; white-space:nowrap; transition:background 0.2s;" onmouseover="this.style.background='#dc2626';" onmouseout="this.style.background='#ef4444';">✕ End Tour</button>
        </div>
        <p style="font-size:12px; color: var(--text-muted); margin:0 0 8px 0;">${escapeHtml(activeTourDefinition.description)}</p>
        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:12px;">
          <span id="tourStopStatus" style="font-size:12px; color:var(--text-muted);">
            Stop ${activeTourCursor + 1} of ${activeTourOrderedStops.length}
          </span>
          <div style="display:flex; gap:6px; flex-wrap: wrap;">
            <button id="tourPrevStop" class="ghost-btn" style="padding:8px 12px;">Previous</button>
            <button id="tourNextStop" class="ghost-btn" style="padding:8px 12px;">Next</button>
            <button id="tourGoNext" class="ghost-btn" style="padding:8px 12px;">Navigate</button>
          </div>
        </div>
        <div id="tourNextHint" style="font-size:12px; color:var(--text-muted); margin-top:8px;">
          ${nextStop ? `Next: ${escapeHtml(nextStop.name)}` : 'This is the final stop.'}
        </div>
      </div>
      <div class="tour-itinerary-list">
  `;

  const tourEntry = curatedTourStops.get(activeTourDefinition.id);
  if (!tourEntry) return;
  const stops = orderStopsForTour(tourEntry.stops);

  stops.forEach((stop, idx) => {
    const isActiveStop = idx === activeTourCursor;
    html += `
      <div class="tour-itinerary-card${isActiveStop ? ' active-stop' : ''}" data-stop-uid="${stop.uid}">
        <div class="stop-badge" style="background: ${tourColor}">${idx + 1}</div>
        <div class="stop-content">
          <h4>${escapeHtml(stop.name)}</h4>
          <p>${escapeHtml(stop.school || stop.borough)}</p>
          ${stop.description ? `<p style="font-size:11px; opacity:0.7; font-style:italic; margin-top:4px; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; line-height:1.4;">${escapeHtml(stop.description)}</p>` : ''}
        </div>
      </div>
    `;
  });

  html += `</div></div>`;
  container.innerHTML = html;
  container.querySelectorAll('.tour-itinerary-card').forEach(card => {
    const uid = card.dataset.stopUid;
    if (!uid) return;
    card.addEventListener('click', () => focusOnMuralByUid(uid));
  });

  container.querySelector('#backToTours').onclick = () => {
    activeFilters.tour = null;
    activeTourDefinition = null;
    activeTourCursor = 0;
    activeTourOrderedStops = [];
    if (subtitle) subtitle.style.display = 'block';
    applyFilters();
    renderTourCards();
  };

  container.querySelector('#tourPrevStop')?.addEventListener('click', (e) => {
    e.preventDefault();
    if (activeTourCursor > 0) {
      setActiveTourStop(activeTourCursor - 1);
    }
  });
  container.querySelector('#tourNextStop')?.addEventListener('click', (e) => {
    e.preventDefault();
    if (activeTourCursor < activeTourOrderedStops.length - 1) {
      setActiveTourStop(activeTourCursor + 1);
    }
  });
  container.querySelector('#tourGoNext')?.addEventListener('click', (e) => {
    e.preventDefault();
    const nextStop = activeTourOrderedStops[activeTourCursor + 1];
    if (!nextStop) return;
    const origin = userLocation || activeTourOrderedStops[activeTourCursor] || null;
    if (!origin) return;
    if (!userLocation) {
      window.userLocation = { lat: origin.lat, lng: origin.lng };
    }
    window.calculateTransitDirections(nextStop.lat, nextStop.lng, nextStop.name);
  });

  updateTourNextHintAddress(nextStop);
}

function setActiveTourStop(index) {
  if (!activeTourOrderedStops || !activeTourOrderedStops.length) return;
  activeTourCursor = Math.max(0, Math.min(index, activeTourOrderedStops.length - 1));
  const stop = activeTourOrderedStops[activeTourCursor];
  if (!stop) return;

  const statusEl = document.getElementById('tourStopStatus');
  if (statusEl) {
    statusEl.textContent = `Stop ${activeTourCursor + 1} of ${activeTourOrderedStops.length}`;
  }

  const hintEl = document.getElementById('tourNextHint');
  if (hintEl) {
    const nextStop = activeTourOrderedStops[activeTourCursor + 1];
    hintEl.textContent = nextStop ? `Next: ${escapeHtml(nextStop.name)}` : 'This is the final stop.';
  }

  focusOnMuralByUid(stop.uid);
}

function refreshCustomTourIfActive() {
  if (!userLocation || activeFilters.tour !== `${CURATED_TOUR_PREFIX}custom-near-me`) return;

  const settingEl = document.getElementById('customTourSetting');
  const radiusEl = document.getElementById('customTourRadius');
  const limitEl = document.getElementById('customTourLimit');
  if (!settingEl || !radiusEl || !limitEl) return;

  const selectedSetting = settingEl.value || 'any';
  const radiusMiles = Number(radiusEl.value) || 1;
  const limitStops = Number(limitEl.value) || 6;
  const radiusMeters = Math.max(0.5, radiusMiles) * 1609.344;
  const nearby = getNearbyTourStops(userLocation, radiusMeters, limitStops, selectedSetting);

  if (nearby.stops.length < 2) {
    const summary = document.getElementById('customTourSummary');
    if (summary) {
      summary.textContent = `Not enough stops to create a tour with current settings. Increase radius or mural count.`;
    }
    return;
  }

  const customTour = {
    id: "custom-near-me",
    name: "My Local Mural Tour",
    description: `Local mural tour: ${nearby.uniqueStopCount} stops within ${radiusMiles} mile${radiusMiles === 1 ? '' : 's'}${selectedSetting !== 'any' ? ` (${selectedSetting})` : ''}.`,
    color: "#fbbf24",
    stops: nearby.stops,
    allMurals: nearby.stops,
    uidSet: new Set(nearby.stops.map(m => m.uid))
  };

  curatedTourStops.set(customTour.id, { definition: customTour, stops: customTour.stops, allMurals: customTour.allMurals, uidSet: customTour.uidSet });
  activeTourDefinition = customTour;
  activeTourOrderedStops = orderStopsForTour(customTour.stops);
  activeTourCursor = Math.min(activeTourCursor, activeTourOrderedStops.length - 1);

  applyFilters();
  renderTourItinerary();
  if (directionsPanel) {
    window.calculateTourDirections(activeTourOrderedStops, activeTourDefinition.name);
  }
}

function getNearbyTourStops(origin, radiusMeters, limit = 6, selectedSetting = 'any') {
  const normalizedSetting = (selectedSetting || 'any').toLowerCase();

  const nearby = allMurals
    .filter(m => m.lat !== null && m.lng !== null)
    .filter(m => {
      if (normalizedSetting === 'any') return true;
      const muralSetting = (m.setting || '').toLowerCase();
      if (normalizedSetting === 'interior') {
        return muralSetting.includes('interior') || muralSetting.includes('indoor');
      }
      if (normalizedSetting === 'exterior') {
        return muralSetting.includes('exterior') || muralSetting.includes('outdoor') || muralSetting === '';
      }
      return true;
    })
    .map(m => ({
      ...m,
      distance: calculateDistanceMeters(origin, { lat: m.lat, lng: m.lng })
    }))
    .filter(m => m.distance <= radiusMeters)
    .sort((a, b) => a.distance - b.distance);

  const uniqueStops = [];
  const seenLocations = new Set();
  for (const mural of nearby) {
    const locationKey = getLocationKey(mural.lat, mural.lng);
    if (!seenLocations.has(locationKey)) {
      uniqueStops.push(mural);
      seenLocations.add(locationKey);
      if (uniqueStops.length >= limit) break;
    }
  }

  return {
    stops: uniqueStops,
    muralCount: nearby.length,
    uniqueStopCount: uniqueStops.length
  };
}

// Build a visitor-specific tour from nearby, unique mural locations.
function createCustomTourNearMe() {
  if (!userLocation) {
    alert("Please set your location first using the search bar or GPS button.");
    return;
  }

  activeFilters.search = "";
  activeFilters.year = null;
  activeFilters.school = null;
  activeFilters.borough = null;
  activeFilters.setting = null;

  const settingEl = document.getElementById('customTourSetting');
  const radiusEl = document.getElementById('customTourRadius');
  const limitEl = document.getElementById('customTourLimit');
  const selectedSetting = settingEl ? settingEl.value : 'any';
  const radiusMiles = radiusEl ? Number(radiusEl.value) : 1;
  const limitStops = limitEl ? Number(limitEl.value) : 6;
  const radiusMeters = Math.max(0.5, radiusMiles) * 1609.344;

  const nearby = getNearbyTourStops(userLocation, radiusMeters, limitStops, selectedSetting);

  if (nearby.stops.length < 2) {
    const settingLabel = selectedSetting === 'any' ? '' : ` (${selectedSetting})`;
    alert(`Only ${nearby.uniqueStopCount} stop${nearby.uniqueStopCount === 1 ? '' : 's'} found${settingLabel} within ${radiusMiles} mile${radiusMiles === 1 ? '' : 's'}. Try a larger radius, more stops, or another setting!`);
    return;
  }

  const customTour = {
    id: "custom-near-me",
    name: "My Local Mural Tour",
    description: `Local mural tour: ${nearby.uniqueStopCount} stops within ${radiusMiles} mile${radiusMiles === 1 ? '' : 's'}${selectedSetting !== 'any' ? ` (${selectedSetting})` : ''}.`,
    color: "#fbbf24",
    stops: nearby.stops,
    allMurals: nearby.stops,
    uidSet: new Set(nearby.stops.map(m => m.uid))
  };

  curatedTourStops.set(customTour.id, { definition: customTour, stops: customTour.stops, allMurals: customTour.allMurals, uidSet: customTour.uidSet });
  activeFilters.tour = `${CURATED_TOUR_PREFIX}${customTour.id}`;
  activeTourDefinition = customTour;
  activeTourCursor = 0;
  activeTourOrderedStops = orderStopsForTour(customTour.stops);

  applyFilters();
  showToast(`Custom tour created within ${radiusMiles} mile${radiusMiles === 1 ? '' : 's'}!`);

  const toursContainer = document.getElementById("curatedToursContainer");
  const toggleIcon = document.getElementById("toggleCuratedToursIcon");
  if (toursContainer && toursContainer.style.display === "none") {
    toursContainer.style.display = "flex";
    if (toggleIcon) toggleIcon.textContent = "−";
  }
  renderTourItinerary();
  updateTourPolyline();

  if (activeTourOrderedStops && activeTourOrderedStops.length > 1) {
    window.calculateTourDirections(activeTourOrderedStops, activeTourDefinition.name);
  }

  const container = document.getElementById("tourCards");
  if (container) container.scrollIntoView({ behavior: 'smooth' });
}

// Combine text, dropdown, tour, and sampling filters before rebuilding map layers.
function applyFilters() {
  const searchLower = activeFilters.search.toLowerCase();
  let filtered = allMurals.filter(m => {
    if (activeFilters.search) {
      if (!m.searchableText.includes(searchLower)) {
        return false;
      }
    }

    if (activeFilters.year !== null) {
      if (String(m.year) !== String(activeFilters.year)) {
        return false;
      }
    }

    if (activeFilters.school !== null) {
      if (m.school !== activeFilters.school) {
        return false;
      }
    }

    if (activeFilters.borough !== null) {
      if (m.borough !== activeFilters.borough) {
        return false;
      }
    }

    if (activeFilters.setting !== null) {
      const mSetting = (m.setting || "").toLowerCase();
      if (!mSetting.includes(activeFilters.setting.toLowerCase())) {
        return false;
      }
    }

    if (activeFilters.tour !== null) {
      const tourId = activeFilters.tour.replace(CURATED_TOUR_PREFIX, "");
      const entry = curatedTourStops.get(tourId);
      if (!entry || !entry.uidSet.has(m.uid)) {
        return false;
      }
    }

    return true;
  });

  if (activeFilters.muralView < 100 && filtered.length > 0) {
    const targetCount = Math.ceil((filtered.length * activeFilters.muralView) / 100);
    const shuffled = [...filtered].sort(() => Math.random() - 0.5);
    filtered = shuffled.slice(0, targetCount);
  }

  currentVisibleMurals = filtered;
  updateTourPolyline();
  createMarkers(filtered);

  if (activeTourDefinition) {
    renderTourItinerary();
  }

  if (userLocation) {
    const nearest = findNearestMurals(5);
    if (!activeFilters.tour || !activeFilters.tour.startsWith(CURATED_TOUR_PREFIX)) {
      drawSearchConnections(userLocation, nearest);
    } else {
      clearSearchConnections();
    }
    renderNearestList(nearest);
  }
}

// Populate filter menus from loaded mural data and preserve the current selections.
function populateFilters() {
  const years = new Set();
  const schools = new Set();
  const boroughs = new Set();
  const settings = new Set();

  allMurals.forEach(m => {
    if (m.year) years.add(m.year);
    if (m.school) schools.add(m.school);
    if (m.borough) boroughs.add(m.borough);
    if (m.setting) settings.add(m.setting);
  });

  const sortedYears = Array.from(years).sort((a, b) => Number(b) - Number(a));
  const sortedSchools = Array.from(schools).sort();
  const sortedBoroughs = Array.from(boroughs).sort();
  const sortedSettings = Array.from(settings).sort();

  function buildSelect(id, options, activeValue, onChangeFn) {
    const sel = document.getElementById(id);
    if (!sel) return;
    const placeholder = sel.options[0]?.text || "All";
    sel.innerHTML = `<option value="">${placeholder}</option>`;
    options.forEach(({ value, label }) => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      if (value === activeValue) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.onchange = (e) => onChangeFn(e.target.value || null);
  }

  buildSelect(
    "yearFilter",
    sortedYears.map(y => ({ value: y, label: y })),
    activeFilters.year,
    (val) => { activeFilters.year = val; applyFilters(); }
  );

  buildSelect(
    "schoolsFilter",
    sortedSchools.map(s => ({ value: s, label: s })),
    activeFilters.school,
    (val) => { activeFilters.school = val; applyFilters(); }
  );

  buildSelect(
    "boroughFilter",
    sortedBoroughs.map(b => ({ value: b, label: b })),
    activeFilters.borough,
    (val) => { activeFilters.borough = val; applyFilters(); }
  );

  buildSelect(
    "settingFilter",
    sortedSettings.map(s => ({ value: s, label: s })),
    activeFilters.setting,
    (val) => { activeFilters.setting = val; applyFilters(); }
  );

}

function clearAllFilters() {
  activeFilters = {
    search: "", year: null, school: null, borough: null,
    setting: null, tour: null, muralView: 100
  };

  const safeClearValue = (id, val = "") => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };

  safeClearValue("searchInput");
  safeClearValue("yearFilter");
  safeClearValue("schoolsFilter");
  safeClearValue("boroughFilter");
  safeClearValue("settingFilter");

  const slider = document.getElementById("muralViewSlider");
  if (slider) {
    slider.value = 100;
    slider.style.setProperty('--val', 100);
    const label = document.getElementById("muralViewLabel");
    if (label) label.textContent = "100%";
  }

  clearUserLocation();
  applyFilters();
  populateFilters();
  renderTourCards();
}

function setupViewAllModals({ schools = [], boroughs = [] } = {}) {
  modalData = { schools, boroughs };
  const modal = document.getElementById("viewAllModal");
  const modalTitle = document.getElementById("modalTitle");
  const modalBody = document.getElementById("modalBody");
  const modalClose = document.getElementById("modalClose");

  function openModal(filterType) {
    modalBody.innerHTML = "";
    let title = "";
    let items = [];

    if (filterType === "school") {
      title = "All Schools / Sites";
      items = modalData.schools;
    } else if (filterType === "borough") {
      title = "All Boroughs";
      items = modalData.boroughs;
    } else {
      return;
    }

    modalTitle.textContent = title;

    items.forEach(item => {
      const value = item;
      const label = item;
      const div = document.createElement("div");
      div.className = "modal-item";
      if (filterType === "school" && activeFilters.school === value) div.classList.add("active");
      if (filterType === "borough" && activeFilters.borough === value) div.classList.add("active");

      div.textContent = label;
      div.addEventListener("click", () => {
        if (filterType === "school") {
          activeFilters.school = activeFilters.school === value ? null : value;
        } else if (filterType === "borough") {
          activeFilters.borough = activeFilters.borough === value ? null : value;
        }
        applyFilters();
        populateFilters();
        modal.classList.add("hidden");
      });
      modalBody.appendChild(div);
    });

    modal.classList.remove("hidden");
  }

  if (!modalListenersBound) {
    document.getElementById("schoolsViewAll")?.addEventListener("click", () => openModal("school"));
    document.getElementById("boroughViewAll")?.addEventListener("click", () => openModal("borough"));

    modalClose?.addEventListener("click", () => {
      modal.classList.add("hidden");
    });

    modal?.addEventListener("click", e => {
      if (e.target === modal) {
        modal.classList.add("hidden");
      }
    });

    modalListenersBound = true;
  }
}

function setupSearch() {
  const searchInput = document.getElementById("searchInput");
  const searchResults = document.getElementById("searchResults");
  const clearSearchBtn = document.getElementById("clearSearchBtn");
  if (!searchInput) return;

  let searchTimeout;

  // Keep the dropdown and its accessible expanded state synchronized.
  function hideSearchResults() {
    if (!searchResults) return;
    searchResults.classList.remove("visible");
    searchResults.replaceChildren();
    searchInput.setAttribute("aria-expanded", "false");
  }

  // Build suggestions with text nodes so spreadsheet content is never interpreted as HTML.
  function renderSearchResults(query) {
    if (!searchResults) return;
    const searchTerm = query.trim().toLowerCase();
    searchResults.replaceChildren();

    if (!searchTerm) {
      hideSearchResults();
      return;
    }

    const matches = allMurals
      .filter(mural => mural.searchableText.includes(searchTerm))
      .slice(0, 8);

    if (matches.length === 0) {
      const emptyResult = document.createElement("div");
      emptyResult.className = "search-result-item";
      emptyResult.textContent = "No matching murals";
      searchResults.appendChild(emptyResult);
    } else {
      matches.forEach(mural => {
        const result = document.createElement("button");
        result.type = "button";
        result.className = "search-result-item";
        result.setAttribute("role", "option");

        const title = document.createElement("span");
        title.textContent = mural.name;
        result.appendChild(title);

        const details = [mural.school, mural.borough, mural.year].filter(Boolean).join(" · ");
        if (details) {
          const subtitle = document.createElement("span");
          subtitle.className = "result-sub";
          subtitle.textContent = details;
          result.appendChild(subtitle);
        }

        result.addEventListener("click", () => {
          searchInput.value = mural.name;
          activeFilters.search = mural.name;
          clearTimeout(searchTimeout);
          applyFilters();
          hideSearchResults();
          focusOnMuralByUid(mural.uid);
        });
        searchResults.appendChild(result);
      });
    }

    searchResults.classList.add("visible");
    searchInput.setAttribute("aria-expanded", "true");
  }

  searchInput.addEventListener("input", (e) => {
    clearTimeout(searchTimeout);
    renderSearchResults(e.target.value);
    searchTimeout = setTimeout(() => {
      activeFilters.search = e.target.value;
      applyFilters();
    }, 150);
  });

  searchInput.setAttribute("aria-controls", "searchResults");
  searchInput.setAttribute("aria-autocomplete", "list");
  searchInput.setAttribute("aria-expanded", "false");
  searchResults?.setAttribute("role", "listbox");

  searchInput.addEventListener("keydown", event => {
    if (event.key === "Escape") hideSearchResults();
  });

  clearSearchBtn?.addEventListener("click", () => {
    clearTimeout(searchTimeout);
    searchInput.value = "";
    activeFilters.search = "";
    applyFilters();
    hideSearchResults();
    searchInput.focus();
  });
}

// Bind the map sampling slider; other filter controls are initialized separately.
function setupMuralView() {
  const slider = document.getElementById("muralViewSlider");
  const label = document.getElementById("muralViewLabel");

  function syncTrack(val) {
    if (slider) slider.style.setProperty('--val', val);
  }

  if (slider) {
    syncTrack(slider.value);
    slider.addEventListener("input", () => {
      const val = parseInt(slider.value);
      if (label) label.textContent = `${val}%`;
      syncTrack(val);
      activeFilters.muralView = val;
      applyFilters();
    });
  }
}

function setupFilterControls() {
  const clearAllFiltersBtn = document.getElementById("clearAllFiltersBtn");
  if (clearAllFiltersBtn) {
    clearAllFiltersBtn.addEventListener("click", clearAllFilters);
  }
}

function initLayoutControls() {
  const hideBtn = document.getElementById("sidebarHideBtn") || document.querySelector(".sidebar-hide-btn");
  const showTab = document.getElementById("sidebarShowTab") || document.querySelector(".sidebar-show-tab");
  const mobileHandle = document.getElementById("mobileSheetHandle");
  const sidebar = document.getElementById("sidebar");
  const body = document.body;
  const mq = window.matchMedia("(max-width: 768px)");

  function updateSidebarVisibility(isVisible) {
    if (mq.matches) {
      sidebar?.classList.remove("hidden");
      sidebar?.classList.toggle("mobile-sheet-collapsed", !isVisible);
      showTab?.classList.add("hidden");
      showTab?.setAttribute("aria-expanded", String(isVisible));
      mobileHandle?.setAttribute("aria-expanded", String(isVisible));
      mobileHandle?.setAttribute(
        "aria-label",
        isVisible ? "Swipe down to collapse controls" : "Swipe up to expand controls"
      );
      body.classList.toggle("sidebar-open", isVisible);
      return;
    }

    if (isVisible) {
      sidebar?.classList.remove("hidden");
      showTab?.classList.add("hidden");
      showTab?.setAttribute("aria-expanded", "true");
      body.classList.add("sidebar-open");
    } else {
      sidebar?.classList.add("hidden");
      showTab?.classList.remove("hidden");
      showTab?.setAttribute("aria-expanded", "false");
      body.classList.remove("sidebar-open");
    }
  }

  window.setSidebarVisibility = updateSidebarVisibility;

  function syncSidebarState() {
    if (!mq.matches) {
      body.classList.add("sidebar-open");
      updateSidebarVisibility(true);
    } else {
      body.classList.remove("sidebar-open");
      updateSidebarVisibility(false);
    }
  }

  syncSidebarState();
  mq.addEventListener("change", syncSidebarState);

  hideBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    updateSidebarVisibility(false);
  });

  showTab?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    updateSidebarVisibility(true);
  });

  if (mobileHandle) {
    let startY = null;
    let startPointerId = null;

    mobileHandle.addEventListener("pointerdown", (event) => {
      if (!mq.matches) return;
      startY = event.clientY;
      startPointerId = event.pointerId;
      mobileHandle.setPointerCapture(event.pointerId);
    });

    mobileHandle.addEventListener("pointerup", (event) => {
      if (!mq.matches || event.pointerId !== startPointerId || startY === null) return;
      const deltaY = event.clientY - startY;
      startY = null;
      startPointerId = null;
      if (Math.abs(deltaY) < 30) return;
      updateSidebarVisibility(deltaY < 0);
    });

    mobileHandle.addEventListener("pointercancel", () => {
      startY = null;
      startPointerId = null;
    });

    mobileHandle.addEventListener("keydown", (event) => {
      if (!mq.matches || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      updateSidebarVisibility(sidebar?.classList.contains("mobile-sheet-collapsed"));
    });
  }
}

function setupNearestControls() {
  // Kept as no-op
}

function updateCustomTourSummary() {
  const summary = document.getElementById('customTourSummary');
  if (!summary) return;

  const radiusEl = document.getElementById('customTourRadius');
  const limitEl = document.getElementById('customTourLimit');
  const settingEl = document.getElementById('customTourSetting');
  if (!radiusEl || !limitEl || !settingEl) return;

  const radiusMiles = Number(radiusEl.value) || 1;
  const limitStops = Number(limitEl.value) || 6;
  const selectedSetting = settingEl.value || 'any';

  if (!userLocation) {
    summary.textContent = 'Set your location first to preview local tour stops.';
    return;
  }

  const radiusMeters = Math.max(0.5, radiusMiles) * 1609.344;
  const nearby = getNearbyTourStops(userLocation, radiusMeters, limitStops, selectedSetting);
  const stopsText = `${nearby.uniqueStopCount} stop${nearby.uniqueStopCount === 1 ? '' : 's'}`;
  const muralsText = `${nearby.muralCount} mural${nearby.muralCount === 1 ? '' : 's'}`;
  summary.textContent = `${stopsText} available within ${radiusMiles} mile${radiusMiles === 1 ? '' : 's'} (${muralsText} total).`;
}

function setupCustomTourRadiusControl() {
  const configs = [
    { id: 'customTourRadius', labelId: 'customTourRadiusLabel', unit: 'mile', suffix: 's' },
    { id: 'customTourLimit', labelId: 'customTourLimitLabel', unit: 'stop', suffix: 's' }
  ];

  configs.forEach(config => {
    const slider = document.getElementById(config.id);
    const label = document.getElementById(config.labelId);
    if (!slider || !label) return;

    const update = () => {
      const val = Number(slider.value);
      label.textContent = `${val} ${config.unit}${val === 1 ? '' : config.suffix}`;
      const min = parseFloat(slider.min) || 0;
      const max = parseFloat(slider.max) || (config.id === 'customTourRadius' ? 5 : 20);
      const percent = ((val - min) / (max - min)) * 100;
      slider.style.setProperty('--val', percent);
      updateCustomTourSummary();
      refreshCustomTourIfActive();
    };

    update();
    slider.addEventListener('input', update);
  });

  const settingEl = document.getElementById('customTourSetting');
  if (settingEl) {
    settingEl.addEventListener('change', () => {
      updateCustomTourSummary();
      refreshCustomTourIfActive();
    });
  }
}

function setLocateButtonState(isLoading) {
  const locateBtn = document.getElementById("locateMeBtn");
  if (!locateBtn) return;
  locateBtn.disabled = isLoading;
  locateBtn.textContent = isLoading ? "Locating…" : "Find Murals Near Me";
}

// Request and display the visitor's location, then refresh nearby-mural results.
function requestUserLocation() {
  if (!navigator.geolocation) {
    renderNearestList([], "Geolocation is not supported in this browser.");
    return;
  }
  setLocateButtonState(true);
  navigator.geolocation.getCurrentPosition(handleLocationSuccess, handleLocationError, LOCATION_OPTIONS);
}

function handleLocationSuccess(position) {
  setLocateButtonState(false);
  const coords = {
    lat: position.coords.latitude,
    lng: position.coords.longitude
  };
  userLocation = coords;
  setUserLocationMarker(coords, position.coords.accuracy);
  applyFilters();
  updateCustomTourSummary();

  const clearBtn = document.getElementById("clearLocationBtn");
  if (clearBtn) {
    clearBtn.disabled = false;
  }
}

function handleLocationError(error) {
  setLocateButtonState(false);
  console.error("Geolocation error", error);
  const message =
    error.code === error.PERMISSION_DENIED
      ? "Location permission denied. Enable it in your browser and try again."
      : "Unable to fetch your location. Please try again.";
  renderNearestList([], message);
}

function setUserLocationMarker(position, accuracyMeters = 50) {
  if (!map) return;

  if (userLocationMarker) userLocationMarker.setMap(null);
  userLocationMarker = makeMarker({
    position,
    zIndex: 9999,
    interactive: false,
    content: createMarkerElement(`
      <div class="mural-marker-vnode user-location-marker">
        <div class="user-location-label">You are here</div>
        <div class="user-location-pulse"></div>
      </div>
    `)
  }).addTo(map);

  if (userAccuracyCircle) {
    userAccuracyCircle.setMap(null);
  }

  userAccuracyCircle = L.circle([position.lat, position.lng], {
    radius: Math.max(accuracyMeters, 30),
    fillColor: "#ef4444",
    fillOpacity: 0.1,
    color: "#ef4444",
    opacity: 0.4,
    weight: 1,
    interactive: false
  }).addTo(map);

  map.panTo([position.lat, position.lng]);
}

function clearUserLocation() {
  userLocation = null;
  applyFilters();

  if (userLocationMarker) {
    userLocationMarker.setMap(null);
    userLocationMarker = null;
  }
  if (userAccuracyCircle) {
    userAccuracyCircle.setMap(null);
    userAccuracyCircle = null;
  }

  if (directionsPanel) {
    directionsPanel.remove();
    directionsPanel = null;
  }

  if (typeof routeRenderers !== 'undefined' && routeRenderers.length > 0) {
    routeRenderers.forEach(renderer => renderer.setMap(null));
    routeRenderers = [];
  }

  if (typeof directionsRenderer !== 'undefined' && directionsRenderer) {
    directionsRenderer.setMap(null);
  }

  const clearBtn = document.getElementById("clearLocationBtn");
  if (clearBtn) {
    clearBtn.disabled = true;
  }

  renderNearestList();
  updateCustomTourSummary();
}

function findNearestMurals(limit = 4) {
  if (!userLocation) return [];
  const source = currentVisibleMurals.length ? currentVisibleMurals : allMurals;
  return source
    .filter(mural => mural.lat !== null && mural.lng !== null)
    .map(mural => {
      const distance = calculateDistanceMeters(userLocation, { lat: mural.lat, lng: mural.lng });
      return { ...mural, distance };
    })
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit);
}

// Center the map on a mural and open its detail popup, whether or not its marker is visible.
function focusOnMuralByUid(uid) {
  if (searchInfoWindow) searchInfoWindow.close();

  const marker = markers.find(m => m.mural.uid === uid) || tourMarkers.find(m => m.mural.uid === uid);
  const mural = marker ? marker.mural : allMurals.find(m => m.uid === uid);

  if (!mural) return;

  if (window.setSidebarVisibility && window.matchMedia("(max-width: 768px)").matches) {
    window.setSidebarVisibility(false);
  }

  if (activeTourDefinition && activeTourOrderedStops && activeTourOrderedStops.length) {
    const tourIndex = activeTourOrderedStops.findIndex(stop => stop.uid === uid);
    if (tourIndex !== -1) {
      activeTourCursor = tourIndex;
      renderTourItinerary();
      const nextStop = activeTourOrderedStops[activeTourCursor + 1];
      updateTourNextHintAddress(nextStop);
      const currentStop = activeTourOrderedStops[activeTourCursor];
      if (currentStop && userLocation) {
        window.calculateTransitDirections(currentStop.lat, currentStop.lng, currentStop.name);
      }
    }
  }

  const lat = parseFloat(mural.lat);
  const lng = parseFloat(mural.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    showToast("This mural's address hasn't been placed on the map yet.");
    return;
  }
  map.setView([lat, lng], Math.max(map.getZoom(), 15));

  setTimeout(() => {
    showMuralPopup(marker || mural);
  }, 400);
}
window.focusOnMuralByUid = focusOnMuralByUid;

function renderNearestList(results = null, customMessage = "") {
  const container = document.getElementById("nearestResults");
  if (!container) return;

  container.innerHTML = "";

  if (customMessage) {
    container.classList.remove("empty");
    container.innerHTML = `<p style="color:var(--text-muted); font-size:13px; text-align:center;">${escapeHtml(customMessage)}</p>`;
    return;
  }

  if (results && results.length) {
    container.classList.remove("empty");
    results.slice(0, 5).forEach((m, idx) => {
      const card = document.createElement("div");
      card.className = "nearest-card";
      card.innerHTML = `
        <header style="align-items:flex-start;">
          <div style="display:flex; align-items:flex-start; gap:8px; min-width:0; flex:1;">
            <span style="font-size:10px; font-weight:800; color:#ffffff; background:var(--brand-blue); width:20px; height:20px; border-radius:50%; display:flex; align-items:center; justify-content:center; flex-shrink:0; margin-top:2px;">${idx + 1}</span>
            <h3 style="margin:0; font-size:15px; line-height:1.4; overflow-wrap:break-word;">${escapeHtml(m.name)}</h3>
          </div>
          <span class="distance-pill" style="margin-top:2px;">${formatDistance(m.distance)}</span>
        </header>
        <p style="margin:0; line-height:1.4; overflow-wrap:break-word;">${escapeHtml(m.school || m.borough || "Mural Location")}</p>
      `;
      card.addEventListener("click", () => {
        focusOnMuralByUid(m.uid);
        if (userLocation) {
          window.calculateTransitDirections(m.lat, m.lng, m.name);
        }
      });
      container.appendChild(card);
    });
    return;
  }

  container.classList.add("empty");
}

function clearMapRoutes() {
  if (routeRenderers && routeRenderers.length > 0) {
    routeRenderers.forEach(r => r.setMap(null));
    routeRenderers = [];
  }
  if (directionsRenderer) directionsRenderer.setMap(null);

  clearSearchConnections();
}

function clearSearchConnections() {
  searchConnectionLines.forEach(line => line.setMap(null));
  searchConnectionLines = [];
}

function drawSearchConnections(origin, nearestMurals) {
  clearSearchConnections();
  if (!map || !origin) return;

  nearestMurals.forEach((m, idx) => {
    if (m.lat == null || m.lng == null) return;
    const line = L.polyline([[origin.lat, origin.lng], [m.lat, m.lng]], {
      color: "#fbbf24",
      opacity: idx === 0 ? 0.8 : 0.3,
      weight: idx === 0 ? 3 : 1.5,
      interactive: false
    }).addTo(map);
    searchConnectionLines.push(line);
  });

  if (nearestMurals.length > 0 && nearestMurals[0].lat != null) {
    const closest = nearestMurals[0];
    window.calculateTransitDirections(closest.lat, closest.lng, closest.name);
  }
}

function addFullscreenControl(position) {
  const container = document.getElementById('map-container');
  if (!container || !container.requestFullscreen) return;

  const FullscreenControl = L.Control.extend({
    onAdd() {
      const bar = L.DomUtil.create('div', 'leaflet-bar');
      const button = L.DomUtil.create('a', 'map-fullscreen-btn', bar);
      button.href = '#';
      button.title = 'Toggle fullscreen';
      button.setAttribute('role', 'button');
      button.setAttribute('aria-label', 'Toggle fullscreen');
      button.textContent = '⛶';
      L.DomEvent.disableClickPropagation(bar);
      L.DomEvent.on(button, 'click', (e) => {
        L.DomEvent.preventDefault(e);
        if (document.fullscreenElement) document.exitFullscreen();
        else container.requestFullscreen().catch(() => {});
      });
      return bar;
    }
  });
  new FullscreenControl({ position }).addTo(map);
  document.addEventListener('fullscreenchange', () => map.invalidateSize());
}

// Load mural records, initialize the map and bind controls after the spreadsheet arrives.
async function initMap() {
  try {
    setupNearestControls();
    showError(false);
    showLoading(true);

    const murals = await loadMuralsFromSheet();
    allMurals = murals;

    const clearBtn = document.getElementById('clearLocationBtn');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        if (activeTourDefinition) {
          activeFilters.tour = null;
          activeTourDefinition = null;
          activeTourCursor = 0;
          activeTourOrderedStops = [];
          if (activeTourPolyline) {
            activeTourPolyline.setMap(null);
            activeTourPolyline = null;
          }
          tourMarkers.forEach(m => m.setMap(null));
          tourMarkers = [];
          if (directionsPanel) {
            directionsPanel.remove();
            directionsPanel = null;
          }
          routeRenderers.forEach(r => r.setMap(null));
          routeRenderers = [];
        }

        clearMapRoutes();
        const addressInput = document.getElementById('manual-address-input');
        if (addressInput) addressInput.value = "";
        userLocation = null;
        clearUserLocation();
      });
    }

    applyKnownCoordinates(allMurals);

    const isPhoneViewport = window.matchMedia("(max-width: 768px)").matches;
    map = L.map("map", {
      center: [DEFAULT_CENTER.lat, DEFAULT_CENTER.lng],
      zoom: DEFAULT_ZOOM,
      maxZoom: 19,
      zoomControl: false,
      preferCanvas: true,
      doubleClickZoom: !isPhoneViewport
    });

    const basemapLayer = L.maplibreGL({
      style: "https://tiles.openfreemap.org/styles/liberty",
      transformStyle: (_previousStyle, nextStyle) => ({
        ...nextStyle,
        layers: nextStyle.layers.map(layer => {
          const filter = layer.filter;
          const refLengthFilter = Array.isArray(filter) ? filter[1] : null;
          const isRoadShieldLayer =
            layer.id === "highway-shield-us-interstate" ||
            layer.id === "highway-shield-non-us";

          if (
            !isRoadShieldLayer ||
            !Array.isArray(filter) ||
            filter[0] !== "all" ||
            !Array.isArray(refLengthFilter) ||
            refLengthFilter[0] !== "<=" ||
            !Array.isArray(refLengthFilter[1]) ||
            refLengthFilter[1][0] !== "get" ||
            refLengthFilter[1][1] !== "ref_length"
          ) {
            return layer;
          }

          return {
            ...layer,
            filter: [
              "all",
              ["<=", ["to-number", ["get", "ref_length"], 99], 6],
              ...filter.slice(2)
            ]
          };
        })
      }),
      attributionControl: {
        customAttribution:
          '&copy; <a href="https://openfreemap.org/" target="_blank" rel="noopener">OpenFreeMap</a> | ' +
          '&copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> | ' +
          'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
      }
    });
    basemapLayer.addTo(map);
    const maplibreMap = basemapLayer.getMaplibreMap();
    maplibreMap.on("styleimagemissing", event => {
      if (!/^us-interstate_\d+$/.test(event.id)) return;
      const fallbackShield = maplibreMap.getImage("us-interstate_3");
      if (fallbackShield) maplibreMap.addImage(event.id, fallbackShield);
    });

    L.control.zoom({ position: isPhoneViewport ? "bottomright" : "bottomleft" }).addTo(map);
    L.control.scale({ position: "bottomright", metric: false }).addTo(map);
    addFullscreenControl(isPhoneViewport ? "bottomright" : "bottomleft");

    const infoWindowMaxWidth = isPhoneViewport ? Math.max(280, window.innerWidth - 32) : 520;
    infoWindow = createInfoWindow(infoWindowMaxWidth);
    renderSavedMurals();
    renderFeaturedMurals();

    currentVisibleMurals = allMurals;
    createMarkers(allMurals);
    populateFilters();
    setupManualLocationSearch();
    setupSearch();
    setupFilterControls();

    showLoading(false);

    geocodeMuralsWithAddresses(allMurals);
    const mapElement = document.getElementById('map');
    const mapContainerElement = document.getElementById('map-container');
    const htmlElement = document.documentElement;

    function updateFullscreenState() {
      const fullscreenEl = document.fullscreenElement;
      const isFullscreen = fullscreenEl === mapElement || fullscreenEl === mapContainerElement;
      if (isFullscreen) {
        htmlElement.classList.add('fullscreen-active');
      } else {
        htmlElement.classList.remove('fullscreen-active');
      }
    }

    document.addEventListener('fullscreenchange', updateFullscreenState);
    document.addEventListener('webkitfullscreenchange', updateFullscreenState);
    document.addEventListener('mozfullscreenchange', updateFullscreenState);
    document.addEventListener('MSFullscreenChange', updateFullscreenState);

    buildCuratedTours();
  } catch (err) {
    console.error(err);
    showError(true, err.message || "Failed to load mural data.");
    showLoading(false);
  }
}

// Direction requests, the floating panel, and the currently selected travel mode.
let directionsPanel = null;
let activeModeTab = 'WALKING';
let directionsRequestId = 0;

// Fetches walk / drive / bike routes through the given points and fills the directions panel.
function loadDirections(points, { onAllDone } = {}) {
  const requestId = ++directionsRequestId;
  const results = {};
  let completed = 0;
  const origin = points[0];
  const destination = points[points.length - 1];

  DIRECTION_MODES.forEach(mode => {
    fetchRoutes(points, mode.key).then(response => {
      if (requestId !== directionsRequestId) return;
      completed++;
      if (response) {
        results[mode.key] = { response, mode };
      }
      _updateModeTab(mode.key, response, mode);
      if (completed === DIRECTION_MODES.length) {
        if (onAllDone) onAllDone(results);
        _drawMode(results, activeModeTab, origin, destination);
        _showRouteList(results, activeModeTab, origin, destination);
      }
    });
  });

  window._directionsSelectMode = function(modeKey) {
    activeModeTab = modeKey;
    const tabContainer = directionsPanel || document;
    tabContainer.querySelectorAll('.dir-tab').forEach(t => {
      const isActive = t.dataset.mode === modeKey;
      t.classList.toggle('dir-tab--active', isActive);
    });
    if (document.activeElement) document.activeElement.blur();
    _drawMode(results, modeKey, origin, destination);
    _showRouteList(results, modeKey, origin, destination);
  };
}

// Name kept from the original app: shows directions from the visitor to one mural.
window.calculateTransitDirections = function(destLat, destLng, destName) {
  if (!userLocation) {
    alert("Please set your starting location first using the address bar or GPS button in the sidebar.");
    return;
  }

  if (infoWindow) infoWindow.close();

  routeRenderers.forEach(r => r.setMap(null));
  routeRenderers = [];

  const origin = { lat: userLocation.lat, lng: userLocation.lng };
  const destination = { lat: parseFloat(destLat), lng: parseFloat(destLng) };
  const label = destName || 'Mural';

  activeModeTab = 'WALKING';
  _buildDirectionsPanel(label, destLat, destLng);
  const knownMural = allMurals.find(m => m.lat === destination.lat && m.lng === destination.lng && m.address);
  updateDirectionsPanelAddress(destLat, destLng, knownMural ? knownMural.address : '');

  loadDirections([origin, destination]);
};

window.calculateTourDirections = function(stops, tourName) {
  if (!userLocation || !stops || stops.length === 0) return;
  if (infoWindow) infoWindow.close();

  routeRenderers.forEach(r => r.setMap(null));
  routeRenderers = [];

  const lastStop = stops[stops.length - 1];
  const points = [
    { lat: userLocation.lat, lng: userLocation.lng },
    ...stops.map(s => ({ lat: s.lat, lng: s.lng }))
  ];

  activeModeTab = 'WALKING';
  _buildDirectionsPanel(tourName, lastStop.lat, lastStop.lng, true);
  updateDirectionsPanelAddress(lastStop.lat, lastStop.lng, lastStop.address || '');

  updateTourPolyline();

  loadDirections(points, {
    onAllDone(results) {
      if (Object.keys(results).length === 0) {
        showToast('No multi-stop route available; showing direct tour path instead.');
      }
    }
  });
};

function _makeElementDraggable(el, handle) {
  let offsetX = 0, offsetY = 0, initialX = 0, initialY = 0;

  handle.addEventListener('mousedown', dragMouseDown);

  function dragMouseDown(e) {
    if (e.target.tagName === 'BUTTON' || e.target.closest('button')) return;

    e.preventDefault();
    initialX = e.clientX;
    initialY = e.clientY;

    const rect = el.getBoundingClientRect();
    offsetX = initialX - rect.left;
    offsetY = initialY - rect.top;

    document.addEventListener('mousemove', elementDrag);
    document.addEventListener('mouseup', closeDragElement);

    el.style.transition = 'none';
  }

  function elementDrag(e) {
    e.preventDefault();
    let x = e.clientX - offsetX;
    let y = e.clientY - offsetY;

    const maxX = window.innerWidth - el.offsetWidth;
    const maxY = window.innerHeight - el.offsetHeight;

    x = Math.max(0, Math.min(x, maxX));
    y = Math.max(0, Math.min(y, maxY));

    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }

  function closeDragElement() {
    document.removeEventListener('mousemove', elementDrag);
    document.removeEventListener('mouseup', closeDragElement);
    el.style.removeProperty('transition');
  }
}

// Create the draggable panel shared by single-mural and multi-stop directions.
function _buildDirectionsPanel(label, destLat, destLng, isTour = false) {
  if (directionsPanel) {
    directionsPanel.remove();
    directionsPanel = null;
  }

  const sidebar = document.getElementById('sidebar');
  const sidebarLeft = sidebar ? sidebar.offsetLeft : 72;
  const sidebarTop = sidebar ? sidebar.offsetTop : 16;
  const sidebarWidth = sidebar ? sidebar.offsetWidth : 380;
  const gap = 10;

  const borderColor = isTour ? 'var(--brand-pink)' : 'var(--panel-border)';
  const panelShadow = isTour ? '0 0 30px rgba(244, 114, 182, 0.25)' : 'var(--panel-shadow)';
  const headerBg = isTour ? 'rgba(244, 114, 182, 0.1)' : 'transparent';

  const transitOrigin = userLocation ? `&origin=${userLocation.lat},${userLocation.lng}` : '';
  const transitUrl = `https://www.google.com/maps/dir/?api=1${transitOrigin}&destination=${parseFloat(destLat)},${parseFloat(destLng)}&travelmode=transit`;

  const panel = document.createElement('div');
  panel.id = 'directions-panel';
  panel.style.cssText = `
    position: absolute;
    top: ${sidebarTop}px;
    left: ${sidebarLeft + sidebarWidth + gap}px;
    width: 280px;
    height: calc(100vh - ${sidebarTop + 16}px);
    background: var(--panel-bg, rgba(17,24,39,0.92));
    border: 1px solid ${borderColor};
    border-radius: 5px;
    box-shadow: ${panelShadow};
    backdrop-filter: blur(24px);
    -webkit-backdrop-filter: blur(24px);
    z-index: 10;
    display: flex;
    flex-direction: column;
    font-family: inherit;
    color: var(--text-main);
    overflow: hidden;
    opacity: 0;
    transform: translateX(-8px);
  `;

  panel.innerHTML = `
    <div id="dir-panel-header" style="display:flex; justify-content:space-between; align-items:center; background: ${headerBg};
                padding:10px 12px 8px; border-bottom:1px solid rgba(148,163,184,0.15); flex-shrink:0; cursor: move; border-radius: 5px 5px 0 0;">
      <div>
        <div style="font-size:11px; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.5px;">Directions to</div>
        <div style="font-size:13px; font-weight:600; color:var(--heading-color); margin-top:1px;
                    line-height:1.3; max-width:230px;">
          ${escapeHtml(label)}
        </div>
        <div id="dir-destination-address" style="font-size:12px; color:var(--text-muted); margin-top:6px; max-width:230px; line-height:1.4;"></div>
      </div>
      <div style="display:flex; gap:6px; align-items:center;">
        <button id="dir-panel-clear"
          style="background:rgba(148,163,184,0.15); border:1px solid var(--panel-border); color:var(--text-muted);
                 font-size:10px; font-weight:600; border-radius:999px; padding:2px 8px;
                 cursor:pointer; white-space:nowrap; transition: background 0.2s, border-color 0.2s;"
                 onmouseover="this.style.background='rgba(148,163,184,0.25)';"
                 onmouseout="this.style.background='rgba(148,163,184,0.15)';"
                 data-is-tour="${isTour}">
          ${isTour ? 'End Tour' : 'Clear'}
        </button>
        <button id="dir-panel-minimize" title="Minimize"
          style="background:#4a5568; border:1px solid #64748b; color:#ffffff;
                 font-size:16px; cursor:pointer; width:24px; height:24px; display:flex;
                 align-items:center; justify-content:center; border-radius:4px; line-height:1;
                 transition: background 0.2s, border-color 0.2s, color 0.2s;"
                 onmouseover="this.style.background='#64748b'; this.style.borderColor='#94a3b8';"
                 onmouseout="this.style.background='#4a5568'; this.style.borderColor='#64748b';">
          −</button>
        <button id="dir-panel-close" title="Close"
          style="background:#4a5568; border:1px solid #64748b; color:#ffffff;
                 font-size:16px; cursor:pointer; width:24px; height:24px; display:flex;
                 align-items:center; justify-content:center; border-radius:4px; line-height:1;
                 transition: background 0.2s, border-color 0.2s, color 0.2s;"
                 onmouseover="this.style.background='#64748b'; this.style.borderColor='#94a3b8';"
                 onmouseout="this.style.background='#4a5568'; this.style.borderColor='#64748b';">
          ×</button>
      </div>
    </div>
    <div id="dir-tabs" style="display:flex; width:100%; flex-shrink:0; overflow-x:auto; scrollbar-width:none; padding:0; background: rgba(148, 163, 184, 0.05); border-bottom: 1px solid rgba(148, 163, 184, 0.15); gap:0; margin-bottom: 10px;">
      <button class="dir-tab dir-tab--active" data-mode="WALKING"      <button class="dir-tab ${isTour ? 'dir-tab--active' : ''}" data-mode="WALKING" onclick="window._directionsSelectMode('WALKING')">
        <span style="font-size:16px;"><svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="currentColor"><path d="m280-40 112-564-72 28v136h-80v-188l202-86q14-6 29.5-7t29.5 4q14 5 26.5 14t20.5 23l40 64q26 42 70.5 69T760-520v80q-70 0-125-29t-94-74l-25 123 84 80v300h-80v-260l-84-64-72 324h-84Zm203.5-723.5Q460-787 460-820t23.5-56.5Q507-900 540-900t56.5 23.5Q620-853 620-820t-23.5 56.5Q573-740 540-740t-56.5-23.5Z"/></svg></span>
        <span style="font-size:11px; font-weight:600; margin-top:2px;">${isTour ? 'Tour Path' : 'Walk'}</span>
        <span id="dir-time-WALKING" style="font-size:10px; opacity:0.8; margin-top:1px;">…</span>
      </button>
      <button class="dir-tab" data-mode="DRIVING" onclick="window._directionsSelectMode('DRIVING')">
        <span style="font-size:16px;"><svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="currentColor"><path d="M240-200v40q0 17-11.5 28.5T200-120h-40q-17 0-28.5-11.5T120-160v-320l84-240q6-18 21.5-29t34.5-11h440q19 0 34.5 11t21.5 29l84 240v320q0 17-11.5 28.5T800-120h-40q-17 0-28.5-11.5T720-160v-40H240Zm-8-360h496l-42-120H274l-42 120Zm-32 80v200-200Zm100 160q25 0 42.5-17.5T360-380q0-25-17.5-42.5T300-440q-25 0-42.5 17.5T240-380q0 25 17.5 42.5T300-320Zm360 0q25 0 42.5-17.5T720-380q0-25-17.5-42.5T660-440q-25 0-42.5 17.5T600-380q0 25 17.5 42.5T660-320Zm-460 40h560v-200H200v200Z"/></svg></span>
        <span style="font-size:11px; font-weight:600; margin-top:2px;">Drive</span>
        <span id="dir-time-DRIVING" style="font-size:10px; opacity:0.8; margin-top:1px;">…</span>
      </button>
      <button class="dir-tab" data-mode="BICYCLING" onclick="window._directionsSelectMode('BICYCLING')">
        <span style="font-size:16px;"><svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="currentColor"><path d="M200-80q-83 0-141.5-58.5T0-280q0-83 58.5-141.5T200-480q83 0 141.5 58.5T400-280q0 83-58.5 141.5T200-80Zm85-115q35-35 35-85t-35-85q-35-35-85-35t-85 35q-35 35-35 85t35 85q35 35 85 35t85-35Zm155-5v-200L312-512q-12-11-18-25.5t-6-30.5q0-16 6.5-30.5T312-624l112-112q12-12 27.5-18t32.5-6q17 0 32.5 6t27.5 18l76 76q28 28 64 44t76 16v80q-57 0-108.5-22T560-604l-32-32-96 96 88 92v248h-80Zm123.5-563.5Q540-787 540-820t23.5-56.5Q587-900 620-900t56.5 23.5Q700-853 700-820t-23.5 56.5Q653-740 620-740t-56.5-23.5ZM760-80q-83 0-141.5-58.5T560-280q0-83 58.5-141.5T760-480q83 0 141.5 58.5T960-280q0 83-58.5 141.5T760-80Zm85-115q35-35 35-85t-35-85q-35-35-85-35t-85 35q-35 35-35 85t35 85q35 35 85 35t85-35Z"/></svg></span>
        <span style="font-size:11px; font-weight:600; margin-top:2px;">Bike</span>
        <span id="dir-time-BICYCLING" style="font-size:10px; opacity:0.8; margin-top:1px;">…</span>
      </button>
      <a class="dir-tab" href="${transitUrl}" target="_blank" rel="noopener" title="Open transit directions on Google Maps in a new tab">
        <span style="font-size:16px;"><svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="currentColor"><path d="M297.5-422.5Q280-405 280-380t17.5 42.5Q315-320 340-320t42.5-17.5Q400-355 400-380t-17.5-42.5Q365-440 340-440t-42.5 17.5Zm532.5-93Q880-471 880-400v160q0 33-23.5 56.5T800-160l80 80H520l80-80q-33 0-56.5-23.5T520-240v-160q0-71 50-115.5T700-560q80 0 130 44.5ZM679-291q-9 9-9 21t9 21q9 9 21 9t21-9q9-9 9-21t-9-21q-9-9-21-9t-21 9Zm-91-149q-4 9-6 19t-2 21v40h240v-40q0-11-2-21t-6-19H588ZM480-880q172 0 246 37t74 123v96q-18-6-38-9.5t-42-5.5v-41H240v120h260q-16 17-27.5 37T453-480H240v120q0 33 23.5 56.5T320-280h120v80H320v40q0 17-11.5 28.5T280-120h-40q-17 0-28.5-11.5T200-160v-82q-18-20-29-44.5T160-340v-380q0-83 77-121.5T480-880Zm2 120h224-448 224Zm-224 0h448q-15-17-64.5-28.5T482-800q-107 0-156.5 12.5T258-760Zm195 280Z"/></svg></span>
        <span style="font-size:11px; font-weight:600; margin-top:2px;">Transit</span>
        <span style="font-size:10px; opacity:0.8; margin-top:1px;">Open ↗</span>
      </a>
    </div>
    <div id="dir-route-list"
      style="overflow-y:auto; padding:8px 10px 12px; flex:1; scrollbar-width:thin;
             scrollbar-color:var(--panel-border) transparent;">
      <div style="text-align:center; color:var(--text-muted); padding:24px 0; font-size:13px;">
        Fetching routes…
      </div>
    </div>
  `;

  document.getElementById('app').appendChild(panel);
  directionsPanel = panel;

  const header = panel.querySelector('#dir-panel-header');
  if (header) {
    _makeElementDraggable(panel, header);
  }

  requestAnimationFrame(() => {
    panel.style.opacity = '1';
    panel.style.transform = 'translateX(0)';
    setTimeout(() => {
      if (panel) panel.style.removeProperty('opacity');
      if (panel) panel.style.removeProperty('transition');
      if (panel) panel.style.removeProperty('box-shadow');
    }, 400);
  });

  panel.querySelector('#dir-panel-close').addEventListener('click', () => {
    panel.remove();
    directionsPanel = null;
    routeRenderers.forEach(r => r.setMap(null));
    routeRenderers = [];
    if (directionsRenderer) directionsRenderer.setMap(null);
  });

  panel.querySelector('#dir-panel-clear').addEventListener('click', (e) => {
    e.currentTarget.blur();
    const isTourPanel = e.currentTarget.dataset.isTour === 'true';

    if (isTourPanel) {
      activeFilters.tour = null;
      activeTourDefinition = null;
      activeTourCursor = 0;
      activeTourOrderedStops = [];
      if (activeTourPolyline) {
        activeTourPolyline.setMap(null);
        activeTourPolyline = null;
      }
      tourMarkers.forEach(m => m.setMap(null));
      tourMarkers = [];
      applyFilters();
      renderTourCards();
      panel.remove();
      directionsPanel = null;
      routeRenderers.forEach(r => r.setMap(null));
      routeRenderers = [];
      if (directionsRenderer) directionsRenderer.setMap(null);
      return;
    }

    routeRenderers.forEach(r => r.setMap(null));
    routeRenderers = [];
    if (directionsRenderer) directionsRenderer.setMap(null);

    const listEl = panel.querySelector('#dir-route-list');
    if (listEl) {
      listEl.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding:24px 0; font-size:13px;">
        Select a travel mode above to see routes.
      </div>`;
    }

    activeModeTab = 'WALKING';
    panel.querySelectorAll('.dir-tab').forEach(t => {
      t.classList.toggle('dir-tab--active', t.dataset.mode === 'WALKING');
    });
  });

  const minBtn = panel.querySelector('#dir-panel-minimize');
  minBtn.addEventListener('click', (e) => {
    const isMin = panel.classList.toggle('minimized');
    minBtn.textContent = isMin ? '+' : '−';
    minBtn.title = isMin ? 'Expand' : 'Minimize';
    e.currentTarget.blur();
  });
}

async function updateDirectionsPanelAddress(lat, lng, explicitText = '') {
  const labelEl = document.getElementById('dir-destination-address');
  if (!labelEl) return;
  if (explicitText && explicitText.trim()) {
    labelEl.textContent = explicitText.trim();
    return;
  }

  labelEl.textContent = 'Loading address...';
  try {
    const address = await getAddressFromLatLng(lat, lng);
    labelEl.textContent = address || 'Address not available';
  } catch (err) {
    labelEl.textContent = 'Address not available';
  }
}

async function updateTourNextHintAddress(stop) {
  const hintEl = document.getElementById('tourNextHint');
  if (!hintEl) return;
  if (!stop) {
    hintEl.textContent = 'This is the final stop.';
    return;
  }

  const address = stop.address || (stop.neighborhood ? `${stop.neighborhood}, ${stop.borough || 'NY'}` : '');
  hintEl.textContent = `Next: ${stop.name}` + (address ? ` — ${address}` : '');

  if (!address && stop.lat != null && stop.lng != null) {
    const resolved = await getAddressFromLatLng(stop.lat, stop.lng);
    if (hintEl) {
      hintEl.textContent = `Next: ${stop.name} — ${resolved}`;
    }
  }
}

function _updateModeTab(modeKey, response, mode) {
  const timeEl = document.getElementById(`dir-time-${modeKey}`);
  if (!timeEl) return;

  const tabBtn = timeEl.closest('.dir-tab');
  const isHidden = tabBtn && tabBtn.style.display === 'none';

  if (!response) {
    timeEl.textContent = isHidden ? '' : 'N/A';
    return;
  }
  const best = response.routes.reduce((min, r) => {
    const secs = r.legs[0]?.duration?.value ?? Infinity;
    return secs < min ? secs : min;
  }, Infinity);
  timeEl.textContent = best === Infinity ? 'N/A' : _fmtDuration(best);
}

function _polylineOpts(modeKey, fallbackColor = '#3b82f6') {
  const color = fallbackColor;
  if (modeKey === 'WALKING') {
    return { color, weight: 6, opacity: 0.95, dashArray: '1 11', lineCap: 'round' };
  }
  return { color, weight: 5, opacity: 0.85 };
}

// Draws one route on the map, replacing any route already shown.
function _drawRoute(route, modeKey, color, fit = false) {
  routeRenderers.forEach(r => r.setMap(null));
  routeRenderers = [];
  if (!map || !route || !route.path.length) return;

  const line = L.polyline(route.path, { ..._polylineOpts(modeKey, color), interactive: false }).addTo(map);
  routeRenderers.push(line);

  if (fit) {
    map.fitBounds(L.latLngBounds(route.path), {
      paddingTopLeft: [isDesktopLayout() ? 420 : 40, 60],
      paddingBottomRight: [60, 60],
      maxZoom: 17
    });
  }
}

function _drawMode(results, modeKey, origin, destination) {
  routeRenderers.forEach(r => r.setMap(null));
  routeRenderers = [];

  const entry = results[modeKey];
  if (!entry) return;

  const colors = { WALKING: '#3b82f6', DRIVING: '#FE1CCF', BICYCLING: '#F3FF00' };
  const color = entry.mode?.color || colors[modeKey] || '#3b82f6';

  _drawRoute(entry.response.routes[0], modeKey, color, true);
}

function _showRouteList(results, modeKey, origin, destination) {
  const listEl = document.getElementById('dir-route-list');
  if (!listEl) return;

  const entry = results[modeKey];
  if (!entry) {
    listEl.innerHTML = `
      <div style="text-align:center; color:var(--brand-pink); padding:20px 0; font-size:13px;">
        No routes available for this mode.
      </div>`;
    return;
  }

  const routes = entry.response.routes;
  const mode = entry.mode;
  const colors = { TRANSIT: '#65FE08', WALKING: '#3b82f6', DRIVING: '#FE1CCF', BICYCLING: '#F3FF00' };
  const color = mode?.color || colors[modeKey] || '#3b82f6';

  listEl.innerHTML = '';

  routes.forEach((route, idx) => {
    const leg = route.legs[0];
    const duration = leg.duration?.text || '?';
    const distance = leg.distance?.text || '?';
    const summary = route.summary || '';
    const isBest = idx === 0;

    let stepsHtml = '';
    const topSteps = leg.steps.slice(0, 3);
    if (topSteps.length) {
      stepsHtml = `<ol style="margin:8px 0 0 0; padding-left:16px; font-size:11px; color: var(--text-muted); line-height:1.5;">
        ${topSteps.map(s => `<li>${escapeHtml(s.instructions || '')}</li>`).join('')}
        ${leg.steps.length > 3 ? `<li style="list-style:none; margin-left:-16px; color:#60a5fa;">
          + ${leg.steps.length - 3} more steps…</li>` : ''}
      </ol>`;
    }

    const card = document.createElement('div');
    card.className = 'dir-route-card';
    card.style.cssText = `
      padding:10px 12px;
      margin-bottom:6px;
      background:${isBest ? 'rgba(59,130,246,0.1)' : 'var(--card-bg)'};
      border:1px solid ${isBest ? 'rgba(59,130,246,0.35)' : 'rgba(148,163,184,0.15)'};
      border-radius:5px;
      cursor:pointer;
      transition:background 0.15s;
    `;
    card.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
        <div style="flex:1; min-width:0;">
          <div style="display:flex; align-items:center; gap:6px;">
            ${isBest ? `<span style="font-size:10px; background:${color}; color:#0f172a; font-weight:700; padding:1px 7px; border-radius:999px;">Best</span>` : ''}
            <span style="font-size:16px; font-weight:700; color:var(--heading-color);">${duration}</span>
            <span style="font-size:12px; color:var(--text-muted); white-space:normal;">${distance}</span>
          </div>
          ${summary ? `<div style="font-size:11px; color:var(--text-muted); margin-top:1px; white-space:normal; line-height:1.2;">via ${escapeHtml(summary)}</div>` : ''}
          ${stepsHtml}
        </div>
        <button class="dir-go-btn"
          data-route-idx="${idx}"
          style="flex-shrink:0; border:none; border-radius:999px; background:${color};
                 color:#0f172a; font-weight:700; font-size:12px; padding:7px 14px;
                 cursor:pointer; white-space:nowrap;"
          onclick="event.stopPropagation(); window._selectRoute(${idx})">
          Go
        </button>
      </div>
    `;

    card.addEventListener('mouseenter', () => {
      _drawRoute(route, modeKey, color);
    });

    listEl.appendChild(card);
  });

  window._directionsResultsStore = { results, modeKey, color };
}

window._selectRoute = function(routeIdx) {
  const store = window._directionsResultsStore;
  if (!store) return;
  const entry = store.results[store.modeKey];
  if (!entry) return;

  const selectedRoute = entry.response.routes[routeIdx];
  if (!selectedRoute) return;
  _drawRoute(selectedRoute, store.modeKey, store.color, true);

  const listEl = document.getElementById('dir-route-list');
  if (!listEl) return;

  listEl.querySelectorAll('.dir-itinerary').forEach(el => el.remove());
  listEl.querySelectorAll('.dir-go-btn').forEach(btn => {
    btn.textContent = 'Go';
    btn.style.background = store.color;
  });

  const goBtn = listEl.querySelector(`[data-route-idx="${routeIdx}"]`);
  if (goBtn) {
    goBtn.textContent = '✓';
    goBtn.style.background = '#22c55e';
  }

  const cards = listEl.querySelectorAll('.dir-route-card');
  const targetCard = cards[routeIdx];
  if (!targetCard) return;

  const itinerary = _buildItinerary(
    entry.response.routes[routeIdx],
    store.modeKey,
    store.color
  );

  targetCard.insertAdjacentElement('afterend', itinerary);
  itinerary.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

// Display each route leg as readable steps with its origin and destination.
function _buildItinerary(route, modeKey, color) {
  const leg = route.legs[0];
  const wrap = document.createElement('div');
  wrap.className = 'dir-itinerary';
  wrap.style.cssText = `
    margin: -4px 0 8px 0;
    padding: 10px 12px;
    background: var(--card-bg);
    border: 1px solid rgba(148,163,184,0.18);
    border-top: none;
    border-radius: 0 0 8px 8px;
    font-size: 11px;
    color: var(--text-main);
    line-height: 1.4;
  `;

  const dep = leg.departure_time?.text || '';
  const arr = leg.arrival_time?.text || '';
  const header = document.createElement('div');
  header.style.cssText = 'display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;';
  header.innerHTML = `
    <span style="font-weight:700; font-size:12px; color:var(--heading-color);">Itinerary</span>
    <div style="display:flex; align-items:center; gap:8px;">
      ${dep && arr ? `<span style="font-size:10px; color:var(--text-muted);">${dep} → ${arr}</span>` : ''}
      <button class="dir-itinerary-clear"
        style="background:none; border:1px solid var(--panel-border); color:var(--text-muted);
               font-size:11px; font-weight:600; border-radius:999px; padding:3px 9px;
               cursor:pointer; white-space:nowrap; line-height:1.4;">
        Clear
      </button>
    </div>
  `;

  header.querySelector('.dir-itinerary-clear').addEventListener('click', () => {
    wrap.remove();
    const listEl = document.getElementById('dir-route-list');
    const store = window._directionsResultsStore;
    if (listEl && store) {
      listEl.querySelectorAll('.dir-go-btn').forEach(btn => {
        btn.textContent = 'Go';
        btn.style.background = store.color;
      });
    }
    routeRenderers.forEach(r => r.setMap(null));
    routeRenderers = [];
    if (directionsRenderer) directionsRenderer.setMap(null);
  });

  wrap.appendChild(header);

  leg.steps.forEach((step) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex; gap:10px; margin-bottom:8px;';
    row.innerHTML = `
      <div style="display:flex; flex-direction:column; align-items:center; flex-shrink:0; width:20px;">
        <div style="width:18px; height:18px; border-radius:50%; background:rgba(34,197,94,0.18); border:1.5px solid #22c55e; display:flex; align-items:center; justify-content:center; flex-shrink:0; font-size:10px;">${step.icon || '•'}</div>
        <div style="width:2px; flex:1; background:rgba(148,163,184,0.2); margin:3px 0;"></div>
      </div>
      <div style="flex:1; padding-top:1px;">
        <div style="color:var(--text-main);">${escapeHtml(step.instructions || 'Continue')}</div>
        <div style="color:var(--text-muted); font-size:11px; margin-top:2px;">${[step.duration?.text, step.distance?.text].filter(Boolean).join(' · ')}</div>
      </div>
    `;
    wrap.appendChild(row);
  });

  const dest = document.createElement('div');
  dest.style.cssText = 'display:flex; gap:10px; align-items:flex-start;';
  dest.innerHTML = `
    <div style="width:18px; height:18px; border-radius:50%; background:#ef4444; border:2px solid #f87171; display:flex; align-items:center; justify-content:center; font-size:10px; flex-shrink:0;">📍</div>
    <div style="flex:1; padding-top:1px; color:#f87171; font-weight:600; font-size:11px;">
      Destination — ${escapeHtml(leg.end_address || document.getElementById('dir-destination-address')?.textContent || '')}
    </div>
  `;
  wrap.appendChild(dest);

  return wrap;
}

function _fmtDuration(seconds) {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} hr ${m % 60} min`;
}

// Shows address suggestions under the location box while the visitor types.
function setupAddressSuggestions(input, onPick) {
  const list = document.createElement('div');
  list.className = 'pac-container';
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  document.body.appendChild(list);

  let places = [];
  let highlighted = -1;
  let debounceTimer = null;
  let controller = null;

  const hide = () => {
    list.hidden = true;
    places = [];
    highlighted = -1;
  };

  const pick = (place) => {
    hide();
    onPick(place);
  };

  const render = () => {
    list.innerHTML = '';
    places.forEach((place, idx) => {
      const item = document.createElement('div');
      item.className = 'pac-item' + (idx === highlighted ? ' pac-item-selected' : '');
      item.setAttribute('role', 'option');
      item.textContent = place.label;
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pick(place);
      });
      list.appendChild(item);
    });
    const rect = input.getBoundingClientRect();
    list.style.left = `${rect.left}px`;
    list.style.top = `${rect.bottom + 4}px`;
    list.style.width = `${rect.width}px`;
    list.hidden = places.length === 0;
  };

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    if (controller) controller.abort();
    const text = input.value;
    if (text.trim().length < 3) {
      hide();
      return;
    }
    debounceTimer = setTimeout(() => {
      controller = new AbortController();
      suggestAddresses(text, controller.signal)
        .then(results => {
          if (input.value !== text) return;
          places = results;
          highlighted = -1;
          render();
        })
        .catch(() => {});
    }, 300);
  });

  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      highlighted = (highlighted + step + places.length) % places.length;
      render();
    } else if (e.key === 'Enter' && highlighted >= 0) {
      e.preventDefault();
      e.stopImmediatePropagation();
      pick(places[highlighted]);
    } else if (e.key === 'Escape' || e.key === 'Enter') {
      clearTimeout(debounceTimer);
      hide();
    }
  });

  input.addEventListener('blur', () => setTimeout(hide, 150));
}

// Wire address autocomplete, geocoding, GPS, and the visitor-location reset control.
function setupManualLocationSearch() {
  const addressInput = document.getElementById('manual-address-input');
  const startBtn = document.getElementById('start-search-btn');
  const gpsBtn = document.getElementById('use-device-gps-btn');
  const clearBtn = document.getElementById('clearLocationBtn');

  if (!addressInput) return;

  function applyLocation(lat, lng, labelText) {
    if (activeTourDefinition) {
      activeFilters.tour = null;
      activeTourDefinition = null;
      activeTourCursor = 0;
      activeTourOrderedStops = [];
      if (activeTourPolyline) {
        activeTourPolyline.setMap(null);
        activeTourPolyline = null;
      }
      tourMarkers.forEach(m => m.setMap(null));
      tourMarkers = [];
      if (directionsPanel) {
        directionsPanel.remove();
        directionsPanel = null;
      }
      routeRenderers.forEach(r => r.setMap(null));
      routeRenderers = [];
    }

    userLocation = { lat, lng };
    addressInput.value = labelText;
    addressInput.style.borderColor = '#22c55e';
    setUserLocationMarker(userLocation, 50);

    applyFilters();

    if (clearBtn) clearBtn.disabled = false;
  }

  function geocodeAddress(query) {
    if (!query.trim()) return;
    addressInput.disabled = true;
    addressInput.style.borderColor = 'rgba(148,163,184,0.35)';
    addressInput.value = 'Looking up address…';

    const showNotFound = () => {
      addressInput.value = query;
      addressInput.style.borderColor = '#ef4444';
      const nearestResults = document.getElementById('nearestResults');
      if (nearestResults) {
        nearestResults.classList.remove('empty');
        nearestResults.innerHTML = `<p style="color:#fca5a5; font-size:12px; margin:0;">
          Address not found. Try a more specific address or zip code.
        </p>`;
      }
      setTimeout(() => {
        addressInput.style.borderColor = 'rgba(148,163,184,0.35)';
      }, 3000);
    };

    searchAddress(query)
      .then(place => {
        addressInput.disabled = false;
        if (place) applyLocation(place.lat, place.lng, place.label || query);
        else showNotFound();
      })
      .catch(() => {
        addressInput.disabled = false;
        showNotFound();
      });
  }

  setupAddressSuggestions(addressInput, (place) => {
    applyLocation(place.lat, place.lng, place.label);
  });

  startBtn?.addEventListener('click', () => {
    if (addressInput.value && addressInput.value !== 'Looking up address…') {
      geocodeAddress(addressInput.value);
    }
  });

  addressInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      setTimeout(() => {
        if (addressInput.value && addressInput.value !== 'Looking up address…') {
          geocodeAddress(addressInput.value);
        }
      }, 150);
    }
  });

  addressInput.addEventListener('input', () => {
    addressInput.style.borderColor = 'rgba(148,163,184,0.35)';
  });

  if (gpsBtn) {
    gpsBtn.addEventListener('click', () => {
      if (!navigator.geolocation) {
        renderNearestList([], "Geolocation is not supported in this browser.");
        return;
      }
      gpsBtn.textContent = "Locating…";
      gpsBtn.disabled = true;
      navigator.geolocation.getCurrentPosition(
        (position) => {
          applyLocation(
            position.coords.latitude,
            position.coords.longitude,
            "Current Location"
          );
          gpsBtn.textContent = "Use Device GPS";
          gpsBtn.disabled = false;
        },
        () => {
          renderNearestList([], "Location access denied. Type your address instead.");
          gpsBtn.textContent = "Use Device GPS";
          gpsBtn.disabled = false;
        }
      );
    });
  }

  if (clearBtn) {
    clearBtn.disabled = true;
    clearBtn.addEventListener('click', () => {
      if (activeTourDefinition) {
        activeFilters.tour = null;
        activeTourDefinition = null;
        activeTourCursor = 0;
        activeTourOrderedStops = [];
        if (activeTourPolyline) {
          activeTourPolyline.setMap(null);
          activeTourPolyline = null;
        }
        tourMarkers.forEach(m => m.setMap(null));
        tourMarkers = [];
        if (directionsPanel) {
          directionsPanel.remove();
          directionsPanel = null;
        }
        routeRenderers.forEach(r => r.setMap(null));
        routeRenderers = [];
      }

      addressInput.value = "";
      addressInput.style.borderColor = 'rgba(148,163,184,0.35)';
      clearSearchConnections();
      clearUserLocation();
      clearBtn.disabled = true;
      const nearestResults = document.getElementById('nearestResults');
      if (nearestResults) {
        nearestResults.innerHTML = '';
        nearestResults.classList.add('empty');
      }
    });
  }
}

// Keep the user's selected light/dark theme in browser storage.
function setupThemeToggle() {
  const toggleBtn = document.getElementById('themeToggle');
  const toggleText = document.getElementById('themeToggleText');
  if (!toggleBtn || !toggleText) return;

  const isInitiallyLight = document.documentElement.classList.contains('light-mode');
  toggleText.textContent = isInitiallyLight ? "Dark Mode" : "Light Mode";

  toggleBtn.addEventListener('click', () => {
    const isLight = document.documentElement.classList.toggle('light-mode');
    localStorage.setItem('theme', isLight ? 'light' : 'dark');
    toggleText.textContent = isLight ? "Dark Mode" : "Light Mode";
  });
}

// Persist narrator opt-in and stop current speech when narration is disabled.
function setupNarratorToggle() {
  const toggle = document.getElementById('enableNarrator');
  if (!toggle) return;

  toggle.checked = narratorEnabled;
  toggle.addEventListener('change', (event) => {
    narratorEnabled = event.target.checked;
    localStorage.setItem('enableNarrator', narratorEnabled);
    if (!narratorEnabled && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
  });
}

function speakNarration(text) {
  if (!narratorEnabled || !text || typeof window.speechSynthesis === 'undefined') return;

  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1;
  utterance.pitch = 1;
  utterance.volume = 1;
  utterance.lang = 'en-US';
  window.speechSynthesis.speak(utterance);
}

function setupSearchFiltersToggle() {
  const toggleBtn = document.getElementById("toggleSearchFiltersBtn");
  const filtersContainer = document.getElementById("searchFiltersContainer");
  const toggleIcon = document.getElementById("toggleSearchFiltersIcon");

  if (!toggleBtn || !filtersContainer || !toggleIcon) return;

  toggleBtn.addEventListener("click", () => {
    if (filtersContainer.style.display === "none") {
      filtersContainer.style.display = "flex";
      toggleIcon.textContent = "−";
    } else {
      filtersContainer.style.display = "none";
      toggleIcon.textContent = "+";
    }
  });
}

function setupCreateCustomTourButton() {
  const topBtn = document.getElementById("createCustomTourBtn");
  if (!topBtn) {
    console.warn("createCustomTourBtn element not found");
    return;
  }

  topBtn.replaceWith(topBtn.cloneNode(true));
  const freshBtn = document.getElementById("createCustomTourBtn");

  if (!freshBtn) return;

  freshBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (!userLocation) {
      alert("Please set your location first using the search bar or GPS button.");
      return;
    }

    const customTourId = `${CURATED_TOUR_PREFIX}custom-near-me`;
    const isCustomActive = activeFilters.tour === customTourId;

    if (isCustomActive) {
      activeFilters.tour = null;
      activeTourDefinition = null;
      activeTourCursor = 0;
      activeTourOrderedStops = [];
      if (activeTourPolyline) {
        activeTourPolyline.setMap(null);
        activeTourPolyline = null;
      }
      tourMarkers.forEach(m => m.setMap(null));
      tourMarkers = [];
      applyFilters();
      renderTourCards();
    } else {
      createCustomTourNearMe();
    }
  });
}

function setupCuratedToursToggle() {
  const toggleBtn = document.getElementById("toggleCuratedToursBtn");
  const toursContainer = document.getElementById("curatedToursContainer");
  const toggleIcon = document.getElementById("toggleCuratedToursIcon");

  if (!toggleBtn || !toursContainer || !toggleIcon) return;

  toggleBtn.addEventListener("click", () => {
    if (toursContainer.style.display === "none") {
      toursContainer.style.display = "flex";
      toggleIcon.textContent = "−";
    } else {
      toursContainer.style.display = "none";
      toggleIcon.textContent = "+";
    }
  });
}

let started = false;

// Public startup entry point; the guard prevents duplicate listeners and map instances.
export function startMuralMap() {
  if (started) return;
  started = true;

  initLayoutControls();
  setupThemeToggle();
  setupNarratorToggle();
  setupSearchFiltersToggle();
  setupCuratedToursToggle();
  setupCreateCustomTourButton();
  setupMuralView();
  setupCustomTourRadiusControl();

  initMap();
}

startMuralMap();
