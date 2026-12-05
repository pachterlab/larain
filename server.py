#!/usr/bin/env python3
"""LA Rain — live rain + flood data aggregator for the Los Angeles area.

Pulls many public feeds, caches them, and serves them as small JSON blobs
plus the static frontend in ./static.

    .venv/bin/python server.py            # http://localhost:8787
"""
import base64
import csv
import shutil
import datetime as dt
import email.utils
import gzip
import hashlib
import html
import math
import struct
import warnings
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import pygrib

PORT = int(os.environ.get("PORT", 8787))
ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "docs")
UA = "LARain/1.0 (+https://pachterlab.github.io/larain)"

# Region of interest: Ventura -> LA -> Orange County -> western Inland Empire
LAT_N, LAT_S = 34.95, 33.25   # Antelope Valley/Grapevine -> Catalina, San Clemente, Temecula
LON_W, LON_E = -119.95, -116.8   # Goleta/Santa Barbara -> Ventura -> LA -> OC -> Inland Empire, Big Bear, Banning
# Grid version: part of every frame id and cache path, so cached frames never mix grid shapes
GV = "g" + hashlib.sha1(f"{LAT_N},{LAT_S},{LON_W},{LON_E}".encode()).hexdigest()[:4]
RES = 0.01
HISTORY_HOURS = 3
HOURLY_DAYS = 7          # hourly gauge-corrected totals kept for the continuous time slider
# Larger box used only for nowcasting, so storms upstream (Pacific) can be advected in
PAD_N, PAD_S, PAD_W, PAD_E = 36.5, 32.3, -122.0, -115.0
CACHE = os.path.join(ROOT, "cache")

log_lock = threading.Lock()


def log(*a):
    with log_lock:
        print(time.strftime("%H:%M:%S"), *a, flush=True)


def fetch(url, timeout=40, binary=False, headers=None):
    h = {"User-Agent": UA, "Accept-Encoding": "gzip"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = r.read()
        if r.headers.get("Content-Encoding") == "gzip":
            data = gzip.decompress(data)
    return data if binary else data.decode("utf-8", errors="replace")


def fetch_json(url, **kw):
    return json.loads(fetch(url, **kw))


def in_bbox(lat, lon, pad=0.0):
    return (LAT_S - pad) <= lat <= (LAT_N + pad) and (LON_W - pad) <= lon <= (LON_E + pad)


# ---------------------------------------------------------------------------
# Cache store
# ---------------------------------------------------------------------------
class Store:
    def __init__(self):
        self.lock = threading.Lock()
        self.data = {}  # key -> (bytes_gz, updated_ts)

    def put(self, key, obj):
        raw = json.dumps(obj, separators=(",", ":")).encode()
        gz = gzip.compress(raw, 6)
        etag = '"' + hashlib.sha1(raw).hexdigest()[:16] + '"'
        with self.lock:
            old = self.data.get(key)
            if old and old[2] == etag:
                return
            self.data[key] = (gz, time.time(), etag)

    def get(self, key):
        with self.lock:
            return self.data.get(key)


store = Store()
status = {}  # feed -> {ok, updated, error}


def set_status(name, ok, err=None, extra=None):
    s = {"ok": ok, "updated": time.time()}
    if err:
        s["error"] = str(err)[:200]
    if extra:
        s.update(extra)
    status[name] = s


# ---------------------------------------------------------------------------
# MRMS gridded radar/gauge precipitation
# ---------------------------------------------------------------------------
NCEP = "https://mrms.ncep.noaa.gov/2D"
AWS = "https://noaa-mrms-pds.s3.amazonaws.com/CONUS"

# key: (ncep path, unit, scale for uint16 encoding, label)
MRMS_PRODUCTS = {
    "rate":  ("PrecipRate", "mm/h", 100, "Rain rate now"),
    "q15m":  ("RadarOnly_QPE_15M", "mm", 100, "Past 15 min"),
    "q1h":   ("RadarOnly_QPE_01H", "mm", 100, "Past hour"),
    "q3h":   ("RadarOnly_QPE_03H", "mm", 100, "Past 3 hours"),
    "q6h":   ("RadarOnly_QPE_06H", "mm", 100, "Past 6 hours"),
    "q12h":  ("RadarOnly_QPE_12H", "mm", 100, "Past 12 hours"),
    "q24h":  ("RadarOnly_QPE_24H", "mm", 100, "Past 24 hours"),
    "q48h":  ("RadarOnly_QPE_48H", "mm", 50, "Past 48 hours"),
    "q72h":  ("RadarOnly_QPE_72H", "mm", 50, "Past 72 hours"),
    "ari":   ("FLASH/QPE_ARIMAX", "years", 50, "Rain return period"),
    "ffg":   ("FLASH/QPE_FFGMAX", "ratio", 1000, "Rain / flash-flood guidance"),
    "crest": ("FLASH/CREST_MAXUNITSTREAMFLOW", "m³/s/km²", 100, "Modeled flash-flood flow"),
}
FAST = {"rate"}  # refresh every cycle
USED = {"rate", "ari", "ffg", "crest"}  # accumulations now come from the frame timeline

grid_meta = {}  # computed once from first decode
last_modified = {}
_pool = None


def _decode_worker(raw_gz, want_pad=False):
    """Runs in a subprocess: decode gzipped GRIB2, crop to region. Returns (crop, valid, meta, pad)."""
    raw = gzip.decompress(raw_gz)
    with tempfile.NamedTemporaryFile(suffix=".grib2", delete=False) as f:
        f.write(raw)
        path = f.name
    try:
        grbs = pygrib.open(path)
        g = grbs[1]
        lat0 = g["latitudeOfFirstGridPointInDegrees"]
        lon0 = g["longitudeOfFirstGridPointInDegrees"]
        if lon0 > 180:
            lon0 -= 360
        dlat = g["jDirectionIncrementInDegrees"]
        dlon = g["iDirectionIncrementInDegrees"]
        j0 = int(round((lat0 - LAT_N) / dlat))
        j1 = int(round((lat0 - LAT_S) / dlat)) + 1
        i0 = int(round((LON_W - lon0) / dlon))
        i1 = int(round((LON_E - lon0) / dlon)) + 1
        vals = g.values
        if np.ma.isMaskedArray(vals):
            vals = vals.filled(-999)
        crop = np.array(vals[j0:j1, i0:i1], dtype=np.float32)
        meta = {
            "north": lat0 - j0 * dlat + dlat / 2,
            "south": lat0 - (j1 - 1) * dlat - dlat / 2,
            "west": lon0 + i0 * dlon - dlon / 2,
            "east": lon0 + (i1 - 1) * dlon + dlon / 2,
            "nx": crop.shape[1], "ny": crop.shape[0], "res": dlat,
        }
        pad = None
        if want_pad:
            pj0 = int(round((lat0 - PAD_N) / dlat))
            pj1 = int(round((lat0 - PAD_S) / dlat)) + 1
            pi0 = int(round((PAD_W - lon0) / dlon))
            pi1 = int(round((PAD_E - lon0) / dlon)) + 1
            pad = (np.array(vals[pj0:pj1, pi0:pi1], dtype=np.float32), (j0 - pj0, i0 - pi0))
        valid = g.validDate.replace(tzinfo=dt.timezone.utc)
        grbs.close()
        return crop, valid, meta, pad
    finally:
        os.unlink(path)


def decode_grib(raw_gz, want_pad=False):
    crop, valid, meta, pad = _pool.submit(_decode_worker, raw_gz, want_pad).result(timeout=120)
    if not grid_meta:
        grid_meta.update(meta)
    if pad is not None:
        add_pad_frame(valid, pad)
        archive.radar_wide(valid, pad)
    return crop, valid


def fetch_grib_latest(url, tries=3, want_pad=False):
    for i in range(tries):
        try:
            return decode_grib(fetch(url, binary=True, timeout=90), want_pad)
        except (EOFError, OSError, RuntimeError) as e:  # truncated while NOAA was writing it
            if i == tries - 1:
                raise
            time.sleep(8)


def quantize(arr):
    """Drop precision nobody can see (keeps relative error <~5%) so grids gzip much better."""
    return np.where(arr < 1, np.round(arr, 2), np.where(arr < 10, np.round(arr, 1), np.round(arr)))


def encode_grid(arr, scale):
    a = np.where(arr < 0, 65535, np.clip(np.round(arr * scale), 0, 65534)).astype("<u2")
    return base64.b64encode(a.tobytes()).decode()


# ---------------------------------------------------------------------------
# Binary frames: 1 byte/cell, log-encoded (0 = dry, 255 = no data,
# c in 1..254 -> 0.05 * exp((c-1) * ln(10000)/253), i.e. 0.05..500 at ~3.7% steps).
# Every frame has an immutable id; clients fetch packs once, then only new frames.
# ---------------------------------------------------------------------------
CODEC_V0 = 0.05
CODEC_K = math.log(10000) / 253


def encode_u8(arr, factor=1):
    a = np.asarray(arr, np.float32)
    a = np.where(a < 0, np.nan, a)
    if factor > 1:  # block mean down to the source's native resolution
        ny, nx = a.shape
        nyc, nxc = -(-ny // factor), -(-nx // factor)
        pad = np.full((nyc * factor, nxc * factor), np.nan, np.float32)
        pad[:ny, :nx] = a
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            a = np.nanmean(pad.reshape(nyc, factor, nxc, factor), axis=(1, 3))
    c = np.zeros(a.shape, np.uint8)
    ok = np.isfinite(a) & (a >= CODEC_V0)
    c[ok] = np.clip(np.round(np.log(a[ok] / CODEC_V0) / CODEC_K) + 1, 1, 254)
    c[~np.isfinite(a)] = 255
    return c


class FrameStore:
    def __init__(self):
        self.lock = threading.Lock()
        self.frames = {}   # id -> (raw bytes, gz bytes)
        self.packs = {}    # (kind, version) -> gz bytes
        self.kinds = {}    # kind -> {"v": version, "frames": [meta...], **extra}

    def put(self, fid, arr, factor=1):
        raw = encode_u8(arr, factor).tobytes()
        with self.lock:
            self.frames[fid] = (raw, gzip.compress(raw, 6))

    def gz(self, fid):
        with self.lock:
            f = self.frames.get(fid)
        return f[1] if f else None

    def set_kind(self, kind, frames, **extra):
        ids = [f["id"] for f in frames]
        v = hashlib.sha1("|".join(ids).encode()).hexdigest()[:12]
        with self.lock:
            old = self.kinds.get(kind)
            self.kinds[kind] = {"v": v, "frames": frames, **extra}
            # drop frames no longer referenced by any kind
            live = {f["id"] for k in self.kinds.values() for f in k["frames"]}
            if old:
                for f in old["frames"]:
                    if f["id"] not in live:
                        self.frames.pop(f["id"], None)
            for key in [k for k in self.packs if k[0] == kind and k[1] != v]:
                del self.packs[key]
        publish_manifest()

    def pack(self, kind):
        """All current frames of a kind in one gzip body: u32 n, then per frame u16 idlen, id, u32 len, bytes."""
        with self.lock:
            k = self.kinds.get(kind)
            if not k:
                return None, None
            key = (kind, k["v"])
            if key in self.packs:
                return k["v"], self.packs[key]
            parts = [struct.pack("<I", len(k["frames"]))]
            for f in k["frames"]:
                raw = self.frames[f["id"]][0]
                idb = f["id"].encode()
                parts += [struct.pack("<H", len(idb)), idb, struct.pack("<I", len(raw)), raw]
            gz = gzip.compress(b"".join(parts), 6)
            self.packs[key] = gz
            return k["v"], gz


frames = FrameStore()
products_meta = {}  # key -> {"id", "valid", "label", "unit"}


def publish_manifest():
    with frames.lock:
        kinds = json.loads(json.dumps(frames.kinds))
    store.put("manifest", {"grid": grid_meta, "codec": {"v0": CODEC_V0, "k": CODEC_K},
                           "kinds": kinds, "products": dict(products_meta)})


latest_grids = {}  # key -> dict


def refresh_mrms(keys):
    for key in keys:
        path, unit, scale, label = MRMS_PRODUCTS[key]
        name = path.replace("/", "_")  # FLASH/QPE_ARIMAX -> MRMS_FLASH_QPE_ARIMAX
        url = f"{NCEP}/{path}/MRMS_{name}.latest.grib2.gz"
        try:
            # cheap freshness check
            req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=20) as r:
                lm = r.headers.get("Last-Modified")
            if lm and last_modified.get(key) == lm and key in latest_grids:
                continue
            arr, valid = fetch_grib_latest(url, want_pad=(key == "rate"))
            last_modified[key] = lm
            latest_grids[key] = {"valid": valid.isoformat()}
            if key == "rate":
                add_history_frame(valid, arr)
                threading.Thread(target=compute_nowcast, daemon=True).start()
            elif key in ("ari", "ffg", "crest"):
                fid = f"p{GV}{key}-{valid:%Y%m%d%H%M%S}"
                frames.put(fid, arr)
                archive.product(key, valid, arr)
                old = products_meta.get(key)
                products_meta[key] = {"id": fid, "valid": valid.isoformat(), "label": label, "unit": unit}
                if old and old["id"] != fid:
                    with frames.lock:
                        frames.frames.pop(old["id"], None)
                publish_manifest()
            set_status(f"mrms:{key}", True, extra={"valid": latest_grids[key]["valid"]})
        except Exception as e:
            set_status(f"mrms:{key}", False, e)
            log("mrms", key, "error", e)


# --- rolling rain-rate history (for replay + arbitrary windows) -----------
history = {}  # datetime -> frame id
history_lock = threading.Lock()


def add_history_frame(valid, arr, publish=True):
    fid = f"r{GV}-{valid:%Y%m%d%H%M%S}"
    frames.put(fid, arr)
    archive.radar(valid, arr)
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=HISTORY_HOURS, minutes=5)
    with history_lock:
        history[valid] = fid
        for k in [k for k in history if k < cutoff]:
            del history[k]
    if publish:
        publish_history()


