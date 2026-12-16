// UI: map, start/end pins, the two preference sliders (flat, bike-friendly), route stats and profile.
// All routing happens in router.worker.js.

const SF = [-122.44, 37.758];

// Route color = steepest sustained climb on that block. Downhill blocks count as flat.
const GRADE_BINS = [
  { max: 0.03, label: "< 3%" },
  { max: 0.06, label: "3–6%" },
  { max: 0.10, label: "6–10%" },
  { max: 0.15, label: "10–15%" },
  { max: Infinity, label: "15%+" },
];
const binOf = (g) => GRADE_BINS.findIndex((b) => g < b.max);

// Light and dark follow the system setting. Both map styles, the tiles (map/sf.pmtiles)
// and the fonts are served by this site: nothing is fetched from anywhere else. Both grade ramps keep the same hues
// (orange = easy -> violet = steep, as on the elevation map) and get lighter-to-darker
// with steepness; the dark one is lifted so its steep end still clears a near-black map.
// Both checked with the dataviz palette validator (ordinal: monotone lightness, visible
// steps, darkest step >= 2:1 against the map background).
const THEMES = {
  light: {
    style: "map/style-light.json",
    grades: ["#fdae32", "#e87059", "#c43e7f", "#8f0da4", "#4903a0"],
    casing: "#3a3a3a",   // dark edge: the flat-orange end is too close to the beige land
    shortest: "#7a7a7a",
    // bike-lane overlay: bike path or Slow Street, bike lane, busy street without a lane
    bike: ["#048568", "#5cb99b", "#bd413f"],
    // steepness overlay opacity for < 3%, 3-6%, steeper: gentle streets recede a little
    steepOpacity: [0.8, 0.8, 0.9],
    outside: { color: "#8a8a8a", opacity: 0.4 },
    elevation: "map/elevation-light.png",
  },
  dark: {
    style: "map/style-dark.json",
    grades: ["#ffbc64", "#ff8862", "#ee4e89", "#b336bc", "#6f31cc"],
    casing: "#0c0c0c",
    shortest: "#8c8c8c",
    bike: ["#31be98", "#0c7b60", "#fa9b82"],
    steepOpacity: [0.45, 0.65, 0.9],   // light colors on a dark map: flat streets would lead
    outside: { color: "#000000", opacity: 0.45 },
    elevation: "map/elevation-dark.png",
  },
};
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
const theme = () => THEMES[darkQuery.matches ? "dark" : "light"];

// Slider 0..100 -> k (meters of detour accepted per "meter of steep climbing").
// Log scale: 0 -> 0, 1 -> 10, 70 -> 250 (default), 100 -> 1000. Measured on 200 random
// city routes, k beyond ~1000 barely cuts climbing further (0.62 -> 0.60 of the shortest
// route's) while making routes 10-20% longer, so the slider stops there.
const kOf = (t) => (t <= 0 ? 0 : 10 ** (1 + 2 * (t / 100)));
// Slider 0..100 -> c, how much of config.COMFORT_FACTORS applies (0 = ignore bike lanes).
// Squared because the effect is front-loaded: on 200 random city routes (flatness at its
// default), c = 0.1 already cuts riding on busy streets from 40% to 17%; c = 0.25 (the
// default, slider 50) gives 8% busy and 45% on bike paths, lanes or Slow Streets for 2%
// more distance; c = 1 gives 3% and 55% for 6% more.
const cOf = (t) => (t / 100) ** 2;

const $ = (id) => document.getElementById(id);
const ui = {
  hint: $("hint"), slider: $("flat"), comfort: $("comfort"), swap: $("swap"), clear: $("clear"),
  result: $("result"), dist: $("s-dist"), climb: $("s-climb"), max: $("s-max"),
  compare: $("compare"), friendly: $("friendly"), profile: $("profile"), walk: $("walk"), legend: $("legend"),
};

const state = { from: null, to: null, route: null, fitNext: false,
                overlays: new Set(), streets: null, streetsAsked: false, hashRead: false };

// --- worker: one request in flight, only the newest queued --------------------------
// The single-file build (pipeline/bundle.py) supplies an in-page stand-in instead.
const worker = globalThis.InlineRouterWorker
  ? new globalThis.InlineRouterWorker()
  : new Worker("router.worker.js", { type: "module" });
let ready = false, inflight = false, queued = null, reqId = 0;

