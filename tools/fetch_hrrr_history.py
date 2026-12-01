"""Fetch HRRR 15-min precipitation forecasts (leads 0-3 h) for a past period onto the archive grid.
    .venv/bin/python tools/fetch_hrrr_history.py archive 20261130T02 20261201T16
Writes archive/YYYY-MM-DD/hrrr_hist/cycHH.npz with t (valid end, ISO), lead_min, rate [n, ny/3, nx/3] mm/h."""
import datetime as dt
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server as S

root = sys.argv[1]
S.grid_meta.update(json.load(open(os.path.join(root, "grid.json")))["analysis"])
fi, fj = S.hrrr_indices()
c0 = dt.datetime.strptime(sys.argv[2], "%Y%m%dT%H").replace(tzinfo=dt.timezone.utc)
c1 = dt.datetime.strptime(sys.argv[3], "%Y%m%dT%H").replace(tzinfo=dt.timezone.utc)
cycles = []
c = c0
while c <= c1:
    cycles.append(c)
    c += dt.timedelta(hours=1)


def do_cycle(cyc):
    out = os.path.join(root, f"{cyc:%Y-%m-%d}", "hrrr_hist", f"cyc{cyc:%H}.npz")
    if os.path.exists(out):
        return cyc, "have"
    ts, leads, arrs = [], [], []
    for ff in (1, 2, 3):
        base = f"{S.HRRR_URL}/hrrr.{cyc:%Y%m%d}/conus/hrrr.t{cyc:%H}z.wrfsubhf{ff:02d}.grib2"
        try:
            lines = S.fetch(base + ".idx", timeout=30).splitlines()
        except Exception as e:
            return cyc, f"no idx f{ff}: {e}"
        for i, ln in enumerate(lines):
            m = re.search(r":APCP:surface:(\d+)-(\d+) min acc fcst", ln)
            if m and int(m.group(2)) - int(m.group(1)) == 15 and i + 1 < len(lines):
                a, b = int(ln.split(":")[1]), int(lines[i + 1].split(":")[1]) - 1
                raw = S.fetch(base, binary=True, timeout=60, headers={"Range": f"bytes={a}-{b}"})
                arr = S._hrrr_worker(raw, fi, fj) * 4.0
                ts.append((cyc + dt.timedelta(minutes=int(m.group(2)))).isoformat())
                leads.append(int(m.group(2)))
                arrs.append(arr[1::3, 1::3].astype(np.float16))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    np.savez_compressed(out, t=np.array(ts), lead_min=np.array(leads, np.int16), rate=np.stack(arrs))
    return cyc, len(ts)


with ThreadPoolExecutor(6) as ex:
    for cyc, r in ex.map(do_cycle, cycles):
        print(f"{cyc:%Y-%m-%d %HZ}", r, flush=True)
