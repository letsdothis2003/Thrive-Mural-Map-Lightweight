// Free, keyless directions from the OpenStreetMap routing servers (OSRM).
// Keep each travel mode's server, profile, and map-tab icon together.
const SERVERS = {
  WALKING: { server: "routed-foot", profile: "foot", icon: "🚶" },
  BICYCLING: { server: "routed-bike", profile: "bike", icon: "🚲" },
  DRIVING: { server: "routed-car", profile: "driving", icon: "🚗" },
};

export function formatDuration(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

// Show short walking distances in feet and longer trips in miles.
export function formatRouteDistance(meters) {
  const miles = meters / 1609.344;
  if (miles < 0.1) return `${Math.round(meters * 3.28084)} ft`;
  return `${miles.toFixed(1)} mi`;
}

function compass(bearing) {
  if (typeof bearing !== "number") return "out";
  const names = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
  return names[Math.round(bearing / 45) % 8] ?? "out";
}

// Turn OSRM maneuver metadata into concise, visitor-friendly directions.
export function describeStep(step, isFinal) {
  const maneuver = step.maneuver ?? {};
  const modifier = maneuver.modifier ?? "";
  const onto = step.name ? ` onto ${step.name}` : "";
  switch (maneuver.type) {
    case "depart":
      return `Head ${compass(maneuver.bearing_after)}${step.name ? ` on ${step.name}` : ""}`;
    case "arrive":
      return isFinal ? "Arrive at your destination" : "Arrive at the next stop";
    case "turn":
      if (modifier === "straight") return `Continue straight${onto}`;
      if (modifier === "uturn") return `Make a U-turn${onto}`;
      return `Turn ${modifier}${onto}`;
    case "end of road":
      return `Turn ${modifier} at the end of the road${onto}`;
    case "fork":
      return `Keep ${modifier.includes("left") ? "left" : "right"}${onto}`;
    case "merge":
      return `Merge${onto}`;
    case "on ramp":
      return `Take the ramp${onto}`;
    case "off ramp":
      return `Take the exit${onto}`;
    case "roundabout":
    case "rotary":
      return `Enter the roundabout${maneuver.exit ? ` and take exit ${maneuver.exit}` : ""}${onto}`;
    case "roundabout turn":
      return `At the roundabout, turn ${modifier}${onto}`;
    case "exit roundabout":
    case "exit rotary":
      return `Exit the roundabout${onto}`;
    default:
      return `Continue${onto}`;
  }
}

/** Turns one OSRM route (possibly with several legs) into a single-leg route. */
export function normalizeRoute(route, mode) {
  const legs = route.legs ?? [];
  const steps = [];
  legs.forEach((leg, legIndex) => {
    const isFinalLeg = legIndex === legs.length - 1;
    (leg.steps ?? []).forEach((step) => {
      const isArrival = step.maneuver?.type === "arrive";
      if (!isArrival && step.distance < 1) return;
      steps.push({
        instructions: describeStep(step, isFinalLeg),
        icon: isArrival ? "📍" : SERVERS[mode].icon,
        duration: { text: isArrival ? "" : formatDuration(step.duration), value: step.duration },
        distance: { text: isArrival ? "" : formatRouteDistance(step.distance), value: step.distance },
      });
    });
  });
  if (steps.length && steps[steps.length - 1]?.icon === "📍") steps.pop();

  return {
    summary: legs.length === 1 ? (legs[0]?.summary ?? "") : "",
    path: (route.geometry?.coordinates ?? []).map(([lng, lat]) => [lat, lng]),
    legs: [
      {
        duration: { text: formatDuration(route.duration), value: route.duration },
        distance: { text: formatRouteDistance(route.distance), value: route.distance },
        steps,
        end_address: "",
      },
    ],
  };
}

// Reuse in-flight and completed routes by travel mode and exact waypoint sequence.
const routeCache = new Map();

/** Routes through the given points in order. Resolves to null when no route exists. */
export function fetchRoutes(points, mode) {
  const coords = points.map((point) => `${Number(point.lng).toFixed(6)},${Number(point.lat).toFixed(6)}`).join(";");
  const key = `${mode}|${coords}`;
  const cached = routeCache.get(key);
  if (cached) return cached;

  const { server, profile } = SERVERS[mode];
  const url =
    `https://routing.openstreetmap.de/${server}/route/v1/${profile}/${coords}` +
    `?overview=full&geometries=geojson&steps=true&alternatives=${points.length === 2}`;

  const request = fetch(url)
    .then(async (response) => {
      if (!response.ok) throw new Error(`Routing request failed: ${response.status}`);
      const data = await response.json();
      if (data.code !== "Ok" || !data.routes?.length) return null;
      return { routes: data.routes.map((route) => normalizeRoute(route, mode)) };
    })
    .catch((error) => {
      console.warn("Directions unavailable", error);
      routeCache.delete(key);
      return null;
    });

  routeCache.set(key, request);
  if (routeCache.size > 60) {
    const oldest = routeCache.keys().next().value;
    if (oldest !== undefined) routeCache.delete(oldest);
  }
  return request;
}
