"""Quick-look PCA of the archived 2-minute radar rain rate -> PDF.

    .venv/bin/python tools/pca_report.py archive [coastline.geojson] [out.pdf]

PCA is on log(1 + rain rate in mm/h), centered per cell, so a few downpours
don't dominate. Coastline is optional (Natural Earth ne_10m_coastline.geojson).
"""
import json
import os
import sys

import matplotlib
matplotlib.use("Agg")
import matplotlib.dates as mdates
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.backends.backend_pdf import PdfPages

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import larain_archive as la

root = sys.argv[1] if len(sys.argv) > 1 else "archive"
coast_path = sys.argv[2] if len(sys.argv) > 2 else None
out = sys.argv[3] if len(sys.argv) > 3 else "larain_pca.pdf"

A = la.Archive(root)
g = A.grid["analysis"]
extent = [g["west"], g["east"], g["south"], g["north"]]
days = [d for d in A.days() if os.path.isdir(os.path.join(A.root, d, "radar"))]
t, X = A.radar(*days)
order = np.argsort(t)
t, X = t[order], X[order]
tp = (t - np.timedelta64(8, "h")).astype("datetime64[s]").astype(object)  # PST for plotting
T = len(t)

M, keep = la.as_matrix(X)
L = np.log1p(np.clip(M, 0, None))
mu = L.mean(0)
U, s, Vt = np.linalg.svd(L - mu, full_matrices=False)
var = s ** 2 / (s ** 2).sum()
K = 6
for k in range(K):  # orient: positive loading = more rain where the component is "on"
    if Vt[k].sum() < 0:
        Vt[k] *= -1
        U[:, k] *= -1
scores = U[:, :K] * s[:K]

def to_map(v):
    m = np.full(keep.shape, np.nan, np.float32)
    m[keep] = v
    return m

# accumulation (mm) using each frame's spacing (gaps capped at 10 min)
dts = np.diff(t).astype("timedelta64[s]").astype(float) / 3600
dts = np.r_[np.minimum(dts, 10 / 60), 2 / 60]
accum = np.nansum(np.clip(X, 0, None) * dts[:, None, None], axis=0)
domain_mean = np.nanmean(np.clip(X, 0, None), axis=(1, 2))
wet_frac = (np.nan_to_num(X) > 0.5).mean(axis=(1, 2))

coast = []
if coast_path and os.path.exists(coast_path):
    for f in json.load(open(coast_path))["features"]:
        geom = f["geometry"]
        lines = [geom["coordinates"]] if geom["type"] == "LineString" else geom["coordinates"]
        for ln in lines:
            a = np.array(ln)
            if ((a[:, 0] > extent[0] - 1) & (a[:, 0] < extent[1] + 1) & (a[:, 1] > extent[2] - 1) & (a[:, 1] < extent[3] + 1)).any():
                coast.append(a)

PLACES = [("Santa Barbara", 34.4208, -119.6982), ("Ventura", 34.2747, -119.2905), ("Malibu", 34.0259, -118.7798),
          ("Downtown LA", 34.0522, -118.2437), ("Pasadena", 34.1478, -118.1445), ("Long Beach", 33.7701, -118.1937),
          ("Lancaster", 34.6868, -118.1542), ("Riverside", 33.9806, -117.3755), ("Big Bear", 34.2439, -117.05),
          ("Anaheim", 33.8366, -117.9143), ("Temecula", 33.4936, -117.1484), ("Avalon", 33.3428, -118.3278)]
INK, INK2, GRID = "#1f2328", "#6b7280", "#e5e7eb"
plt.rcParams.update({"font.size": 8.5, "axes.edgecolor": GRID, "axes.labelcolor": INK2, "xtick.color": INK2,
                     "ytick.color": INK2, "axes.titlesize": 10, "axes.titleweight": "bold", "axes.titlecolor": INK,
                     "font.family": "sans-serif"})

