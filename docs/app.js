/* LA Rain — frontend
 * One continuous timeline: past 7 days (hourly gauge-corrected + 2-min radar) -> now -> +18 h forecast
 * (radar nowcast blended into HRRR). Data comes from the local aggregator (/api/*).
 */
(() => {
"use strict";
if (/[?&]debug=1/.test(location.search)) {
  const box = document.createElement("pre");
  box.style.cssText = "position:fixed;right:8px;top:120px;z-index:99;max-width:520px;max-height:60vh;overflow:auto;background:#300;color:#fdd;font:11px monospace;padding:8px;white-space:pre-wrap";
  const add = m => { box.textContent += m + "\n"; if (!box.isConnected && document.body) document.body.appendChild(box); };
  window.addEventListener("error", e => add("ERR " + e.message + " @" + e.lineno));
  window.addEventListener("unhandledrejection", e => add("REJ " + (e.reason && e.reason.stack || e.reason)));
  const w = console.warn;
  console.warn = (...a) => { add("WARN " + a.map(x => x && x.message || String(x)).join(" ")); w(...a); };
  window.__dbg = add;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
// Where the data server lives. Empty = same origin (local dev). Set in config.js for deployment.
const API = (window.LARAIN_API || "").replace(/\/$/, "");
const STYLES = { dark: "https://tiles.openfreemap.org/styles/dark", light: "https://tiles.openfreemap.org/styles/positron" };
const FONT_B = ["Noto Sans Bold"];
const MM = 25.4;
const UP = 4; // rain canvas upsampling (bilinear on values, not colors)
const H = 3600000, MIN = 60000;

// Slider geometry: non-linear (exponential) on each side of "now"
const PAST_MAX = 7 * 24 * 60, FUT_MAX = 18 * 60, NOW_POS = 0.66, KP = 7.6, KF = 3.4;
const TICKS = [[-10080, "7d"], [-4320, "3d"], [-1440, "1d"], [-720, "12h", 1], [-360, "6h"], [-180, "3h", 1], [-60, "1h"], [-15, "15m", 1], [0, "Now"],
               [60, "+1h"], [180, "+3h"], [360, "+6h"], [720, "", 1], [1080, "+18h"]];

// Gauge durations reported by LA County (minutes -> key)
const LAC_ANCH = [[15, "15m"], [30, "30m"], [60, "1h"], [180, "3h"], [360, "6h"], [720, "12h"], [1440, "24h"], [2880, "48h"], [4320, "72h"], [5760, "96h"], [10080, "7d"]];
const LAC_LABEL = { "15m": "15m", "30m": "30m", "1h": "1h", "3h": "3h", "6h": "6h", "12h": "12h", "24h": "1d", "48h": "2d", "72h": "3d", "96h": "4d", "7d": "7d", "season": "Season", "seasonAvg": "Avg season" };
// Color-scale top (inches) as a function of window length (minutes)
const SCALE_ANCH = [[15, 0.5], [30, 0.75], [60, 1], [180, 1.5], [360, 2], [720, 2.5], [1440, 3], [2880, 4], [4320, 5], [10080, 6]];
const RATE_MAX_IN = 2, SEASON_MAX_IN = 20;

const FLASH = {
  ari: { title: "Rain return period", unit: "yr", ticks: [1, 2, 5, 10, 25, 100, 1000],
         map: v => v < 1 ? -1 : Math.min(1, Math.log(v) / Math.log(1000)) * 0.92 + 0.08, fmt: v => v < 1 ? "< 1 yr" : `1-in-${Math.round(v)} yr` },
  ffg: { title: "Rain ÷ flash-flood guidance", unit: "×", ticks: [0.25, 0.5, 0.75, 1, 1.5],
         map: v => v < 0.25 ? -1 : Math.min(1, (v - 0.25) / 1.25), fmt: v => `${v.toFixed(2)}× guidance` },
  crest: { title: "Modeled flash-flood flow", unit: "m³/s/km²", ticks: [0.5, 1, 2, 5, 10],
           map: v => v < 0.5 ? -1 : Math.min(1, Math.log(v / 0.5) / Math.log(20)), fmt: v => `${v.toFixed(1)} m³/s/km²` },
};
const FLOOD_CAT = {
  action: { label: "Action", status: "warning", rank: 1 }, minor: { label: "Minor flood", status: "serious", rank: 2 },
  moderate: { label: "Moderate flood", status: "critical", rank: 3 }, major: { label: "Major flood", status: "critical", rank: 4 },
};
const STATUS_HEX = { warning: "#fbb315", serious: "#f18a59", critical: "#dc3c3d", good: "#0aac23" };
const LANDMARKS = [
  ["Hollywood Sign", 34.1341, -118.3215], ["Dodger Stadium", 34.0739, -118.2400], ["SoFi Stadium", 33.9535, -118.3392],
  ["Santa Monica Pier", 34.0094, -118.4973], ["Griffith Observatory", 34.1184, -118.3004], ["LAX", 33.9416, -118.4085],
  ["Disneyland", 33.8121, -117.9190], ["The Getty", 34.0780, -118.4741], ["Rose Bowl", 34.1613, -118.1676],
  ["Port of LA", 33.7361, -118.2626], ["Malibu", 34.0259, -118.7798], ["Pasadena", 34.1478, -118.1445],
  ["Long Beach", 33.7701, -118.1937], ["Mt. Wilson", 34.2235, -118.0617],
  ["Ventura Pier", 34.2747, -119.2905], ["Ojai", 34.4480, -119.2429], ["Santa Barbara", 34.4208, -119.6982],
  ["Avalon, Catalina", 33.3428, -118.3278], ["Big Bear Lake", 34.2439, -116.9114], ["Riverside", 33.9806, -117.3755],
  ["Lancaster", 34.6868, -118.1542], ["San Clemente", 33.4270, -117.6120], ["Temecula", 33.4936, -117.1484],
];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const QS = new URLSearchParams(location.search);
const WIN_COMPAT = { now: 0, "15m": -15, "30m": -30, "1h": -60, "3h": -180, "6h": -360, "12h": -720, "24h": -1440, "48h": -2880, "72h": -4320, "7d": -10080 };
const S = {
  theme: QS.get("theme") || localStorage.getItem("theme") || "dark",
  units: QS.get("units") || localStorage.getItem("units") || "in",
  tmin: 0,                       // selected time, minutes relative to now (negative = past)
  mode: QS.get("mode") === "moment" ? "moment" : (localStorage.getItem("mode") || "total"),
  season: QS.get("season") === "1",
  flash: FLASH[QS.get("flash")] ? QS.get("flash") : "",
  palette: (QS.get("palette") || localStorage.getItem("palette")) === "classic" ? "classic" : "blue",
  layers: JSON.parse(localStorage.getItem("layers") || "null") || {},
  grid: null, products: {}, frames: [], framesKey: "", hourly: [], hourlyKey: "", fcst: [], fcstKey: "", fcstMeta: {},
  data: {}, status: {},
  play: { on: false, timer: null, pile: false, start: 0 },
  rateField: null, tv: { on: false, timer: null, i: 0 }, feed: [],
};
{
  const t = QS.get("t") ?? (QS.get("win") in WIN_COMPAT ? WIN_COMPAT[QS.get("win")] : localStorage.getItem("tmin"));
  if (t != null && !isNaN(+t)) S.tmin = Math.max(-PAST_MAX, Math.min(FUT_MAX, +t));
  S.want = S.tmin; // requested time; applied once the data reaches that far
}
if (S.units !== "mm") S.units = "in";
if (S.theme !== "light") S.theme = "dark";
document.documentElement.dataset.theme = S.theme;
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
function layerOn(k) {
  if (k in S.layers) return S.layers[k];
  const el = document.querySelector(`[data-layer="${k}"]`);
  return el ? el.checked : false;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
function fmtDepth(mm, rate = false) {
  if (mm == null || isNaN(mm)) return "–";
  const suf = rate ? "/h" : "";
  if (S.units === "mm") return (mm < 10 ? mm.toFixed(1) : Math.round(mm)) + " mm" + suf;
  const inch = mm / MM;
  return (inch < 10 ? inch.toFixed(2) : inch.toFixed(1)) + "″" + suf;
}
const fmtIn = (inch, rate) => fmtDepth(inch == null ? null : inch * MM, rate);
function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return Math.round(s / 60) + "m";
  if (s < 86400) return Math.round(s / 3600) + "h";
  return Math.round(s / 86400) + "d";
}
const clock = d => new Date(d).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayClock = d => {
  const x = new Date(d), today = new Date();
  const sameDay = x.toDateString() === today.toDateString();
  return sameDay ? clock(d) : x.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
};
function fmtDur(min) {
  min = Math.round(Math.abs(min));
  if (min < 60) return `${min} min`;
  if (min < 1440) { const h = Math.floor(min / 60), m = min % 60; return m ? `${h} h ${m} min` : `${h} h`; }
  const d = Math.floor(min / 1440), h = Math.round((min % 1440) / 60);
  return h ? `${d} d ${h} h` : `${d} day${d > 1 ? "s" : ""}`;
}
function fmtShort(min) {
  const a = Math.round(Math.abs(min)), sgn = min < 0 ? "−" : "+";
  if (a < 1) return "Now";
  if (a < 60) return `${sgn}${a}m`;
  if (a < 1440) { const h = Math.floor(a / 60), m = a % 60; return `${sgn}${h}h${m ? " " + m + "m" : ""}`; }
  const d = Math.floor(a / 1440), h = Math.round((a % 1440) / 60);
  return `${sgn}${d}d${h ? " " + h + "h" : ""}`;
}
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------------------
// Color ramps (single blue hue; magnitude = lightness on dark, darkness on light)
// ---------------------------------------------------------------------------
function hex2rgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
function buildLUT(stops) {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let a = stops[0], b = stops[stops.length - 1];
    for (let s = 0; s < stops.length - 1; s++) if (t >= stops[s][0] && t <= stops[s + 1][0]) { a = stops[s]; b = stops[s + 1]; break; }
    const f = b[0] === a[0] ? 0 : (t - a[0]) / (b[0] - a[0]);
    const ca = hex2rgb(a[1]), cb = hex2rgb(b[1]);
    for (let c = 0; c < 3; c++) lut[i * 4 + c] = ca[c] + (cb[c] - ca[c]) * f;
    lut[i * 4 + 3] = 255 * (a[2] + (b[2] - a[2]) * f);
  }
  return lut;
}
const RAMPS = {
  rain: {
    dark: buildLUT([[0, "#0f4a96", .42], [.2, "#1b64be", .62], [.4, "#2370cd", .76], [.58, "#338ced", .86], [.74, "#6aabf1", .92], [.87, "#9dc8f7", .96], [.95, "#cce3fd", 1], [1, "#ffffff", 1]]),
    light: buildLUT([[0, "#b6d5f8", .55], [.2, "#84b9f3", .7], [.4, "#519ced", .8], [.58, "#257de0", .86], [.74, "#1b64be", .9], [.87, "#1757ac", .94], [1, "#0e3d7e", 1]]),
  },
  flash: {
    dark: buildLUT([[0, "#7a2e0b", .5], [.35, "#c2501a", .75], [.6, "#e76624", .88], [.8, "#f7a35c", .95], [1, "#ffe0c2", 1]]),
    light: buildLUT([[0, "#fcd2b5", .55], [.35, "#f7a35c", .75], [.6, "#e76624", .88], [.8, "#c2501a", .95], [1, "#7a2e0b", 1]]),
  },
};
// Classic radar palette (NWS reflectivity colors, jet-like): cyan/blue -> greens -> yellow/orange -> reds -> magenta/purple -> white
RAMPS.classic = buildLUT([[0, "#04e9e7", .55], [.07, "#019ff4", .7], [.14, "#0300f4", .8], [.22, "#02fd02", .88], [.3, "#01c501", .92],
  [.38, "#008e00", .95], [.47, "#fdf802", 1], [.55, "#e5bc00", 1], [.62, "#fd9500", 1], [.7, "#fd0000", 1], [.77, "#d40000", 1],
  [.84, "#bc0000", 1], [.9, "#f800fd", 1], [.96, "#9854c6", 1], [1, "#fdfdfd", 1]]);
const rainLUT = () => S.palette === "classic" ? RAMPS.classic : RAMPS.rain[S.theme];
const lutHex = (lut, t) => { const i = Math.max(0, Math.min(255, Math.round(t * 255))) * 4; return `rgb(${lut[i]},${lut[i + 1]},${lut[i + 2]})`; };
function interpLog(anch, x) {
  if (x <= anch[0][0]) return anch[0][1];
  for (let i = 1; i < anch.length; i++) if (x <= anch[i][0]) {
    const [x0, y0] = anch[i - 1], [x1, y1] = anch[i], f = Math.log(x / x0) / Math.log(x1 / x0);
    return y0 + (y1 - y0) * f;
  }
  return anch[anch.length - 1][1];
}
function makeMapper(maxIn) {
  const maxMM = maxIn * MM, minMM = Math.max(0.1, maxMM / 400), L = Math.log(maxMM / minMM);
  return v => v < minMM ? -1 : Math.min(1, Math.log(v / minMM) / L * 0.94 + 0.06);
}

// ---------------------------------------------------------------------------
// Grid decoding
// ---------------------------------------------------------------------------
// Binary frames: 1 byte/cell, log scale (0 = dry, 255 = no data). Coarse frames (f = 2, 3) are
// upsampled bilinearly back to the 1 km grid.
let LUT8 = null, codecKey = "";
function buildLUT8(c) {
  LUT8 = new Float32Array(256); LUT8[255] = NaN;
  for (let i = 1; i < 255; i++) LUT8[i] = c.v0 * Math.exp((i - 1) * c.k);
}
function decodeU8(bytes, f = 1) {
  const g = S.grid, nx = g.nx, ny = g.ny, out = new Float32Array(nx * ny);
  if (f === 1) { for (let i = 0; i < out.length; i++) out[i] = LUT8[bytes[i]]; return out; }
  const nxc = Math.ceil(nx / f), nyc = Math.ceil(ny / f), c = new Float32Array(nxc * nyc);
  for (let i = 0; i < c.length; i++) { const x = LUT8[bytes[i]]; c[i] = x > 0 ? x : 0; }
  const off = (f - 1) / 2;
  for (let j = 0; j < ny; j++) {
    const fy = Math.max(0, Math.min(nyc - 1.0001, (j - off) / f)), j0 = fy | 0, wy = fy - j0, r0 = j0 * nxc, r1 = Math.min(nyc - 1, j0 + 1) * nxc;
    for (let i = 0; i < nx; i++) {
      const fx = Math.max(0, Math.min(nxc - 1.0001, (i - off) / f)), i0 = fx | 0, wx = fx - i0, i1 = Math.min(nxc - 1, i0 + 1);
      out[j * nx + i] = (c[r0 + i0] * (1 - wx) + c[r0 + i1] * wx) * (1 - wy) + (c[r1 + i0] * (1 - wx) + c[r1 + i1] * wx) * wy;
    }
  }
  return out;
}
function parsePack(buf) {
  const dv = new DataView(buf), td = new TextDecoder(), out = [];
  let o = 0; const n = dv.getUint32(o, true); o += 4;
  for (let k = 0; k < n; k++) {
    const L = dv.getUint16(o, true); o += 2;
    const id = td.decode(new Uint8Array(buf, o, L)); o += L;
    const len = dv.getUint32(o, true); o += 4;
    out.push([id, new Uint8Array(buf, o, len)]); o += len;
  }
  return out;
}
function valueAt(v, lat, lon) {
  const g = S.grid; if (!g || !v) return NaN;
  const j = Math.floor((g.north - lat) / g.res), i = Math.floor((lon - g.west) / g.res);
  if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return NaN;
  return v[j * g.nx + i];
}
function cellOf(lat, lon) {
  const g = S.grid; if (!g) return -1;
  const j = Math.floor((g.north - lat) / g.res), i = Math.floor((lon - g.west) / g.res);
  return (i < 0 || j < 0 || i >= g.nx || j >= g.ny) ? -1 : j * g.nx + i;
}

// ---------------------------------------------------------------------------
// Timeline: piecewise-constant rain-rate segments + cumulative totals
// ---------------------------------------------------------------------------
const TL = { segs: [], past: [], fut: [], now: 0, start: 0, end: 0, cum: false };
function buildTimeline() {
  const fr = S.frames;
  if (!fr.length) { TL.segs = []; TL.past = []; TL.fut = []; return; }
  const now = fr[fr.length - 1].t, segs = [];
  for (let i = 0; i < fr.length; i++) {
    const t1 = fr[i].t, t0 = i ? Math.max(fr[i - 1].t, t1 - 5 * MIN) : t1 - 2 * MIN;
    segs.push({ t0, t1, v: fr[i].v, kind: "radar" });
  }
  const rateStart = segs[0].t0;
  for (const b of S.hourly) {
    const t1 = b.t, t0 = t1 - H;
    if (t0 >= rateStart) continue;
    segs.push({ t0, t1: Math.min(t1, rateStart), v: b.v, kind: b.src === "p2" ? "gauge-corrected" : "radar (hourly)" });
  }
  let lastEnd = now;
  for (const f of S.fcst) {
    const t1 = f.t; let t0 = t1 - f.dur * MIN;
    if (t1 <= lastEnd) continue;
    t0 = Math.max(t0, lastEnd);
    segs.push({ t0, t1, v: f.v, kind: f.src, fc: true });
    lastEnd = t1;
  }
  segs.sort((a, b) => a.t0 - b.t0);
  TL.segs = segs; TL.now = now;
  TL.past = segs.filter(s => s.t1 <= now).sort((a, b) => b.t1 - a.t1);   // newest first
  TL.fut = segs.filter(s => s.t0 >= now).sort((a, b) => a.t0 - b.t0);    // soonest first
  TL.start = TL.past.length ? TL.past[TL.past.length - 1].t0 : now;
  TL.end = TL.fut.length ? TL.fut[TL.fut.length - 1].t1 : now;
  TL.cum = false; viewCache.key = null;
}
function ensureCum() {
  if (TL.cum || !S.grid) return;
  const n = S.grid.nx * S.grid.ny;
  for (const list of [TL.past, TL.fut]) {
    let run = new Float32Array(n);
    for (const s of list) {
      s.cum = run;
      const h = (s.t1 - s.t0) / H, next = new Float32Array(run), v = s.v;
      for (let i = 0; i < n; i++) { const x = v[i]; if (x > 0) next[i] += x * h; }
      run = next;
    }
    list.total = run;
  }
  TL.cum = true;
}
// Segment covering time T (or nearest one toward "now")
function segAt(T) {
  if (T < TL.now) {
    for (const s of TL.past) if (T >= s.t0) return s; // newest-first: first seg starting before T
    return TL.past[TL.past.length - 1] || null;
  }
  for (const s of TL.fut) if (T < s.t1) return s;
  return TL.fut[TL.fut.length - 1] || null;
}
// Rain (mm) between now and T, as a grid
function accumGrid(T) {
  ensureCum();
  const n = S.grid.nx * S.grid.ny, out = new Float32Array(n);
  const s = segAt(T); if (!s) return out;
  if (T < TL.now) {
    const Tc = Math.max(T, s.t0), hrs = Math.max(0, Math.min(s.t1, TL.now) - Tc) / H;
    for (let i = 0; i < n; i++) { const x = s.v[i]; out[i] = s.cum[i] + (x > 0 ? x * hrs : 0); }
  } else {
    const Tc = Math.min(T, s.t1), hrs = Math.max(0, Tc - s.t0) / H;
    for (let i = 0; i < n; i++) { const x = s.v[i]; out[i] = s.cum[i] + (x > 0 ? x * hrs : 0); }
  }
  return out;
}
const snapshotGrid = T => { const s = segAt(T); return s ? s.v : null; };
// Point helpers (no full-grid work)
function pointAccum(c, A, B) {
  let sum = 0;
  for (const s of TL.segs) {
    const a = Math.max(A, s.t0), b = Math.min(B, s.t1);
    if (b > a) { const x = s.v[c]; if (x > 0) sum += x * (b - a) / H; }
  }
  return sum;
}
function pointSeries(c, A, B) {
  const pts = [];
  for (const s of TL.segs) if (s.t1 > A && s.t0 < B) { const x = s.v[c]; pts.push([Math.max(s.t0, A), x > 0 ? x : 0], [Math.min(s.t1, B), x > 0 ? x : 0]); }
  return pts;
}
const availPastMin = () => TL.segs.length ? (TL.start - TL.now) / MIN : 0;
const availFutMin = () => TL.segs.length ? (TL.end - TL.now) / MIN : 0;

// ---------------------------------------------------------------------------
// Current view (what the map shows)
// ---------------------------------------------------------------------------
const viewCache = { key: null, view: null };
function currentView() {
  if (!S.grid || !TL.segs.length) return null;
  const T = TL.now + S.tmin * MIN;
  const key = [S.tmin, S.mode, S.play.on && S.play.pile ? S.play.start : "", TL.now, TL.segs.length, S.fcstKey, S.hourlyKey].join("|");
  if (viewCache.key === key) return viewCache.view;
  let v, maxIn, rate = false, label;
  if (S.play.on && S.play.pile) {
    const a = accumGrid(TL.now + S.play.start * MIN), b = accumGrid(T);
    const sa = S.play.start < 0 ? -1 : 1, sb = S.tmin < 0 ? -1 : 1;
    v = new Float32Array(a.length);
    for (let i = 0; i < v.length; i++) v[i] = Math.max(0, sb * b[i] - sa * a[i]);
    maxIn = interpLog(SCALE_ANCH, Math.max(15, Math.abs(S.tmin - S.play.start)));
    label = "piled up";
  } else if (S.mode === "moment" || Math.abs(S.tmin) < 1) {
    v = snapshotGrid(T); maxIn = RATE_MAX_IN; rate = true; label = "rate";
  } else {
    v = accumGrid(T); maxIn = interpLog(SCALE_ANCH, Math.abs(S.tmin)); label = "total";
  }
  const view = { v, maxIn, rate, label, T, seg: segAt(T) };
  viewCache.key = key; viewCache.view = view;
  return view;
}

// ---------------------------------------------------------------------------
// Rain canvas (equirectangular grid resampled to Web-Mercator rows)
// ---------------------------------------------------------------------------
const rainCanvas = document.createElement("canvas");
let rainCtx, rainImg, sampleIdx, smoothBuf = null;
const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
const invMercY = y => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;
function setupCanvas() {
  const g = S.grid;
  rainCanvas.width = g.nx * UP; rainCanvas.height = g.ny * UP;
  rainCtx = rainCanvas.getContext("2d");
  rainImg = rainCtx.createImageData(rainCanvas.width, rainCanvas.height);
  const yN = mercY(g.north), yS = mercY(g.south), Hh = rainCanvas.height, W = rainCanvas.width;
  const rows = new Float32Array(Hh), cols = new Float32Array(W);
  for (let y = 0; y < Hh; y++) rows[y] = Math.max(0, Math.min(g.ny - 1.001, (g.north - invMercY(yN + (yS - yN) * (y + 0.5) / Hh)) / g.res - 0.5));
  for (let x = 0; x < W; x++) cols[x] = Math.max(0, Math.min(g.nx - 1.001, (x + 0.5) / UP - 0.5));
  sampleIdx = { rows, cols };
}
function smooth(v) {
  const g = S.grid, nx = g.nx, ny = g.ny;
  if (!smoothBuf || smoothBuf.length !== v.length) smoothBuf = new Float32Array(v.length);
  const o = smoothBuf, K = [1, 2, 1];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    let s = 0, w = 0;
    for (let dj = -1; dj <= 1; dj++) {
      const jj = j + dj; if (jj < 0 || jj >= ny) continue;
      for (let di = -1; di <= 1; di++) {
        const ii = i + di; if (ii < 0 || ii >= nx) continue;
        const x = v[jj * nx + ii], k = K[dj + 1] * K[di + 1];
        s += (x > 0 ? x : 0) * k; w += k;
      }
    }
    const c = v[j * nx + i] > 0 ? v[j * nx + i] : 0;
    o[j * nx + i] = 0.6 * (s / w) + 0.4 * c;
  }
  return o;
}
function paint(v, mapper, lut) {
  if (!rainImg) return;
  if (v) v = smooth(v);
  const g = S.grid, d = rainImg.data, W = rainCanvas.width, Hh = rainCanvas.height, { rows, cols } = sampleIdx, nx = g.nx;
  if (!v) d.fill(0);
  else for (let y = 0; y < Hh; y++) {
    const fj = rows[y], j0 = fj | 0, wy = fj - j0, r0 = j0 * nx, r1 = r0 + nx;
    for (let x = 0; x < W; x++) {
      const fi = cols[x], i0 = fi | 0, wx = fi - i0;
      const a = v[r0 + i0], b = v[r0 + i0 + 1], c = v[r1 + i0], e = v[r1 + i0 + 1];
      const val = (a * (1 - wx) + b * wx) * (1 - wy) + (c * (1 - wx) + e * wx) * wy;
      const o = (y * W + x) * 4;
      let t = mapper(val), fade = 1;
      if (t < 0) {
        const t2 = mapper(val * 2);
        if (t2 < 0) { d[o + 3] = 0; continue; }
        fade = 0.5 * Math.min(1, t2 / 0.06); t = 0;
      }
      const li = (t * 255 | 0) * 4;
      d[o] = lut[li]; d[o + 1] = lut[li + 1]; d[o + 2] = lut[li + 2]; d[o + 3] = lut[li + 3] * fade;
    }
  }
  rainCtx.putImageData(rainImg, 0, 0);
  const src = map && map.getSource("rain");
  if (src) { src.play(); map.triggerRepaint(); requestAnimationFrame(() => requestAnimationFrame(() => src.pause())); }
}

let renderQueued = false;
function render() { if (!renderQueued) { renderQueued = true; requestAnimationFrame(() => { renderQueued = false; renderNow(); }); } }
function renderNow() {
  syncTrack();
  if (!S.grid) return;
  const title = $("#win-title"), sub = $("#win-sub");
  if (S.flash) {
    const p = S.products[S.flash], def = FLASH[S.flash];
    paint(p ? p.v : null, def.map, RAMPS.flash[S.theme]);
    const quiet = { ari: "nothing rarer than a 1-in-1-year rain right now", ffg: "rain is below 25% of flash-flood guidance everywhere", crest: "no modeled flash-flood flow right now" };
    const anyAbove = p && p.v.some(x => def.map(x) >= 0);
    title.textContent = def.title;
    sub.textContent = p ? `NOAA MRMS FLASH · valid ${clock(p.valid)}${anyAbove ? "" : " · " + quiet[S.flash]}` : "loading…";
    drawLegend();
    S.rateField = snapshotGrid(TL.now);
    updateGauges(); updateLandmarks(); sampleDropGrid();
    return;
  }
  if (S.season) {
    paint(null);
    title.textContent = "Season total (since Oct 1)";
    sub.textContent = "LA County rain gauges · radar archive covers 7 days";
    drawLegend();
    S.rateField = snapshotGrid(TL.now);
    updateGauges(); updateLandmarks(); sampleDropGrid();
    return;
  }
  const view = currentView();
  if (!view) { title.textContent = "Loading radar…"; sub.textContent = ""; return; }
  paint(layerOn("rain") ? view.v : null, makeMapper(view.maxIn), rainLUT());
  const fut = S.tmin > 0, a = Math.abs(S.tmin);
  const src = view.seg ? (view.seg.fc ? (view.seg.kind === "hrrr" ? "HRRR model" : view.seg.kind === "blend" ? "radar nowcast → HRRR" : "radar nowcast") : view.seg.kind) : "";
  const fcBadge = fut ? `<span class="badge fc">Forecast</span>` : "";
  if (S.play.on && S.play.pile) {
    title.innerHTML = `Piled up ${fmtShort(S.play.start)} → ${fmtShort(S.tmin)}${fcBadge}`;
    sub.textContent = `${dayClock(TL.now + S.play.start * MIN)} → ${dayClock(view.T)}`;
  } else if (a < 1) {
    title.innerHTML = "Rain right now";
    sub.textContent = `radar rain rate, every 2 min · as of ${clock(TL.now)}`;
  } else if (view.rate) {
    title.innerHTML = `${dayClock(view.T)} · ${fut ? "in " + fmtDur(a) : fmtDur(a) + " ago"}${fcBadge}`;
    sub.textContent = `rain rate at that moment · ${src}${view.seg && view.seg.kind !== "radar" && !view.seg.fc ? " (hour average)" : ""}`;
  } else {
    title.innerHTML = `${fut ? "Next" : "Past"} ${fmtDur(a)}${fcBadge}`;
    sub.textContent = `total rain ${fut ? "from now until" : "since"} ${dayClock(view.T)} · ${fut ? src : a > 180 ? "gauge-corrected radar" : "2-min radar"}`;
  }
  drawLegend(view);
  S.rateField = S.mode === "moment" || S.play.on ? snapshotGrid(view.T) : snapshotGrid(TL.now);
  updateGauges(); updateLandmarks(); sampleDropGrid();
}

// ---------------------------------------------------------------------------
// Legend
// ---------------------------------------------------------------------------
function drawLegend(view) {
  const flash = !!S.flash;
  const lut = flash ? RAMPS.flash[S.theme] : rainLUT();
  let mapper, ticks, label;
  if (flash) {
    const def = FLASH[S.flash];
    mapper = def.map; ticks = def.ticks.map(v => [v, v + (def.unit === "×" ? "×" : "")]); label = def.unit === "×" ? "" : def.unit;
  } else {
    const maxIn = S.season ? SEASON_MAX_IN : view ? view.maxIn : RATE_MAX_IN, rate = view && view.rate;
    mapper = makeMapper(maxIn);
    const cand = S.units === "mm" ? [0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500] : [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30];
    const toMM = S.units === "mm" ? 1 : MM;
    ticks = cand.filter(c => mapper(c * toMM) >= 0 && c * toMM <= maxIn * MM * 1.01).map(c => [c * toMM, S.units === "mm" ? String(c) : c + "″"]);
    if (ticks.length > 7) ticks = ticks.filter((_, i) => i % 2 === 0 || i === ticks.length - 1);
    label = rate ? (S.units === "mm" ? "mm/h" : "in/h") : (S.units === "mm" ? "mm" : "");
  }
  const stops = [];
  for (let i = 0; i <= 10; i++) stops.push(`${lutHex(lut, i / 10)} ${i * 10}%`);
  $("#legend").innerHTML = `<div class="col"><div class="bar" style="background:linear-gradient(90deg,${stops.join(",")})"></div>
    <div class="ticks">${ticks.map(([v, l]) => `<span style="left:${(Math.max(0, mapper(v)) * 100).toFixed(1)}%">${l}</span>`).join("")}</div></div><span>${label}</span>`;
}

// ---------------------------------------------------------------------------
// Continuous time track
// ---------------------------------------------------------------------------
function minToPos(m) {
  if (m <= 0) { const u = Math.log(1 + Math.min(PAST_MAX, -m) * (Math.exp(KP) - 1) / PAST_MAX) / KP; return NOW_POS * (1 - u); }
  const u = Math.log(1 + Math.min(FUT_MAX, m) * (Math.exp(KF) - 1) / FUT_MAX) / KF; return NOW_POS + (1 - NOW_POS) * u;
}
function posToMin(p) {
  if (p <= NOW_POS) { const u = (NOW_POS - p) / NOW_POS; return -PAST_MAX * (Math.exp(KP * u) - 1) / (Math.exp(KP) - 1); }
  const u = (p - NOW_POS) / (1 - NOW_POS); return FUT_MAX * (Math.exp(KF * u) - 1) / (Math.exp(KF) - 1);
}
function clampMin(m) {
  const lo = TL.segs.length ? Math.max(-PAST_MAX, availPastMin()) : -PAST_MAX;
  const hi = TL.segs.length ? Math.min(FUT_MAX, availFutMin()) : 0;
  return Math.max(lo, Math.min(hi, m));
}
function buildTrack() {
  const tr = $("#track");
  tr.style.setProperty("--now", NOW_POS * 100 + "%");
  tr.querySelector(".ticks").innerHTML = TICKS.map(([m, l, minor]) =>
    `<span class="${m === 0 ? "now" : m > 0 ? "fut" : ""} ${minor ? "minor" : ""}" style="left:${(minToPos(m) * 100).toFixed(2)}%">${l}</span>`).join("");
  tr.querySelector(".now-mark").style.left = NOW_POS * 100 + "%";
  let drag = false;
  const fromX = x => {
    const r = tr.getBoundingClientRect();
    let p = Math.max(0, Math.min(1, (x - r.left) / r.width)), m = posToMin(p);
    for (const [tm] of TICKS) if (Math.abs((minToPos(tm) - p) * r.width) < 7) { m = tm; break; } // snap to ticks
    if (Math.abs(m) < 1.5) m = 0;
    setTime(m);
  };
  tr.addEventListener("pointerdown", e => { drag = true; tr.setPointerCapture(e.pointerId); stopTv(); if (S.play.on) stopPlay(); fromX(e.clientX); });
  tr.addEventListener("pointermove", e => { if (drag) fromX(e.clientX); });
  tr.addEventListener("pointerup", () => drag = false);
  tr.addEventListener("pointercancel", () => drag = false);
  tr.addEventListener("keydown", e => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); stepTime(e.key === "ArrowRight" ? 1 : -1, e.shiftKey); }
  });
}
function syncTrack() {
  const tr = $("#track"), p = minToPos(S.tmin), fut = S.tmin > 0;
  const fill = tr.querySelector(".fill");
  fill.style.left = Math.min(p, NOW_POS) * 100 + "%"; fill.style.width = Math.abs(p - NOW_POS) * 100 + "%";
  fill.classList.toggle("future", fut);
  const hd = tr.querySelector(".handle"); hd.style.left = p * 100 + "%"; hd.classList.toggle("future", fut);
  hd.querySelector(".bubble").textContent = S.season ? "Season" : fmtShort(S.tmin);
  hd.style.visibility = S.season || S.flash ? "hidden" : "";
  fill.style.visibility = S.season || S.flash ? "hidden" : "";
  if (TL.segs.length) {
    tr.querySelector(".nodata-l").style.width = (TL.start - TL.now) / MIN > -PAST_MAX + 30 ? minToPos(availPastMin()) * 100 + "%" : "0";
    tr.querySelector(".nodata-r").style.width = availFutMin() < FUT_MAX - 10 ? (1 - minToPos(availFutMin())) * 100 + "%" : "0";
  }
  tr.setAttribute("aria-valuetext", fmtShort(S.tmin));
}
function setTime(m, keep) {
  S.want = m;
  m = clampMin(m);
  if (S.flash) setFlash("", true);
  if (S.season) setSeason(false, true);
  S.tmin = m;
  if (!keep) localStorage.setItem("tmin", String(Math.round(m)));
  render();
}
function stepTime(dir, fine) {
  if (fine) { setTime(posToMin(Math.max(0, Math.min(1, minToPos(S.tmin) + dir * 0.012)))); return; }
  const marks = TICKS.map(t => t[0]);
  const next = dir > 0 ? marks.find(t => t > S.tmin + 0.5) : [...marks].reverse().find(t => t < S.tmin - 0.5);
  if (next != null) setTime(next);
}
function setMode(m) {
  S.mode = m; localStorage.setItem("mode", m);
  $$("#mode-seg button").forEach(b => b.classList.toggle("active", b.dataset.mode === m));
  render();
}
function setSeason(on, quiet) {
  S.season = on; $("#btn-season").classList.toggle("on", on);
  if (on && S.flash) setFlash("", true);
  if (!quiet) render();
}