def publish_history():
    with history_lock:
        fl = [{"id": history[k], "t": k.isoformat()} for k in sorted(history)]
    frames.set_kind("radar", fl)


def backfill_history():
    """Pull the last few hours of 2-minute rain-rate frames from the NOAA AWS archive."""
    now = dt.datetime.now(dt.timezone.utc)
    start = now - dt.timedelta(hours=HISTORY_HOURS)
    keys = []
    for day in sorted({start.strftime("%Y%m%d"), now.strftime("%Y%m%d")}):
        prefix = f"CONUS/PrecipRate_00.00/{day}/"
        token = None
        while True:
            q = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
            if token:
                q["continuation-token"] = token
            else:
                q["start-after"] = prefix + f"MRMS_PrecipRate_00.00_{start.strftime('%Y%m%d-%H%M%S')}"
            xml = fetch("https://noaa-mrms-pds.s3.amazonaws.com/?" + urllib.parse.urlencode(q))
            keys += re.findall(r"<Key>([^<]+)</Key>", xml)
            m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", xml)
            if not m:
                break
            token = m.group(1)
    keys = [k for k in keys if k.endswith(".grib2.gz")]
    log(f"backfill: {len(keys)} rain-rate frames")

    def get(k):
        try:
            return fetch(f"https://noaa-mrms-pds.s3.amazonaws.com/{k}", binary=True, timeout=90)
        except Exception as e:
            log("backfill fetch fail", k, e)
            return None

    recent = set(keys[-16:])  # last ~30 min also kept in the big box for nowcasting
    with ThreadPoolExecutor(4) as ex:
        for k, raw in zip(keys, ex.map(get, keys)):
            if raw is None:
                continue
            try:
                arr, valid = decode_grib(raw, want_pad=(k in recent))
                add_history_frame(valid, arr, publish=False)
            except Exception as e:
                log("backfill decode fail", k, e)
    publish_history()
    set_status("history", True, extra={"frames": len(history)})
    log(f"backfill done: {len(history)} frames")
    compute_nowcast()



# ---------------------------------------------------------------------------
# Hourly gauge-corrected totals for the past week (continuous time slider)
# ---------------------------------------------------------------------------
HOURLY_PRODUCTS = [("p2", "MultiSensor_QPE_01H_Pass2_00.00"), ("ro", "RadarOnly_QPE_01H_00.00")]
hourly = {}  # hour-end datetime -> {"src": "p2"|"ro", "enc": b64}
hourly_lock = threading.Lock()


def _hourly_path(end, src):
    return os.path.join(CACHE, "hourly-" + GV, f"{end.strftime('%Y%m%d-%H')}.{src}.npy")


def load_hourly_cache():
    d = os.path.join(CACHE, "hourly-" + GV)
    os.makedirs(d, exist_ok=True)
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=HOURLY_DAYS, hours=1)
    for fn in os.listdir(d):
        m = re.match(r"(\d{8}-\d{2})\.(p2|ro)\.npy$", fn)
        if not m:
            continue
        end = dt.datetime.strptime(m.group(1), "%Y%m%d-%H").replace(tzinfo=dt.timezone.utc)
        if end < cutoff:
            os.unlink(os.path.join(d, fn))
            continue
        cur = hourly.get(end)
        if cur and cur["src"] == "p2":
            continue
        a = np.load(os.path.join(d, fn))
        fid = f"h{GV}-{end:%Y%m%d%H}{m.group(2)}"
        frames.put(fid, np.where(a == 65535, -1, a / 100.0))
        hourly[end] = {"src": m.group(2), "id": fid}
    log(f"hourly cache: {len(hourly)} hours")


def refresh_hourly():
    for _ in range(90):
        if grid_meta:
            break
        time.sleep(2)
    if not grid_meta:
        return
    now = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0)
    wanted = [now - dt.timedelta(hours=h) for h in range(0, HOURLY_DAYS * 24)]
    # newest first so short windows fill in quickly; retry Pass2 for recent radar-only hours
    todo = [e for e in wanted if e not in hourly or (hourly[e]["src"] == "ro" and now - e < dt.timedelta(hours=8))]

    def get(end):
        for src, prod in HOURLY_PRODUCTS:
            if src == "ro" and end in hourly:
                return None  # already have a radar-only copy; just waiting for Pass2
            url = f"{AWS}/{prod}/{end.strftime('%Y%m%d')}/MRMS_{prod}_{end.strftime('%Y%m%d-%H%M%S')}.grib2.gz"
            try:
                raw = fetch(url, binary=True, timeout=90)
            except Exception:
                continue
            try:
                arr, _ = decode_grib(raw)
            except Exception as e:
                log("hourly decode", end, e)
                continue
            a = np.where(arr < 0, 65535, np.clip(np.round(arr * 100), 0, 65534)).astype("<u2")
            np.save(_hourly_path(end, src), a)
            archive.hourly(end, src, arr)
            if src == "p2":
                try:
                    os.unlink(_hourly_path(end, "ro"))
                except FileNotFoundError:
                    pass
            fid = f"h{GV}-{end:%Y%m%d%H}{src}"
            frames.put(fid, arr)
            with hourly_lock:
                hourly[end] = {"src": src, "id": fid}
            return src
        return None

    got = 0
    with ThreadPoolExecutor(4) as ex:
        for i, r in enumerate(ex.map(get, todo)):
            if r:
                got += 1
            if got and (i % 24 == 23):
                publish_hourly()  # progressive: recent days become available first
    cutoff = now - dt.timedelta(days=HOURLY_DAYS, hours=1)
    with hourly_lock:
        for k in [k for k in hourly if k < cutoff]:
            del hourly[k]
    publish_hourly()
    if got:
        log(f"hourly: +{got}, have {len(hourly)}")


def publish_hourly():
    with hourly_lock:
        bins = [{"id": v["id"], "t": k.isoformat(), "src": v["src"]} for k, v in sorted(hourly.items())]
    frames.set_kind("hourly", bins)
    set_status("hourly", True, extra={"count": len(bins),
                                      "pass2": sum(b["src"] == "p2" for b in bins)})


# ---------------------------------------------------------------------------
# Forecast: radar nowcast (0-2 h) blended into HRRR (to +18 h)
# ---------------------------------------------------------------------------
pad_frames = {}  # datetime -> (array, offset)
pad_lock = threading.Lock()
nowcast_state = {"t": None, "frames": {}, "motion": None}
hrrr_state = {"cycle": None, "frames": []}  # frames: [(t_end, rate mm/h array)]
forecast_lock = threading.Lock()
NOWCAST_LEADS = list(range(5, 125, 5))


def add_pad_frame(valid, pad):
    with pad_lock:
        pad_frames[valid] = pad
        cutoff = max(pad_frames) - dt.timedelta(minutes=40)
        for k in [k for k in pad_frames if k < cutoff]:
            del pad_frames[k]


