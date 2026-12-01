"""Load the LA Rain research archive into arrays for analysis (e.g. spatial / contrastive PCA).

Copy the archive from the server first:
    rsync -a root@5.78.205.171:/opt/larain/archive/ ~/larain-archive/

Then:
    import larain_archive as la
    A = la.Archive("~/larain-archive")
    t, X = A.radar("2026-12-01")            # times, rain rate [T, ny, nx] mm/h
    M, keep = la.as_matrix(X)               # [T, cells] with all-missing cells dropped
    lat, lon = A.cell_coords(keep)          # coordinates of the kept cells
    ad = A.anndata(t, M, keep)              # obs = times, var = grid cells (needs anndata)
    g = A.gauges("2026-12-01")              # list of gauge snapshots
    chp = A.feed("2026-12-01", "chp")       # every change of the CHP incident feed

Layout and units are in archive/grid.json. All times are UTC.
"""
import datetime as dt
import glob
import gzip
import json
import os

import numpy as np


class Archive:
    def __init__(self, root):
        self.root = os.path.expanduser(root)
        self.grid = json.load(open(os.path.join(self.root, "grid.json")))
        g = self.grid["analysis"]
        self.ny, self.nx, self.res = g["ny"], g["nx"], g["res"]
        self.lat = g["north"] - (np.arange(self.ny) + 0.5) * self.res
        self.lon = g["west"] + (np.arange(self.nx) + 0.5) * self.res

    def days(self):
        return sorted(os.path.basename(p) for p in glob.glob(os.path.join(self.root, "20??-??-??")))

    def _stack(self, day, sub, key, pattern="*.npz"):
        files = sorted(glob.glob(os.path.join(self.root, day, sub, pattern)))
        times, arrs = [], []
        for f in files:
            stem = os.path.basename(f).split(".")[0]
            hhmmss = stem.split("_")[-1] if sub == "products" else stem.split("_")[0]
            hhmmss = hhmmss.ljust(6, "0")
            times.append(dt.datetime.strptime(day + hhmmss, "%Y-%m-%d%H%M%S").replace(tzinfo=dt.timezone.utc))
            arrs.append(np.load(f)[key].astype(np.float32))
        if not arrs:
            return np.array([], dtype="datetime64[s]"), np.zeros((0, self.ny, self.nx), np.float32)
        return np.array([np.datetime64(t.replace(tzinfo=None), "s") for t in times]), np.stack(arrs)

    def radar(self, *days):
        """2-minute MRMS rain rate (mm/h) on the analysis grid."""
        return _cat([self._stack(d, "radar", "rate") for d in days])

    def radar_wide(self, *days):
        """Same on the wider domain (36.5-32.3N, 122-115W)."""
        return _cat([self._stack(d, "radar_wide", "rate") for d in days])

    def hourly(self, *days):
        """1-h QPE (mm) ending at each hour; gauge-corrected Pass2 where available, else radar-only."""
        out_t, out_a = [], []
        for d in days:
            best = {}
            for f in sorted(glob.glob(os.path.join(self.root, d, "hourly", "*.npz"))):
                hh, src = os.path.basename(f)[:-4].split("_")
                if src == "p2" or hh not in best:
                    best[hh] = f
            for hh in sorted(best):
                out_t.append(np.datetime64(f"{d}T{hh}:00:00", "s"))
                out_a.append(np.load(best[hh])["qpe"].astype(np.float32))
        return np.array(out_t), (np.stack(out_a) if out_a else np.zeros((0, self.ny, self.nx), np.float32))

    def product(self, day, key):
        """FLASH products: key in {'ari', 'ffg', 'crest'}."""
        return self._stack(day, "products", key, f"{key}_*.npz")

    def nowcasts(self, day):
        """[(issue_time, leads_min, rate[L, ny, nx]), ...]"""
        out = []
        for f in sorted(glob.glob(os.path.join(self.root, day, "nowcast", "*.npz"))):
            z = np.load(f)
            t = np.datetime64(f"{day}T{os.path.basename(f)[:2]}:{os.path.basename(f)[2:4]}:{os.path.basename(f)[4:6]}", "s")
            out.append((t, z["leads"], z["rate"].astype(np.float32)))
        return out

    def hrrr(self, day):
        """[(cycle_hour, valid_times, rate[n, ny/3, nx/3]), ...] - native 3 km = analysis grid [1::3, 1::3]."""
        out = []
        for f in sorted(glob.glob(os.path.join(self.root, day, "hrrr", "*.npz"))):
            z = np.load(f)
            out.append((os.path.basename(f)[3:5], np.array([s[:19] for s in z["t"]], dtype="datetime64[s]"), z["rate"].astype(np.float32)))
        return out

    def feed(self, day, name, raw=False):
        """Every recorded change of a JSON feed: [{'t': unix, 'data': ...}, ...].
        Feeds: gauges, chp, alerts, nwps, usgs, flow, lsr, asos, afd, burn. raw=True for raw/vc_gauges."""
        p = os.path.join(self.root, day, "raw" if raw else "feeds", f"{name}.jsonl.gz")
        if not os.path.exists(p):
            return []
        with gzip.open(p, "rt") as f:
            return [json.loads(line) for line in f if line.strip()]

    def gauges(self, day):
        """Long table of gauge readings: (unix_t, id, name, lat, lon, net, {duration: inches})."""
        rows = []
        for snap in self.feed(day, "gauges"):
            for g in snap["data"]["gauges"]:
                rows.append((snap["t"], g["id"], g["name"], g["lat"], g["lon"], g.get("net") or g.get("src"), g["in"]))
        return rows

    def cell_coords(self, keep):
        jj, ii = np.unravel_index(np.flatnonzero(keep), (self.ny, self.nx))
        return self.lat[jj], self.lon[ii]

    def anndata(self, t, M, keep):
        import anndata
        import pandas as pd
        lat, lon = self.cell_coords(keep)
        ad = anndata.AnnData(M.astype(np.float32),
                             obs=pd.DataFrame(index=[str(x) for x in t]),
                             var=pd.DataFrame({"lat": lat, "lon": lon},
                                              index=[f"c{k}" for k in np.flatnonzero(keep)]))
        ad.obsm["time"] = np.asarray(t).astype("datetime64[s]").astype(np.int64)[:, None]
        ad.varm["spatial"] = np.c_[lon, lat]
        return ad


def as_matrix(X, min_valid=1.0):
    """[T, ny, nx] -> ([T, cells], keep_mask[ny, nx]); drops cells missing in more than (1-min_valid) of frames,
    fills remaining gaps with 0."""
    valid = np.isfinite(X).mean(axis=0)
    keep = valid >= min_valid
    M = np.nan_to_num(X[:, keep], nan=0.0)
    return M, keep


def _cat(parts):
    ts = [p[0] for p in parts if len(p[0])]
    xs = [p[1] for p in parts if len(p[0])]
    if not ts:
        return parts[0]
    return np.concatenate(ts), np.concatenate(xs)