// ---------------------------------------------------------------------------
// Play through time (moment mode; optional pile-up)
// ---------------------------------------------------------------------------
function playStops() {
  const out = [];
  for (const s of TL.segs) out.push((s.t1 - TL.now) / MIN);
  out.push(0);
  return [...new Set(out.map(x => Math.round(x * 10) / 10))].sort((a, b) => a - b);
}
function startPlay() {
  if (!TL.segs.length) return;
  if (S.flash) setFlash("", true);
  if (S.season) setSeason(false, true);
  const stops = playStops(), end = stops[stops.length - 1];
  if (S.tmin >= end - 1) S.tmin = Math.max(-180, stops[0]);
  S.play.on = true; S.play.start = S.tmin;
  $("#btn-play").classList.add("on"); $("#btn-play").textContent = "❚❚"; $("#pile-wrap").hidden = false;
  clearInterval(S.play.timer);
  S.play.timer = setInterval(() => {
    const next = stops.find(t => t > S.tmin + 0.05);
    if (next == null) { pausePlay(); return; }
    S.tmin = next; render();
  }, 130);
  render();
}
function pausePlay() { clearInterval(S.play.timer); S.play.timer = null; $("#btn-play").textContent = "▶"; }
function stopPlay() {
  pausePlay(); S.play.on = false;
  $("#btn-play").classList.remove("on"); $("#pile-wrap").hidden = true;
  render();
}