def _nowcast_worker(f0, f1, dt_min, off, shape, leads, prev_v):
    """Estimate storm motion by phase correlation, then advect the latest frame (Fourier shift + growing blur)."""
    import numpy as np
    a = np.log1p(np.clip(np.nan_to_num(f0), 0, None))
    b = np.log1p(np.clip(np.nan_to_num(f1), 0, None))
    ny, nx = a.shape
    v = prev_v
    wet = int((f1 > 0.3).sum())
    if wet > 400:
        win = np.outer(np.hanning(ny), np.hanning(nx)).astype(np.float32)
        A = np.fft.fft2(a * win)
        B = np.fft.fft2(b * win)
        R = np.conj(A) * B
        R /= np.abs(R) + 1e-9
        r = np.fft.ifft2(R).real
        maxs = int(1.8 * dt_min) + 2  # <= ~110 km/h
        yy = np.fft.fftfreq(ny) * ny
        xx = np.fft.fftfreq(nx) * nx
        mask = (np.abs(yy)[:, None] <= maxs) & (np.abs(xx)[None, :] <= maxs)
        r = np.where(mask, r, -np.inf)
        py, px = np.unravel_index(np.argmax(r), r.shape)

        def sub(c, cm, cp):
            d = cm - 2 * c + cp
            return 0.0 if not np.isfinite(d) or d == 0 else 0.5 * (cm - cp) / d
        dy = yy[py] + sub(r[py, px], r[(py - 1) % ny, px], r[(py + 1) % ny, px])
        dx = xx[px] + sub(r[py, px], r[py, (px - 1) % nx], r[py, (px + 1) % nx])
        nv = (float(dy / dt_min), float(dx / dt_min))
        v = nv if prev_v is None else (0.5 * nv[0] + 0.5 * prev_v[0], 0.5 * nv[1] + 0.5 * prev_v[1])
    if v is None:
        v = (0.0, 0.0)
    P = 200
    big = np.zeros((ny + 2 * P, nx + 2 * P), np.float32)
    big[P:P + ny, P:P + nx] = np.clip(np.nan_to_num(f1), 0, None)
    F = np.fft.rfft2(big)
    ky = (np.fft.fftfreq(big.shape[0]) * 2 * np.pi)[:, None]
    kx = (np.fft.rfftfreq(big.shape[1]) * 2 * np.pi)[None, :]
    k2 = ky ** 2 + kx ** 2
    out = {}
    for L in leads:
        sy, sx = v[0] * L, v[1] * L
        sig = 0.6 + L / 22.0
        H = np.exp(-1j * (ky * sy + kx * sx) - 0.5 * sig * sig * k2)
        f = np.fft.irfft2(F * H, s=big.shape)
        c = f[P + off[0]:P + off[0] + shape[0], P + off[1]:P + off[1] + shape[1]].astype(np.float32)
        c[c < 0.08] = 0
        out[L] = c
    return out, v, wet


def compute_nowcast():
    with pad_lock:
        if len(pad_frames) < 2:
            return
        t1 = max(pad_frames)
        target = t1 - dt.timedelta(minutes=20)
        t0 = min(pad_frames, key=lambda k: abs((k - target).total_seconds()))
        if t0 == t1:
            return
        f0, _ = pad_frames[t0]
        f1, off = pad_frames[t1]
    if not grid_meta or (nowcast_state["t"] and t1 - nowcast_state["t"] < dt.timedelta(minutes=9)):
        return  # a 0-2 h nowcast every ~10 min is plenty (and keeps client downloads small)
    dt_min = (t1 - t0).total_seconds() / 60
    try:
        frames, v, wet = _pool.submit(_nowcast_worker, f0, f1, dt_min, off,
                                      (grid_meta["ny"], grid_meta["nx"]), NOWCAST_LEADS,
                                      nowcast_state["motion"]).result(timeout=120)
    except Exception as e:
        set_status("nowcast", False, e)
        log("nowcast error", e)
        return
    with forecast_lock:
        nowcast_state.update({"t": t1, "frames": frames, "motion": v})
    archive.nowcast(t1, frames, v)
    kmh = (v[0] ** 2 + v[1] ** 2) ** 0.5 * 1.1 * 60
    heading = (np.degrees(np.arctan2(v[1], -v[0])) + 360) % 360  # direction storms move toward
    set_status("nowcast", True, extra={"valid": t1.isoformat(), "speedKmh": round(kmh, 1), "toward": round(float(heading))})
    publish_forecast()


# HRRR CONUS Lambert conformal grid (validated against pygrib latlons)
HRRR_URL = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com"
HRRR_GRID = {"lat1": 21.138123, "lon1": 237.280472 - 360, "dx": 3000.0, "lat0": 38.5, "lov": -97.5, "R": 6371229.0}
_hrrr_ij = None


def hrrr_indices():
    """Fractional HRRR (i, j) for each cell of our lat/lon grid."""
    global _hrrr_ij
    if _hrrr_ij is not None:
        return _hrrr_ij
    g, H = grid_meta, HRRR_GRID
    lats = g["north"] - (np.arange(g["ny"]) + 0.5) * g["res"]
    lons = g["west"] + (np.arange(g["nx"]) + 0.5) * g["res"]
    LON, LAT = np.meshgrid(lons, lats)
    p1, l0, R = np.radians(H["lat0"]), np.radians(H["lov"]), H["R"]
    n = np.sin(p1)
    F = np.cos(p1) * np.tan(np.pi / 4 + p1 / 2) ** n / n
    rho = lambda p: R * F / np.tan(np.pi / 4 + p / 2) ** n
    r0 = rho(p1)

    def xy(lat, lon):
        r = rho(np.radians(lat))
        th = n * (np.radians(lon) - l0)
        return r * np.sin(th), r0 - r * np.cos(th)
    x0, y0 = xy(H["lat1"], H["lon1"])
    x, y = xy(LAT, LON)
    _hrrr_ij = ((x - x0) / H["dx"], (y - y0) / H["dx"])
    return _hrrr_ij


def _hrrr_worker(raw, fi, fj):
    import numpy as np
    with tempfile.NamedTemporaryFile(suffix=".grib2", delete=False) as f:
        f.write(raw)
        path = f.name
    try:
        g = pygrib.open(path)[1]
        v = g.values
        if np.ma.isMaskedArray(v):
            v = v.filled(0)
        i0 = np.floor(fi).astype(int)
        j0 = np.floor(fj).astype(int)
        wx, wy = fi - i0, fj - j0
        a = v[j0, i0] * (1 - wx) + v[j0, i0 + 1] * wx
        b = v[j0 + 1, i0] * (1 - wx) + v[j0 + 1, i0 + 1] * wx
        return (a * (1 - wy) + b * wy).astype(np.float32)
    finally:
        os.unlink(path)


def refresh_hrrr():
    for _ in range(90):
        if grid_meta:
            break
        time.sleep(2)
    if not grid_meta:
        return
    now = dt.datetime.now(dt.timezone.utc)
    cycle = None
    for back in range(1, 6):
        c = (now - dt.timedelta(hours=back)).replace(minute=0, second=0, microsecond=0)
        url = f"{HRRR_URL}/hrrr.{c:%Y%m%d}/conus/hrrr.t{c:%H}z.wrfsubhf18.grib2.idx"
        try:
            fetch(url, timeout=20)
            cycle = c
            break
        except Exception:
            continue
    if cycle is None:
        set_status("hrrr", False, "no complete HRRR cycle found")
        return
    if hrrr_state["cycle"] == cycle:
        return
    jobs = []  # (url, start, end, minute_end)
    for ff in range(1, 19):
        base = f"{HRRR_URL}/hrrr.{cycle:%Y%m%d}/conus/hrrr.t{cycle:%H}z.wrfsubhf{ff:02d}.grib2"
        try:
            lines = fetch(base + ".idx", timeout=30).splitlines()
        except Exception as e:
            log("hrrr idx", ff, e)
            continue
        for i, ln in enumerate(lines):
            m = re.search(r":APCP:surface:(\d+)-(\d+) min acc fcst", ln)
            if m and int(m.group(2)) - int(m.group(1)) == 15 and i + 1 < len(lines):
                start = int(ln.split(":")[1])
                end = int(lines[i + 1].split(":")[1]) - 1
                tend = cycle + dt.timedelta(minutes=int(m.group(2)))
                if tend > now - dt.timedelta(minutes=15):
                    jobs.append((base, start, end, tend))
    fi, fj = hrrr_indices()

    def get(job):
        base, a, b, tend = job
        try:
            raw = fetch(base, binary=True, timeout=60, headers={"Range": f"bytes={a}-{b}"})
            arr = _pool.submit(_hrrr_worker, raw, fi, fj).result(timeout=120)
            return tend, arr * 4.0  # mm per 15 min -> mm/h
        except Exception as e:
            log("hrrr field", tend, e)
            return None
    with ThreadPoolExecutor(6) as ex:
        hf = sorted([r for r in ex.map(get, jobs) if r], key=lambda r: r[0])
    if not hf:
        set_status("hrrr", False, "no fields downloaded")
        return
    with forecast_lock:
        hrrr_state.update({"cycle": cycle, "frames": hf})
    archive.hrrr(cycle, hf)
    meta = []
    for tend, arr in hf:
        fid = f"x{GV}-{cycle:%Y%m%d%H}-{tend:%Y%m%d%H%M}"
        frames.put(fid, np.where(arr < 0.1, 0, arr), factor=3)  # HRRR is 3 km: send it at 3 km
        meta.append({"id": fid, "t": tend.isoformat(), "dur": 15, "src": "hrrr", "f": 3})
    frames.set_kind("hrrr", meta, cycle=cycle.isoformat())
    set_status("hrrr", True, extra={"cycle": cycle.isoformat(), "count": len(hf),
                                    "until": hf[-1][0].isoformat()})
    log(f"hrrr {cycle:%Y-%m-%d %HZ}: {len(hf)} 15-min fields")
    publish_forecast()


def publish_forecast():
    """Nowcast frames (0-2 h, 5-min steps), blended toward HRRR from 30 to 120 min, at 2 km."""
    with forecast_lock:
        nc_t, nc = nowcast_state["t"], dict(nowcast_state["frames"])
        hr = list(hrrr_state["frames"])
        motion = nowcast_state["motion"]
        cycle = hrrr_state["cycle"]
    if not nc:
        return

    def hrrr_at(t):
        for tend, arr in hr:
            if tend - dt.timedelta(minutes=15) < t <= tend:
                return arr
        return None
    tag = f"{nc_t:%Y%m%d%H%M}-{cycle:%d%H}" if cycle else f"{nc_t:%Y%m%d%H%M}-0"
    meta = []
    for L in NOWCAST_LEADS:
        tend = nc_t + dt.timedelta(minutes=L)
        h = hrrr_at(tend - dt.timedelta(minutes=2.5))
        w = 0.0 if h is None else min(1.0, max(0.0, (L - 30) / 90))
        rate = nc[L] if w == 0 else (1 - w) * nc[L] + w * h
        fid = f"n{GV}-{tag}-{L:03d}"
        frames.put(fid, np.where(rate < 0.1, 0, rate), factor=2)  # blurred field: 2 km is plenty
        meta.append({"id": fid, "t": tend.isoformat(), "dur": 5, "src": "nowcast" if w < 0.5 else "blend", "f": 2})
    frames.set_kind("nowcast", meta, anchor=nc_t.isoformat(), motion=motion)


# ---------------------------------------------------------------------------
# LA County Public Works ALERT rain gauges + stream flow
# ---------------------------------------------------------------------------
LAC = "https://pw.lacounty.gov/wrd/rainfall"
LAC_DURATIONS = {"15": "15m", "30": "30m", "1": "1h", "3": "3h", "6": "6h", "12": "12h",
                 "24": "24h", "2": "48h", "33": "72h", "4": "96h", "7": "7d",
                 "99": "seasonAvg", "100": "season"}


def unjs(t):
    return html.unescape(re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), t))


