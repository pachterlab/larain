"""One-off: fill the research archive with 2-minute MRMS rain-rate frames from NOAA's AWS archive.
Usage (on the server, as larain, from /opt/larain):  nice -n 19 .venv/bin/python tools/backfill_archive.py START END
START/END as YYYYmmddTHHMM (UTC). Skips frames already archived."""
import datetime as dt
import os
import re
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import numpy as np
import server as S

start = dt.datetime.strptime(sys.argv[1], "%Y%m%dT%H%M").replace(tzinfo=dt.timezone.utc)
end = dt.datetime.strptime(sys.argv[2], "%Y%m%dT%H%M").replace(tzinfo=dt.timezone.utc)
keys = []
d = start.date()
while d <= end.date():
    prefix = f"CONUS/PrecipRate_00.00/{d:%Y%m%d}/"
    token = None
    while True:
        q = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
        if token:
            q["continuation-token"] = token
        xml = S.fetch("https://noaa-mrms-pds.s3.amazonaws.com/?" + urllib.parse.urlencode(q))
        keys += re.findall(r"<Key>([^<]+)</Key>", xml)
        m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", xml)
        if not m:
            break
        token = m.group(1)
    d += dt.timedelta(days=1)


def ktime(k):
    m = re.search(r"_(\d{8}-\d{6})\.grib2\.gz$", k)
    return dt.datetime.strptime(m.group(1), "%Y%m%d-%H%M%S").replace(tzinfo=dt.timezone.utc) if m else None


todo = [(ktime(k), k) for k in keys if ktime(k) and start <= ktime(k) <= end]
f16 = S.Archive._f16
n = 0
for t, k in todo:
    a = os.path.join(S.ARCHIVE, f"{t:%Y-%m-%d}/radar/{t:%H%M%S}.npz")
    w = os.path.join(S.ARCHIVE, f"{t:%Y-%m-%d}/radar_wide/{t:%H%M%S}.npz")
    if os.path.exists(a) and os.path.exists(w):
        continue
    if shutil_free := __import__("shutil").disk_usage(S.ARCHIVE).free < S.ARCHIVE_MIN_FREE:
        sys.exit("disk getting full, stopping")
    try:
        raw = S.fetch(f"https://noaa-mrms-pds.s3.amazonaws.com/{k}", binary=True, timeout=90)
        crop, valid, meta, pad = S._decode_worker(raw, want_pad=True)
    except Exception as e:
        print("fail", k, e, flush=True)
        continue
    os.makedirs(os.path.dirname(a), exist_ok=True)
    os.makedirs(os.path.dirname(w), exist_ok=True)
    if not os.path.exists(a):
        np.savez_compressed(a, rate=f16(crop))
    if not os.path.exists(w):
        np.savez_compressed(w, rate=f16(pad[0]), offset=np.array(pad[1], np.int32))
    n += 1
    if n % 50 == 0:
        print(f"{n}/{len(todo)} {t:%Y-%m-%d %H:%M}", flush=True)
print("done", n, "of", len(todo))