// ---------------------------------------------------------------------------
// Map
// ---------------------------------------------------------------------------
const map = new maplibregl.Map({
  container: "map", style: STYLES[S.theme], center: [-118.3, 34.06], zoom: 9.2, minZoom: 6, maxZoom: 17,
  attributionControl: { compact: true }, hash: true,
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: false } }), "top-right");
map.addControl({
  onAdd() {
    const d = document.createElement("div");
    d.className = "maplibregl-ctrl gh-link";
    d.innerHTML = `<a href="https://github.com/pachterlab/larain" target="_blank" rel="noopener" title="LA Rain source code on GitHub">
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
      <span>GitHub</span></a>`;
    return d;
  },
  onRemove() {},
}, "bottom-right");
map.addControl(new maplibregl.ScaleControl({ unit: "imperial" }), "bottom-right");
map.on("error", e => console.warn("map:", e.error && e.error.message || e));

let styleReady = false;
const EMPTY = { type: "FeatureCollection", features: [] };
function firstSymbolId() {
  const l = map.getStyle().layers.find(l => l.type === "symbol" && (l.layout || {})["text-field"]);
  return l ? l.id : undefined;
}
function tuneBasemap() {
  const set = (id, prop, v) => { if (map.getLayer(id)) try { map.setPaintProperty(id, prop, v); } catch (e) { } };
  if (S.theme !== "dark") return;
  set("background", "background-color", "#0d0f14"); set("water", "fill-color", "#0c1a2c"); set("waterway", "line-color", "#12243b");
  set("landuse_residential", "fill-color", "#12141a"); set("landcover_wood", "fill-color", "#121811"); set("landuse_park", "fill-color", "#121811");
  set("building", "fill-color", "#15171d");
  ["highway_minor", "highway_path"].forEach(id => set(id, "line-color", "#1d2027"));
  ["highway_major_inner", "highway_major_subtle"].forEach(id => set(id, "line-color", "#2b2f38"));
  set("highway_major_casing", "line-color", "rgba(70,76,90,0.6)"); set("highway_motorway_inner", "line-color", "#3a404c");
  set("highway_motorway_subtle", "line-color", "#353a45"); set("highway_motorway_casing", "line-color", "rgba(90,98,115,0.6)");
  ["railway", "railway_minor", "railway_transit"].forEach(id => set(id, "line-color", "#262a33"));
  ["place_city", "place_city_large", "place_town"].forEach(id => { set(id, "text-color", "#aab3c2"); set(id, "text-halo-color", "rgba(8,10,14,.85)"); });
  ["place_village", "place_suburb", "place_other"].forEach(id => { set(id, "text-color", "#7d8696"); set(id, "text-halo-color", "rgba(8,10,14,.85)"); });
  set("highway_name_motorway", "text-color", "#6b7383"); set("highway_name_other", "text-color", "#5b6372");
  set("water_name", "text-color", "#4a6a90"); set("water_name", "text-halo-color", "rgba(8,10,14,.6)");
  ["boundary_state", "boundary_country_z5-"].forEach(id => set(id, "line-color", "#3a3f4a"));
}

function addLayers() {
  styleReady = true;
  tuneBasemap();
  const before = firstSymbolId();
  const add = (id, src) => { if (!map.getSource(id)) map.addSource(id, src); };
  add("fema", { type: "raster", tileSize: 256, minzoom: 10, attribution: "FEMA NFHL",
    tiles: ["https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/export?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&layers=show:28&f=image"] });
  map.addLayer({ id: "fema", type: "raster", source: "fema", minzoom: 10, paint: { "raster-opacity": 0.55 }, layout: { visibility: "none" } }, before);
  add("burn", { type: "geojson", data: S.data.burnFC || EMPTY });
  map.addLayer({ id: "burn-f", type: "fill", source: "burn", paint: { "fill-color": ["coalesce", ["get", "c"], "#f18a59"], "fill-opacity": ["coalesce", ["get", "o"], 0.10] } }, before);
  map.addLayer({ id: "burn-l", type: "line", source: "burn", paint: { "line-color": ["coalesce", ["get", "c"], "#f18a59"], "line-width": ["coalesce", ["get", "w"], 1.2], "line-dasharray": [2, 1.5], "line-opacity": 0.85 } }, before);
  add("fire-perim", { type: "geojson", data: S.data.fire?.perimeters || EMPTY });
  map.addLayer({ id: "fire-f", type: "fill", source: "fire-perim", paint: { "fill-color": ["case", [">=", ["coalesce", ["get", "contained"], 0], 100], "#8b93a3", "#ff5a36"], "fill-opacity": 0.22 } }, before);
  map.addLayer({ id: "fire-l", type: "line", source: "fire-perim", paint: { "line-color": ["case", [">=", ["coalesce", ["get", "contained"], 0], 100], "#6b7383", "#d63a1e"], "line-width": 1.8 } }, before);
  add("alerts", { type: "geojson", data: S.data.alertsFC || EMPTY });
  map.addLayer({ id: "alerts-f", type: "fill", source: "alerts", paint: { "fill-color": ["get", "c"], "fill-opacity": ["get", "fo"] } }, before);
  map.addLayer({ id: "alerts-l", type: "line", source: "alerts", paint: { "line-color": ["get", "c"], "line-width": ["get", "lw"], "line-opacity": ["get", "lo"] } }, before);
  ensureRainLayer();

  const halo = S.theme === "dark" ? "rgba(10,12,16,.9)" : "rgba(255,255,255,.95)";
  const txt = S.theme === "dark" ? "#eceff4" : "#191919";
  const ring = S.theme === "dark" ? "#15171d" : "#ffffff";
  add("burn-lbl", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "burn-t", type: "symbol", source: "burn-lbl", minzoom: 8.5,
    layout: { "text-field": ["get", "label"], "text-font": FONT_B, "text-size": 11 },
    paint: { "text-color": ["coalesce", ["get", "c"], "#f18a59"], "text-halo-color": S.theme === "dark" ? "#111" : "#fff", "text-halo-width": 1.4 } });
  add("flow", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "flow-c", type: "circle", source: "flow", paint: {
    "circle-radius": ["interpolate", ["linear"], ["sqrt", ["get", "cfs"]], 0, 3, 30, 9, 100, 18],
    "circle-color": "#00a888", "circle-opacity": 0.55, "circle-stroke-color": "#00a888", "circle-stroke-width": 1.5 } });
  add("usgs", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "usgs-c", type: "circle", source: "usgs", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 3, 13, 6], "circle-color": ["case", ["get", "rising"], "#00b894", ring],
    "circle-stroke-color": "#00a888", "circle-stroke-width": 2 } });
  add("nwps", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "nwps-c", type: "circle", source: "nwps", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, ["case", [">", ["get", "rank"], 0], 7, 3.5], 13, ["case", [">", ["get", "rank"], 0], 11, 6]],
    "circle-color": ["get", "c"], "circle-stroke-color": ["case", [">", ["get", "rank"], 0], "#fff", "#6b7686"], "circle-stroke-width": ["case", [">", ["get", "rank"], 0], 2, 1.2] } });
  map.addLayer({ id: "nwps-t", type: "symbol", source: "nwps", filter: [">", ["get", "rank"], 0],
    layout: { "text-field": ["get", "label"], "text-font": FONT_B, "text-size": 11, "text-offset": [0, 1.3], "text-anchor": "top" },
    paint: { "text-color": txt, "text-halo-color": halo, "text-halo-width": 1.5 } });
  add("gauges", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "gauges-c", type: "circle", source: "gauges", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, 2.5, 10, 5, 14, 9], "circle-color": ["get", "c"], "circle-stroke-color": ring, "circle-stroke-width": 1.5 } });
  map.addLayer({ id: "gauges-t", type: "symbol", source: "gauges", minzoom: 9.6, filter: [">", ["get", "v"], 0],
    layout: { "text-field": ["get", "lbl"], "text-font": FONT_B, "text-size": ["interpolate", ["linear"], ["zoom"], 9.6, 10, 14, 13], "text-offset": [0, 1.05], "text-anchor": "top", "symbol-sort-key": ["-", 0, ["get", "v"]] },
    paint: { "text-color": txt, "text-halo-color": halo, "text-halo-width": 1.5 } });
  add("power", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "power-c", type: "circle", source: "power", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, ["interpolate", ["linear"], ["sqrt", ["get", "n"]], 1, 3, 10, 5, 30, 8, 100, 13],
                                                         13, ["interpolate", ["linear"], ["sqrt", ["get", "n"]], 1, 6, 10, 9, 30, 13, 100, 20]],
    "circle-color": ["case", ["get", "planned"], "#8b93a3", "#f5b82e"], "circle-opacity": 0.85,
    "circle-stroke-color": ["case", ["get", "planned"], "#5b6270", "#7a4d00"], "circle-stroke-width": 1.2 } });
  map.addLayer({ id: "power-t", type: "symbol", source: "power", minzoom: 9.5, filter: [">=", ["get", "n"], 50],
    layout: { "text-field": ["concat", "⚡", ["get", "lbl"]], "text-font": FONT_B, "text-size": 10.5, "text-offset": [0, 1.2], "text-anchor": "top" },
    paint: { "text-color": txt, "text-halo-color": halo, "text-halo-width": 1.5 } });
  add("hot", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "hot-c", type: "circle", source: "hot", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, ["case", ["get", "static"], 2.2, 3.2], 12, ["case", ["get", "static"], 4, 7]],
    "circle-color": ["case", ["get", "static"], "rgba(0,0,0,0)", ["interpolate", ["linear"], ["get", "age"], 0, "#ff2d14", 6, "#ff7a1a", 24, "#c9925f"]],
    "circle-opacity": ["case", ["get", "static"], 1, 0.9],
    "circle-stroke-color": ["case", ["get", "static"], S.theme === "dark" ? "#7d8696" : "#8b93a3", "#7a1500"],
    "circle-stroke-width": ["case", ["get", "static"], 1.2, 0.8] } });
  add("fire", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "fire-c", type: "circle", source: "fire", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, ["interpolate", ["linear"], ["sqrt", ["get", "acres"]], 0, 4.5, 10, 6, 32, 8, 100, 12, 300, 18],
                                                         13, ["interpolate", ["linear"], ["sqrt", ["get", "acres"]], 0, 7, 10, 9, 32, 12, 100, 18, 300, 26]],
    "circle-color": ["case", ["get", "out"], "#8b93a3", ["get", "rx"], "#b07c3c", "#e8452c"], "circle-opacity": 0.9,
    "circle-stroke-color": ring, "circle-stroke-width": 1.6 } });
  map.addLayer({ id: "fire-t", type: "symbol", source: "fire", minzoom: 8, filter: ["get", "named"],
    layout: { "text-field": ["get", "lbl"], "text-font": FONT_B, "text-size": 11, "text-offset": [0, 1.3], "text-anchor": "top" },
    paint: { "text-color": txt, "text-halo-color": halo, "text-halo-width": 1.5 } });
  add("asos", { type: "geojson", data: EMPTY });
  map.addLayer({ id: "asos-c", type: "circle", source: "asos", paint: { "circle-radius": 5, "circle-color": ring, "circle-stroke-color": "#9887ef", "circle-stroke-width": 2 } });
  map.addLayer({ id: "asos-t", type: "symbol", source: "asos",
    layout: { "text-field": ["get", "lbl"], "text-font": FONT_B, "text-size": 11, "text-offset": [0, 1.1], "text-anchor": "top" },
    paint: { "text-color": txt, "text-halo-color": halo, "text-halo-width": 1.5 } });
  applyVisibility();
  pushAllSources();
  render();
}
map.on("style.load", addLayers);
function ensureRainLayer() {
  if (!styleReady || !S.grid || map.getLayer("rain")) return;
  const g = S.grid;
  if (!map.getSource("rain")) map.addSource("rain", { type: "canvas", canvas: rainCanvas, animate: false,
    coordinates: [[g.west, g.north], [g.east, g.north], [g.east, g.south], [g.west, g.south]] });
  map.addLayer({ id: "rain", type: "raster", source: "rain", paint: { "raster-opacity": 0.92, "raster-resampling": "linear", "raster-fade-duration": 0 } },
    map.getLayer("burn-f") ? "burn-f" : firstSymbolId());
}
function setVis(ids, on) { ids.forEach(id => map.getLayer(id) && map.setLayoutProperty(id, "visibility", on ? "visible" : "none")); }
function applyVisibility() {
  if (!styleReady) return;
  setVis(["fema"], layerOn("fema")); setVis(["burn-f", "burn-l", "burn-t"], layerOn("burn"));
  setVis(["gauges-c", "gauges-t"], layerOn("gauges")); setVis(["usgs-c"], layerOn("usgs"));
  setVis(["nwps-c", "nwps-t"], layerOn("nwps")); setVis(["flow-c"], layerOn("flow")); setVis(["asos-c", "asos-t"], layerOn("asos")); setVis(["power-c", "power-t"], layerOn("power"));
  setVis(["fire-f", "fire-l", "fire-c", "fire-t"], layerOn("fires")); setVis(["hot-c"], layerOn("hotspots"));
  const fa = layerOn("alerts"), oa = layerOn("otheralerts"), rf = layerOn("redflag");
  const conds = [fa && ["get", "flood"], oa && ["!", ["any", ["get", "flood"], ["get", "fire"]]], (oa || rf) && ["get", "fire"]].filter(Boolean);
  const filt = conds.length ? ["any", ...conds] : ["==", 1, 0];
  ["alerts-f", "alerts-l"].forEach(id => map.getLayer(id) && map.setFilter(id, filt));
  setRadar(layerOn("radar"));
  markers.chp.forEach(m => m.getElement().style.display = layerOn("chp") ? "" : "none");
  markers.lsr.forEach(m => m.getElement().style.display = layerOn("lsr") ? "" : "none");
  markers.lm.forEach(m => m.getElement().style.display = layerOn("landmarks") ? "" : "none");
  if (!layerOn("drops")) dctx.clearRect(0, 0, drops.width, drops.height);
}
async function setRadar(on) {
  if (map.getLayer("radar")) map.removeLayer("radar");
  if (map.getSource("radar")) map.removeSource("radar");
  if (!on) return;
  try {
    const r = await (await fetch("https://api.rainviewer.com/public/weather-maps.json")).json();
    const last = r.radar.past[r.radar.past.length - 1];
    if (map.getSource("radar")) return;
    map.addSource("radar", { type: "raster", tileSize: 256, maxzoom: 7, attribution: "RainViewer", tiles: [`${r.host}${last.path}/256/{z}/{x}/{y}/2/1_1.png`] });
    map.addLayer({ id: "radar", type: "raster", source: "radar", paint: { "raster-opacity": 0.55 } }, map.getLayer("rain") ? "rain" : firstSymbolId());
  } catch (e) { console.warn("radar", e); }
}
function setSrc(id, data) { const s = styleReady && map.getSource(id); if (s) s.setData(data); }