worker.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === "ready") { ready = true; requestRoute(); return; }
  if (msg.type === "error") { setHint(msg.message, true); return; }
  if (msg.type === "streets") { state.streets = msg.data; map.getSource("streets")?.setData(msg.data); return; }
  inflight = false;
  if (queued) { const q = queued; queued = null; send(q); }
  else if (msg.id === reqId) showRoute(msg);
};

function send(req) { inflight = true; worker.postMessage(req); }

function requestRoute() {
  writeHash();
  if (!state.from || !state.to) return;
  if (!ready) { setHint("Loading street data…"); return; }
  const req = { id: ++reqId, from: state.from, to: state.to, k: kOf(+ui.slider.value), c: cOf(+ui.comfort.value) };
  if (inflight) queued = req; else send(req);
}

// --- map ---------------------------------------------------------------------------
// Map styles reference the tiles and fonts by relative path; MapLibre wants absolute URLs.
// The single-file build supplies InlineMapAssets so the same styles work from a file.
const pmtilesProtocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", pmtilesProtocol.tile);
const siteBase = new URL(".", location.href).href;
async function getJson(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}
async function loadStyle(path) {
  const inline = globalThis.InlineMapAssets;
  const style = inline ? structuredClone(inline.styles[path]) : await getJson(path);
  if (inline) return inline.localize(style, pmtilesProtocol);
  style.glyphs = siteBase + style.glyphs;
  for (const src of Object.values(style.sources)) {
    if (src.url?.startsWith("pmtiles://")) src.url = "pmtiles://" + siteBase + src.url.slice("pmtiles://".length);
  }
  return style;
}
// Other map files (built by pipeline/overlays.py); the single-file build has them inline.
const assetUrl = (path) => globalThis.InlineMapAssets?.files[path] ?? path;
let outsideArea, elevation;
try {
  for (const t of Object.values(THEMES)) t.style = await loadStyle(t.style);
  [outsideArea, elevation] = await Promise.all(
    ["map/outside.json", "map/elevation.json"].map((p) => getJson(assetUrl(p))));
} catch (err) {
  setHint("Couldn't load the map. Check your connection, then reload.", true);
  throw err;
}

const credits = document.getElementById("credits");
document.getElementById("credits-open").addEventListener("click", () => credits.showModal());
credits.addEventListener("click", (e) => { if (e.target === credits) credits.close(); });  // tap outside closes

const map = new maplibregl.Map({
  container: "map",
  style: theme().style,
  center: SF,
  zoom: 12.3,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: false }), "bottom-right");
// Tiles fail mostly when the connection drops; say so instead of leaving blank squares.
map.on("error", (e) => {
  if (e.sourceId === "protomaps") setHint("Some map tiles didn't load. Check your connection.", true);
});

const empty = { type: "FeatureCollection", features: [] };

// "style.load" fires on first load and after every setStyle (theme switch), which drops
// our layers, so they're (re)built here with the current theme's colors.
map.on("style.load", () => {
  const t = theme();
  const gradeColor = ["match", ["get", "bin"], ...t.grades.slice(0, -1).flatMap((c, i) => [i, c]), t.grades.at(-1)];

  // Grey outside the routable area, drawn under the basemap's water so only land turns grey.
  map.addSource("outside", { type: "geojson", data: outsideArea });
  map.addLayer({
    id: "outside", type: "fill", source: "outside",
    paint: { "fill-color": t.outside.color, "fill-opacity": t.outside.opacity },
  }, "water");
  addOverlayLayers(t);
  applyOverlays();

  map.addSource("shortest", { type: "geojson", data: empty });
  map.addSource("route", { type: "geojson", data: empty });
  map.addLayer({
    id: "shortest", type: "line", source: "shortest",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": t.shortest, "line-width": 2.5, "line-dasharray": [1.5, 2] },
  });
  map.addLayer({
    id: "route-casing", type: "line", source: "route",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": t.casing, "line-width": 7.5 },
  });
  // dasharray can't vary per feature, so walked blocks and stairs get their own dashed layer
  map.addLayer({
    id: "route", type: "line", source: "route", filter: ["!", ["get", "walk"]],
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": gradeColor, "line-width": 5 },
  });
  map.addLayer({
    id: "route-walk", type: "line", source: "route", filter: ["get", "walk"],
    layout: { "line-join": "round" },
    paint: { "line-color": gradeColor, "line-width": 5, "line-dasharray": [0.8, 1] },
  });
  if (state.route) drawRoute(state.route);
});