def refresh_lac_gauges():
    try:
        page = fetch(LAC + "/", timeout=60)
        gauges = {}
        for block in page.split("var markerDisplayText = [")[1:]:
            mid = re.search(r'ViewDuration\?id=" \+ "(\d+)"', block)
            mll = re.search(r"setRainFallMarker1\(map, \[([-\d.]+)\], \[([-\d.]+)\]", block)
            if not (mid and mll):
                continue
            gid = mid.group(1)
            if gid in gauges:
                continue
            short = re.match(r'"([^"]*)"', block)
            full = re.search(r'M2\.push\(hrNum \+ "<br/>" \+ \["([^"]+)"\]', block)
            vals = {}
            for num, v in re.findall(r'num == (\d+)\)\s*hrNum \+= \["([^"]*)"\]', block):
                if num in LAC_DURATIONS:
                    try:
                        vals[LAC_DURATIONS[num]] = float(v)
                    except ValueError:
                        vals[LAC_DURATIONS[num]] = None
            gauges[gid] = {
                "id": gid,
                "name": unjs(full.group(1) if full else (short.group(1) if short else gid)).replace(" Precip", ""),
                "short": unjs(short.group(1)) if short else None,
                "lat": float(mll.group(1)), "lon": float(mll.group(2)),
                "in": vals, "src": "lac", "net": "LA County Public Works",
            }
        GAUGES["lac"] = list(gauges.values())
        publish_gauges()
        if gauges:
            set_status("lacounty:gauges", True, extra={"count": len(gauges)})
        else:
            set_status("lacounty:gauges", False, "page returned no gauge data (using regional copy)")
    except Exception as e:
        set_status("lacounty:gauges", False, e)
        log("lac gauges error", e)


# ---------------------------------------------------------------------------
# Regional gauges: Ventura County Watershed Protection's public rain map aggregates
# Ventura, San Bernardino, Santa Barbara, Army Corps, RAWS, USGS... gauges.
# ---------------------------------------------------------------------------
VC_RAIN = "https://hydrology.venturacounty.gov/fws/data/json/currain.geojson"
VC_KEYS = {"m15": "15m", "m30": "30m", "h1": "1h", "h3": "3h", "h6": "6h", "h12": "12h", "h24": "24h",
           "d2": "48h", "d4": "96h", "d7": "7d", "sea": "season"}
GAUGES = {"lac": [], "vc": [], "vc_la": []}


def refresh_vc_gauges():
    try:
        d = fetch_json(f"{VC_RAIN}?cache={int(time.time())}", timeout=60)
        archive.raw("vc_gauges", d)
        out, la = [], []
        for f in d.get("features", []):
            p = f.get("properties") or {}
            lon, lat = (f.get("geometry") or {}).get("coordinates", [None, None])[:2]
            if lat is None or not in_bbox(lat, lon):
                continue
            net = p.get("station_type_name") or ""
            if "Inactive" in net:
                continue
            age = p.get("age_hours")
            if age is None or age > 6:
                continue  # stale gauge
            vals = {}
            for k, key in VC_KEYS.items():
                v = p.get(k)
                vals[key] = float(v) if isinstance(v, (int, float)) and v >= 0 else None
            g = {"id": f"vc{p.get('id')}", "name": (p.get("name") or p.get("site") or "").strip(),
                 "lat": lat, "lon": lon, "in": vals, "src": "vc", "net": net.replace(" (SHEF)", "").replace(" (GOES)", ""),
                 "site": p.get("site"), "last": p.get("last_rpt"), "burnArea": bool(p.get("fire_threshold"))}
            # LA County gauges come straight from LA County (with tip history); these are the fallback
            (la if net.startswith("Los Angeles County") else out).append(g)
        GAUGES["vc"], GAUGES["vc_la"] = out, la
        publish_gauges()
        set_status("vc:gauges", True, extra={"count": len(out)})
    except Exception as e:
        set_status("vc:gauges", False, e)
        log("vc gauges error", e)


def publish_gauges():
    # LA County's own page sometimes comes back without its gauge data: fall back to the regional copy
    allg = (GAUGES["lac"] if len(GAUGES["lac"]) > 20 else GAUGES["vc_la"]) + GAUGES["vc"]
    store.put("gauges", {"source": "LA County Public Works ALERT network; Ventura County Watershed Protection regional rain map",
                         "unit": "in", "updated": time.time(), "gauges": allg})


def refresh_lac_flow():
    try:
        page = fetch(LAC + "/Home/Flow", timeout=60)
        sites = {}
        pat = re.compile(
            r'var hrNum = \[([-\d.]+)\];\s*var siteName = "([^"]+)";.*?ViewDurationFlow\?id=" \+ "(\d+)".*?'
            r"setRainFallMarker1\(map, \[([-\d.]+)\], \[([-\d.]+)\]", re.S)
        for cfs, name, sid, lat, lon in pat.findall(page):
            sites[sid] = {"id": sid, "name": unjs(name), "cfs": float(cfs),
                          "lat": float(lat), "lon": float(lon)}
        store.put("flow", {"source": "LA County Public Works", "unit": "cfs",
                           "sites": list(sites.values())})
        set_status("lacounty:flow", True, extra={"count": len(sites)})
    except Exception as e:
        set_status("lacounty:flow", False, e)
        log("lac flow error", e)


gauge_detail_cache = {}


def lac_gauge_history(gid, duration="24"):
    key = (gid, duration)
    c = gauge_detail_cache.get(key)
    if c and time.time() - c[1] < 120:
        return c[0]
    page = fetch(f"{LAC}/Home/ViewDuration?id={urllib.parse.quote(gid)}&duration={urllib.parse.quote(duration)}")
    text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", page))
    rows = []
    for d, t, inc, acc in re.findall(
            r"(\d{1,2}/\d{1,2}/\d{4}) (\d{1,2}:\d{2}:\d{2} [AP]M) ([-\d.]+) ([-\d.]+)", text):
        ts = dt.datetime.strptime(f"{d} {t}", "%m/%d/%Y %I:%M:%S %p")
        rows.append({"t": ts.isoformat(), "inc": float(inc), "acc": float(acc)})
    rows.reverse()
    out = {"id": gid, "duration": duration, "tz": "America/Los_Angeles", "rows": rows}
    gauge_detail_cache[key] = (out, time.time())
    return out


# ---------------------------------------------------------------------------
# NWS river gauges with flood categories (NWPS)
# ---------------------------------------------------------------------------
def refresh_nwps():
    try:
        url = ("https://api.water.noaa.gov/nwps/v1/gauges?"
               f"bbox.xmin={LON_W}&bbox.ymin={LAT_S}&bbox.xmax={LON_E}&bbox.ymax={LAT_N}&srid=EPSG_4326")
        d = fetch_json(url, timeout=60)
        out = []
        for g in d.get("gauges", []):
            obs = g.get("status", {}).get("observed", {})
            fc = g.get("status", {}).get("forecast", {})
            out.append({
                "id": g["lid"], "name": g["name"], "lat": g["latitude"], "lon": g["longitude"],
                "category": obs.get("floodCategory"),
                "stage": obs.get("primary") if obs.get("primary", -999) != -999 else None,
                "stageUnit": obs.get("primaryUnit"),
                "flow": obs.get("secondary") if obs.get("secondary", -999) != -999 else None,
                "flowUnit": obs.get("secondaryUnit"),
                "valid": obs.get("validTime"),
                "forecastCategory": fc.get("floodCategory"),
            })
        store.put("nwps", {"source": "NOAA National Water Prediction Service", "gauges": out})
        set_status("nwps", True, extra={"count": len(out)})
    except Exception as e:
        set_status("nwps", False, e)
        log("nwps error", e)


# ---------------------------------------------------------------------------
# USGS stream gauges (stage + discharge, last 24 h)
# ---------------------------------------------------------------------------
def refresh_usgs():
    try:
        url = ("https://waterservices.usgs.gov/nwis/iv/?format=json"
               f"&bBox={LON_W:.4f},{LAT_S:.4f},{LON_E:.4f},{LAT_N:.4f}"
               "&parameterCd=00060,00065&period=PT24H&siteStatus=active")
        d = fetch_json(url, timeout=90)
        sites = {}
        for ts in d["value"]["timeSeries"]:
            si = ts["sourceInfo"]
            code = si["siteCode"][0]["value"]
            loc = si["geoLocation"]["geogLocation"]
            var = ts["variable"]["variableCode"][0]["value"]
            vals = [v for v in ts["values"][0]["value"] if v["value"] not in ("-999999", "")]
            s = sites.setdefault(code, {"id": code, "name": si["siteName"].title(),
                                        "lat": loc["latitude"], "lon": loc["longitude"]})
            series = [[v["dateTime"], float(v["value"])] for v in vals]
            # thin to ~15-min-ish resolution to keep payload small
            if len(series) > 120:
                step = len(series) // 120 + 1
                series = series[::step] + [series[-1]]
            k = "flow" if var == "00060" else "stage"
            s[k] = series[-1][1] if series else None
            s[k + "Series"] = series
            s["valid"] = series[-1][0] if series else s.get("valid")
        out = list(sites.values())
        for s in out:
            fs = s.get("flowSeries") or []
            if len(fs) > 4:
                base = min(v for _, v in fs)
                s["rising"] = fs[-1][1] >= base * 2 and fs[-1][1] - base >= 25  # cfs
        store.put("usgs", {"source": "USGS Water Services", "sites": out})
        set_status("usgs", True, extra={"count": len(out)})
    except Exception as e:
        set_status("usgs", False, e)
        log("usgs error", e)


# ---------------------------------------------------------------------------
# NWS alerts (+ zone geometry), forecast discussion
# ---------------------------------------------------------------------------
zone_geom_cache = {}
LOCAL_OFFICES = ("Los Angeles/Oxnard", "San Diego")


def zone_geometry(url):
    if url in zone_geom_cache:
        return zone_geom_cache[url]
    try:
        g = fetch_json(url, headers={"Accept": "application/geo+json"}).get("geometry")
    except Exception:
        g = None
    if g:
        g = simplify_geom(g)
    zone_geom_cache[url] = g
    return g


def simplify_ring(ring, tol=0.004):
    out = []
    for x, y in ring:
        p = [round(x, 3), round(y, 3)]
        if not out or abs(p[0] - out[-1][0]) > tol or abs(p[1] - out[-1][1]) > tol:
            out.append(p)
    if out and out[0] != out[-1]:
        out.append(out[0])
    return out if len(out) >= 4 else ring


def simplify_geom(g):
    if g["type"] == "Polygon":
        return {"type": "Polygon", "coordinates": [simplify_ring(r) for r in g["coordinates"]]}
    if g["type"] == "MultiPolygon":
        return {"type": "MultiPolygon", "coordinates": [[simplify_ring(r) for r in poly] for poly in g["coordinates"]]}
    return g


def geom_touches_bbox(geom):
    if not geom:
        return False
    coords = json.dumps(geom["coordinates"])
    nums = [float(x) for x in re.findall(r"-?\d+\.?\d*", coords)]
    lons, lats = nums[0::2], nums[1::2]
    return not (max(lons) < LON_W or min(lons) > LON_E or max(lats) < LAT_S or min(lats) > LAT_N)