def decorate_map(ax, labels=True):
    for a in coast:
        ax.plot(a[:, 0], a[:, 1], color="#111827", lw=0.6, alpha=0.8)
    for name, lat, lon in PLACES:
        ax.plot(lon, lat, "o", ms=2.5, color="#111827", mec="white", mew=0.5)
        if labels:
            ax.text(lon + 0.03, lat + 0.03, name, fontsize=6.5, color="#111827",
                    bbox=dict(boxstyle="round,pad=0.1", fc="white", ec="none", alpha=0.6))
    ax.set_xlim(extent[0], extent[1]); ax.set_ylim(extent[2], extent[3])
    ax.set_aspect(1 / np.cos(np.radians(34.1)))
    ax.tick_params(labelsize=6.5, length=2)

def time_axis(ax):
    ax.xaxis.set_major_locator(mdates.HourLocator(byhour=range(0, 24, 6)))
    ax.xaxis.set_major_formatter(mdates.DateFormatter("%a %-I %p"))
    ax.grid(axis="y", color=GRID, lw=0.6)
    for sp in ("top", "right"):
        ax.spines[sp].set_visible(False)

span = f"{tp[0]:%a %b %-d %-I:%M %p} – {tp[-1]:%a %b %-d %-I:%M %p} PST"
with PdfPages(out) as pdf:
    # page 1: the data
    fig = plt.figure(figsize=(11, 8.5))
    fig.suptitle("LA Rain archive — storm of Nov 30 – Dec 1, 2026: what went into the PCA", x=0.06, ha="left",
                 fontsize=14, fontweight="bold", color=INK)
    fig.text(0.06, 0.925, f"NOAA MRMS 2-minute rain rate · {T} frames · {span} · grid {g['ny']}×{g['nx']} at 0.01° "
             f"({int(keep.sum()):,} cells used)", color=INK2, fontsize=9)
    ax = fig.add_axes([0.06, 0.36, 0.6, 0.53])
    im = ax.imshow(accum / 25.4, extent=extent, origin="upper", cmap="Blues",
                   vmin=0, vmax=np.nanpercentile(accum / 25.4, 99.5), interpolation="nearest")
    decorate_map(ax)
    ax.set_title("Storm total so far (radar estimate)", loc="left")
    cb = fig.colorbar(im, ax=ax, fraction=0.03, pad=0.02); cb.set_label("inches", color=INK2); cb.outline.set_visible(False)
    ax2 = fig.add_axes([0.74, 0.62, 0.23, 0.25])
    ax2.hist(accum[np.isfinite(accum)].ravel() / 25.4, bins=60, color="#3b82f6", edgecolor="white", linewidth=0.3)
    ax2.set_title("Distribution of storm totals", loc="left"); ax2.set_xlabel("inches"); ax2.set_ylabel("grid cells")
    for sp in ("top", "right"):
        ax2.spines[sp].set_visible(False)
    ax2.text(0.98, 0.95, f"max {np.nanmax(accum) / 25.4:.1f} in\nmedian {np.nanmedian(accum) / 25.4:.2f} in",
             transform=ax2.transAxes, ha="right", va="top", fontsize=8, color=INK)
    ax3 = fig.add_axes([0.06, 0.07, 0.88, 0.2])
    ax3.plot(tp, domain_mean, color="#2563eb", lw=1.6)
    ax3.set_ylabel("mean rain rate, mm/h", color=INK2)
    ax3.set_title("Domain-average rain rate (blue) and fraction of the area with rain > 0.5 mm/h (gray)", loc="left")
    time_axis(ax3)
    ax3b = ax3.twinx()
    ax3b.fill_between(tp, wet_frac * 100, color="#9ca3af", alpha=0.25, lw=0)
    ax3b.set_ylim(0, 100); ax3b.set_ylabel("% area wet", color=INK2)
    for sp in ("top",):
        ax3b.spines[sp].set_visible(False)
    gaps = np.where(np.diff(t).astype("timedelta64[s]").astype(int) > 600)[0]
    for i in gaps:
        ax3.axvspan(tp[i], tp[i + 1], color="#fca5a5", alpha=0.4, lw=0)
    if len(gaps):
        ax3.text(0.01, 0.92, f"{len(gaps)} gap(s) > 10 min shaded red", transform=ax3.transAxes, fontsize=7, color="#b91c1c")
    pdf.savefig(fig); plt.close(fig)

    # page 2: variance explained + PC1/PC2 trajectory
    fig = plt.figure(figsize=(11, 8.5))
    fig.suptitle("PCA of log(1 + rain rate): how many patterns explain the storm?", x=0.06, ha="left",
                 fontsize=14, fontweight="bold", color=INK)
    fig.text(0.06, 0.925, f"Rows = {T} time points, columns = {int(keep.sum()):,} grid cells, each cell centered over time.",
             color=INK2, fontsize=9)
    ax = fig.add_axes([0.07, 0.12, 0.38, 0.72])
    n = 20
    ax.bar(np.arange(1, n + 1), var[:n] * 100, color="#3b82f6", width=0.75)
    ax.plot(np.arange(1, n + 1), np.cumsum(var[:n]) * 100, color=INK, lw=1.6, marker="o", ms=3)
    ax.text(1.6, var[0] * 100 - 2, f"PC1 {var[0] * 100:.1f}%", fontsize=8, color=INK)
    ax.text(2.6, var[1] * 100 + 2, f"PC2 {var[1] * 100:.1f}% · PC3 {var[2] * 100:.1f}%", fontsize=8, color=INK)
    ax.set_xlabel("principal component"); ax.set_ylabel("% of variance (bars) · cumulative % (line)")
    ax.set_ylim(0, 100); ax.set_xticks(range(1, n + 1, 2))
    ax.grid(axis="y", color=GRID, lw=0.6)
    for sp in ("top", "right"):
        ax.spines[sp].set_visible(False)
    ax.set_title("Variance explained", loc="left")
    ax = fig.add_axes([0.55, 0.12, 0.4, 0.72])
    hrs = (t - t[0]).astype("timedelta64[s]").astype(float) / 3600
    ax.plot(scores[:, 0], scores[:, 1], color=GRID, lw=0.8, zorder=1)
    sc = ax.scatter(scores[:, 0], scores[:, 1], c=hrs, cmap="viridis", s=7, zorder=2, linewidths=0)
    cb = fig.colorbar(sc, ax=ax, fraction=0.04, pad=0.02); cb.set_label(f"hours since {tp[0]:%a %-I:%M %p} PST", color=INK2)
    cb.outline.set_visible(False)
    ax.set_xlabel("PC1 score"); ax.set_ylabel("PC2 score")
    ax.set_title("The storm's path through PC1–PC2 space", loc="left")
    ax.grid(color=GRID, lw=0.6)
    for sp in ("top", "right"):
        ax.spines[sp].set_visible(False)
    pdf.savefig(fig); plt.close(fig)

    # pages 3-4: loadings + scores
    for page in range(2):
        fig = plt.figure(figsize=(11, 8.5))
        fig.suptitle(f"Principal components {3 * page + 1}–{3 * page + 3}: spatial pattern (top) and when it was active (bottom)",
                     x=0.06, ha="left", fontsize=14, fontweight="bold", color=INK)
        fig.text(0.06, 0.925, "Red = cells that get wetter when the component's score is positive, blue = drier; "
                 "white = no association.", color=INK2, fontsize=9)
        for j in range(3):
            k = 3 * page + j
            ax = fig.add_axes([0.06 + j * 0.32, 0.42, 0.27, 0.46])
            m = to_map(Vt[k])
            lim = np.nanpercentile(np.abs(m), 99)
            im = ax.imshow(m, extent=extent, origin="upper", cmap="RdBu_r", vmin=-lim, vmax=lim, interpolation="nearest")
            decorate_map(ax, labels=(j == 0))
            ax.set_title(f"PC{k + 1} · {var[k] * 100:.1f}% of variance", loc="left")
            cb = fig.colorbar(im, ax=ax, orientation="horizontal", fraction=0.05, pad=0.08)
            cb.outline.set_visible(False); cb.ax.tick_params(labelsize=6); cb.set_label("loading", color=INK2, fontsize=7)
            axs = fig.add_axes([0.085 + j * 0.32, 0.08, 0.245, 0.22])
            axs.axhline(0, color=INK2, lw=0.6)
            axs.plot(tp, scores[:, k], color="#dc2626" if k == 0 else "#2563eb", lw=1.3)
            time_axis(axs)
            axs.xaxis.set_major_locator(mdates.HourLocator(byhour=[0, 12]))
            axs.xaxis.set_major_formatter(mdates.DateFormatter("%a %-I%p"))
            axs.set_ylabel(f"PC{k + 1} score", color=INK2)
        pdf.savefig(fig); plt.close(fig)

    # page 5: contrastive PCA (rhoPCA): observed radar (target) vs HRRR forecasts (background)
    hh = sorted(__import__("glob").glob(os.path.join(A.root, "*", "hrrr_hist", "*.npz")))
    if hh:
        import warnings
        from scipy.linalg import eigh
        ALPHA = 0.2  # shrinkage of the background covariance toward a scaled identity
        B = 5  # 3 km HRRR cells -> 15 km blocks
        def coarse3(a):          # [.., 171, 316] 1 km -> [.., 57, 105] matching HRRR [1::3, 1::3]
            ny3, nx3 = a.shape[-2] // 3, a.shape[-1] // 3
            return np.nanmean(a[..., :ny3 * 3, :nx3 * 3].reshape(*a.shape[:-2], ny3, 3, nx3, 3), axis=(-3, -1))
        def coarseB(a):
            ny, nx = a.shape[-2] // B, a.shape[-1] // B
            return np.nanmean(a[..., :ny * B, :nx * B].reshape(*a.shape[:-2], ny, B, nx, B), axis=(-3, -1))
        # target: radar averaged into the same 15-min windows HRRR forecasts
        tsec = t.astype("datetime64[s]").astype(np.int64)
        wend = (np.ceil(tsec / 900) * 900).astype(np.int64)
        tw, Xw = [], []
        for w in np.unique(wend):
            sel = wend == w
            if sel.sum() >= 5:
                tw.append(w); Xw.append(np.nanmean(np.clip(X[sel], 0, None), axis=0))
        tw = np.array(tw); Xt = coarseB(coarse3(np.stack(Xw)))
        # background: HRRR 15-min forecasts (lead 15-180 min) valid inside the same period
        hb_t, hb_lead, hb = [], [], []
        for f in hh:
            z = np.load(f)
            for ts, ld, a in zip(z["t"], z["lead_min"], z["rate"]):
                v = np.datetime64(str(ts)[:19], "s").astype(np.int64)
                if tw[0] <= v <= tw[-1]:
                    hb_t.append(v); hb_lead.append(int(ld)); hb.append(a.astype(np.float32))
        Xb = coarseB(np.stack(hb)); hb_t = np.array(hb_t); hb_lead = np.array(hb_lead)
        nyB, nxB = Xt.shape[1:]
        Lt = np.log1p(Xt.reshape(len(Xt), -1)); Lb = np.log1p(Xb.reshape(len(Xb), -1))
        # rhoPCA (pachterlab/rhopca): standardize each group, then eigh(Sigma_t, Sigma_b) - plus shrinkage
        zs = lambda a: np.nan_to_num((a - a.mean(0)) / a.std(0))
        Zt, Zb = zs(Lt), zs(Lb)
        St, Sb = np.cov(Zt, rowvar=False), np.cov(Zb, rowvar=False)
        pB = Sb.shape[0]
        Sb = (1 - ALPHA) * Sb + ALPHA * np.trace(Sb) / pB * np.eye(pB)
        ev, V = eigh(St, Sb)
        o = np.argsort(ev)[::-1][:3]
        class rp: pass
        rp.eigvals, rp.loadings = ev[o], V[:, o] * np.sqrt(ev[o])
        rp.target_proj, rp.background_proj = Zt @ V[:, o], Zb @ V[:, o]
        bextent = [g["west"], g["west"] + nxB * B * 3 * g["res"], g["north"] - nyB * B * 3 * g["res"], g["north"]]
        tpw = (tw.astype("datetime64[s]") - np.timedelta64(8, "h")).astype(object)
        tpb = (hb_t.astype("datetime64[s]") - np.timedelta64(8, "h")).astype(object)
        fig = plt.figure(figsize=(11, 8.5))
        fig.suptitle("Contrastive PCA (ρPCA): rain patterns the radar saw that the HRRR forecast didn't",
                     x=0.06, ha="left", fontsize=14, fontweight="bold", color=INK)
        fig.text(0.06, 0.925, f"Target = observed radar ({len(Lt)} 15-min windows) · background = HRRR forecasts for the same windows, "
                 f"15–180 min ahead ({len(Lb)} fields, {len(hh)} runs)\nlog(1 + mm/h) on {nyB}×{nxB} blocks of ~15 km. ",
                 color=INK2, fontsize=8.5)
        fig.text(0.06, 0.880, "Each component maximizes radar variance ÷ HRRR variance (ρPCA; Carilli, Jackson & Pachter). "
                 "λ = how many times more variance the radar has along it.", color=INK2, fontsize=8.5)
        fig.text(0.06, 0.02, f"Background covariance shrunk {ALPHA:.0%} toward a scaled identity: without it the HRRR covariance is near-singular "
                 "(overlapping runs are highly autocorrelated)\nand the components become checkerboard noise. "
                 "Each group is standardized per cell, as in rhoPCA, so this contrasts correlation structure, not rain amounts.", color=INK2, fontsize=7, wrap=True)
        for j in range(3):
            v = rp.loadings[:, j].real.copy()
            pt, pb = rp.target_proj[:, j].real.copy(), rp.background_proj[:, j].real.copy()
            if v.sum() < 0:
                v, pt, pb = -v, -pt, -pb
            ax = fig.add_axes([0.06 + j * 0.32, 0.40, 0.27, 0.44])
            m = v.reshape(nyB, nxB); lim = np.nanmax(np.abs(m))
            im = ax.imshow(m, extent=bextent, origin="upper", cmap="RdBu_r", vmin=-lim, vmax=lim, interpolation="nearest")
            decorate_map(ax, labels=(j == 0))
            ax.set_title(f"ρPC{j + 1} · λ = {rp.eigvals[j].real:.1f}", loc="left")
            cb = fig.colorbar(im, ax=ax, orientation="horizontal", fraction=0.05, pad=0.08)
            cb.outline.set_visible(False); cb.ax.tick_params(labelsize=6); cb.set_label("loading", color=INK2, fontsize=7)
            axs = fig.add_axes([0.085 + j * 0.32, 0.08, 0.245, 0.22])
            axs.scatter(tpb, pb, s=4, color="#9ca3af", linewidths=0, label="HRRR forecasts")
            axs.plot(tpw, pt, color="#dc2626", lw=1.3, label="radar")
            time_axis(axs)
            axs.xaxis.set_major_locator(mdates.HourLocator(byhour=[0, 12]))
            axs.xaxis.set_major_formatter(mdates.DateFormatter("%a %-I%p"))
            axs.set_ylabel(f"ρPC{j + 1} score", color=INK2)
            if j == 0:
                axs.legend(frameon=False, fontsize=7, loc="upper left", markerscale=2)
        pdf.savefig(fig); plt.close(fig)

print(f"wrote {out}: {T} frames, {int(keep.sum())} cells, variance explained PC1-6 =",
      " ".join(f"{v * 100:.1f}%" for v in var[:6]))