// --- overlays: steepness, elevation, bike lanes ------------------------------------
// Steepness and bike lanes both color the streets, so only one of them shows at a time.
const OVERLAYS = { steep: $("ov-steep"), elev: $("ov-elev"), bike: $("ov-bike") };
const EXCLUSIVE = { steep: "bike", bike: "steep" };
// Bike-lane classes from the comfort factor (config.COMFORT_FACTORS): bike path or Slow
// Street 1.0, painted lane 1.1, busy street without a lane 2.5. Mixed streets in between
// (sharrows, plain streets) stay plain.
const CF_GOOD = 1.02, CF_LANE = 1.15, CF_BUSY = 2.2;
const ELEV_OPACITY = 0.8;
const shown = (key) => (state.overlays.has(key) ? "visible" : "none");
// The basemap's park and landuse fills (under the water): hidden while the elevation tint
// is on, so the tint isn't mixed with park greens.
let landFills = [];

function addOverlayLayers(t) {
  // elevation tint: under the water and roads, so it only tints the land
  map.addSource("elevation", {
    type: "image", url: new URL(assetUrl(t.elevation), location.href).href,
    coordinates: elevation.coordinates,
  });
  map.addLayer({
    id: "ov-elev", type: "raster", source: "elevation", layout: { visibility: shown("elev") },
    paint: { "raster-opacity": ELEV_OPACITY, "raster-fade-duration": 0 },
  }, "water");
  const layers = map.getStyle().layers, waterAt = layers.findIndex((l) => l.id === "water");
  landFills = layers.slice(0, waterAt)
    .filter((l) => l.type === "fill" && /^(landcover|landuse_)/.test(l.id)).map((l) => l.id);

  // streets: above the basemap's roads, below its labels and our route
  map.addSource("streets", { type: "geojson", data: state.streets ?? empty });
  const g = ["get", "g"], cf = ["get", "cf"];
  const width = ["interpolate", ["linear"], ["zoom"], 12, 1.2, 16, 3.5];
  // Every street, colored as in the legend. Steeper streets are drawn wider and on top, so
  // the hills that matter on a bike stand out from the many flat and gentle streets.
  const bin = ["step", g, 0, ...GRADE_BINS.slice(0, -1).flatMap((b, i) => [Math.round(b.max * 1000), i + 1])];
  const binWidth = (w) => ["*", w, ["match", bin, 0, 0.6, 1, 0.8, 2, 1.1, 3, 1.3, 1.5]];
  map.addLayer({
    id: "ov-steep", type: "line", source: "streets",
    layout: { visibility: shown("steep"), "line-cap": "round", "line-sort-key": g },
    paint: {
      "line-color": ["match", bin, ...t.grades.slice(0, -1).flatMap((c, i) => [i, c]), t.grades.at(-1)],
      "line-width": ["interpolate", ["linear"], ["zoom"], 12, binWidth(1.2), 16, binWidth(3.5)],
      "line-opacity": ["match", bin, 0, t.steepOpacity[0], 1, t.steepOpacity[1], t.steepOpacity[2]],
    },
  }, "address_label");
  map.addLayer({
    id: "ov-bike", type: "line", source: "streets",
    filter: ["any", ["<=", cf, CF_LANE], [">=", cf, CF_BUSY]],
    layout: { visibility: shown("bike"), "line-cap": "round" },
    paint: {
      "line-color": ["case", ["<=", cf, CF_GOOD], t.bike[0], ["<=", cf, CF_LANE], t.bike[1], t.bike[2]],
      "line-width": width, "line-opacity": 0.75,
    },
  }, "address_label");
}

function setOverlay(key, on) {
  if (on) { state.overlays.add(key); state.overlays.delete(EXCLUSIVE[key]); }
  else state.overlays.delete(key);
  if ((state.overlays.has("steep") || state.overlays.has("bike")) && !state.streetsAsked) {
    state.streetsAsked = true;
    worker.postMessage({ type: "streets" });
  }
  for (const [k, button] of Object.entries(OVERLAYS)) {
    button.setAttribute("aria-pressed", String(state.overlays.has(k)));
    $(`ov-${k}-key`).hidden = !state.overlays.has(k);
  }
  applyOverlays();
  writeHash();
}
function applyOverlays() {
  if (!map.getLayer("ov-elev")) return;   // style still loading; style.load calls this again
  for (const k of Object.keys(OVERLAYS)) map.setLayoutProperty(`ov-${k}`, "visibility", shown(k));
  const land = state.overlays.has("elev") ? "none" : "visible";
  for (const id of landFills) map.setLayoutProperty(id, "visibility", land);
}
for (const [k, button] of Object.entries(OVERLAYS)) {
  button.addEventListener("click", () => setOverlay(k, !state.overlays.has(k)));
}