def refresh_alerts():
    try:
        d = fetch_json("https://api.weather.gov/alerts/active?area=CA",
                       headers={"Accept": "application/geo+json"})
        feats = []
        for f in d["features"]:
            p = f["properties"]
            sender = p.get("senderName") or ""
            geom = f.get("geometry")
            if geom is None:
                if not any(o in sender for o in LOCAL_OFFICES):
                    continue
                polys = []
                for z in p.get("affectedZones", [])[:40]:
                    g = zone_geometry(z)
                    if g and geom_touches_bbox(g):
                        if g["type"] == "Polygon":
                            polys.append(g["coordinates"])
                        elif g["type"] == "MultiPolygon":
                            polys.extend(g["coordinates"])
                if not polys:
                    continue
                geom = {"type": "MultiPolygon", "coordinates": polys}
            elif not geom_touches_bbox(geom):
                continue
            feats.append({"type": "Feature", "geometry": geom, "properties": {
                "id": p["id"], "event": p["event"], "headline": p.get("headline"),
                "severity": p.get("severity"), "urgency": p.get("urgency"),
                "areaDesc": p.get("areaDesc"), "sent": p.get("sent"),
                "onset": p.get("onset"), "ends": p.get("ends") or p.get("expires"),
                "description": p.get("description"), "instruction": p.get("instruction"),
                "sender": sender,
            }})
        store.put("alerts", {"type": "FeatureCollection", "features": feats})
        set_status("nws:alerts", True, extra={"count": len(feats)})
    except Exception as e:
        set_status("nws:alerts", False, e)
        log("alerts error", e)


def refresh_afd():
    try:
        lst = fetch_json("https://api.weather.gov/products/types/AFD/locations/LOX")
        latest = lst["@graph"][0]
        prod = fetch_json(latest["@id"])
        store.put("afd", {"office": "NWS Los Angeles/Oxnard", "issued": prod.get("issuanceTime"),
                          "text": prod.get("productText", "")})
        set_status("nws:afd", True)
    except Exception as e:
        set_status("nws:afd", False, e)
        log("afd error", e)


# ---------------------------------------------------------------------------
# Local storm reports (IEM), CHP incidents, airport stations
# ---------------------------------------------------------------------------
def refresh_lsr():
    try:
        d = fetch_json("https://mesonet.agron.iastate.edu/geojson/lsr.geojson?hours=96", timeout=60)
        feats = []
        for f in d["features"]:
            p = f["properties"]
            if not in_bbox(p["lat"], p["lon"], 0.15):
                continue
            feats.append({"type": "Feature",
                          "geometry": {"type": "Point", "coordinates": [p["lon"], p["lat"]]},
                          "properties": {k: p.get(k) for k in
                                         ("typetext", "magf", "unit", "city", "county", "source",
                                          "remark", "valid", "wfo", "qualifier")}})
        store.put("lsr", {"type": "FeatureCollection", "features": feats})
        set_status("iem:lsr", True, extra={"count": len(feats)})
    except Exception as e:
        set_status("iem:lsr", False, e)
        log("lsr error", e)


CHP_CENTERS = {"LACC", "VTCC", "OCCC", "INCC"}
CHP_WEATHER = re.compile(r"\b(FLOOD\w*|WATER|MUD\w*|DEBRIS|ROCKS?|SLIDE|MUDSLIDE|STORM|RAIN\w*|WEATHER|CLOSURE|SINKHOLE|TREES?|WIRES|PONDING|HYDROPLAN\w*|SPUN ?OUT|SPINOUT)\b", re.I)


def refresh_chp():
    try:
        # cache-buster: some CHP front ends hand out hours-old copies of sa.xml otherwise
        x = fetch(f"https://media.chp.ca.gov/sa_xml/sa.xml?t={int(time.time())}", timeout=40)
        feats = []
        for center in re.split(r"<Dispatch ID = ", x)[1:]:
            cid = center[1:5]
            if cid not in CHP_CENTERS:
                continue
            for log_ in re.findall(r"<Log ID = \"([^\"]+)\">(.*?)</Log>", center, re.S):
                lid, body = log_

                def tag(t):
                    m = re.search(rf"<{t}>\"?(.*?)\"?</{t}>", body, re.S)
                    return html.unescape(m.group(1).strip()) if m else ""
                ll = tag("LATLON")
                try:
                    a, b = ll.split(":")
                    lat, lon = int(a) / 1e6, -int(b) / 1e6
                except Exception:
                    continue
                if lat == 0 or not in_bbox(lat, lon, 0.1):
                    continue
                details = [html.unescape(m.strip()) for m in
                           re.findall(r"<IncidentDetail>\"?(.*?)\"?</IncidentDetail>", body, re.S)][:8]
                typ = tag("LogType")
                blob = typ + " " + " ".join(details)
                feats.append({"type": "Feature",
                              "geometry": {"type": "Point", "coordinates": [lon, lat]},
                              "properties": {
                                  "id": lid, "type": typ, "time": tag("LogTime"),
                                  "location": tag("Location"), "desc": tag("LocationDesc"),
                                  "area": tag("Area"), "details": details, "center": cid,
                                  "weather": bool(CHP_WEATHER.search(blob)),
                                  "flood": bool(re.search(r"\b(FLOOD\w*|STANDING WATER|WATER ON|PONDING|MUD\w*|DEBRIS FLOW)\b", blob, re.I)),
                              }})
        store.put("chp", {"type": "FeatureCollection", "features": feats})
        set_status("chp", True, extra={"count": len(feats),
                                       "weather": sum(f["properties"]["weather"] for f in feats)})
    except Exception as e:
        set_status("chp", False, e)
        log("chp error", e)


# ---------------------------------------------------------------------------
# Power outages: Cal OES statewide feed (pulled from the utilities' public outage maps every 15 min).
# Covers SCE, SDG&E, PG&E...; LADWP is not included.
# ---------------------------------------------------------------------------
CALOES_POWER = "https://services.arcgis.com/BLN4oKB0N1YSgvY8/arcgis/rest/services/Power_Outages_(View)/FeatureServer"
POWER_COUNTIES = ("LOS ANGELES", "VENTURA", "ORANGE", "RIVERSIDE", "SAN BERNARDINO", "SANTA BARBARA", "KERN")


def refresh_power():
    try:
        q = {"where": "1=1", "geometry": f"{LON_W - 0.1},{LAT_S - 0.1},{LON_E + 0.1},{LAT_N + 0.1}",
             "geometryType": "esriGeometryEnvelope", "inSR": "4326", "spatialRel": "esriSpatialRelIntersects",
             "outSR": "4326", "outFields": "*", "resultRecordCount": "2000", "f": "json"}
        d = fetch_json(f"{CALOES_POWER}/0/query?" + urllib.parse.urlencode(q), timeout=40)
        if "error" in d:
            raise RuntimeError(d["error"])
        ms = lambda v: dt.datetime.fromtimestamp(v / 1000, dt.timezone.utc).isoformat() if v else None
        out = []
        for f in d.get("features", []):
            a, g = f["attributes"], f.get("geometry") or {}
            if g.get("x") is None:
                continue
            out.append({"id": str(a.get("IncidentId") or a.get("OBJECTID")), "util": a.get("UtilityCompany"),
                        "lat": round(g["y"], 5), "lon": round(g["x"], 5), "customers": a.get("ImpactedCustomers") or 0,
                        "start": ms(a.get("StartDate")), "restore": ms(a.get("EstimatedRestoreDate")),
                        "cause": (a.get("Cause") or "").strip(), "county": (a.get("County") or "").title(),
                        "planned": a.get("OutageType") == "Planned", "status": a.get("OutageStatus")})
        out.sort(key=lambda o: -o["customers"])
        cq = {"where": "NAME IN (" + ",".join(f"'{c}'" for c in POWER_COUNTIES) + ")",
              "outFields": "NAME,Number_Impacted_Customers,Number_Incidents,Impacted_Customers_Planned,Impacted_Cutomers_Not_Planned",
              "returnGeometry": "false", "f": "json"}
        counties = []
        try:
            for f in fetch_json(f"{CALOES_POWER}/2/query?" + urllib.parse.urlencode(cq), timeout=40).get("features", []):
                a = f["attributes"]
                counties.append({"name": a["NAME"].title(), "customers": a.get("Number_Impacted_Customers") or 0,
                                 "incidents": a.get("Number_Incidents") or 0,
                                 "planned": a.get("Impacted_Customers_Planned") or 0,
                                 "unplanned": a.get("Impacted_Cutomers_Not_Planned") or 0})
        except Exception as e:
            log("power counties", e)
        store.put("power", {"source": "Cal OES statewide power outages (from utility outage maps; LADWP not included)",
                            "updated": time.time(), "outages": out,
                            "counties": sorted(counties, key=lambda c: -c["customers"])})
        set_status("caloes:power", True, extra={"count": len(out), "customers": sum(o["customers"] for o in out)})
    except Exception as e:
        set_status("caloes:power", False, e)
        log("power error", e)


def refresh_asos():
    try:
        d = fetch_json("https://mesonet.agron.iastate.edu/api/1/currents.json?network=CA_ASOS")["data"]
        out = []
        for s in d:
            if s.get("lat") is None or not in_bbox(s["lat"], s["lon"]):
                continue
            out.append({k: s.get(k) for k in ("station", "name", "lat", "lon", "utc_valid", "tmpf",
                                               "dwpf", "relh", "sknt", "gust", "drct", "vsby",
                                               "phour", "pday", "wxcodes", "s_pmonth", "max_gust")})
        store.put("asos", {"source": "Airport weather stations via Iowa Environmental Mesonet",
                           "stations": out})
        set_status("asos", True, extra={"count": len(out)})
    except Exception as e:
        set_status("asos", False, e)
        log("asos error", e)


def refresh_burn():
    try:
        since = (dt.date.today() - dt.timedelta(days=3 * 365)).isoformat()
        q = {
            "where": f"poly_GISAcres > 500 AND attr_FireDiscoveryDateTime > DATE '{since}'",
            "geometry": f"{LON_W},{LAT_S},{LON_E},{LAT_N}", "geometryType": "esriGeometryEnvelope",
            "inSR": "4326", "spatialRel": "esriSpatialRelIntersects",
            "outFields": "poly_IncidentName,poly_GISAcres,attr_FireDiscoveryDateTime",
            "outSR": "4326", "f": "geojson", "geometryPrecision": "4", "maxAllowableOffset": "0.0008",
        }
        url = ("https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/"
               "WFIGS_Interagency_Perimeters/FeatureServer/0/query?" + urllib.parse.urlencode(q))
        d = fetch_json(url, timeout=90)
        best = {}
        for f in d.get("features", []):
            p = f["properties"]
            name = (p.get("poly_IncidentName") or "").strip().title()
            if name not in best or (p.get("poly_GISAcres") or 0) > (best[name]["properties"].get("poly_GISAcres") or 0):
                best[name] = f
        feats = []
        for name, f in best.items():
            p = f["properties"]
            ts = p.get("attr_FireDiscoveryDateTime")
            feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {
                "name": name, "acres": round(p.get("poly_GISAcres") or 0),
                "date": dt.datetime.fromtimestamp(ts / 1000, dt.timezone.utc).date().isoformat() if ts else None}})
        store.put("burn", {"type": "FeatureCollection", "features": feats})
        set_status("burn", True, extra={"count": len(feats)})
    except Exception as e:
        set_status("burn", False, e)
        log("burn error", e)