// ---------------------------------------------------------------------------
// Gauges & other map sources
// ---------------------------------------------------------------------------
// Gauge total for an arbitrary window, interpolated between LA County's reported durations
function gaugeWindow(g, min) { // networks report different durations: interpolate between the ones present
  const pts = LAC_ANCH.filter(([, k]) => g.in[k] != null).map(([m, k]) => [m, g.in[k]]);
  if (!pts.length) return null;
  const exact = pts.find(([m]) => Math.abs(m - min) < 0.5);
  if (exact) return { v: exact[1], approx: false };
  if (min < pts[0][0]) return { v: pts[0][1] * min / pts[0][0], approx: true };
  for (let i = 1; i < pts.length; i++) if (min < pts[i][0]) {
    const [m0, a] = pts[i - 1], [m1, b] = pts[i];
    return { v: a + (b - a) * (min - m0) / (m1 - m0), approx: true };
  }
  return { v: pts[pts.length - 1][1], approx: true };
}
function updateGauges() {
  const G = S.data.gauges; if (!G) return;
  const empty = S.theme === "dark" ? "#3a4150" : "#c4cad3";
  let mapper, getV, rate = false;
  if (S.season) { mapper = makeMapper(SEASON_MAX_IN); getV = g => g.in.season == null ? null : { v: g.in.season }; }
  else if (Math.abs(S.tmin) < 1 || (S.mode === "moment" && S.tmin <= 0 && S.tmin > -15)) {
    mapper = makeMapper(RATE_MAX_IN); rate = true; getV = g => g.in["15m"] == null ? null : { v: g.in["15m"] * 4 };
  } else if (S.tmin < 0 && S.mode === "total" && !S.flash && !(S.play.on && S.play.pile)) {
    const w = -S.tmin; mapper = makeMapper(interpLog(SCALE_ANCH, w)); getV = g => gaugeWindow(g, w);
  } else { mapper = null; getV = () => null; } // future / past moments: gauges can't say
  const feats = G.gauges.map(g => {
    const r = getV(g), mm = r == null ? null : r.v * MM, t = mm == null || !mapper ? -1 : mapper(mm);
    return { type: "Feature", geometry: { type: "Point", coordinates: [g.lon, g.lat] },
      properties: { id: g.id, name: g.name, v: mm || 0, c: t < 0 ? empty : lutHex(S.palette === "classic" ? RAMPS.classic : RAMPS.rain.dark, Math.max(t, S.palette === "classic" ? 0.15 : 0.35)),
                    lbl: mm == null ? "" : (r.approx ? "≈" : "") + fmtDepth(mm, rate) } };
  });
  setSrc("gauges", { type: "FeatureCollection", features: feats });
}
function updateNwps() {
  const d = S.data.nwps; if (!d) return;
  const neutral = S.theme === "dark" ? "#2a303b" : "#e3e7ec";
  setSrc("nwps", { type: "FeatureCollection", features: d.gauges.map(g => {
    const cat = FLOOD_CAT[g.category];
    return { type: "Feature", geometry: { type: "Point", coordinates: [g.lon, g.lat] },
      properties: { id: g.id, rank: cat ? cat.rank : 0, c: cat ? STATUS_HEX[cat.status] : neutral, label: cat ? `${g.name.split(" at ")[0]} · ${cat.label}` : "" } };
  }) });
}
function updateUsgs() {
  const d = S.data.usgs; if (!d) return;
  setSrc("usgs", { type: "FeatureCollection", features: d.sites.map(s => ({ type: "Feature", geometry: { type: "Point", coordinates: [s.lon, s.lat] }, properties: { id: s.id, rising: !!s.rising } })) });
}
function updateFlow() {
  const d = S.data.flow; if (!d) return;
  setSrc("flow", { type: "FeatureCollection", features: d.sites.map(s => ({ type: "Feature", geometry: { type: "Point", coordinates: [s.lon, s.lat] }, properties: { id: s.id, cfs: Math.max(0, s.cfs) } })) });
}
function updatePower() {
  const d = S.data.power; if (!d) return;
  setSrc("power", { type: "FeatureCollection", features: d.outages.map(o => ({ type: "Feature", geometry: { type: "Point", coordinates: [o.lon, o.lat] },
    properties: { id: o.id, n: o.customers, planned: o.planned, lbl: o.customers.toLocaleString() } })) });
}
const UTIL_NAME = { SCE: "Southern California Edison", SDGE: "San Diego Gas & Electric", PGE: "PG&E" };
function popupPower(id) {
  const o = S.data.power.outages.find(x => x.id === id); if (!o) return;
  const when = t => t ? new Date(t).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : "–";
  openPopup([o.lon, o.lat], `<h4>⚡ Power outage · ${o.customers.toLocaleString()} customer${o.customers === 1 ? "" : "s"}</h4>
    <div class="sub">${esc(UTIL_NAME[o.util] || o.util)} · ${esc(o.county)} County${o.planned ? ` · <span class="badge quiet">Planned</span>` : ""}</div>
    <div class="grid" style="grid-template-columns:1fr 1fr">
      <div><div class="k">Out since</div><div class="v">${when(o.start)}</div></div>
      <div><div class="k">Estimated restore</div><div class="v">${when(o.restore)}${o.restore && Date.parse(o.restore) < Date.now() ? ` <small class="muted">(overdue)</small>` : ""}</div></div></div>
    <div class="small">Cause: ${esc(o.cause || "unknown")}</div>
    <div class="small muted">Via Cal OES, from the utility's outage map. LADWP outages are not included.</div>`);
}
// Fires: incidents (NIFC + CAL FIRE), perimeters, VIIRS hot spots
const isDispatchId = n => /^[A-Z]{3}-\d+$/.test(n || "");
const fireOut = i => (i.contained ?? 0) >= 100;
function updateFire() {
  const d = S.data.fire; if (!d) return;
  setSrc("fire-perim", d.perimeters);
  setSrc("fire", { type: "FeatureCollection", features: d.incidents.map(i => ({ type: "Feature", geometry: { type: "Point", coordinates: [i.lon, i.lat] },
    properties: { id: i.id, acres: i.acres || 0, rx: !!i.rx, out: fireOut(i), named: !isDispatchId(i.name) || (i.acres || 0) >= 1,
      lbl: (isDispatchId(i.name) ? "Fire" : i.name) + (i.acres >= 1 ? ` · ${Math.round(i.acres).toLocaleString()} ac` : "") + (i.contained != null ? ` · ${Math.round(i.contained)}%` : "") } })) });
  const now = Date.now();
  setSrc("hot", { type: "FeatureCollection", features: d.spots.map((h, k) => ({ type: "Feature", geometry: { type: "Point", coordinates: [h.lon, h.lat] },
    properties: { k, static: !!h.static, age: Math.max(0, (now - Date.parse(h.t)) / 3600e3) } })) });
}
function popupFire(id) {
  const i = S.data.fire.incidents.find(x => x.id === id); if (!i) return;
  const when = t => t ? new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "–";
  const nm = isDispatchId(i.name) ? `Fire ${esc(i.name)}` : `${esc(i.name)} Fire`;
  openPopup([i.lon, i.lat], `<h4>🔥 ${nm}${i.rx ? ` <span class="badge quiet">Prescribed burn</span>` : ""}</h4>
    <div class="sub">${esc([i.county && i.county + " County", i.desc].filter(Boolean).join(" · "))}</div>
    <div class="grid" style="grid-template-columns:1fr 1fr 1fr">
      <div><div class="k">Size</div><div class="v">${i.acres != null ? (i.acres < 1 ? "<1" : Math.round(i.acres).toLocaleString()) + " ac" : "–"}</div></div>
      <div><div class="k">Contained</div><div class="v">${i.contained != null ? Math.round(i.contained) + "%" : "–"}</div></div>
      <div><div class="k">Started</div><div class="v">${when(i.start)}</div></div></div>
    ${i.cause || i.personnel ? `<div class="small">${[i.cause && "Cause: " + esc(i.cause), i.personnel && esc(String(i.personnel)) + " personnel"].filter(Boolean).join(" · ")}</div>` : ""}
    ${i.url ? `<div class="small"><a href="${esc(i.url)}" target="_blank" rel="noopener">CAL FIRE incident page ↗</a></div>` : ""}
    <div class="small muted">Via ${esc(i.src)}${i.updated ? " · updated " + when(i.updated) : ""}.${isDispatchId(i.name) ? " Small fires are listed by their dispatch number and often out within hours." : ""}</div>`);
}
function popupFirePerim(p, lnglat) {
  openPopup(lnglat, `<h4>🔥 ${esc(p.name)} Fire perimeter</h4>
    <div class="sub">${p.acres ? Number(p.acres).toLocaleString() + " acres mapped" : ""}${p.contained != null ? ` · ${Math.round(p.contained)}% contained` : ""}</div>
    <div class="small muted">Mapped ${p.mapped ? new Date(p.mapped).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "–"} · NIFC interagency perimeter.</div>`);
}
const SAT_NAME = { N20: "NOAA-20", N21: "NOAA-21", N: "Suomi NPP" };
function popupHot(k) {
  const h = S.data.fire.spots[k]; if (!h) return;
  const site = h.site && (h.site.name ? `${esc(h.site.name)} (${esc(h.site.kind)})` : `a mapped ${esc(h.site.kind)}`);
  openPopup([h.lon, h.lat], `<h4>${h.static ? "♨️ Heat source" : "🔥 Satellite hot spot"}</h4>
    <div class="sub">${esc(SAT_NAME[h.sat] || h.sat)} · VIIRS · ${new Date(h.t).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })} (${ago(Date.parse(h.t))})</div>
    <div>Fire radiative power <b>${h.frp.toFixed(1)} MW</b> · confidence ${esc(h.conf || "–")}</div>
    ${h.static ? `<div class="small" style="margin-top:4px">Probably not a wildfire: ${site ? "it sits on " + site : "this spot"}${h.days7 >= 3 ? `${site ? " and was" : " was"} detected on ${h.days7} of the last 7 days` : ""}. Landfills, refineries and power plants show up as hot spots night after night.</div>`
      : `<div class="small" style="margin-top:4px">A heat signature seen from orbit (375 m pixels). It could be a wildfire, an agricultural or prescribed burn, or another hot source. Check official incidents.</div>`}
    <div class="small muted">NASA FIRMS near-real-time data, about 3 h after the satellite pass.</div>`);
}
function updateAsos() {
  const d = S.data.asos; if (!d) return;
  setSrc("asos", { type: "FeatureCollection", features: d.stations.map(s => ({ type: "Feature", geometry: { type: "Point", coordinates: [s.lon, s.lat] },
    properties: { id: s.station, lbl: `${s.station} ${s.pday != null ? fmtIn(s.pday) : ""}` } })) });
}
const FLOOD_RE = /flood|flash|debris|hydrologic/i;
const FIRE_RE = /red flag|fire weather|fire warning/i;
function alertStatus(ev) {
  if (/red flag|fire warning/i.test(ev)) return "serious";
  if (/fire weather watch/i.test(ev)) return "warning";
  if (/flash flood warning|flood warning|debris flow/i.test(ev)) return "critical";
  if (/flood advisory|hydrologic/i.test(ev)) return "serious";
  if (/flood watch|flash flood watch/i.test(ev)) return "warning";
  return null;
}
function updateAlerts() {
  const d = S.data.alerts; if (!d) return;
  const neutral = S.theme === "dark" ? "#8a94a6" : "#6b7686";
  S.data.alertsFC = { type: "FeatureCollection", features: d.features.map((f, i) => {
    const st = alertStatus(f.properties.event), strong = st === "critical" || st === "serious";
    return { ...f, id: i, properties: { ...f.properties, idx: i, flood: FLOOD_RE.test(f.properties.event), fire: FIRE_RE.test(f.properties.event), c: st ? STATUS_HEX[st] : neutral,
      fo: strong ? 0.16 : st ? 0.045 : 0.02, lw: strong ? 2.2 : 0.8, lo: strong ? 0.95 : 0.35 } };
  }) };
  setSrc("alerts", S.data.alertsFC);
}