function drawOverlayKeys() {
  const t = theme();
  const bands = elevation.colors[darkQuery.matches ? "dark" : "light"].slice(1);
  $("ov-elev-key").innerHTML =
    `<div>Height above sea level (m)</div>` +
    `<div class="bar" style="opacity:${elevation.alpha * ELEV_OPACITY}">${bands.map((c) => `<i style="background:${c}"></i>`).join("")}</div>` +
    `<div class="ticks">${elevation.edges_m.slice(1).map((m) => `<span>${m}</span>`).join("")}</div>`;
  $("ov-bike-key").innerHTML = ["Bike path or Slow Street", "Bike lane", "Busy, no bike lane"]
    .map((label, i) => `<li><i style="background:${t.bike[i]}"></i>${label}</li>`).join("");
}

darkQuery.addEventListener("change", () => {
  map.setStyle(theme().style, { diff: false });
  drawLegend();
});

map.on("click", (e) => {
  const p = [e.lngLat.lng, e.lngLat.lat];
  if (!state.from) setPoint("from", p);
  else setPoint("to", p);    // second tap sets, later taps move the destination
});

function pin(label, cls) {
  const el = document.createElement("div");
  el.className = `pin ${cls}`;
  el.textContent = label;
  return el;
}
const markers = {
  from: new maplibregl.Marker({ element: pin("A", "a"), draggable: true }),
  to: new maplibregl.Marker({ element: pin("B", "b"), draggable: true }),
};
for (const key of ["from", "to"]) {
  markers[key].on("dragend", () => {
    const ll = markers[key].getLngLat();
    setPoint(key, [ll.lng, ll.lat]);
  });
}
const hoverDot = new maplibregl.Marker({ element: Object.assign(document.createElement("div"), { className: "hover-dot" }) });

function setPoint(key, p) {
  state[key] = p;
  markers[key].setLngLat(p).addTo(map);
  updateControls();
  requestRoute();
}

function updateControls() {
  const both = state.from && state.to;
  ui.swap.disabled = !both;
  ui.clear.disabled = !state.from && !state.to;
  if (!state.from) setHint("Tap the map to set a start, then a destination.");
  else if (!state.to) setHint("Now tap your destination.");
  else setHint("Drag A or B to adjust. Tapping the map moves B.");
}

function setHint(text, error = false) {
  ui.hint.textContent = text;
  ui.hint.classList.toggle("error", error);
}

ui.slider.addEventListener("input", requestRoute);
ui.comfort.addEventListener("input", requestRoute);
ui.swap.addEventListener("click", () => {
  [state.from, state.to] = [state.to, state.from];
  markers.from.setLngLat(state.from);
  markers.to.setLngLat(state.to);
  requestRoute();
});
ui.clear.addEventListener("click", () => {
  state.from = state.to = state.route = null;
  markers.from.remove(); markers.to.remove(); hoverDot.remove();
  ui.result.hidden = true;
  if (map.getSource("route")) { map.getSource("route").setData(empty); map.getSource("shortest").setData(empty); }
  reqId++;  // drop any answer still on its way
  updateControls();
  writeHash();
});

// --- showing a route ---------------------------------------------------------------
function showRoute(msg) {
  if (msg.error) { setHint(msg.error, true); return; }
  updateControls();
  state.route = msg;
  // move the pins onto the street they snapped to
  markers.from.setLngLat(msg.snapped.from);
  markers.to.setLngLat(msg.snapped.to);
  drawRoute(msg);
  showStats(msg);
  if (state.fitNext) { state.fitNext = false; fitTo([...msg.best.pieces, ...msg.shortest.pieces].flatMap((p) => p.coords)); }
}

// keep the route clear of the panel (left on desktop, bottom sheet on phones)
function fitTo(coords) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of coords) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
  const panel = $("panel").getBoundingClientRect();
  const phone = innerWidth <= 640;
  const padding = phone
    ? { top: 40, right: 40, left: 40, bottom: panel.height + 30 }
    : { top: 50, right: 60, bottom: 50, left: panel.right + 50 };
  map.fitBounds([[w, s], [e, n]], { padding, duration: 0, maxZoom: 16 });
}

