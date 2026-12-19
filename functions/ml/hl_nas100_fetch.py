"""Collect NAS100 bars from Hyperliquid (xyz:XYZ100), the venue MFP's composite NAS100 prices off.

Hyperliquid only serves the newest 5,000 candles per interval (1m ≈ 3.5 days), so this
script has to run at least every couple of days to keep an unbroken 1m record. Each run
merges whatever the API still has into monthly parquet partitions:

    data/hyperliquid/NAS100/<interval>/YYYY-MM.parquet
    columns: time (UTC epoch s, bar start), open, high, low, close, volume (units), trades

Only closed bars are stored; a bar already on disk is replaced by the newer copy. This is
execution-side data (MFP fills, the NQ−NAS100 gap, perp slippage). Signals stay on NQ.

The Azure timer ScheduledNas100Bars saves the same bars every 6 hours to the private blob
container nas100-bars (NAS100/<interval>/YYYY-MM.json.gz, gzipped JSON
{"v":1,"symbol":"NAS100","coin":"xyz:XYZ100","interval":..,"bars":[[t,o,h,l,c,volume,trades],..]}),
so this Mac no longer has to be on. --pull downloads every blob with the az CLI (key looked
up by az under your login), validates all of them before merging any, merges them into the
partitions above, then runs the normal update so the newest bars come straight from
Hyperliquid. If az is missing, not logged in, or the container is missing or empty, no local
file is touched, the normal update still runs, and the exit code is 1.

    python hl_nas100_fetch.py            # update all intervals
    python hl_nas100_fetch.py --check    # coverage report only, no download
    python hl_nas100_fetch.py --pull     # merge the Azure copy first, then update
                                         # (--account, default $NAS100_STORAGE_ACCOUNT or marketdatastorage37180)
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

ML = Path(__file__).resolve().parent
OUT = ML / "data" / "hyperliquid" / "NAS100"
API = "https://api.hyperliquid.xyz/info"
COIN = "xyz:XYZ100"
INTERVALS = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600, "1d": 86400}
COLS = ["time", "open", "high", "low", "close", "volume", "trades"]
DTYPES = {"time": "int64", "open": "float64", "high": "float64", "low": "float64",
          "close": "float64", "volume": "float64", "trades": "int64"}

CONTAINER = "nas100-bars"
DEFAULT_ACCOUNT = "marketdatastorage37180"
BLOB_NAME = re.compile(r"^NAS100/(?P<interval>[0-9a-z]+)/(?P<month>\d{4}-\d{2})\.json\.gz$")
AZ_TIMEOUT_S = 900


def candles(interval: str, start_ms: int, end_ms: int) -> list[dict]:
    body = json.dumps({"type": "candleSnapshot",
                       "req": {"coin": COIN, "interval": interval, "startTime": start_ms, "endTime": end_ms}}).encode()
    req = urllib.request.Request(API, data=body, headers={"Content-Type": "application/json"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except Exception as e:  # network blips, 429s
            if attempt == 3:
                raise
            print(f"  {interval}: {e}; retrying", file=sys.stderr)
            time.sleep(2 ** attempt * 5)
    return []


def to_frame(rows: list[dict], now_ms: int) -> pd.DataFrame:
    closed = [r for r in rows if r["T"] < now_ms]  # T = last ms of the bar
    df = pd.DataFrame({
        "time": [r["t"] // 1000 for r in closed],
        "open": [float(r["o"]) for r in closed],
        "high": [float(r["h"]) for r in closed],
        "low": [float(r["l"]) for r in closed],
        "close": [float(r["c"]) for r in closed],
        "volume": [float(r["v"]) for r in closed],
        "trades": [int(r["n"]) for r in closed],
    }, columns=COLS)
    return df.astype({"time": "int64", "trades": "int64"})


def month_key(t: pd.Series) -> pd.Series:
    return pd.to_datetime(t, unit="s", utc=True).dt.strftime("%Y-%m")


def load(interval: str) -> pd.DataFrame:
    files = sorted((OUT / interval).glob("*.parquet"))
    if not files:
        return pd.DataFrame(columns=COLS).astype({"time": "int64"})
    return pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)


def merge(interval: str, new: pd.DataFrame) -> tuple[int, int]:
    """Write new bars into their monthly partitions. Returns (bars added, bars replaced)."""
    d = OUT / interval
    d.mkdir(parents=True, exist_ok=True)
    added = replaced = 0
    for key, part in new.groupby(month_key(new["time"])):
        f = d / f"{key}.parquet"
        old = pd.read_parquet(f) if f.exists() else pd.DataFrame(columns=COLS).astype({"time": "int64"})
        overlap = old["time"].isin(part["time"])
        added += len(part) - int(overlap.sum())
        replaced += int(overlap.sum())
        out = (pd.concat([old[~overlap], part], ignore_index=True)
               .sort_values("time").reset_index(drop=True))
        tmp = f.with_suffix(".tmp")
        out.to_parquet(tmp, index=False)
        tmp.replace(f)
    return added, replaced


def coverage(interval: str) -> str:
    df = load(interval)
    if df.empty:
        return f"{interval:>3}: no data"
    step = INTERVALS[interval]
    t = df["time"].sort_values().to_numpy()
    expected = (t[-1] - t[0]) // step + 1
    gaps = (t[1:] - t[:-1]) // step - 1
    worst = int(gaps.max()) if len(gaps) else 0
    fmt = lambda s: datetime.fromtimestamp(int(s), timezone.utc).strftime("%Y-%m-%d %H:%M")
    return (f"{interval:>3}: {len(t):>7,} bars  {fmt(t[0])} → {fmt(t[-1])} UTC  "
            f"coverage {len(t) / expected:6.1%}  longest gap {worst} bars")


def update() -> None:
    now_ms = int(time.time() * 1000)
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    for interval, step in INTERVALS.items():
        have = load(interval)
        start_ms = 0 if have.empty else (int(have["time"].max()) - step) * 1000  # re-fetch last bar
        new = to_frame(candles(interval, start_ms, now_ms), now_ms)
        if new.empty:
            print(f"{stamp} {interval}: nothing new")
            continue
        added, replaced = merge(interval, new)
        lost = ""
        if not have.empty and new["time"].min() > int(have["time"].max()) + step:
            lost = f"  WARNING: hole {int(have['time'].max())}→{int(new['time'].min())} (ran too late, bars expired)"
        print(f"{stamp} {interval}: +{added} new, {replaced} refreshed{lost}")


class PullError(Exception):
    """--pull could not get a clean copy of the Azure bars; nothing local was changed."""


_SECRETISH = re.compile(r"(AccountKey=|SharedAccessSignature=|sig=)[^;&\s]+|[A-Za-z0-9+/]{40,}={0,2}", re.I)


def _az_hint(stderr: str) -> str:
    """One short, redacted line explaining an az failure (never az's full output)."""
    s = stderr or ""
    low = s.lower()
    if "az login" in low or "no subscription found" in low or "aadsts" in low:
        return "az is not logged in; run 'az login' and retry"
    if "containernotfound" in low or "container does not exist" in low:
        return f"container {CONTAINER} does not exist yet (has the Azure timer been deployed?)"
    if "authorizationfailed" in low or "authorizationpermissionmismatch" in low:
        return "your az login may not read this storage account's keys"
    if "resourcenotfound" in low or "was not found" in low or "storageaccountnotfound" in low:
        return "storage account not found under your az login (check --account)"
    lines = [ln.strip() for ln in s.splitlines() if ln.strip()]
    first = next((ln for ln in lines if "error" in ln.lower()), lines[0] if lines else "no message")
    return "az said: " + _SECRETISH.sub("[redacted]", first)[:200]


def az_download(account: str, dest: Path) -> None:
    """Download every NAS100/* blob of the container into dest. The key never passes through here."""
    cmd = ["az", "storage", "blob", "download-batch",
           "--account-name", account, "--auth-mode", "key",
           "--source", CONTAINER, "--destination", str(dest),
           "--pattern", "NAS100/*",
           "--only-show-errors", "--no-progress", "--output", "none"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL,
                           timeout=AZ_TIMEOUT_S)
    except FileNotFoundError:
        raise PullError("az CLI not found; install it (brew install azure-cli) and run 'az login'") from None
    except subprocess.TimeoutExpired:
        raise PullError(f"az download timed out after {AZ_TIMEOUT_S} s") from None
    if r.returncode != 0:
        raise PullError(f"az could not download {CONTAINER} from {account}: {_az_hint(r.stderr)}")


def _is_real(x) -> bool:
    if not isinstance(x, (int, float)) or isinstance(x, bool):
        return False
    try:
        return math.isfinite(float(x))
    except OverflowError:
        return False


def _is_int(x, lo: int = 0, hi: int = 2 ** 63 - 1) -> bool:
    return isinstance(x, int) and not isinstance(x, bool) and lo <= x <= hi


def decode_blob(name: str, data: bytes) -> tuple[str, pd.DataFrame]:
    """Decode and validate one blob against the storage contract. Raises ValueError."""
    m = BLOB_NAME.match(name)
    if not m or m["interval"] not in INTERVALS:
        raise ValueError("unexpected blob name")
    interval, month = m["interval"], m["month"]
    try:
        doc = json.loads(gzip.decompress(data).decode("utf-8"))
    except Exception as e:  # bad gzip (OSError, zlib.error, EOFError), bad UTF-8 or JSON
        raise ValueError(f"not gzipped JSON ({type(e).__name__})") from None
    if not isinstance(doc, dict):
        raise ValueError("body is not a JSON object")
    if doc.get("v") != 1:
        raise ValueError(f"unsupported version v={doc.get('v')!r}")
    if doc.get("symbol") != "NAS100":
        raise ValueError(f"symbol {doc.get('symbol')!r} is not NAS100")
    if doc.get("interval") != interval:
        raise ValueError(f"interval {doc.get('interval')!r} does not match the blob path ({interval})")
    bars = doc.get("bars")
    if not isinstance(bars, list):
        raise ValueError("bars is not a list")
    prev = None
    for i, b in enumerate(bars):
        if not isinstance(b, list) or len(b) != len(COLS):
            raise ValueError(f"bar {i} does not have {len(COLS)} columns")
        t, *vals, trades = b
        if not _is_int(t, 0, 4_102_444_800) or not _is_int(trades) or not all(_is_real(v) for v in vals):
            raise ValueError(f"bar {i} has a bad value")
        if datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m") != month:
            raise ValueError(f"bar {i} (t={t}) is outside month {month}")
        if prev is not None and t <= prev:
            raise ValueError(f"bar {i} is not sorted or is a duplicate (t={t})")
        prev = t
    return interval, pd.DataFrame(bars, columns=COLS).astype(DTYPES)


def read_blobs(root: Path) -> dict[str, pd.DataFrame]:
    """Every downloaded blob, validated before any is used. Raises PullError on the first bad set."""
    files = sorted(p for p in root.rglob("*") if p.is_file())
    if not files:
        raise PullError(f"container {CONTAINER} has no NAS100 blobs yet")
    frames: dict[str, list[pd.DataFrame]] = {}
    bad = []
    for f in files:
        name = f.relative_to(root).as_posix()
        try:
            interval, df = decode_blob(name, f.read_bytes())
        except ValueError as e:
            bad.append(f"{name}: {e}")
            continue
        except Exception as e:  # anything else a hostile blob could trigger
            bad.append(f"{name}: {type(e).__name__}")
            continue
        frames.setdefault(interval, []).append(df)
    if bad:
        more = f" (+{len(bad) - 3} more)" if len(bad) > 3 else ""
        raise PullError(f"{len(bad)} malformed blob(s), nothing merged: " + "; ".join(bad[:3]) + more)
    return {i: (pd.concat(dfs, ignore_index=True).sort_values("time").reset_index(drop=True)
                .astype(DTYPES))
            for i, dfs in frames.items()}


def pull(account: str) -> None:
    """Merge the Azure copy of the bars into the local partitions. Raises PullError, touching nothing."""
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    with tempfile.TemporaryDirectory(prefix="nas100-pull-") as tmp:
        az_download(account, Path(tmp))
        frames = read_blobs(Path(tmp))
    for interval in INTERVALS:
        df = frames.get(interval)
        if df is None or df.empty:
            print(f"{stamp} pull {interval}: no bars in Azure")
            continue
        added, replaced = merge(interval, df)
        print(f"{stamp} pull {interval}: +{added} new, {replaced} refreshed")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="print coverage only")
    ap.add_argument("--pull", action="store_true",
                    help=f"merge the bars saved in Azure container {CONTAINER} first, then update")
    ap.add_argument("--account", default=os.environ.get("NAS100_STORAGE_ACCOUNT", DEFAULT_ACCOUNT),
                    help="storage account for --pull (default: $NAS100_STORAGE_ACCOUNT or %(default)s)")
    a = ap.parse_args(argv)
    if a.pull and a.check:
        ap.error("--pull and --check cannot be used together")
    code = 0
    if a.pull:
        try:
            pull(a.account)
        except PullError as e:
            print(f"pull failed, local bars unchanged: {e}", file=sys.stderr)
            code = 1
    if not a.check:
        update()
    for interval in INTERVALS:
        print(coverage(interval))
    return code


if __name__ == "__main__":
    sys.exit(main())
