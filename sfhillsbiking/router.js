// Routing over the exported graph (see pipeline/export.py for the format).
// No DOM: runs in the browser's Web Worker and under Node for tests.
//
// cost(edge) = length * modeFactor * (1 + c * (comfortFactor - 1)) + k * up
//   modes: ride, walk, stairs. comfortFactor: 1 for bike paths and Slow Streets, higher
//   for streets less suited to bikes (per direction, see pipeline/policy.py).
// k = 0 is the shortest route; larger k trades distance for less climbing.
// c = 0..1 is how much bike-friendly streets are preferred.
// Must match pipeline/route.py (tests/test_router_parity.py checks this).

export class Router {
  constructor(data) {
    this.data = data;
    const { nodes, seg, meta } = data;
    const n = nodes.lon.length;
    const m = seg.a.length;
    this.scale = meta.scale;
    this.modes = meta.modes;               // ["ride", "walk", "stairs"]
    this.modeFactors = meta.mode_factors;
    this.lon = Float64Array.from(nodes.lon, (x) => x / this.scale);
    this.lat = Float64Array.from(nodes.lat, (x) => x / this.scale);

    // directed edges in CSR form: for node i, edges off[i]..off[i+1]
    const deg = new Uint32Array(n + 1);
    for (let i = 0; i < m; i++) {
      if (seg.dir[i] & 1) deg[seg.a[i] + 1]++;
      if (seg.dir[i] & 2) deg[seg.b[i] + 1]++;
    }
    for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
    this.off = deg;
    const e = deg[n];
    this.to = new Uint32Array(e);
    this.edgeSeg = new Uint32Array(e);
    this.edgeRev = new Uint8Array(e);   // 1 if traversed b -> a
    this.baseCost = new Float64Array(e); // length * mode factor
    this.comfortCost = new Float64Array(e); // baseCost * (comfort factor - 1): added at c = 1
    this.up = new Float64Array(e);
    const fill = deg.slice(0, n);
    const add = (from, to, s, rev) => {
      const j = fill[from]++;
      this.to[j] = to;
      this.edgeSeg[j] = s;
      this.edgeRev[j] = rev;
      this.baseCost[j] = seg.len[s] * this.modeFactors[seg.mode[s]];
      this.comfortCost[j] = this.baseCost[j] * (seg.cf[s][rev] - 1);
      this.up[j] = seg.up[s][rev];
    };
    for (let i = 0; i < m; i++) {
      if (seg.dir[i] & 1) add(seg.a[i], seg.b[i], i, 0);
      if (seg.dir[i] & 2) add(seg.b[i], seg.a[i], i, 1);
    }
    this._buildSnapGrid(nodes.main);
  }

  // --- snapping: nearest node in the main network ---------------------------------
  _buildSnapGrid(main) {
    this.cell = 0.002; // ~200 m
    this.grid = new Map();
    for (let i = 0; i < this.lon.length; i++) {
      if (!main[i]) continue;
      const key = this._key(Math.floor(this.lon[i] / this.cell), Math.floor(this.lat[i] / this.cell));
      if (!this.grid.has(key)) this.grid.set(key, []);
      this.grid.get(key).push(i);
    }
  }
  _key(cx, cy) { return cx * 100000 + cy; }