function drawRoute({ best, shortest }) {
  if (!map.getSource("route")) return;   // style still loading; "load" will redraw
  map.getSource("route").setData({
    type: "FeatureCollection",
    features: best.pieces.map((p) => ({
      type: "Feature",
      properties: { bin: binOf(p.maxUp), walk: p.mode !== "ride" },
      geometry: { type: "LineString", coordinates: p.coords },
    })),
  });
  const same = Math.abs(best.length - shortest.length) < 1;
  map.getSource("shortest").setData(same ? empty : {
    type: "Feature", properties: {},
    geometry: { type: "LineString", coordinates: shortest.pieces.flatMap((p) => p.coords) },
  });
}

const km = (m) => (m / 1000).toFixed(m < 10000 ? 2 : 1);
const pct = (g) => `${Math.round(g * 100)}%`;

function showStats({ best, shortest }) {
  ui.result.hidden = false;
  ui.dist.textContent = `${km(best.length)} km`;
  ui.climb.textContent = `${Math.round(best.climb)} m`;
  ui.max.textContent = pct(best.maxUp);

  const extra = best.length - shortest.length;
  if (extra < 1) {
    ui.compare.textContent = "This is also the shortest route.";
  } else {
    const saved = Math.round(shortest.climb - best.climb);
    const parts = [`${Math.round(extra)} m longer than the shortest route`];
    if (saved > 0) parts.push(`${saved} m less climbing`);
    if (shortest.maxUp - best.maxUp >= 0.01) parts.push(`steepest ${pct(best.maxUp)} instead of ${pct(shortest.maxUp)}`);
    ui.compare.textContent = parts.join(", ") + ".";
  }
  const share = (r) => Math.round((100 * r.friendly) / r.length);
  ui.friendly.textContent = `${share(best)}% on bike paths, bike lanes or Slow Streets` +
    (extra < 1 ? "." : ` (shortest route: ${share(shortest)}%).`);
  const off = [];
  if (best.walk >= 1) off.push(`${Math.round(best.walk)} m walking the bike`);
  if (best.flights) off.push(`${best.flights === 1 ? "a stairway" : `${best.flights} stairways`} (${Math.round(best.stairs)} m)`);
  ui.walk.hidden = !off.length;
  ui.walk.textContent = `Includes ${off.join(" and ")}, dashed on the map. Steepest is for the riding part.`;
  drawProfile(best);
}

// --- elevation profile -------------------------------------------------------------
const W = 288, H = 84, PAD_L = 28, PAD_B = 14;