// Burn scars: cells inside each perimeter; 15-min intensity screening (+ forecast next 3 h)
function labelPoint(g) {
  const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
  let best = null, ba = -1;
  polys.forEach(p => { const r = p[0]; let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]); if (Math.abs(a) > ba) { ba = Math.abs(a); best = r; } });
  let sx = 0, sy = 0; best.forEach(([x, y]) => { sx += x; sy += y; });
  return [sx / best.length, sy / best.length];
}
function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function burnCells() {
  const d = S.data.burn, g = S.grid; if (!d || !g || d._cells) return;
  d.features.forEach(f => {
    const polys = f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates, cells = [];
    let minx = 999, maxx = -999, miny = 999, maxy = -999;
    polys.forEach(p => p[0].forEach(([x, y]) => { minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y); }));
    const i0 = Math.max(0, Math.floor((minx - g.west) / g.res)), i1 = Math.min(g.nx - 1, Math.ceil((maxx - g.west) / g.res));
    const j0 = Math.max(0, Math.floor((g.north - maxy) / g.res)), j1 = Math.min(g.ny - 1, Math.ceil((g.north - miny) / g.res));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = g.west + (i + 0.5) * g.res, y = g.north - (j + 0.5) * g.res;
      if (polys.some(p => pointInRing(x, y, p[0]) && !p.slice(1).some(h => pointInRing(x, y, h)))) cells.push(j * g.nx + i);
    }
    f._cells = cells;
  });
  d._cells = true;
}
const DEBRIS_WATCH = 0.3 * MM, DEBRIS_HIGH = 0.5 * MM;
function updateBurn() {
  const d = S.data.burn; if (!d) return;
  burnCells();
  const have = TL.segs.length && S.grid;
  const hits = [];
  S.data.burnFC = { type: "FeatureCollection", features: d.features.map(f => {
    let mx = 0, fmx = 0;
    if (have && f._cells && f._cells.length) {
      const peaks = [];
      for (const c of f._cells) {
        const v = pointAccum(c, TL.now - 15 * MIN, TL.now) * 4; if (v > mx) mx = v;
        // forecast: peak 30-min mean intensity over the next 3 h (model peaks are noisy, so smooth)
        let pk = 0;
        for (let t = TL.now; t < Math.min(TL.end, TL.now + 3 * H) - 30 * MIN + 1; t += 15 * MIN) pk = Math.max(pk, pointAccum(c, t, t + 30 * MIN) * 2);
        peaks.push(pk);
      }
      peaks.sort((a, b) => a - b);
      fmx = peaks[Math.floor(peaks.length * 0.9)] || 0; // 90th percentile across the scar
    }
    const st = mx >= DEBRIS_HIGH ? "critical" : mx >= DEBRIS_WATCH ? "serious" : null;
    const fst = fmx >= DEBRIS_WATCH ? "warning" : null;
    if (st || fst) hits.push({ name: f.properties.name, mx, fmx, st, fst, f });
    const year = (f.properties.date || "").slice(0, 4);
    return { type: "Feature", geometry: f.geometry, properties: { ...f.properties, intensity: mx, fintensity: fmx,
      c: st ? STATUS_HEX[st] : "#f18a59", o: st ? 0.28 : 0.09, w: st ? 2.5 : 1.1,
      label: `${f.properties.name} burn scar${year ? " · " + year : ""}${mx > 0.5 ? " · " + fmtDepth(mx, true) : ""}` } };
  }) };
  setSrc("burn", S.data.burnFC);
  setSrc("burn-lbl", { type: "FeatureCollection", features: S.data.burnFC.features.map(f => ({ type: "Feature", properties: f.properties, geometry: { type: "Point", coordinates: labelPoint(f.geometry) } })) });
  S.data.debrisHits = hits;
  const box = $("#debris");
  if (!hits.length) { box.innerHTML = ""; box.className = "debris"; return; }
  const crit = hits.some(h => h.st === "critical");
  box.className = "debris" + (crit ? " critical" : hits.some(h => h.st) ? "" : " watch");
  const now = hits.filter(h => h.st), soon = hits.filter(h => !h.st && h.fst);
  box.innerHTML = (now.length ? `<b>${crit ? "Debris-flow threshold reached" : "Heavy rain on burn scars"}</b><br>` + now.map(h => `${esc(h.name)}: ${fmtDepth(h.mx, true)} (15-min)`).join("<br>") : "") +
    (soon.length ? `${now.length ? "<br>" : ""}<b>Possible in the next 3 h</b> <span class="muted small">(forecast, 30-min peak)</span><br>` + soon.map(h => `${esc(h.name)}: ${fmtDepth(h.fmx, true)}`).join("<br>") : "") +
    `<br><span class="muted small">Rough screen against USGS rainfall thresholds — follow NWS warnings.</span>`;
}

// DOM markers
const markers = { chp: [], lsr: [], lm: [] };
function clearMarkers(k) { markers[k].forEach(m => m.remove()); markers[k] = []; }
function addMarker(k, lnglat, el, onClick) {
  el.addEventListener("click", e => { e.stopPropagation(); onClick(); });
  const m = new maplibregl.Marker({ element: el }).setLngLat(lnglat).addTo(map);
  if (!layerOn(k === "lm" ? "landmarks" : k)) el.style.display = "none";
  markers[k].push(m);
  return m;
}
function chpTime(s) {
  const m = /(\w{3}) (\d+) (\d{4}) +(\d+):(\d+)(AM|PM)/.exec(s || "");
  if (!m) return Date.now();
  const mon = "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(m[1]) / 3, h = +m[4] % 12 + (m[6] === "PM" ? 12 : 0);
  return new Date(+m[3], mon, +m[2], h, +m[5]).getTime();
}
const chpReal = f => !/media log|flood log/i.test(f.properties.location + " " + f.properties.desc);
function updateChp() {
  clearMarkers("chp");
  const d = S.data.chp; if (!d) return;
  d.features.filter(f => f.properties.weather && chpReal(f)).forEach(f => {
    const p = f.properties, el = document.createElement("div");
    el.className = "mk chp" + (p.flood ? " flood" : "");
    el.textContent = p.flood ? "🌊" : /CLOSURE/i.test(p.type) ? "⛔" : "🚗";
    el.title = p.type;
    addMarker("chp", f.geometry.coordinates, el, () => popupChp(f));
  });
}
const LSR_ICON = t => /flood/i.test(t) ? "🌊" : /rain/i.test(t) ? "🌧" : /debris|mud/i.test(t) ? "🪨" : /wind|gust/i.test(t) ? "💨" : /snow/i.test(t) ? "❄️" : "📍";
function updateLsr() {
  clearMarkers("lsr");
  const d = S.data.lsr; if (!d) return;
  d.features.forEach(f => {
    const p = f.properties, el = document.createElement("div");
    el.className = "mk lsr"; el.textContent = LSR_ICON(p.typetext); el.title = p.typetext;
    addMarker("lsr", f.geometry.coordinates, el, () => popupLsr(f));
  });
}
function lmEmoji(mmh, t) {
  const h = new Date(t || Date.now()).getHours(), night = h < 6 || h >= 18;
  if (!(mmh > 0.1)) return night ? "🌙" : "☀️";
  if (mmh < 2.5) return "🌦";
  if (mmh < 10) return "🌧";
  return "⛈";
}
function updateLandmarks() {
  const rf = S.rateField;
  if (!markers.lm.length) {
    LANDMARKS.forEach(([name, lat, lon]) => {
      const el = document.createElement("div");
      el.className = "lm"; el.innerHTML = `<span class="e"></span><span>${esc(name)}</span>`;
      addMarker("lm", [lon, lat], el, () => popupPoint(new maplibregl.LngLat(lon, lat), name));
    });
  }
  const t = S.mode === "moment" || S.play.on ? TL.now + S.tmin * MIN : Date.now();
  markers.lm.forEach((m, i) => {
    const [, lat, lon] = LANDMARKS[i], v = rf ? valueAt(rf, lat, lon) : NaN;
    m.getElement().querySelector(".e").textContent = lmEmoji(v, t);
    m.getElement().title = v > 0.1 ? `${fmtDepth(v, true)}` : "dry";
  });
}
function pushAllSources() { updateGauges(); updateNwps(); updateUsgs(); updateFlow(); updateAsos(); updatePower(); updateFire(); updateAlerts(); updateBurn(); }