# ---------------------------------------------------------------------------
# Fires: active incidents (NIFC WFIGS + CAL FIRE), current perimeters (NIFC), and
# satellite hot spots (NASA FIRMS, VIIRS on NOAA-20 / NOAA-21 / Suomi NPP, last 24 h).
# Refineries, landfills and power plants show up as hot spots night after night, so a spot
# seen on 3+ different days in the past week, away from any known fire, is flagged "static".
# ---------------------------------------------------------------------------
WFIGS = "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services"
CALFIRE = "https://incidents.fire.ca.gov/umbraco/api/IncidentApi/List?inactive=false"
FIRMS = "https://firms.modaps.eosdis.nasa.gov/data/active_fire"
FIRMS_SATS = [("noaa-20-viirs-c2", "J1_VIIRS_C2"), ("noaa-21-viirs-c2", "J2_VIIRS_C2"), ("suomi-npp-viirs-c2", "SUOMI_VIIRS_C2")]
FIRE_PAD = 0.3
fire_state = {"week": {}, "week_t": 0}  # FIRMS 7-day detections, refreshed every 3 h, for the static-source test
try:  # landfills, refineries, thermal power plants, flares... from OpenStreetMap: [lat, lon, radius_m, name, kind]
    STATIC_HEAT = json.load(open(os.path.join(ROOT, "static_heat.json")))
except Exception:
    STATIC_HEAT = []
STATIC_RANK = {"landfill": 0, "refinery": 0, "gas flare": 0, "power plant": 1, "oil field": 1, "industrial plant": 1}


def _static_site(la, lo):
    """The mapped heat source a hot spot most likely is (within its outline + 500 m), or None."""
    best = None
    for s in STATIC_HEAT:
        if abs(s[0] - la) > 0.05 or abs(s[1] - lo) > 0.06:
            continue
        m = math.hypot((lo - s[1]) * 111320 * math.cos(math.radians(la)), (la - s[0]) * 110540) - s[2]
        if m < 500:
            key = (STATIC_RANK.get(s[4], 2), max(m, 0), -s[2])  # inside two outlines: name the bigger site
            if best is None or key < best[0]:
                best = (key, s)
    return best and {"name": best[1][3], "kind": best[1][4]}


def _firms(sat, fn, span):
    rows = []
    txt = fetch(f"{FIRMS}/{sat}/csv/{fn}_USA_contiguous_and_Hawaii_{span}.csv", timeout=90)
    for r in csv.DictReader(io.StringIO(txt)):
        try:
            la, lo = float(r["latitude"]), float(r["longitude"])
        except (KeyError, ValueError):
            continue
        if in_bbox(la, lo, FIRE_PAD):
            rows.append(r)
    return rows


def _miles(la1, lo1, la2, lo2):
    return math.hypot((lo1 - lo2) * 69.17 * math.cos(math.radians(la1)), (la1 - la2) * 69.17)


def refresh_fire():
    errs = []
    ms = lambda v: dt.datetime.fromtimestamp(v / 1000, dt.timezone.utc).isoformat() if v else None
    env = {"geometry": f"{LON_W - FIRE_PAD},{LAT_S - FIRE_PAD},{LON_E + FIRE_PAD},{LAT_N + FIRE_PAD}",
           "geometryType": "esriGeometryEnvelope", "inSR": "4326", "spatialRel": "esriSpatialRelIntersects", "outSR": "4326"}
    now = time.time()
    incidents, perims = [], []
    try:
        q = dict(env, where="FireOutDateTime IS NULL", f="json", outFields=",".join((
            "UniqueFireIdentifier", "IncidentName", "IncidentTypeCategory", "IncidentSize", "PercentContained", "FireDiscoveryDateTime",
            "ContainmentDateTime", "ControlDateTime", "FireCause", "POOCounty", "IncidentShortDescription", "TotalIncidentPersonnel",
            "ModifiedOnDateTime_dt")))
        for f in fetch_json(f"{WFIGS}/WFIGS_Incident_Locations_Current/FeatureServer/0/query?" + urllib.parse.urlencode(q), timeout=60).get("features", []):
            a, g = f["attributes"], f.get("geometry") or {}
            if g.get("x") is None:
                continue
            disc = (a.get("FireDiscoveryDateTime") or 0) / 1000
            size = a.get("IncidentSize")
            rx = a.get("IncidentTypeCategory") == "RX"
            # the "current" service keeps small fires for a while after they're out; keep recent ones and big uncontained ones
            upd = (a.get("ModifiedOnDateTime_dt") or 0) / 1000
            if rx and now - disc > 3 * 86400:
                continue
            if (size or 0) < 10 and now - disc > 2 * 86400:  # small dispatches linger in the feed after they're out
                continue
            if now - disc > 14 * 86400 and (now - upd > 7 * 86400 or (a.get("PercentContained") or 0) >= 100):
                continue
            if now - disc > 30 * 86400 and a.get("PercentContained") is None:  # old fire nobody reports containment for
                continue
            name = (a.get("IncidentName") or "").strip()
            incidents.append({"id": a.get("UniqueFireIdentifier") or name, "name": name.title() if not re.match(r"^[A-Z]{3}-\d+$", name) else name,
                              "rx": rx, "lat": round(g["y"], 5), "lon": round(g["x"], 5), "acres": size,
                              "contained": a.get("PercentContained"), "start": ms(a.get("FireDiscoveryDateTime")),
                              "updated": ms(a.get("ModifiedOnDateTime_dt")), "cause": a.get("FireCause"),
                              "county": a.get("POOCounty"), "desc": a.get("IncidentShortDescription"),
                              "personnel": a.get("TotalIncidentPersonnel"), "src": "NIFC"})
    except Exception as e:
        errs.append(f"NIFC incidents: {e}")
    try:
        q = dict(env, where="1=1", f="geojson", geometryPrecision="4", maxAllowableOffset="0.0005",
                 outFields="poly_IncidentName,poly_GISAcres,attr_PercentContained,attr_FireDiscoveryDateTime,attr_UniqueFireIdentifier,poly_PolygonDateTime")
        for f in fetch_json(f"{WFIGS}/WFIGS_Interagency_Perimeters_Current/FeatureServer/0/query?" + urllib.parse.urlencode(q), timeout=90).get("features", []):
            p = f["properties"]
            if not f.get("geometry"):
                continue
            disc, mapped = (p.get("attr_FireDiscoveryDateTime") or 0) / 1000, (p.get("poly_PolygonDateTime") or 0) / 1000
            if (p.get("attr_PercentContained") or 0) >= 100 and now - max(disc, mapped) > 7 * 86400:
                continue  # the "current" service keeps finished fires for months; those belong with the burn scars
            if now - disc > 120 * 86400:
                continue
            perims.append({"type": "Feature", "geometry": f["geometry"], "properties": {
                "id": p.get("attr_UniqueFireIdentifier"), "name": (p.get("poly_IncidentName") or "").strip().title(),
                "acres": round(p.get("poly_GISAcres") or 0), "contained": p.get("attr_PercentContained"),
                "start": ms(p.get("attr_FireDiscoveryDateTime")), "mapped": ms(p.get("poly_PolygonDateTime"))}})
    except Exception as e:
        errs.append(f"NIFC perimeters: {e}")
    try:  # CAL FIRE: named incidents with acres / containment and a page to link to
        for c in fetch_json(CALFIRE, timeout=40):
            la, lo = c.get("Latitude"), c.get("Longitude")
            if la is None or lo is None or not in_bbox(la, lo, FIRE_PAD) or not c.get("IsActive", True):
                continue
            nm = re.sub(r"\s+fire$", "", (c.get("Name") or "").strip(), flags=re.I)
            rec = {"id": "calfire:" + str(c.get("UniqueId") or nm), "name": nm, "rx": False, "lat": round(la, 5), "lon": round(lo, 5),
                   "acres": c.get("AcresBurned"), "contained": c.get("PercentContained"), "start": c.get("Started"),
                   "updated": c.get("Updated"), "county": c.get("County"), "desc": c.get("Location"),
                   "url": ("https://www.fire.ca.gov" + c["Url"]) if (c.get("Url") or "").startswith("/") else c.get("Url"), "src": "CAL FIRE"}
            twin = next((i for i in incidents if _miles(i["lat"], i["lon"], la, lo) < 4 and
                         (nm.lower() in i["name"].lower() or i["name"].lower() in nm.lower())), None)
            if twin:  # same fire in both: CAL FIRE's numbers are usually fresher
                for k in ("acres", "contained", "url", "desc"):
                    if rec.get(k) is not None:
                        twin[k] = rec[k]
                twin["src"] = "NIFC · CAL FIRE"
            else:
                incidents.append(rec)
    except Exception as e:
        errs.append(f"CAL FIRE: {e}")
    spots = []
    try:
        if now - fire_state["week_t"] > 3 * 3600:
            week = {}
            for sat, fn in FIRMS_SATS:
                for r in _firms(sat, fn, "7d"):
                    k = (round(float(r["latitude"]) / 0.01), round(float(r["longitude"]) / 0.01))
                    week.setdefault(k, set()).add(r["acq_date"])
            fire_state.update(week=week, week_t=now)
        week = fire_state["week"]
        for sat, fn in FIRMS_SATS:
            for r in _firms(sat, fn, "24h"):
                la, lo = float(r["latitude"]), float(r["longitude"])
                t = dt.datetime.strptime(r["acq_date"] + r["acq_time"].zfill(4), "%Y-%m-%d%H%M").replace(tzinfo=dt.timezone.utc)
                ki, kj = round(la / 0.01), round(lo / 0.01)
                days = set()
                for di in (-1, 0, 1):
                    for dj in (-1, 0, 1):
                        days |= week.get((ki + di, kj + dj), set())
                near_fire = any(_miles(i["lat"], i["lon"], la, lo) < 3 for i in incidents if not i["rx"])
                frp = float(r.get("frp") or 0)
                site = _static_site(la, lo)
                spots.append({"lat": round(la, 4), "lon": round(lo, 4), "t": t.isoformat(), "sat": r.get("satellite"),
                              "conf": r.get("confidence"), "frp": frp, "night": r.get("daynight") == "N",
                              "days7": len(days), "site": site,
                              "static": not near_fire and (len(days) >= 3 or (site is not None and frp < 15))})
    except Exception as e:
        errs.append(f"FIRMS: {e}")
    if errs and not (incidents or perims or spots):
        set_status("fire", False, "; ".join(errs))
        log("fire error", errs)
        return
    incidents.sort(key=lambda i: -(i["acres"] or 0))
    store.put("fire", {"source": "NIFC WFIGS (incidents, perimeters) · CAL FIRE · NASA FIRMS VIIRS hot spots",
                       "updated": now, "incidents": incidents, "perimeters": {"type": "FeatureCollection", "features": perims},
                       "spots": spots})
    set_status("fire", True, "; ".join(errs) or None,
               extra={"count": len(incidents), "spots": len(spots), "static": sum(s["static"] for s in spots)})