  // Search square rings of grid cells outward. Once something is found in ring r, ring
  // r+1 can still hold a closer node (cells are square, distances aren't), so scan one
  // more ring and stop. Returns -1 if nothing within ~1.6 km.
  snap(lon, lat) {
    const cx = Math.floor(lon / this.cell), cy = Math.floor(lat / this.cell);
    const kx = Math.cos((lat * Math.PI) / 180);
    let best = -1, bestD = Infinity, foundAt = -1;
    for (let r = 0; r <= 8; r++) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        for (const i of this.grid.get(this._key(cx + dx, cy + dy)) || []) {
          const d = ((this.lon[i] - lon) * kx) ** 2 + (this.lat[i] - lat) ** 2;
          if (d < bestD) { bestD = d; best = i; }
        }
      }
      if (best >= 0) {
        if (foundAt < 0) foundAt = r;
        else break;
      }
    }
    return best;
  }

  // --- Dijkstra with a binary heap ------------------------------------------------
  route(start, end, k, c = 0) {
    const n = this.lon.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prevEdge = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    const heap = new MinHeap();
    dist[start] = 0;
    heap.push(0, start);
    while (heap.size) {
      const [d, u] = heap.pop();
      if (done[u]) continue;
      done[u] = 1;
      if (u === end) break;
      for (let j = this.off[u]; j < this.off[u + 1]; j++) {
        const v = this.to[j];
        const nd = d + this.baseCost[j] + c * this.comfortCost[j] + k * this.up[j];
        if (nd < dist[v]) { dist[v] = nd; prevEdge[v] = j; heap.push(nd, v); }
      }
    }
    if (!Number.isFinite(dist[end])) return null;
    const edges = [];
    for (let v = end; v !== start; ) {
      const j = prevEdge[v];
      edges.push(j);
      // the edge's source is the node whose CSR range contains j
      v = this._edgeSource(j);
    }
    edges.reverse();
    return { cost: dist[end], edges };
  }

  _edgeSource(j) {
    let lo = 0, hi = this.lon.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.off[mid] <= j) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  // --- map overlays ----------------------------------------------------------------
  // Every rideable street once, for the steepness and bike-lane overlays:
  // g = steepest sustained climb in either allowed direction (per mille),
  // cf = comfort factor of its better direction (1 = bike path / Slow Street).
  streets() {
    const { seg } = this.data;
    const features = [];
    for (let i = 0; i < seg.a.length; i++) {
      if (this.modes[seg.mode[i]] !== "ride") continue;
      let g = 0, cf = Infinity;
      for (const rev of [0, 1]) {
        if (!(seg.dir[i] & (rev ? 2 : 1))) continue;
        g = Math.max(g, seg.max[i][rev]);
        cf = Math.min(cf, seg.cf[i][rev]);
      }
      features.push({ type: "Feature", properties: { g, cf },
                      geometry: { type: "LineString", coordinates: this._coords(i) } });
    }
    return { type: "FeatureCollection", features };
  }

  _coords(i) {
    const g = this.data.seg.geom[i], s = this.scale;
    let x = 0, y = 0;
    const coords = [];
    for (let p = 0; p < g.length; p += 2) { x += g[p]; y += g[p + 1]; coords.push([x / s, y / s]); }
    return coords;
  }

  // --- turn a route into what the UI needs ----------------------------------------
  describe(r) {
    const { seg, names } = this.data;
    // maxUp is the steepest block you ride; walked and carried parts are reported apart
    let length = 0, climb = 0, maxUp = 0, walk = 0, stairs = 0, flights = 0, friendly = 0;
    let prevMode = "ride";
    const pieces = [];           // [{coords, len, maxUp, mode}] one per segment, in travel order
    const profD = [], profZ = []; // cumulative distance (m), elevation (m)
    const streets = [];
    for (const j of r.edges) {
      const i = this.edgeSeg[j], rev = this.edgeRev[j];
      const L = seg.len[i];
      const coords = this._coords(i);
      if (rev) coords.reverse();
      // profile
      const z = rev ? [...seg.prof[i]].reverse() : seg.prof[i];
      for (let q = profD.length ? 1 : 0; q < z.length; q++) {
        profD.push(length + (L * q) / (z.length - 1));
        profZ.push(z[q] / 10);
      }
      const segMax = seg.max[i][rev] / 1000;
      const mode = this.modes[seg.mode[i]];
      pieces.push({ coords, len: L, maxUp: segMax, mode });
      length += L;
      climb += seg.asc[i][rev] / 10;
      if (mode === "ride") {
        maxUp = Math.max(maxUp, segMax);
        friendly += seg.fr[i][rev];   // bike paths, bike lanes, Slow Streets
      }
      else if (mode === "walk") walk += L;
      else { stairs += L; if (prevMode !== "stairs") flights++; }
      prevMode = mode;
      const name = names[seg.name[i]] || "";
      if (name && streets[streets.length - 1] !== name) streets.push(name);
    }
    return { cost: r.cost, length, climb, maxUp, walk, stairs, flights, friendly, pieces, profD, profZ, streets };
  }
}

class MinHeap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v;
    const topK = k[0], topV = v[0];
    const lastK = k.pop(), lastV = v.pop();
    if (k.length) {
      let i = 0;
      const n = k.length;
      while (true) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lastK) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lastK; v[i] = lastV;
    }
    return [topK, topV];
  }
}

// One UI request -> one reply. Shared by router.worker.js and the single-file build.
export function handleRequest(router, req) {
  if (req.type === "streets") return { type: "streets", data: router.streets() };
  return handleRoute(router, req);
}

function handleRoute(router, { id, from, to, k, c = 0 }) {
  const a = router.snap(from[0], from[1]);
  const b = router.snap(to[0], to[1]);
  if (a < 0 || b < 0) return { type: "route", id, error: "That point is too far from any street." };
  const t0 = performance.now();
  const best = router.route(a, b, k, c);
  if (!best) return { type: "route", id, error: "No route between these points." };
  const shortest = k > 0 || c > 0 ? router.route(a, b, 0, 0) : best;
  return {
    type: "route",
    id,
    ms: Math.round(performance.now() - t0),
    snapped: { from: [router.lon[a], router.lat[a]], to: [router.lon[b], router.lat[b]] },
    best: router.describe(best),
    shortest: router.describe(shortest),
  };
}