// ---------------------------------------------------------------------------
// Popups
// ---------------------------------------------------------------------------
let popup = null;
function openPopup(lnglat, html, after) {
  if (popup) popup.remove();
  $("#hover").hidden = true;
  popup = new maplibregl.Popup({ maxWidth: "340px", offset: 12, focusAfterOpen: false }).setLngLat(lnglat).setHTML(`<div class="pop">${html}</div>`).addTo(map);
  if (after) after(popup.getElement());
}
function spark(el, pts, fmt, opts = {}) {
  if (!pts.length) { el.innerHTML = `<div class="muted small">No recent data.</div>`; return; }
  const W = 300, Hh = 78, P = { l: 2, r: 2, t: 12, b: 14 };
  const t0 = opts.t0 ?? pts[0][0], t1 = opts.t1 ?? (pts[pts.length - 1][0] || t0 + 1);
  let vmax = Math.max(...pts.map(p => p[1]), opts.minMax || 0), vmin = opts.zero ? 0 : Math.min(...pts.map(p => p[1]));
  if (vmax === vmin) vmax = vmin + 1;
  const X = t => P.l + (t - t0) / (t1 - t0 || 1) * (W - P.l - P.r);
  const Y = v => Hh - P.b - (v - vmin) / (vmax - vmin) * (Hh - P.t - P.b);
  let d = "";
  pts.forEach((p, i) => {
    if (i === 0) d += `M${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`;
    else if (opts.step) d += `H${X(p[0]).toFixed(1)}V${Y(p[1]).toFixed(1)}`;
    else d += `L${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`;
  });
  const area = d + `V${Hh - P.b}H${X(pts[0][0])}Z`;
  const fmtT = opts.fmtT || (t => new Date(t).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }));
  const nowX = opts.nowT != null ? X(opts.nowT) : null;
  el.innerHTML = `<svg class="spark" viewBox="0 0 ${W} ${Hh}" preserveAspectRatio="none">
    ${nowX != null ? `<rect x="${nowX}" y="${P.t - 4}" width="${W - P.r - nowX}" height="${Hh - P.b - P.t + 4}" fill="#9887ef" fill-opacity=".10"/>` : ""}
    <line x1="0" x2="${W}" y1="${Hh - P.b}" y2="${Hh - P.b}" stroke="currentColor" stroke-opacity=".15"/>
    <path d="${area}" fill="var(--accent)" fill-opacity=".14"/>
    <path d="${d}" fill="none" stroke="var(--accent-2)" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
    ${nowX != null ? `<line x1="${nowX}" x2="${nowX}" y1="${P.t - 4}" y2="${Hh - P.b}" stroke="currentColor" stroke-opacity=".6" stroke-dasharray="2 2"/><text x="${nowX + 3}" y="${P.t + 4}" style="fill:#9887ef">forecast →</text>` : ""}
    <text x="0" y="9">${esc(fmt(vmax))}</text>
    <text x="0" y="${Hh - 2}">${esc(fmtT(t0))}</text><text x="${W}" y="${Hh - 2}" text-anchor="end">${esc(fmtT(t1))}</text>
    <g class="hov" style="display:none"><line y1="${P.t}" y2="${Hh - P.b}" stroke="currentColor" stroke-opacity=".4"/><circle r="3.5" fill="var(--accent-2)" stroke="var(--surface-solid)" stroke-width="2"/><text y="${P.t - 2}" class="ht"></text></g>
    <rect x="0" y="0" width="${W}" height="${Hh}" fill="transparent"/></svg>`;
  const svg = el.querySelector("svg"), g = svg.querySelector(".hov");
  svg.addEventListener("pointermove", e => {
    const r = svg.getBoundingClientRect(), t = t0 + (e.clientX - r.left) / r.width * (t1 - t0);
    let best = pts[0]; for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
    const x = X(best[0]);
    g.style.display = ""; g.querySelector("line").setAttribute("x1", x); g.querySelector("line").setAttribute("x2", x);
    g.querySelector("circle").setAttribute("cx", x); g.querySelector("circle").setAttribute("cy", Y(best[1]));
    const tx = g.querySelector(".ht"); tx.textContent = `${fmt(best[1])} · ${fmtT(best[0])}`;
    tx.setAttribute("x", x < W / 2 ? x + 4 : x - 4); tx.setAttribute("text-anchor", x < W / 2 ? "start" : "end");
  });
  svg.addEventListener("pointerleave", () => g.style.display = "none");
}
function gaugeGrid(inObj) {
  const keys = ["15m", "30m", "1h", "3h", "6h", "12h", "24h", "48h", "72h", "96h", "7d", "season", "seasonAvg"];
  return `<div class="grid">${keys.filter(k => k in inObj).map(k => `<div><div class="k">${LAC_LABEL[k]}</div><div class="v">${inObj[k] == null ? "–" : fmtIn(inObj[k])}</div></div>`).join("")}</div>`;
}
function popupGauge(id) {
  const g = S.data.gauges.gauges.find(x => x.id === id); if (!g) return;
  const pct = g.in.season != null && g.in.seasonAvg ? Math.round(g.in.season / g.in.seasonAvg * 100) : null;
  if (g.src !== "lac") { // regional gauge (Ventura County aggregate): totals only
    openPopup([g.lon, g.lat], `<h4>${esc(g.name)}</h4>
      <div class="sub">${esc(g.net || "Rain gauge")}${g.site ? " · " + esc(g.site) : ""}${g.last ? " · reported " + clock(g.last + "-08:00") : ""}</div>
      ${gaugeGrid(g.in)}${g.burnArea ? `<div class="small"><span class="badge serious">Burn area</span> gauge used for debris-flow thresholds</div>` : ""}
      <div class="small muted">Via Ventura County Watershed Protection's regional rain map (provisional data).</div>`);
    return;
  }
  openPopup([g.lon, g.lat], `<h4>${esc(g.name)}</h4>
    <div class="sub">LA County rain gauge #${esc(g.id)}${pct != null ? ` · ${pct}% of a normal season so far` : ""}</div>
    ${gaugeGrid(g.in)}
    <div class="seg"><button data-d="24" class="active">Last day</button><button data-d="7">Last week</button></div>
    <div class="chart"><div class="muted small">Loading tip history…</div></div>`, el => {
    const load = async d => {
      el.querySelectorAll(".seg button").forEach(b => b.classList.toggle("active", b.dataset.d === d));
      try {
        const r = await (await fetch(`${API}/api/gauge?id=${encodeURIComponent(id)}&d=${d}`)).json();
        spark(el.querySelector(".chart"), r.rows.map(x => [Date.parse(x.t), x.acc * MM]), v => fmtDepth(v) + " total", { step: true, zero: true });
      } catch (e) { el.querySelector(".chart").innerHTML = `<div class="muted small">History unavailable.</div>`; }
    };
    el.querySelectorAll(".seg button").forEach(b => b.onclick = () => load(b.dataset.d));
    load("24");
  });
}
function popupUsgs(id) {
  const s = S.data.usgs.sites.find(x => x.id === id); if (!s) return;
  openPopup([s.lon, s.lat], `<h4>${esc(s.name)}</h4>
    <div class="sub">USGS ${esc(s.id)}${s.rising ? ` · <span class="badge warning">Rising</span>` : ""}</div>
    <div class="grid" style="grid-template-columns:1fr 1fr">
      <div><div class="k">Flow</div><div class="v">${s.flow != null ? Math.round(s.flow).toLocaleString() + " cfs" : "–"}</div></div>
      <div><div class="k">Stage</div><div class="v">${s.stage != null ? s.stage.toFixed(2) + " ft" : "–"}</div></div></div>
    <div class="chart"></div>
    <div class="small"><a href="https://waterdata.usgs.gov/monitoring-location/${esc(s.id)}/" target="_blank">USGS page ↗</a></div>`, el => {
    const series = s.flowSeries && s.flowSeries.length ? s.flowSeries : s.stageSeries || [];
    const unit = s.flowSeries && s.flowSeries.length ? " cfs" : " ft";
    spark(el.querySelector(".chart"), series.map(([t, v]) => [Date.parse(t), v]), v => (unit === " cfs" ? Math.round(v).toLocaleString() : v.toFixed(2)) + unit, { zero: unit === " cfs" });
  });
}
function popupNwps(id) {
  const g = S.data.nwps.gauges.find(x => x.id === id); if (!g) return;
  const cat = FLOOD_CAT[g.category];
  openPopup([g.lon, g.lat], `<h4>${esc(g.name)}</h4>
    <div class="sub">NWS river gauge ${esc(g.id)} · ${cat ? `<span class="badge ${cat.status}">${cat.label}</span>` : `<span class="badge neutral">${esc((g.category || "unknown").replace(/_/g, " "))}</span>`}</div>
    <div class="grid" style="grid-template-columns:1fr 1fr">
      <div><div class="k">Stage</div><div class="v">${g.stage != null ? g.stage + " " + esc(g.stageUnit) : "–"}</div></div>
      <div><div class="k">Flow</div><div class="v">${g.flow != null ? g.flow + " " + esc(g.flowUnit) : "–"}</div></div></div>
    <div class="sub">${g.valid ? "Observed " + clock(g.valid) : ""}</div>
    <div class="small"><a href="https://water.noaa.gov/gauges/${esc(g.id.toLowerCase())}" target="_blank">Hydrograph & forecast ↗</a></div>`);
}
function popupFlow(id) {
  const s = S.data.flow.sites.find(x => x.id === id); if (!s) return;
  openPopup([s.lon, s.lat], `<h4>${esc(s.name)}</h4><div class="sub">LA County stream gauge #${esc(s.id)}</div>
    <div class="grid" style="grid-template-columns:1fr"><div><div class="k">Flow now</div><div class="v">${Math.round(s.cfs).toLocaleString()} cfs</div></div></div>`);
}
function popupAsos(id) {
  const s = S.data.asos.stations.find(x => x.station === id); if (!s) return;
  openPopup([s.lon, s.lat], `<h4>${esc(s.name)} (${esc(s.station)})</h4><div class="sub">Airport weather station · ${s.utc_valid ? clock(s.utc_valid) : ""}</div>
    <div class="grid">
      <div><div class="k">Last hour</div><div class="v">${s.phour != null ? fmtIn(s.phour) : "–"}</div></div>
      <div><div class="k">Today</div><div class="v">${s.pday != null ? fmtIn(s.pday) : "–"}</div></div>
      <div><div class="k">Month</div><div class="v">${s.s_pmonth != null ? fmtIn(s.s_pmonth) : "–"}</div></div>
      <div><div class="k">Temp</div><div class="v">${s.tmpf != null ? Math.round(s.tmpf) + "°" : "–"}</div></div>
      <div><div class="k">Wind</div><div class="v">${s.sknt != null ? Math.round(s.sknt * 1.151) + " mph" : "–"}</div></div>
      <div><div class="k">Gust</div><div class="v">${s.gust ? Math.round(s.gust * 1.151) + " mph" : "–"}</div></div>
      <div><div class="k">Vis</div><div class="v">${s.vsby != null ? s.vsby + " mi" : "–"}</div></div>
      <div><div class="k">Wx</div><div class="v">${esc(s.wxcodes ? s.wxcodes.join(" ") : "–")}</div></div></div>`);
}
function popupAlert(idx, lnglat) {
  const f = S.data.alertsFC.features[idx]; if (!f) return;
  const p = f.properties, st = alertStatus(p.event);
  openPopup(lnglat, `<h4>${esc(p.event)}</h4>
    <div class="sub"><span class="badge ${st || "neutral"}">${esc(p.severity || "")}</span> until ${p.ends ? dayClock(p.ends) : "?"}</div>
    <div class="small muted">${esc((p.areaDesc || "").slice(0, 220))}</div>
    <div class="desc">${esc(p.description || "")}${p.instruction ? "\n\n" + esc(p.instruction) : ""}</div>`);
}
function popupBurn(props, lnglat) {
  openPopup(lnglat, `<h4>${esc(props.name)} burn scar</h4>
    <div class="sub">${props.acres ? Number(props.acres).toLocaleString() + " acres" : ""}${props.date ? " · burned " + esc(props.date) : ""}</div>
    <div>Rain intensity now: <b>${fmtDepth(props.intensity || 0, true)}</b> (15-min)</div>
    <div>Forecast peak, next 3 h: <b>${fmtDepth(props.fintensity || 0, true)}</b></div>
    <div class="small muted" style="margin-top:6px">Burned slopes can produce debris flows at ~0.3–0.5 in/h. Highlighted orange/red when radar intensity crosses those levels.</div>`);
}
function popupChp(f) {
  const p = f.properties;
  openPopup(f.geometry.coordinates, `<h4>${esc(p.type.replace(/^\w+-/, ""))}</h4>
    <div class="sub">CHP · ${esc(p.time)} · ${esc(p.area)}</div>
    <div><b>${esc(p.location)}</b>${p.desc ? "<br>" + esc(p.desc) : ""}</div>
    ${p.details.length ? `<div class="desc">${p.details.map(esc).join("\n")}</div>` : ""}`);
}
function popupLsr(f) {
  const p = f.properties;
  openPopup(f.geometry.coordinates, `<h4>${LSR_ICON(p.typetext)} ${esc(p.typetext)}${p.magf != null ? " · " + p.magf + " " + esc(p.unit || "") : ""}</h4>
    <div class="sub">${esc(p.city)}, ${esc(p.county)} · ${esc(p.source)} · ${p.valid ? dayClock(p.valid) : ""}</div>
    ${p.remark ? `<div class="desc">${esc(p.remark)}</div>` : ""}`);
}
function popupPoint(ll, title, alertIdx = []) {
  const lat = ll.lat, lon = ll.lng, c = cellOf(lat, lon), have = c >= 0 && TL.segs.length;
  const now = TL.now;
  const past = [["15m", 15], ["1h", 60], ["3h", 180], ["6h", 360], ["1d", 1440], ["3d", 4320], ["7d", 10080]];
  const fut = [["1h", 60], ["3h", 180], ["6h", 360], ["12h", 720], ["18h", 1080]];
  const cellsP = have ? past.map(([l, m]) => `<div><div class="k">${l}</div><div class="v">${m <= -availPastMin() + 1 ? fmtDepth(pointAccum(c, now - m * MIN, now)) : "–"}</div></div>`).join("") : "";
  const fmax = availFutMin();
  const futUse = fut.filter(([, m]) => m <= fmax + 1);
  if (have && fmax > 60 && (!futUse.length || futUse[futUse.length - 1][1] < fmax - 30)) futUse.push([Math.floor(fmax / 60) + "h", Math.floor(fmax / 60) * 60]);
  const cellsF = have ? futUse.map(([l, m]) => `<div><div class="k">+${l}</div><div class="v">${fmtDepth(pointAccum(c, now, now + m * MIN))}</div></div>`).join("") : "";
  const rateNow = have ? TL.past[0].v[c] : NaN;
  const ari = S.products.ari ? valueAt(S.products.ari.v, lat, lon) : NaN, ffg = S.products.ffg ? valueAt(S.products.ffg.v, lat, lon) : NaN;
  let near = null, nd = 1e9;
  (S.data.gauges ? S.data.gauges.gauges : []).forEach(g => { const d = Math.hypot((g.lat - lat) * 111, (g.lon - lon) * 92); if (d < nd) { nd = d; near = g; } });
  const alertsHere = [...new Set(alertIdx)].map(i => S.data.alertsFC.features[i]).filter(Boolean)
    .sort((a, b) => (b.properties.flood ? 1 : 0) - (a.properties.flood ? 1 : 0));
  openPopup(ll, `<h4>${esc(title || `${lat.toFixed(3)}°, ${lon.toFixed(3)}°`)}</h4>
    ${alertsHere.map(f => `<div class="small" style="margin:2px 0 4px"><a href="#" class="al" data-i="${f.properties.idx}"><span class="badge ${alertStatus(f.properties.event) || "neutral"}">${esc(f.properties.event)}</span></a> until ${f.properties.ends ? dayClock(f.properties.ends) : "?"}</div>`).join("")}
    <div class="sub">${have ? `Raining ${fmtDepth(rateNow > 0 ? rateNow : 0, true)} now · this ~1 km cell` : "Outside the detailed rain grid"}</div>
    ${have ? `<div class="small muted">Past</div><div class="grid compact">${cellsP}</div><div class="small muted">Forecast</div><div class="grid compact fcg">${cellsF}</div>
      <div class="small muted" style="margin-top:6px">Rain rate, last 6 h → next 18 h</div><div class="chart"></div>` : ""}
    ${ari >= 1 ? `<div>Rarity: <b>${FLASH.ari.fmt(ari)}</b> rain event${ffg > 0.25 ? ` · ${FLASH.ffg.fmt(ffg)}` : ""}</div>` : ""}
    ${near && nd < 15 ? `<div class="small" style="margin-top:4px">Nearest gauge: <a href="#" class="ng">${esc(near.name)}</a> (${nd.toFixed(1)} km) · 24h ${fmtIn(near.in["24h"])}</div>` : ""}
    <div class="small muted" style="margin-top:8px">Chance of rain, next 12 hours (NWS)</div><div class="fc"><span class="muted small">loading…</span></div>`, async el => {
    const ng = el.querySelector(".ng"); if (ng) ng.onclick = e => { e.preventDefault(); popupGauge(near.id); };
    el.querySelectorAll(".al").forEach(a => a.onclick = e => { e.preventDefault(); popupAlert(+a.dataset.i, ll); });
    if (have) {
      const A = now - 6 * H, B = Math.min(TL.end, now + 18 * H);
      spark(el.querySelector(".chart"), pointSeries(c, A, B), v => fmtDepth(v, true), { zero: true, nowT: now, t0: A, t1: B, minMax: 1, fmtT: t => dayClock(t) });
    }
    try {
      const pt = await (await fetch(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`)).json();
      const fc = await (await fetch(pt.properties.forecastHourly)).json();
      el.querySelector(".fc").innerHTML = fc.properties.periods.slice(0, 12).map(p => {
        const pop = p.probabilityOfPrecipitation ? p.probabilityOfPrecipitation.value || 0 : 0;
        const h = new Date(p.startTime).toLocaleTimeString([], { hour: "numeric" }).replace(" ", "").toLowerCase();
        return `<div title="${esc(p.shortForecast)} · ${pop}%"><div class="b"><span style="height:${Math.max(2, pop) * 0.26}px"></span></div>${pop}%<br>${h}</div>`;
      }).join("");
    } catch (e) { el.querySelector(".fc").innerHTML = `<span class="muted small">Forecast unavailable.</span>`; }
  });
}

const CLICKABLE = ["fire-c", "hot-c", "gauges-c", "nwps-c", "usgs-c", "flow-c", "asos-c", "power-c", "fire-f", "burn-f", "alerts-f"];
map.on("click", e => {
  stopTv();
  const layers = CLICKABLE.filter(id => map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== "none");
  const feats = map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers });
  for (const id of CLICKABLE) {
    const f = feats.find(x => x.layer.id === id); if (!f) continue;
    const p = f.properties;
    if (id === "gauges-c") return popupGauge(p.id);
    if (id === "nwps-c") return popupNwps(p.id);
    if (id === "usgs-c") return popupUsgs(p.id);
    if (id === "flow-c") return popupFlow(p.id);
    if (id === "asos-c") return popupAsos(p.id);
    if (id === "power-c") return popupPower(p.id);
    if (id === "fire-c") return popupFire(p.id);
    if (id === "hot-c") return popupHot(p.k);
    if (id === "fire-f") return popupFirePerim(p, e.lngLat);
    if (id === "burn-f") { const all = S.data.burnFC.features.find(x => x.properties.name === p.name); return popupBurn(all ? all.properties : p, e.lngLat); }
  }
  popupPoint(e.lngLat, null, feats.filter(x => x.layer.id === "alerts-f").map(x => x.properties.idx));
});
map.on("mousemove", e => {
  const layers = CLICKABLE.slice(0, 9).filter(id => map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== "none");
  map.getCanvas().style.cursor = map.queryRenderedFeatures(e.point, { layers }).length ? "pointer" : "crosshair";
  hoverReadout(e);
});
map.on("mouseout", () => $("#hover").hidden = true);
function hoverReadout(e) {
  const h = $("#hover");
  if (!S.grid || (popup && popup.isOpen())) { h.hidden = true; return; }
  let txt = "";
  if (S.flash) {
    const p = S.products[S.flash], x = p ? valueAt(p.v, e.lngLat.lat, e.lngLat.lng) : NaN;
    if (!isNaN(x)) txt = `<b>${FLASH[S.flash].fmt(x)}</b>`;
  } else if (!S.season) {
    const view = currentView(), x = view ? valueAt(view.v, e.lngLat.lat, e.lngLat.lng) : NaN;
    if (!isNaN(x)) txt = `<b>${fmtDepth(x > 0 ? x : 0, view.rate)}</b> <span class="muted">${view.label === "piled up" ? "piled up" : view.rate ? (Math.abs(S.tmin) < 1 ? "now" : fmtShort(S.tmin)) : (S.tmin > 0 ? "next " : "past ") + fmtDur(S.tmin)}</span>`;
  }
  if (!txt) { h.hidden = true; return; }
  h.innerHTML = txt; h.hidden = false;
  h.style.left = e.point.x + 16 + "px"; h.style.top = e.point.y + 14 + "px";
}

// ---------------------------------------------------------------------------
// Falling raindrops (screen-space particles sampling the displayed rain rate)
// ---------------------------------------------------------------------------
const drops = $("#drops"), dctx = drops.getContext("2d");
const CELL = 22;
let dropGrid = null, gridW = 0, gridH = 0, particles = [], dpr = 1, wind = { x: -0.18 };
function resizeDrops() {
  dpr = Math.min(2, window.devicePixelRatio || 1);
  drops.width = innerWidth * dpr; drops.height = innerHeight * dpr;
  drops.style.width = innerWidth + "px"; drops.style.height = innerHeight + "px";
  particles = Array.from({ length: Math.min(2600, Math.round(innerWidth * innerHeight / 520)) }, () => newDrop(true));
  sampleDropGrid();
}
function newDrop(anyY) {
  return { x: Math.random() * innerWidth, y: anyY ? Math.random() * innerHeight : -20 - Math.random() * 60, thr: 0.15 + Math.pow(Math.random(), 1.7) * 22, sp: 9 + Math.random() * 7, len: 7 + Math.random() * 9 };
}
let sampleQueued = false;
function sampleDropGrid() {
  if (sampleQueued) return; sampleQueued = true;
  requestAnimationFrame(() => {
    sampleQueued = false;
    const rf = S.rateField;
    gridW = Math.ceil(innerWidth / CELL); gridH = Math.ceil(innerHeight / CELL);
    dropGrid = new Float32Array(gridW * gridH);
    if (!rf || !S.grid) return;
    for (let y = 0; y < gridH; y++) for (let x = 0; x < gridW; x++) {
      const ll = map.unproject([x * CELL + CELL / 2, y * CELL + CELL / 2]), v = valueAt(rf, ll.lat, ll.lng);
      dropGrid[y * gridW + x] = v > 0 ? v : 0;
    }
  });
}
let lastFrame = 0;
function animateDrops(ts) {
  requestAnimationFrame(animateDrops);
  if (document.hidden || !layerOn("drops") || !dropGrid || ts - lastFrame < 30) return;
  lastFrame = ts;
  const ctx = dctx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, innerWidth, innerHeight);
  const zb = Math.max(0.5, Math.min(1.4, (map.getZoom() - 7) / 4));
  ctx.lineCap = "round";
  ctx.strokeStyle = S.tmin > 0 && (S.mode === "moment" || S.play.on) ? "rgba(190,175,255,0.6)" : S.theme === "dark" ? "rgba(214,232,255,0.55)" : "rgba(23,87,172,0.45)";
  ctx.lineWidth = 1.1; ctx.beginPath();
  for (const p of particles) {
    p.y += p.sp * zb; p.x += p.sp * wind.x * zb;
    if (p.y > innerHeight + 20 || p.x < -20 || p.x > innerWidth + 20) { Object.assign(p, newDrop(false)); if (p.x < 0) p.x += innerWidth; continue; }
    const gx = p.x / CELL | 0, gy = p.y / CELL | 0;
    if (gx < 0 || gy < 0 || gx >= gridW || gy >= gridH) continue;
    const r = dropGrid[gy * gridW + gx]; if (r < p.thr) continue;
    const l = p.len * zb * (0.7 + Math.min(1, r / 15) * 0.6);
    ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - wind.x * l, p.y - l);
  }
  ctx.stroke();
}
map.on("move", sampleDropGrid);
window.addEventListener("resize", resizeDrops);

// ---------------------------------------------------------------------------
// Panel: tiles, feed, airports, AFD, status
// ---------------------------------------------------------------------------
function flyTo(lon, lat, z = 11.5) { map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), z), speed: 1.4 }); }
function maxCell(v) {
  if (!v || !S.grid) return null;
  let m = 0, mi = -1;
  for (let i = 0; i < v.length; i++) if (v[i] > m) { m = v[i]; mi = i; }
  if (mi < 0) return null;
  const g = S.grid, j = Math.floor(mi / g.nx), i = mi % g.nx;
  return { v: m, lat: g.north - (j + 0.5) * g.res, lon: g.west + (i + 0.5) * g.res };
}
function compassWord(deg) { return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8]; }
function updateTiles() {
  const tiles = [];
  if (TL.segs.length) {
    const rf = TL.past[0].v;
    let wet = 0, n = 0; for (const x of rf) { if (!isNaN(x)) { n++; if (x > 0.25) wet++; } }
    const mc = maxCell(rf);
    tiles.push({ k: "Raining now", v: `${Math.round(wet / Math.max(1, n) * 100)}<small>% of map</small>`, s: `${Math.round(wet).toLocaleString()} km² above 0.01″/h` });
    tiles.push({ k: "Heaviest right now", v: mc ? fmtDepth(mc.v, true).replace(/(″\/h| mm\/h)/, "<small>$1</small>") : "dry", s: mc ? "tap to fly there" : "", click: mc && (() => { flyTo(mc.lon, mc.lat, 11); popupPoint(new maplibregl.LngLat(mc.lon, mc.lat)); }) });
    if (TL.fut.length) {
      const f3 = accumGrid(TL.now + Math.min(180, availFutMin()) * MIN), fc = maxCell(f3);
      const nc = S.status.feeds && S.status.feeds.nowcast;
      const mv = nc && nc.speedKmh > 3 ? `storms moving ${compassWord(nc.toward)} at ${Math.round(nc.speedKmh / 1.609)} mph` : "tap to fly there";
      tiles.push({ k: "Next 3 h (forecast)", v: fc ? fmtDepth(fc.v).replace(/(″| mm)$/, "<small>$1</small>") : "dry", s: fc ? `max total · ${mv}` : mv,
                   click: fc && (() => { setMode("total"); setTime(180); flyTo(fc.lon, fc.lat, 10.5); }) });
    }
  }
  if (S.data.gauges) {
    const top = [...S.data.gauges.gauges].filter(g => g.in["24h"] != null).sort((a, b) => b.in["24h"] - a.in["24h"])[0];
    if (top) tiles.push({ k: "Wettest gauge · 1d", v: fmtIn(top.in["24h"]).replace(/″/, "<small>″</small>"), s: top.name, click: () => { flyTo(top.lon, top.lat, 12); popupGauge(top.id); } });
  }
  if (S.data.alerts) {
    const fl = S.data.alerts.features.filter(f => FLOOD_RE.test(f.properties.event));
    const worst = fl.map(f => alertStatus(f.properties.event)).sort((a, b) => ["critical", "serious", "warning"].indexOf(a) - ["critical", "serious", "warning"].indexOf(b))[0];
    tiles.push({ k: "Flood alerts", v: String(fl.length), s: [...new Set(fl.map(f => f.properties.event))].join(", ") || "none active", st: worst });
  }
  if (S.data.nwps) {
    const fl = S.data.nwps.gauges.filter(g => FLOOD_CAT[g.category]);
    const worst = fl.sort((a, b) => FLOOD_CAT[b.category].rank - FLOOD_CAT[a.category].rank)[0];
    tiles.push({ k: "Rivers & channels", v: `${fl.length}<small>/${S.data.nwps.gauges.length}</small>`, s: worst ? `${worst.name}: ${FLOOD_CAT[worst.category].label}` : "none at flood stage",
                 st: worst ? FLOOD_CAT[worst.category].status : null, click: worst && (() => { flyTo(worst.lon, worst.lat, 12); popupNwps(worst.id); }) });
  }
  if (S.data.chp) {
    const real = S.data.chp.features.filter(chpReal), fl = real.filter(f => f.properties.flood), wx = real.filter(f => f.properties.weather);
    tiles.push({ k: "Roads (CHP)", v: `${fl.length}<small> flooding</small>`, s: `${wx.length} weather-related incidents`, st: fl.length ? "serious" : null,
                 click: fl[0] && (() => { flyTo(...fl[0].geometry.coordinates, 13); popupChp(fl[0]); }) });
  }
  if (S.data.power) {
    const os = S.data.power.outages, n = os.reduce((a, o) => a + o.customers, 0), big = os[0];
    tiles.push({ k: "Power outages", v: n.toLocaleString(), s: os.length ? `customers out · ${os.length} outages · not LADWP` : "none reported (LADWP not included)",
                 st: n >= 10000 ? "serious" : n >= 2000 ? "warning" : null, click: big && (() => { flyTo(big.lon, big.lat, 12); popupPower(big.id); }) });
  }
  if (S.data.fire) {
    const f = S.data.fire, act = f.incidents.filter(i => !i.rx && !fireOut(i)), big = act[0], hot = f.spots.filter(h => !h.static);
    const named = act.filter(i => !isDispatchId(i.name) || (i.acres || 0) >= 10);
    tiles.push({ k: "Fires", v: String(act.length), s: big && (big.acres || 0) >= 10 ? `${big.name}: ${Math.round(big.acres).toLocaleString()} ac${big.contained != null ? ", " + Math.round(big.contained) + "% contained" : ""}`
                   : act.length ? `small fires · ${hot.length} satellite hot spot${hot.length === 1 ? "" : "s"}` : `none active · ${hot.length} hot spot${hot.length === 1 ? "" : "s"}`,
                 st: act.some(i => (i.acres || 0) >= 1000) ? "critical" : named.some(i => (i.acres || 0) >= 100) ? "serious" : named.length || hot.length ? "warning" : null,
                 click: big && (() => { flyTo(big.lon, big.lat, 11); popupFire(big.id); }) });
  }
  const el = $("#tiles");
  el.innerHTML = tiles.map((t, i) => `<div class="tile ${t.click ? "click" : ""} ${t.st ? "status-" + t.st : ""}" data-i="${i}"><div class="k">${esc(t.k)}</div><div class="v">${t.v}</div><div class="s" title="${esc(t.s)}">${esc(t.s)}</div></div>`).join("");
  el.querySelectorAll(".tile.click").forEach(d => d.onclick = () => tiles[d.dataset.i].click());
}
function centroid(g) {
  let sx = 0, sy = 0, n = 0;
  const walk = c => typeof c[0] === "number" ? (sx += c[0], sy += c[1], n++) : c.forEach(walk);
  walk(g.coordinates); return [sx / n, sy / n];
}
function updateFeed() {
  const ev = [];
  (S.data.alerts?.features || []).forEach((f, i) => {
    const p = f.properties, st = alertStatus(p.event);
    if (!FLOOD_RE.test(p.event) && !layerOn("otheralerts") && !(FIRE_RE.test(p.event) && layerOn("redflag"))) return;
    ev.push({ t: Date.parse(p.sent), ic: st ? "⚠️" : "🌬", title: st ? `<span class="badge ${st}">${esc(p.event)}</span>` : esc(p.event), sub: (p.areaDesc || "").split(";").slice(0, 3).join(", "),
              go: () => { const c = centroid(f.geometry); flyTo(c[0], c[1], 9); popupAlert(i, c); } });
  });
  (S.data.debrisHits || []).filter(h => h.st).forEach(h => ev.push({ t: Date.now(), ic: "🪨", title: `<span class="badge ${h.st}">Burn scar</span> ${esc(h.name)}: ${fmtDepth(h.mx, true)}`,
    sub: "15-min rain intensity over recent burn", go: () => { const c = centroid(h.f.geometry); flyTo(c[0], c[1], 12); } }));
  const soon = (S.data.debrisHits || []).filter(h => !h.st);
  if (soon.length) ev.push({ t: Date.now(), ic: "🪨", title: `<span class="badge warning">Forecast</span> Heavy rain possible on ${soon.length} burn scar${soon.length > 1 ? "s" : ""}`,
    sub: soon.map(h => h.name).join(", ") + " · next 3 h", go: () => { setMode("total"); setTime(180); const c = centroid(soon[0].f.geometry); flyTo(c[0], c[1], 10); } });
  (S.data.lsr?.features || []).forEach(f => { const p = f.properties; ev.push({ t: Date.parse(p.valid), ic: LSR_ICON(p.typetext), title: `${esc(p.typetext)}${p.magf != null ? " " + p.magf + " " + esc(p.unit || "") : ""}`, sub: `${p.city} · ${p.source}`, go: () => { flyTo(...f.geometry.coordinates, 12); popupLsr(f); } }); });
  (S.data.power?.outages || []).filter(o => o.customers >= 500 && !o.planned).forEach(o => ev.push({ t: Date.parse(o.start), ic: "⚡",
    title: `Power outage · ${o.customers.toLocaleString()} customers`, sub: `${o.county} County · ${o.cause || "cause unknown"}`, go: () => { flyTo(o.lon, o.lat, 12); popupPower(o.id); } }));
  (S.data.fire?.incidents || []).filter(i => !i.rx && Date.now() - Date.parse(i.start) < 3 * 86400e3).forEach(i => ev.push({ t: Date.parse(i.start), ic: "🔥",
    title: isDispatchId(i.name) ? `Small fire reported` : `${esc(i.name)} Fire${i.acres >= 1 ? ` · ${Math.round(i.acres).toLocaleString()} acres` : ""}`,
    sub: [i.county && i.county + " County", i.contained != null && Math.round(i.contained) + "% contained", i.src].filter(Boolean).join(" · "), go: () => { flyTo(i.lon, i.lat, 12); popupFire(i.id); } }));
  (S.data.fire?.spots || []).map((h, k) => [h, k]).filter(([h]) => !h.static && Date.now() - Date.parse(h.t) < 12 * 3600e3).slice(0, 6).forEach(([h, k]) => ev.push({ t: Date.parse(h.t), ic: "🛰",
    title: `Satellite hot spot`, sub: `${h.frp.toFixed(1)} MW · ${SAT_NAME[h.sat] || h.sat} VIIRS`, go: () => { flyTo(h.lon, h.lat, 12); popupHot(k); } }));
  (S.data.chp?.features || []).filter(f => f.properties.weather && chpReal(f)).forEach(f => { const p = f.properties; ev.push({ t: chpTime(p.time), ic: p.flood ? "🌊" : "🚗", title: esc(p.type.replace(/^\w+-/, "")), sub: `${p.location}${p.area ? " · " + p.area : ""}`, go: () => { flyTo(...f.geometry.coordinates, 13); popupChp(f); } }); });
  if (S.data.gauges) {
    const t = S.data.gauges.updated * 1000;
    S.data.gauges.gauges.filter(g => (g.in["15m"] || 0) >= 0.05).sort((a, b) => b.in["15m"] - a.in["15m"]).slice(0, 8)
      .forEach(g => ev.push({ t, ic: "💧", title: `Downpour at ${esc(g.name)}`, sub: `${fmtIn(g.in["15m"])} in 15 min · ${fmtIn(g.in["1h"])} past hour`, go: () => { flyTo(g.lon, g.lat, 12.5); popupGauge(g.id); } }));
  }
  (S.data.nwps?.gauges || []).filter(g => FLOOD_CAT[g.category]).forEach(g => ev.push({ t: Date.parse(g.valid) || Date.now(), ic: "🌊", title: `<span class="badge ${FLOOD_CAT[g.category].status}">${FLOOD_CAT[g.category].label}</span> ${esc(g.name)}`, sub: `stage ${g.stage} ${g.stageUnit}`, go: () => { flyTo(g.lon, g.lat, 12); popupNwps(g.id); } }));
  (S.data.usgs?.sites || []).filter(s => s.rising).forEach(s => ev.push({ t: Date.parse(s.valid) || Date.now(), ic: "📈", title: `Rising: ${esc(s.name)}`, sub: s.flow != null ? `${Math.round(s.flow).toLocaleString()} cfs` : "", go: () => { flyTo(s.lon, s.lat, 12); popupUsgs(s.id); } }));
  ev.sort((a, b) => b.t - a.t);
  S.feed = ev.slice(0, 80);
  $("#feed").innerHTML = S.feed.length ? S.feed.map((e, i) => `<li data-i="${i}"><span class="ic">${e.ic}</span><span class="t">${e.title}<small>${esc(e.sub)}</small></span><span class="ago">${ago(e.t)}</span></li>`).join("")
    : `<li class="empty">Quiet right now — no flood alerts, storm reports or weather incidents.</li>`;
  $$("#feed li[data-i]").forEach(li => li.onclick = () => { stopTv(); S.feed[li.dataset.i].go(); });
}
function updateAsosTable() {
  const d = S.data.asos; if (!d) return;
  const rows = [...d.stations].sort((a, b) => (b.pday || 0) - (a.pday || 0));
  $("#asos").innerHTML = `<tr><th>Station</th><th class="n">Last hr</th><th class="n">Today</th><th class="n">Gust</th></tr>` +
    rows.map(s => `<tr class="click" data-id="${esc(s.station)}"><td>${esc(s.station)} <span class="muted">${esc((s.name || "").slice(0, 16))}</span></td><td class="n">${s.phour != null ? fmtIn(s.phour) : "–"}</td><td class="n">${s.pday != null ? fmtIn(s.pday) : "–"}</td><td class="n">${s.gust ? Math.round(s.gust * 1.151) : "–"}</td></tr>`).join("");
  $$("#asos tr.click").forEach(tr => tr.onclick = () => { const s = d.stations.find(x => x.station === tr.dataset.id); flyTo(s.lon, s.lat, 11); popupAsos(s.station); });
  const w = d.stations.filter(s => s.sknt != null && s.drct != null);
  if (w.length) { let u = 0; w.forEach(s => u += -s.sknt * Math.sin(s.drct * Math.PI / 180)); wind.x = Math.max(-0.6, Math.min(0.6, u / w.length / 25)); }
}
function updateAfd() {
  const d = S.data.afd; if (!d) return;
  $("#afd-meta").textContent = `${d.office} · issued ${dayClock(d.issued)}`;
  $("#afd").textContent = d.text.replace(/^[\s\S]*?(\.SYNOPSIS|\.KEY MESSAGES|\.SHORT TERM)/, "$1").replace(/\n{3,}/g, "\n\n");
}
const FEED_NAMES = { "mrms:rate": "Rain rate (MRMS)", "history": "3-hour radar history", "hourly": "7-day hourly archive", "nowcast": "Radar nowcast (0–2 h)", "hrrr": "HRRR forecast (to 18 h)",
  "mrms:q1h": "1-hour total", "mrms:ari": "Return period (FLASH)", "mrms:ffg": "Flood guidance ratio (FLASH)", "mrms:crest": "Modeled flash flow (FLASH)",
  "lacounty:gauges": "LA County rain gauges", "vc:gauges": "Regional gauges (Ventura Co. aggregate)", "lacounty:flow": "LA County stream flow", "nwps": "NWS river gauges", "usgs": "USGS stream gauges", "nws:alerts": "NWS alerts",
  "nws:afd": "Forecast discussion", "iem:lsr": "Storm reports", "chp": "CHP incidents", "caloes:power": "Power outages", "fire": "Fires (NIFC, CAL FIRE, NASA FIRMS)", "asos": "Airport stations", "burn": "Burn scars" };
function updateStatus() {
  const f = S.status.feeds || {};
  const info = (k, s) => s.count ?? s.frames ?? (k === "nowcast" && s.speedKmh != null ? `${Math.round(s.speedKmh / 1.609)} mph ${compassWord(s.toward)}` : k === "hrrr" && s.cycle ? `${new Date(s.cycle).getUTCHours()}Z run` : s.valid ? clock(s.valid) : "");
  $("#status").innerHTML = `<tr><th>Feed</th><th class="n">Info</th><th class="n">Checked</th></tr>` +
    Object.keys(FEED_NAMES).filter(k => f[k]).map(k => `<tr><td><span class="${f[k].ok ? "ok" : "bad"}">${f[k].ok ? "●" : "✕"}</span> ${FEED_NAMES[k]}${f[k].error ? `<br><span class="small muted">${esc(f[k].error)}</span>` : ""}</td><td class="n">${esc(info(k, f[k]))}</td><td class="n">${ago(f[k].updated * 1000)}</td></tr>`).join("");
  const rate = TL.now || (S.products.rate ? Date.parse(S.products.rate.valid) : null), age = rate ? (Date.now() - rate) / 60000 : 999;
  $("#live-dot").className = "dot " + (age < 12 ? "live" : "stale");
  $("#live-text").textContent = rate ? `Live · radar ${clock(rate)} (${Math.round(age)} min ago)` : "loading radar…";
}

// ---------------------------------------------------------------------------
// TV mode
// ---------------------------------------------------------------------------
function tvTargets() {
  const t = [];
  const mc = TL.segs.length && maxCell(TL.past[0].v);
  if (mc && mc.v > 0.5) t.push(() => { setTime(0); map.flyTo({ center: [mc.lon, mc.lat], zoom: 11, speed: 0.6 }); setTimeout(() => popupPoint(new maplibregl.LngLat(mc.lon, mc.lat), "Heaviest rain right now"), 2500); });
  (S.data.gauges?.gauges || []).filter(g => g.in["1h"] > 0).sort((a, b) => b.in["1h"] - a.in["1h"]).slice(0, 2)
    .forEach(g => t.push(() => { setMode("total"); setTime(-60); map.flyTo({ center: [g.lon, g.lat], zoom: 12, speed: 0.6 }); setTimeout(() => popupGauge(g.id), 2500); }));
  if (TL.fut.length) t.push(() => { if (popup) popup.remove(); setMode("total"); setTime(Math.min(360, availFutMin())); map.flyTo({ center: [-118.3, 34.06], zoom: 9, speed: 0.5 }); });
  (S.data.debrisHits || []).forEach(h => t.push(() => { const c = centroid(h.f.geometry); map.flyTo({ center: c, zoom: 11.5, speed: 0.6 }); }));
  (S.data.nwps?.gauges || []).filter(g => FLOOD_CAT[g.category]).forEach(g => t.push(() => { map.flyTo({ center: [g.lon, g.lat], zoom: 12, speed: 0.6 }); setTimeout(() => popupNwps(g.id), 2500); }));
  (S.data.chp?.features || []).filter(f => f.properties.flood && chpReal(f)).forEach(f => t.push(() => { map.flyTo({ center: f.geometry.coordinates, zoom: 13, speed: 0.6 }); setTimeout(() => popupChp(f), 2500); }));
  t.push(() => { if (popup) popup.remove(); setMode("total"); setTime(-1440); map.flyTo({ center: [-118.3, 34.06], zoom: 9.2, speed: 0.5 }); });
  return t;
}
function startTv() {
  S.tv.on = true; document.body.classList.add("tv"); $("#btn-tv").classList.add("on"); S.tv.i = 0;
  const step = () => { const t = tvTargets(); t[S.tv.i % t.length](); S.tv.i++; };
  step(); S.tv.timer = setInterval(step, 11000);
}
function stopTv() { if (!S.tv.on) return; S.tv.on = false; clearInterval(S.tv.timer); document.body.classList.remove("tv"); $("#btn-tv").classList.remove("on"); }

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
async function getJSON(url) { const r = await fetch(url, { cache: "no-cache" }); if (!r.ok) throw new Error(url + " " + r.status); return r.json(); }
function timelineChanged() {
  buildTimeline();
  if (!S.play.on) S.tmin = clampMin(S.want);
  render(); updateBurn(); updateTiles(); updateFeed(); updateStatus();
}
// Frame cache: id -> Float32Array on the 1 km grid. The manifest lists what exists; we fetch a whole
// pack the first time and then only the frames we are missing (each frame URL is immutable/cacheable).
const FR = new Map();
async function fetchFrame(id, f) {
  const r = await fetch(API + "/api/f/" + id);
  if (!r.ok) return;
  FR.set(id, decodeU8(new Uint8Array(await r.arrayBuffer()), f || 1));
}
async function syncKind(kind, k) {
  if (!k) return;
  const need = k.frames.filter(f => !FR.has(f.id));
  if (!need.length) return;
  if (need.length <= 6 && (kind === "radar" || kind === "hourly")) {
    await Promise.all(need.map(f => fetchFrame(f.id, f.f)));
    return;
  }
  const r = await fetch(`${API}/api/pack/${kind}?v=${k.v}`);
  if (!r.ok) return;
  const meta = new Map(k.frames.map(f => [f.id, f]));
  for (const [id, bytes] of parsePack(await r.arrayBuffer())) {
    const m = meta.get(id);
    if (m && !FR.has(id)) FR.set(id, decodeU8(bytes, m.f || 1));
  }
}
async function syncProducts(P) {
  for (const [k, p] of Object.entries(P || {})) {
    if (S.products[k] && S.products[k].id === p.id) continue;
    if (!FR.has(p.id)) await fetchFrame(p.id, 1);
    if (FR.has(p.id)) S.products[k] = { id: p.id, valid: p.valid, v: FR.get(p.id) };
  }
}
async function loadManifest() {
  try {
    const m = await getJSON(API + "/api/manifest");
    if (!m.grid || !m.grid.nx) return;
    const first = !S.grid, reshaped = S.grid && (S.grid.nx !== m.grid.nx || S.grid.ny !== m.grid.ny || S.grid.west !== m.grid.west);
    S.grid = m.grid;
    if (reshaped) { // server switched to a new grid: drop old frames and rebuild the rain layer
      FR.clear(); S.manifestVer = ""; S.products = {}; smoothBuf = null;
      if (map.getLayer("rain")) map.removeLayer("rain");
      if (map.getSource("rain")) map.removeSource("rain");
      if (S.data.burn) { delete S.data.burn._cells; S.data.burn.features.forEach(f => delete f._cells); }
    }
    if (first || reshaped) { setupCanvas(); ensureRainLayer(); }
    const ck = JSON.stringify(m.codec);
    if (ck !== codecKey) { buildLUT8(m.codec); codecKey = ck; FR.clear(); }
    const K = m.kinds || {};
    const ver = ["radar", "hourly", "nowcast", "hrrr"].map(k => K[k] ? K[k].v : "").join("|") + JSON.stringify(m.products);
    if (ver === S.manifestVer) return;
    await syncKind("radar", K.radar);  // "now" first
    await Promise.all([syncKind("nowcast", K.nowcast), syncKind("hrrr", K.hrrr), syncKind("hourly", K.hourly), syncProducts(m.products)]);
    const have = f => FR.has(f.id);
    S.frames = (K.radar ? K.radar.frames : []).filter(have).map(f => ({ t: Date.parse(f.t), v: FR.get(f.id) }));
    S.hourly = (K.hourly ? K.hourly.frames : []).filter(have).map(f => ({ t: Date.parse(f.t), src: f.src, v: FR.get(f.id) }));
    const nc = (K.nowcast ? K.nowcast.frames : []).filter(have).map(f => ({ t: Date.parse(f.t), dur: f.dur, src: f.src, v: FR.get(f.id) }));
    const hx = (K.hrrr ? K.hrrr.frames : []).filter(have).map(f => ({ t: Date.parse(f.t), dur: f.dur, src: f.src, v: FR.get(f.id) }));
    S.fcst = nc.concat(hx);
    S.fcstKey = (K.nowcast ? K.nowcast.v : "") + (K.hrrr ? K.hrrr.v : "");
    S.hourlyKey = K.hourly ? K.hourly.v : "";
    S.fcstMeta = { motion: K.nowcast && K.nowcast.motion, anchor: K.nowcast && K.nowcast.anchor, cycle: K.hrrr && K.hrrr.cycle };
    const live = new Set();
    Object.values(K).forEach(k => k.frames.forEach(f => live.add(f.id)));
    Object.values(m.products || {}).forEach(p => live.add(p.id));
    for (const id of [...FR.keys()]) if (!live.has(id)) FR.delete(id);
    // only mark the manifest as handled once everything it lists is here
    if ([K.radar, K.hourly, K.nowcast, K.hrrr].every(k => !k || k.frames.every(have))) S.manifestVer = ver;
    timelineChanged();
  } catch (e) { console.warn(e); }
}
const LOADERS = {
  gauges: () => { updateGauges(); updateTiles(); updateFeed(); },
  nwps: () => { updateNwps(); updateTiles(); updateFeed(); },
  usgs: () => { updateUsgs(); updateFeed(); },
  flow: updateFlow,
  alerts: () => { updateAlerts(); updateTiles(); updateFeed(); },
  lsr: () => { updateLsr(); updateFeed(); },
  chp: () => { updateChp(); updateTiles(); updateFeed(); },
  asos: () => { updateAsos(); updateAsosTable(); },
  power: () => { updatePower(); updateTiles(); updateFeed(); },
  fire: () => { updateFire(); updateTiles(); updateFeed(); },
  burn: () => { updateBurn(); },
  afd: updateAfd,
};
async function loadFeed(name) { try { S.data[name] = await getJSON(API + "/api/" + name); LOADERS[name](); } catch (e) { } }
async function loadStatus() { try { S.status = await getJSON(API + "/api/status"); updateStatus(); } catch (e) { } }

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------
function setFlash(k, quiet) {
  S.flash = k;
  $$("#flash-seg button").forEach(b => b.classList.toggle("active", b.dataset.flash === k));
  if (k) { if (S.play.on) stopPlay(); if (S.season) setSeason(false, true); }
  if (!quiet) render();
}
function setPalette(k) {
  S.palette = k; localStorage.setItem("palette", k);
  $$("#palette-seg button").forEach(b => b.classList.toggle("active", b.dataset.palette === k));
  updateGauges(); render();
}
function initControls() {
  $$(".tabs button").forEach(b => b.onclick = () => {
    $$(".tabs button").forEach(x => x.classList.toggle("active", x === b));
    $$(".tab").forEach(t => t.classList.toggle("active", t.id === "tab-" + b.dataset.tab));
  });
  $$("[data-layer]").forEach(cb => {
    if (cb.dataset.layer in S.layers) cb.checked = S.layers[cb.dataset.layer];
    cb.onchange = () => {
      S.layers[cb.dataset.layer] = cb.checked; localStorage.setItem("layers", JSON.stringify(S.layers));
      applyVisibility();
      if (cb.dataset.layer === "rain") { viewCache.key = null; render(); }
      if (cb.dataset.layer === "otheralerts" || cb.dataset.layer === "redflag") updateFeed();
    };
  });
  $$("#flash-seg button").forEach(b => b.onclick = () => setFlash(b.dataset.flash));
  $$("#palette-seg button").forEach(b => { b.onclick = () => setPalette(b.dataset.palette); b.classList.toggle("active", b.dataset.palette === S.palette); });
  $$("#mode-seg button").forEach(b => b.onclick = () => setMode(b.dataset.mode));
  $$("#mode-seg button").forEach(b => b.classList.toggle("active", b.dataset.mode === S.mode));
  $("#btn-season").onclick = () => setSeason(!S.season);
  $("#btn-play").onclick = () => { if (!S.play.on) startPlay(); else if (S.play.timer) pausePlay(); else startPlay(); };
  $("#pile").onchange = e => { S.play.pile = e.target.checked; if (e.target.checked) S.play.start = S.tmin; render(); };
  $("#btn-units").textContent = S.units;
  $("#btn-units").onclick = () => {
    S.units = S.units === "in" ? "mm" : "in"; localStorage.setItem("units", S.units); $("#btn-units").textContent = S.units;
    render(); updateTiles(); updateFeed(); updateAsos(); updateAsosTable(); updateBurn(); if (popup) popup.remove();
  };
  $("#btn-theme").onclick = () => {
    S.theme = S.theme === "dark" ? "light" : "dark"; localStorage.setItem("theme", S.theme);
    document.documentElement.dataset.theme = S.theme; styleReady = false; map.setStyle(STYLES[S.theme]);
  };
  $("#btn-panel").onclick = () => document.body.classList.toggle("panel-hidden");
  $("#btn-tv").onclick = () => S.tv.on ? stopTv() : startTv();
  map.on("dragstart", stopTv);
  document.addEventListener("keydown", e => {
    if (e.target.matches("input, textarea")) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); if (S.play.on) stopPlay(); stepTime(e.key === "ArrowRight" ? 1 : -1, e.shiftKey); }
    else if (e.key === " ") { e.preventDefault(); $("#btn-play").click(); }
    else if (e.key === "t" || e.key === "T") $("#btn-tv").click();
    else if (e.key === "u" || e.key === "U") $("#btn-units").click();
    else if (e.key === "p" || e.key === "P") $("#btn-panel").click();
    else if (e.key === "m" || e.key === "M") setMode(S.mode === "total" ? "moment" : "total");
    else if (e.key === "n" || e.key === "N") setTime(0);
    else if (e.key === "c" || e.key === "C") setPalette(S.palette === "classic" ? "blue" : "classic");
    else if (e.key === "Escape") { if (S.play.on) stopPlay(); stopTv(); if (popup) popup.remove(); }
  });
  if (innerWidth < 760) document.body.classList.add("panel-hidden");
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
buildTrack();
initControls();
if (S.flash) setFlash(S.flash, true);
if (S.season) setSeason(true, true);
resizeDrops();
requestAnimationFrame(animateDrops);
loadManifest();
Object.keys(LOADERS).forEach(loadFeed);
loadStatus();
render();
setInterval(() => { if (!document.hidden) loadManifest(); }, 30000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { loadManifest(); loadStatus(); } });
setInterval(() => !document.hidden && ["gauges", "chp", "alerts"].forEach(loadFeed), 120000);
setInterval(() => !document.hidden && ["nwps", "usgs", "flow", "lsr", "asos", "power", "fire"].forEach(loadFeed), 300000);
setInterval(() => ["afd", "burn"].forEach(loadFeed), 1800000);
setInterval(() => { if (!document.hidden) loadStatus(); $$("#feed li[data-i]").forEach(li => { const e = S.feed[li.dataset.i]; if (e) li.querySelector(".ago").textContent = ago(e.t); }); }, 30000);
})();