# ---------------------------------------------------------------------------
# Scheduler
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# Research archive: full-precision copies of everything the site sees, for later
# analysis (e.g. spatial / contrastive PCA). Written by one background thread so
# the live pipeline never waits on disk. Hard cap on total size.
#   archive/grid.json                       grid geometry (analysis + wide domains)
#   archive/YYYY-MM-DD/radar/HHMMSS.npz     MRMS 2-min rain rate, mm/h, float16 [ny,nx], NaN = no data
#   archive/YYYY-MM-DD/radar_wide/HHMMSS.npz  same, wider domain (storms on approach)
#   archive/YYYY-MM-DD/hourly/HH_{p2,ro}.npz  MRMS 1-h QPE ending HH:00 UTC, mm (p2 gauge-corrected)
#   archive/YYYY-MM-DD/products/{ari,ffg,crest}_HHMMSS.npz  FLASH flash-flood products
#   archive/YYYY-MM-DD/nowcast/HHMMSS.npz   our nowcast issued at HHMMSS: leads (min), rate [L,ny,nx]
#   archive/YYYY-MM-DD/hrrr/cycHH.npz       HRRR run: t (ISO), rate [n,ny,nx] mm/h (15-min means)
#   archive/YYYY-MM-DD/feeds/<feed>.jsonl.gz  every change of each JSON feed: {"t": unix, "data": ...}
#   archive/YYYY-MM-DD/raw/vc_gauges.jsonl.gz Ventura regional gauge GeoJSON, unfiltered
# All times UTC.
# ---------------------------------------------------------------------------
import queue as _queue

ARCHIVE = os.environ.get("LARAIN_ARCHIVE", os.path.join(ROOT, "archive"))
ARCHIVE_MAX_BYTES = int(float(os.environ.get("LARAIN_ARCHIVE_MAX_GB", "9")) * 1e9)
ARCHIVE_MIN_FREE = 6e9   # never let the disk get below this


class Archive:
    def __init__(self, root):
        self.root = root
        self.q = _queue.Queue(maxsize=400)
        self.size = 0
        self.full = False
        self.etags = {}
        self.dropped = 0
        self.written = 0

    def start(self):
        os.makedirs(self.root, exist_ok=True)
        self._measure()
        threading.Thread(target=self._writer, daemon=True).start()
        threading.Thread(target=self._feeds_loop, daemon=True).start()

    # -- producers (cheap, never block) --
    def _put(self, job):
        if self.full:
            return
        try:
            self.q.put_nowait(job)
        except _queue.Full:
            self.dropped += 1

    @staticmethod
    def _f16(arr):
        a = np.asarray(arr, dtype=np.float32)
        return np.where(a < 0, np.nan, a).astype(np.float16)

    def radar(self, valid, arr):
        self._put(("npz", f"{valid:%Y-%m-%d}/radar/{valid:%H%M%S}.npz", {"rate": self._f16(arr)}, True))

    def radar_wide(self, valid, pad):
        arr, off = pad
        self._put(("npz", f"{valid:%Y-%m-%d}/radar_wide/{valid:%H%M%S}.npz",
                   {"rate": self._f16(arr), "offset": np.array(off, np.int32)}, True))

    def hourly(self, end, src, arr):
        self._put(("npz", f"{end:%Y-%m-%d}/hourly/{end:%H}_{src}.npz", {"qpe": self._f16(arr)}, True))

    def product(self, key, valid, arr):
        self._put(("npz", f"{valid:%Y-%m-%d}/products/{key}_{valid:%H%M%S}.npz", {key: self._f16(arr)}, True))

    def nowcast(self, t1, frames_by_lead, motion):
        leads = [L for L in sorted(frames_by_lead) if L % 15 == 0]  # 15,30..120 min (recomputable from radar)
        self._put(("npz", f"{t1:%Y-%m-%d}/nowcast/{t1:%H%M%S}.npz",
                   {"leads": np.array(leads, np.int16),
                    "rate": np.stack([self._f16(frames_by_lead[L]) for L in leads]),
                    "motion_px_per_min": np.array(motion or (0, 0), np.float32)}, True))

    def hrrr(self, cycle, hf):
        self._put(("npz", f"{cycle:%Y-%m-%d}/hrrr/cyc{cycle:%H}.npz",
                   {"t": np.array([t.isoformat() for t, _ in hf]),
                    "rate": np.stack([self._f16(a[1::3, 1::3]) for _, a in hf])}, True))  # native 3 km: grid[1::3, 1::3]

    def raw(self, name, obj):
        now = dt.datetime.now(dt.timezone.utc)
        self._put(("jsonl", f"{now:%Y-%m-%d}/raw/{name}.jsonl.gz", {"t": time.time(), "data": obj}, False))

    # -- feeds: snapshot every change of every JSON feed --
    def _feeds_loop(self):
        time.sleep(30)
        while True:
            try:
                now = dt.datetime.now(dt.timezone.utc)
                with store.lock:
                    items = list(store.data.items())
                for name, (gz, ts, etag) in items:
                    if self.etags.get(name) == etag:
                        continue
                    self.etags[name] = etag
                    self._put(("jsonl", f"{now:%Y-%m-%d}/feeds/{name}.jsonl.gz",
                               {"t": ts, "data": json.loads(gzip.decompress(gz))}, False))
                sj = os.path.join(ROOT, "stats.json")
                if os.path.exists(sj):
                    self._put(("copy", "visitors_stats.json", sj, False))
            except Exception as e:
                log("archive feeds", e)
            time.sleep(60)

    # -- writer --
    def _grid(self):
        p = os.path.join(self.root, "grid.json")
        if grid_meta and not os.path.exists(p):
            g = dict(grid_meta)
            json.dump({
                "analysis": {**g, "note": "row 0 = north edge; cell centers at north - (j+0.5)*res, west + (i+0.5)*res"},
                "wide": {"north": PAD_N, "south": PAD_S, "west": PAD_W, "east": PAD_E, "res": g["res"],
                         "note": "radar_wide arrays; 'offset' = (row, col) of the analysis grid inside it"},
                "hrrr": "HRRR fields are the analysis grid subsampled [1::3, 1::3] (native ~3 km)",
                "nowcast": "advection nowcast from 2-min radar; leads in minutes after the file's time",
                "units": {"radar": "mm/h", "hourly": "mm in the hour ending HH:00 UTC", "hrrr": "mm/h",
                          "ari": "years", "ffg": "ratio of QPE to flash-flood guidance", "crest": "m^3/s/km^2"},
                "times": "UTC", "missing": "NaN",
            }, open(p, "w"), indent=1)

    def _measure(self):
        self._grid()
        total = 0
        for dp, _, fns in os.walk(self.root):
            for fn in fns:
                try:
                    total += os.path.getsize(os.path.join(dp, fn))
                except OSError:
                    pass
        self.size = total
        free = shutil.disk_usage(self.root).free
        was = self.full
        self.full = total > ARCHIVE_MAX_BYTES or free < ARCHIVE_MIN_FREE
        if self.full and not was:
            log(f"archive: FULL ({total / 1e9:.2f} GB, {free / 1e9:.1f} GB free) - pausing")
        set_status("archive", not self.full, "size cap reached" if self.full else None,
                   extra={"gb": round(total / 1e9, 3), "files": self.written, "dropped": self.dropped})

    def _writer(self):
        last_measure = time.time()
        while True:
            try:
                job = self.q.get(timeout=30)
            except _queue.Empty:
                job = None
            if job:
                kind, rel, payload, skip_existing = job
                path = os.path.join(self.root, rel)
                try:
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    if kind == "npz":
                        if not (skip_existing and os.path.exists(path) and "/hourly/" not in rel):
                            tmp = path + ".tmp.npz"
                            np.savez_compressed(tmp, **payload)
                            os.replace(tmp, path)
                            self.size += os.path.getsize(path)
                            self.written += 1
                    elif kind == "jsonl":
                        line = gzip.compress((json.dumps(payload, separators=(",", ":")) + "\n").encode(), 6)
                        with open(path, "ab") as f:
                            f.write(line)   # concatenated gzip members = one valid .gz stream
                        self.size += len(line)
                        self.written += 1
                    elif kind == "copy":
                        shutil.copyfile(payload, path)
                except Exception as e:
                    log("archive write", rel, e)
            if time.time() - last_measure > 300 or self.size > ARCHIVE_MAX_BYTES:
                last_measure = time.time()
                self._measure()


archive = Archive(ARCHIVE)


def every(seconds, fn, *args, delay=0):
    def loop():
        time.sleep(delay)
        while True:
            t0 = time.time()
            try:
                fn(*args)
            except Exception:
                traceback.print_exc()
            time.sleep(max(5, seconds - (time.time() - t0)))
    threading.Thread(target=loop, daemon=True, name=fn.__name__).start()


def start_jobs():
    slow = [k for k in MRMS_PRODUCTS if k in USED and k not in FAST]
    every(30, refresh_mrms, sorted(FAST))  # cheap HEAD check; new radar every 2 min
    every(600, refresh_mrms, slow, delay=20)
    every(300, refresh_lac_gauges)
    every(300, refresh_vc_gauges, delay=2)
    every(300, refresh_lac_flow, delay=3)
    every(300, refresh_nwps, delay=2)
    every(300, refresh_usgs, delay=4)
    every(180, refresh_alerts, delay=1)
    every(1800, refresh_afd, delay=5)
    every(300, refresh_lsr, delay=6)
    every(120, refresh_chp, delay=2)
    every(300, refresh_power, delay=7)
    every(600, refresh_asos, delay=3)
    every(6 * 3600, refresh_burn, delay=8)
    every(600, refresh_fire, delay=9)
    threading.Thread(target=backfill_history, daemon=True, name="backfill").start()
    load_hourly_cache()
    every(600, refresh_hourly, delay=25)
    every(600, refresh_hrrr, delay=15)


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------
from zoneinfo import ZoneInfo
LA_TZ = ZoneInfo("America/Los_Angeles")