function drawProfile(best) {
  const { profD, profZ } = best;
  const L = best.length || 1;
  let zMin = Math.min(...profZ), zMax = Math.max(...profZ);
  if (zMax - zMin < 20) { const mid = (zMax + zMin) / 2; zMin = mid - 10; zMax = mid + 10; }
  zMin = Math.max(0, Math.floor(zMin / 10) * 10);
  zMax = Math.ceil(zMax / 10) * 10;
  const x = (d) => PAD_L + (d / L) * (W - PAD_L);
  const y = (z) => (H - PAD_B) - ((z - zMin) / (zMax - zMin)) * (H - PAD_B - 4);
  const pts = profD.map((d, i) => `${x(d).toFixed(1)},${y(profZ[i]).toFixed(1)}`);
  const base = (H - PAD_B).toFixed(1);
  ui.profile.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Elevation along the route">
      <line class="grid" x1="${PAD_L}" x2="${W}" y1="${y(zMax)}" y2="${y(zMax)}"/>
      <line class="axis" x1="${PAD_L}" x2="${W}" y1="${base}" y2="${base}"/>
      <polygon class="area" points="${PAD_L},${base} ${pts.join(" ")} ${W},${base}"/>
      <polyline class="line" points="${pts.join(" ")}" fill="none" stroke-width="1.5" stroke-linejoin="round"/>
      <text x="${PAD_L - 4}" y="${y(zMax) + 3}" text-anchor="end">${zMax} m</text>
      <text x="${PAD_L - 4}" y="${y(zMin) + 3}" text-anchor="end">${zMin} m</text>
      <text x="${PAD_L}" y="${H - 2}">0</text>
      <text x="${W}" y="${H - 2}" text-anchor="end">${km(L)} km</text>
      <line class="cursor" x1="0" x2="0" y1="4" y2="${base}" stroke-width="1" visibility="hidden"/>
    </svg>
    <div class="tip" hidden></div>`;
  const svg = ui.profile.querySelector("svg");
  const cursor = svg.querySelector(".cursor");
  const tip = ui.profile.querySelector(".tip");
  const along = alongRoute(best.pieces);

  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const sx = ((ev.clientX - r.left) / r.width) * W;
    const d = Math.min(L, Math.max(0, ((sx - PAD_L) / (W - PAD_L)) * L));
    const i = Math.min(profD.length - 1, lowerBound(profD, d));
    const px = x(d);
    cursor.setAttribute("x1", px); cursor.setAttribute("x2", px);
    cursor.setAttribute("visibility", "visible");
    tip.hidden = false;
    tip.style.left = `${(px / W) * 100}%`;
    tip.textContent = `${km(d)} km · ${Math.round(profZ[i])} m`;
    hoverDot.setLngLat(along(d)).addTo(map);
  };
  const leave = () => { cursor.setAttribute("visibility", "hidden"); tip.hidden = true; hoverDot.remove(); };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", leave);
  svg.addEventListener("pointerup", (ev) => { if (ev.pointerType !== "mouse") leave(); });
}

function lowerBound(arr, v) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; }
  return lo;
}

// Returns d (meters along the route, as the profile counts them) -> [lon, lat].
// Each block's geometry is stretched to its routed length so both stay in step.
function alongRoute(pieces) {
  const D = [], P = [];
  let start = 0;
  for (const p of pieces) {
    const c = p.coords;
    const g = [0];
    for (let i = 1; i < c.length; i++) {
      const kx = Math.cos((c[i][1] * Math.PI) / 180);
      g.push(g[i - 1] + Math.hypot((c[i][0] - c[i - 1][0]) * kx, c[i][1] - c[i - 1][1]));
    }
    const total = g[g.length - 1] || 1;
    for (let i = 0; i < c.length; i++) { D.push(start + (g[i] / total) * p.len); P.push(c[i]); }
    start += p.len;
  }
  return (d) => {
    const i = Math.max(1, Math.min(D.length - 1, lowerBound(D, d)));
    const t = D[i] === D[i - 1] ? 0 : (d - D[i - 1]) / (D[i] - D[i - 1]);
    return [P[i - 1][0] + t * (P[i][0] - P[i - 1][0]), P[i - 1][1] + t * (P[i][1] - P[i - 1][1])];
  };
}

// --- legend & URL ------------------------------------------------------------------
function drawLegend() {
  const colors = theme().grades;
  ui.legend.innerHTML = GRADE_BINS
    .map((b, i) => `<li><i style="background:${colors[i]}"></i>${b.label}</li>`).join("");
  drawOverlayKeys();
}
drawLegend();

// #a=lon,lat&b=lon,lat&f=70&c=50&o=steep.elev so a route survives a reload or can be bookmarked
function writeHash() {
  if (!state.hashRead) return;  // until then the hash is the only copy of the route
  const f = (p) => p.map((v) => v.toFixed(5)).join(",");
  const parts = [];
  if (state.from) parts.push(`a=${f(state.from)}`);
  if (state.to) parts.push(`b=${f(state.to)}`);
  parts.push(`f=${ui.slider.value}`, `c=${ui.comfort.value}`);
  if (state.overlays.size) parts.push(`o=${[...state.overlays].join(".")}`);
  history.replaceState(null, "", `#${parts.join("&")}`);
}

function readHash() {
  state.hashRead = true;
  const h = new URLSearchParams(location.hash.slice(1));
  const pt = (s) => {
    const v = (s || "").split(",").map(Number);
    return v.length === 2 && v.every(Number.isFinite) ? v : null;
  };
  if (h.has("f")) ui.slider.value = h.get("f");
  if (h.has("c")) ui.comfort.value = h.get("c");
  const a = pt(h.get("a")), b = pt(h.get("b"));
  if (a) { state.from = a; markers.from.setLngLat(a).addTo(map); }
  if (b) { state.to = b; markers.to.setLngLat(b).addTo(map); }
  // after the pins: setOverlay rewrites the hash, which would otherwise drop them
  for (const k of (h.get("o") || "").split(".")) if (k in OVERLAYS) setOverlay(k, true);
  if (a && b) state.fitNext = true;
  updateControls();
}

readHash();