# ---------------------------------------------------------------------------
# Visitor stats (private, query-only). Every open, visible tab polls
# /api/status every 30 s; each poll is counted by an anonymous daily ID
# (salted hash of IP + browser; the salt changes every day, IPs are never stored).
# ---------------------------------------------------------------------------
class Stats:
    LIVE_WINDOW = 75        # seconds: a tab polling every 30 s counts as "on the site"
    SESSION_GAP = 1800      # a visitor seen again after 30 min = a new visit
    BOT = re.compile(r"bot|spider|crawl|curl|wget|python|go-http|headless|monitor|uptime", re.I)

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.last_seen = {}                 # id -> ts (today's ids)
        self.days = {}                      # date -> {...}
        self.minutes = []                   # [(ts, concurrent)] last 48 h
        self.day = None
        self.salt = None
        self.started = time.time()
        try:
            d = json.load(open(path))
            self.days = d.get("days", {})
            self.minutes = [tuple(x) for x in d.get("minutes", [])]
            self.started = d.get("started", self.started)
            if d.get("day") == self.today():
                self.day, self.salt = d["day"], d["salt"]
                self.last_seen = d.get("last_seen", {})
        except Exception:
            pass

    @staticmethod
    def today():
        return dt.datetime.now(LA_TZ).strftime("%Y-%m-%d")

    def _roll(self):
        t = self.today()
        if t != self.day:
            self.day, self.salt, self.last_seen = t, os.urandom(16).hex(), {}
        return self.days.setdefault(t, {"visitors": 0, "visits": 0, "peak": 0, "peakAt": None,
                                        "hours": [0] * 24, "countries": {}, "mobile": 0})

    def hit(self, headers, client_ip):
        ua = headers.get("User-Agent") or ""
        if not (headers.get("Origin") or headers.get("Referer")) or self.BOT.search(ua):
            return
        ip = headers.get("Cf-Connecting-Ip") or (headers.get("X-Forwarded-For") or client_ip).split(",")[0].strip()
        now = time.time()
        with self.lock:
            day = self._roll()
            vid = hashlib.sha256(f"{self.salt}|{ip}|{ua}".encode()).hexdigest()[:16]
            prev = self.last_seen.get(vid)
            hour = dt.datetime.now(LA_TZ).hour
            if prev is None:
                day["visitors"] += 1
                c = headers.get("Cf-Ipcountry") or "??"
                day["countries"][c] = day["countries"].get(c, 0) + 1
                if re.search(r"Mobi|Android|iPhone", ua):
                    day["mobile"] += 1
            if prev is None or now - prev > self.SESSION_GAP:
                day["visits"] += 1
            if prev is None or dt.datetime.fromtimestamp(prev, LA_TZ).hour != hour:
                day["hours"][hour] += 1
            self.last_seen[vid] = now

    def live(self, now=None):
        now = now or time.time()
        return sum(1 for t in self.last_seen.values() if now - t <= self.LIVE_WINDOW)

    def tick(self):                         # once a minute
        now = time.time()
        with self.lock:
            day = self._roll()
            n = self.live(now)
            self.minutes.append((int(now), n))
            self.minutes = [m for m in self.minutes if now - m[0] <= 48 * 3600]
            if n > day["peak"]:
                day["peak"], day["peakAt"] = n, dt.datetime.now(LA_TZ).strftime("%H:%M")
            snap = {"started": self.started, "day": self.day, "salt": self.salt,
                    "last_seen": self.last_seen, "days": self.days, "minutes": self.minutes}
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(snap, f, separators=(",", ":"))
        os.replace(tmp, self.path)

    def report(self):
        now = time.time()
        with self.lock:
            day = self._roll()
            days = {k: {kk: vv for kk, vv in v.items()} for k, v in sorted(self.days.items())}
            m = list(self.minutes)
            live = self.live(now)
            last5 = sum(1 for t in self.last_seen.values() if now - t <= 300)
        allc = {}
        for v in days.values():
            for c, n in v["countries"].items():
                allc[c] = allc.get(c, 0) + n
        peak = max(m, key=lambda x: x[1]) if m else None
        return {
            "now": dt.datetime.now(LA_TZ).strftime("%Y-%m-%d %H:%M %Z"),
            "onSiteNow": live,
            "activeLast5min": last5,
            "today": days.get(self.day),
            "totals": {"since": dt.datetime.fromtimestamp(self.started, LA_TZ).strftime("%Y-%m-%d %H:%M"),
                       "visitorDays": sum(v["visitors"] for v in days.values()),
                       "visits": sum(v["visits"] for v in days.values()),
                       "peakOnSite": max([v["peak"] for v in days.values()] or [0])},
            "peak48h": {"onSite": peak[1], "at": dt.datetime.fromtimestamp(peak[0], LA_TZ).strftime("%Y-%m-%d %H:%M")} if peak else None,
            "countries": dict(sorted(allc.items(), key=lambda x: -x[1])),
            "days": days,
            "lastHourByMinute": [n for t, n in m if now - t <= 3600],
        }

    def text(self):
        r = self.report()
        t = r["today"] or {}
        tot = r["totals"]
        out = [f"LA Rain visitors — {r['now']}",
               "",
               f"On the site right now:  {r['onSiteNow']}",
               f"Active in last 5 min:   {r['activeLast5min']}",
               "",
               f"Today:  {t.get('visitors', 0)} visitors · {t.get('visits', 0)} visits · peak {t.get('peak', 0)} at once"
               + (f" ({t['peakAt']})" if t.get("peakAt") else ""),
               f"Total since {tot['since']}:  {tot['visitorDays']} visitor-days · {tot['visits']} visits · peak {tot['peakOnSite']} at once",
               "",
               "By day (visitors / visits / peak at once / mobile):"]
        for d, v in sorted(r["days"].items(), reverse=True)[:30]:
            out.append(f"  {d}   {v['visitors']:>6} {v['visits']:>7} {v['peak']:>6} {v['mobile']:>7}")
        if t:
            out += ["", "Today by hour (visitors active that hour, LA time):"]
            mx = max(t["hours"]) or 1
            for h, n in enumerate(t["hours"]):
                if n:
                    out.append(f"  {h:02d}:00 {n:>6} " + "█" * max(1, round(30 * n / mx)))
        out += ["", "Countries (visitor-days): " + ", ".join(f"{c} {n}" for c, n in list(r["countries"].items())[:12]),
                "",
                "Counts tabs that are open and visible (background tabs pause). One visitor = one",
                "browser on one network per day; IPs are never stored. Add &format=json for raw data."]
        return "\n".join(out) + "\n"


def stats_key():
    k = os.environ.get("STATS_KEY")
    if k:
        return k
    p = os.path.join(ROOT, "stats.key")
    if not os.path.exists(p):
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, base64.urlsafe_b64encode(os.urandom(18)))
        os.close(fd)
    return open(p).read().strip()


stats = Stats(os.path.join(ROOT, "stats.json"))
STATS_KEY = None


def stats_loop():
    while True:
        time.sleep(60)
        try:
            stats.tick()
        except Exception as e:
            log("stats", e)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC, **kw)

    def log_message(self, fmt, *args):
        try:
            msg = fmt % args
            if "/api/" in str(args[0] if args else "") and " 200 " not in msg:
                log("http", msg)
        except Exception:
            pass

    def send_json_bytes(self, gz, max_age=30, etag=None, ctype="application/json", cache=None, mtime=None):
        lm = email.utils.formatdate(int(mtime), usegmt=True) if mtime else None
        if (etag and etag in (self.headers.get("If-None-Match") or "")) or \
                (lm and not self.headers.get("If-None-Match") and self.headers.get("If-Modified-Since") == lm):
            self.send_response(304)
            if etag:
                self.send_header("ETag", etag)
            if lm:
                self.send_header("Last-Modified", lm)
            self.send_header("Cache-Control", cache or f"public, max-age={max_age}")
            self.end_headers()
            return
        accepts_gz = "gzip" in (self.headers.get("Accept-Encoding") or "")
        body = gz if accepts_gz else gzip.decompress(gz)
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        if accepts_gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache or f"public, max-age={max_age}")
        if etag:
            self.send_header("ETag", etag)
        if lm:
            self.send_header("Last-Modified", lm)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def send_obj(self, obj, max_age=30):
        self.send_json_bytes(gzip.compress(json.dumps(obj, separators=(",", ":")).encode()), max_age)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path.startswith("/api/"):
            name = u.path[5:].strip("/")
            q = urllib.parse.parse_qs(u.query)
            try:
                if name == "healthz":
                    ok = bool(history) and (dt.datetime.now(dt.timezone.utc) - max(history)).total_seconds() < 900
                    return self.send_obj({"ok": ok}, 0)
                if name == "status":
                    stats.hit(self.headers, self.client_address[0])
                    # private: the CDN must pass every poll through so open tabs can be counted
                    return self.send_json_bytes(gzip.compress(json.dumps(
                        {"feeds": status, "now": time.time(), "bbox": [LON_W, LAT_S, LON_E, LAT_N]},
                        separators=(",", ":")).encode()), cache="private, max-age=5")
                if name == "stats":
                    if not STATS_KEY or q.get("key", [""])[0] != STATS_KEY:
                        return self.send_error(404, "not found")
                    if q.get("format", [""])[0] == "json":
                        body, ctype = json.dumps(stats.report(), indent=1).encode(), "application/json"
                    else:
                        body, ctype = stats.text().encode(), "text/plain; charset=utf-8"
                    self.send_response(200)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Cache-Control", "no-store, private")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if name == "gauge":
                    gid = q.get("id", [""])[0]
                    if not re.fullmatch(r"\d{3,10}", gid):
                        return self.send_error(400, "bad id")
                    d = q.get("d", ["24"])[0]
                    if d not in LAC_DURATIONS:
                        d = "24"
                    return self.send_obj(lac_gauge_history(gid, d), 60)
                if name.startswith("f/"):
                    fid = name[2:]
                    gz = frames.gz(fid) if re.fullmatch(r"[a-z][\w-]{4,60}", fid) else None
                    if gz is None:
                        return self.send_error(404, "no such frame")
                    return self.send_json_bytes(gz, ctype="application/octet-stream",
                                                cache="public, max-age=31536000, immutable")
                if name.startswith("pack/"):
                    kind = name[5:]
                    v, gz = frames.pack(kind) if kind in ("radar", "hourly", "nowcast", "hrrr") else (None, None)
                    if gz is None:
                        return self.send_error(404, "no such pack")
                    fresh = q.get("v", [""])[0] == v
                    return self.send_json_bytes(gz, ctype="application/octet-stream",
                                                cache="public, max-age=31536000, immutable" if fresh else "no-cache")
                item = store.get(name)
                if not item:
                    self.send_response(503)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"loading":true}')
                    return
                return self.send_json_bytes(item[0], 15, etag=item[2], mtime=item[1], cache="public, max-age=0, s-maxage=15")
            except Exception as e:
                traceback.print_exc()
                return self.send_error(500, str(e))
        if u.path in ("", "/"):
            self.path = "/index.html"
        return super().do_GET()

    def end_headers(self):
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def main():
    global _pool
    from concurrent.futures import ProcessPoolExecutor
    import multiprocessing as mp
    _pool = ProcessPoolExecutor(2, mp_context=mp.get_context("spawn"))
    srv = ThreadingHTTPServer((os.environ.get("HOST", "127.0.0.1"), PORT), Handler)
    global STATS_KEY
    STATS_KEY = stats_key()
    archive.start()
    threading.Thread(target=stats_loop, daemon=True).start()
    log(f"LA Rain on http://localhost:{PORT}")
    start_jobs()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
