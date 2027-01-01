"""Forward log of the frozen vol-premium trade (delta_hedge.FORWARD_SPEC): what was sold each day, never what it made.

delta_hedge.py --forward scores the spec once, on its first min_sessions traded sessions from 2026-09-28. Until then any
P&L is an early look that spends the test, so this log does not hide the P&L: it never computes it. Each finished session
gets one row with the 09:35 ET straddle the spec sells (strike, both legs' quotes, credit at the bid, commission) and a
fingerprint of the day's quote file and of the code that will score it. Everything after the 09:35 bar is dropped before
anything is calculated (test_vol_forward_log.py changes the afternoon and checks that no logged value moves).

What the log is for:
  - the count: how many of the sessions the verdict needs have traded, and about when the last one comes;
  - holes: a session whose quotes are missing is noticed now, not at the end;
  - proof: --verify compares every quote file with its fingerprint and names downloaded sessions that were never logged,
    so the data scored at the end is the data logged.

Two rare cases where the score can still differ from a row: a leg quoted with bid above ask at 09:35 (marked in `note`; the
scorer fills it from the next good bar), and a day whose implied vol can't be computed from any bar (the scorer drops it).

Each run first fetches the missing days with thetadata_fetch.py (QQQ open interest and 5-minute quotes), then logs them.
It only asks for days before today (ET), so a session is logged from the next day on. It can be run as often as you
like, and catches up after any gap: ThetaData's history does not expire. ThetaData-derived: the log stays under data/
(gitignored), like the quotes.

    cd functions/ml && ../../.venv/bin/python -B vol_forward_log.py              # fetch, log, show the count
    cd functions/ml && ../../.venv/bin/python -B vol_forward_log.py --no-fetch   # only log what is on disk
    cd functions/ml && ../../.venv/bin/python -B vol_forward_log.py --verify     # are the logged files unchanged?
    cd functions/ml && ../../.venv/bin/python -B vol_forward_log.py --schedule   # macOS: run it every 6 hours from now on
    cd functions/ml && ../../.venv/bin/python -B vol_forward_log.py --unschedule

Output: data/delta_hedge/forward_sessions.csv, one row per session, append-only.
Exit codes: 0 ok, 1 the fetch failed or left days out (what is on disk is still logged), 2 another run is going, 3 --verify found a changed,
missing or unlogged file.
"""
from __future__ import annotations

import argparse
import contextlib
import csv
import fcntl
import hashlib
import json
import os
import plistlib
import shutil
import signal
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

import delta_hedge as dh

HERE = Path(__file__).resolve().parent
LOG = dh.OUT_DIR / "forward_sessions.csv"
CODE = ("delta_hedge.py", "greeks.py")  # what will compute the P&L at the end, with the two constants in code_hash
COLS = ["date", "status", "note", "spot_0935", "strike", "call_bid", "call_ask", "put_bid", "put_ask", "credit_bid", "credit_mid",
        "spread_usd", "fee", "file_sha256", "code_sha256", "spec_hash", "logged_at"]
AGENT = "com.gammaflow.vol-forward-log"
EVERY_S = 6 * 3600
FETCH_LIMIT_S = 2 * 3600  # the ThetaData client has no deadline: a connection lost while the Mac slept would hang for good


def sha256(*paths: Path) -> str:
    h = hashlib.sha256()
    for p in paths:
        h.update(p.read_bytes())
    return h.hexdigest()


def code_hash() -> str:
    """Fingerprint of the scoring code. The rate and the IV floor come from the live GEX calculator, which changes for its
    own reasons, so their values are hashed instead of that file."""
    h = hashlib.sha256(sha256(*(HERE / f for f in CODE)).encode())
    h.update(json.dumps({"RISK_FREE_RATE": dh.RISK_FREE_RATE, "MIN_IV": dh.MIN_IV}, sort_keys=True).encode())
    return h.hexdigest()


@contextlib.contextmanager
def only_run():
    """Yields False when another vol_forward_log.py is fetching or logging: two at once would log each session twice."""
    dh.OUT_DIR.mkdir(parents=True, exist_ok=True)
    with (dh.OUT_DIR / ".forward_log.lock").open("w") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)  # released by the system when this process ends, however it ends
        except BlockingIOError:
            yield False
        else:
            yield True


def part(symbol: str, day: str) -> Path:
    return dh.IV_ROOT / f"symbol={symbol}" / f"date={day}" / "part.parquet"


def entry_quote(df: pd.DataFrame, day: str) -> dict:
    """The spec's 09:35 sale out of one day's quotes: {"status": "traded", strike, quotes, credit} or {"status": why not}.
    The same choice as delta_hedge.load_day for dte 0 (nearest strike to spot with both legs quoted)."""
    df = df[pd.to_datetime(df["expiration"]).dt.strftime("%Y-%m-%d") == day]
    if df.empty:
        return {"status": "no same-day expiry"}
    df = df[df["timestamp"].dt.tz_convert(dh.ET) == pd.Timestamp(f"{day} {dh.ENTRY}", tz=dh.ET)]  # nothing later is used
    if df.empty:
        return {"status": "no 09:35 bar in the quotes"}
    q = df[(df["bid"] > 0) & (df["ask"] > 0)]
    spot = q["underlying_price"].median()
    both = q.groupby("strike")["right"].nunique()
    both = both.index[both == 2].to_numpy()
    if not np.isfinite(spot) or spot <= 0 or both.size == 0:
        return {"status": "no strike quoted at 09:35"}
    strike = float(both[np.argmin(np.abs(both - spot))])
    leg = q[q["strike"] == strike].assign(r=q["right"].astype(str).str.upper().str[0]).drop_duplicates("r").set_index("r")
    cb, ca, pb, pa = (float(leg.at[r, c]) for r in "CP" for c in ("bid", "ask"))
    row = {"status": "traded", "spot_0935": round(float(spot), 4), "strike": strike, "call_bid": cb, "call_ask": ca,
           "put_bid": pb, "put_ask": pa}
    if ca < cb or pa < pb:  # not a fill: load_day waits for the next good bar, and that quote is not ours to read yet
        return {**row, "note": "bid above ask at 09:35, scored from the next good bar"}
    m = dh.MULTIPLIER
    return {**row, "credit_bid": round(m * (cb + pb), 2), "credit_mid": round(m * (cb + ca + pb + pa) / 2, 2),
            "spread_usd": round(m * (ca - cb + pa - pb) / 2, 2)}


def read_log(path: Path | None = None) -> list[dict]:
    path = path or LOG
    if not path.exists():
        return []
    with path.open(newline="") as f:
        return list(csv.DictReader(f))


def log_sessions(spec: dict, path: Path | None = None) -> list[dict]:
    """Append a row for every downloaded session from the spec's start that has none. Returns the new rows."""
    path = path or LOG
    assert spec["dte"] == 0 and not spec["mid"], "entry_quote only knows the frozen 0DTE bid entry"
    done = {r["date"] for r in read_log(path)}
    code, now = code_hash(), datetime.now(timezone.utc).isoformat(timespec="seconds")
    rows = []
    for d in dh.downloaded_days(spec["symbol"]):
        day = d.isoformat()
        if day < spec["start"] or day in done:
            continue
        p = part(spec["symbol"], day)
        q = ({"status": "half day"} if day in dh.EARLY_CLOSE else entry_quote(pd.read_parquet(p, columns=dh.COLS), day))
        fee = dh.option_fee(True, spec["option_fee"]) if q["status"] == "traded" else ""
        rows.append({**dict.fromkeys(COLS, ""), **q, "date": day, "fee": fee, "file_sha256": sha256(p), "code_sha256": code,
                     "spec_hash": dh.spec_hash(spec), "logged_at": now})
    if rows:
        path.parent.mkdir(parents=True, exist_ok=True)
        new = not path.exists()
        with path.open("a", newline="") as f:
            w = csv.DictWriter(f, fieldnames=COLS)
            if new:
                w.writeheader()
            w.writerows(rows)
    return rows


def missing_days(spec: dict, rows: list[dict], today: date, closed: set[date]) -> list[str]:
    """Trading days from the spec's start to yesterday with no row (no quotes on disk, or an `_empty` marker)."""
    have = {r["date"] for r in rows}
    days = pd.bdate_range(spec["start"], today - timedelta(days=1))
    return [d.date().isoformat() for d in days if d.date() not in closed and d.date().isoformat() not in have]


def status_lines(spec: dict, rows: list[dict], today: date, closed: set[date], looks: int) -> list[str]:
    need, traded = spec["min_sessions"], sorted({r["date"] for r in rows if r["status"] == "traded"})
    out = [f"vol premium forward log ({dh.spec_hash(spec)}): {len(traded)} of {need} sessions traded"
           + (f", {traded[0]} to {traded[-1]}" if traded else "") + ". P&L not computed."]
    other = [r for r in rows if r["status"] != "traded"]
    if other:
        out.append("  not traded: " + ", ".join(f"{r['date']} ({r['status']})" for r in other))
    gaps = missing_days(spec, rows, today, closed)
    if gaps:
        out.append(f"  {len(gaps)} day(s) without quotes: {', '.join(gaps[:8])}{' ...' if len(gaps) > 8 else ''}")
        empty = [d for d in gaps if (part(spec["symbol"], d).parent / "_empty").exists()]
        if empty:
            out.append(f"  ThetaData answered with no rows for {', '.join(empty)}: delete the day's folders under "
                       f"{dh.IV_ROOT.parent} (oi and iv_5m) to ask again")
    left = need - len(traded) - len(gaps)
    if looks:
        out.append(f"  delta_hedge.py --forward has been scored {looks} time(s) already: this test may be spent")
    elif len(traded) >= need:
        out.append("  Enough sessions. Run --verify, then delta_hedge.py --forward, once.")
    elif left > 0:
        end = pd.bdate_range(today, periods=round(left * 261 / 251))[-1].date()
        out.append(f"  the {need}th comes around {end:%B %Y}; then delta_hedge.py --forward scores it once")
    return out


def verify(spec: dict, rows: list[dict]) -> list[str]:
    """What no longer matches the log: changed or missing quote files, downloaded sessions without a row (the scorer would
    take them), another spec, and code edited since."""
    have = {r["date"] for r in rows}
    out = [f"{d}: downloaded but never logged, run vol_forward_log.py --no-fetch" for d in
           (x.isoformat() for x in dh.downloaded_days(spec["symbol"])) if d >= spec["start"] and d not in have]
    for r in rows:
        p = part(spec["symbol"], r["date"])
        if not p.exists():
            out.append(f"{r['date']}: the quote file is gone")
        elif sha256(p) != r["file_sha256"]:
            out.append(f"{r['date']}: the quote file changed since it was logged")
    if any(r["spec_hash"] != dh.spec_hash(spec) for r in rows):
        out.append("some rows were logged under another spec")
    if len({r["code_sha256"] for r in rows} | {code_hash()}) > 1:
        out.append(f"{', '.join(CODE)} or the calculator's RISK_FREE_RATE / MIN_IV changed since the log began: "
                   "check with git that only comments did")
    return out


def holidays(spec: dict, today: date) -> set[date]:
    """NYSE closures from the calendar thetadata_fetch.py keeps on disk (none when it never ran)."""
    out = set()
    for y in range(int(spec["start"][:4]), today.year + 1):
        p = dh.IV_ROOT.parent / "_calendar" / f"{y}.json"
        for r in json.loads(p.read_text()) if p.exists() else []:
            low = {k.lower(): str(v).lower() for k, v in r.items()}
            kind = low.get("type", "")
            if "date" in low and "early" not in kind and any(w in kind for w in ("full", "holiday", "closed")):
                out.add(pd.Timestamp(low["date"]).date())
    return out


def backfill_running(lock: Path) -> bool:
    """True when a live run_backfill.sh holds `lock`. A lock with our mark was left by a killed run of this script (only_run
    says no other is alive), even if its pid now belongs to some other program."""
    try:
        pid = (lock / "pid").read_text().strip()
        if (lock / "vol_forward_log").exists() and (lock / "vol_forward_log").read_text().strip() == pid:
            return False
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError):
        return False


def fetch(spec: dict) -> int | None:
    """Download the missing days, holding run_backfill.sh's own lock so the two never write the same partition. Returns the
    exit code, or None when a running backfill was left to it."""
    lock = dh.IV_ROOT.parent / ".backfill.lock"
    if backfill_running(lock):
        print("run_backfill.sh is running: not fetching alongside it")
        return None
    lock.mkdir(parents=True, exist_ok=True)
    for name in ("vol_forward_log", "pid"):
        (lock / name).write_text(f"{os.getpid()}\n")
    # As an exception, a kill or logout also stops the download and gives the lock back.
    old = {s: signal.signal(s, lambda n, _: sys.exit(128 + n)) for s in (signal.SIGTERM, signal.SIGHUP)}
    try:
        return subprocess.run([sys.executable, str(HERE / "thetadata_fetch.py"), "oi", "iv_5m", "--download", "--symbols",
                               spec["symbol"], "--start", spec["start"]], cwd=HERE, timeout=FETCH_LIMIT_S).returncode
    except subprocess.TimeoutExpired:
        print(f"the fetch was still going after {FETCH_LIMIT_S // 3600} hours and was stopped")
        return 1
    finally:
        shutil.rmtree(lock, ignore_errors=True)
        for s, h in old.items():
            signal.signal(s, h)


def plist() -> dict:
    out = str(dh.OUT_DIR / "forward_log_runs.txt")
    return {"Label": AGENT, "ProgramArguments": [sys.executable, "-B", str(HERE / "vol_forward_log.py")],
            "WorkingDirectory": str(HERE), "StartInterval": EVERY_S, "RunAtLoad": True,
            "StandardOutPath": out, "StandardErrorPath": out}


def schedule(on: bool) -> int:
    if sys.platform != "darwin":
        print("--schedule is for macOS (launchd)")
        return 2
    path = Path.home() / "Library" / "LaunchAgents" / f"{AGENT}.plist"
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{AGENT}"], capture_output=True)
    if not on:
        path.unlink(missing_ok=True)
        print("unscheduled")
        return 0
    dh.OUT_DIR.mkdir(parents=True, exist_ok=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(plistlib.dumps(plist()))
    code = subprocess.run(["launchctl", "bootstrap", domain, str(path)]).returncode
    print(f"scheduled every {EVERY_S // 3600} hours while the Mac is on; output in {dh.OUT_DIR / 'forward_log_runs.txt'}"
          if code == 0 else f"launchctl failed ({code})")
    return code


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--no-fetch", action="store_true", help="only log the sessions already on disk")
    g.add_argument("--verify", action="store_true", help="compare every logged quote file with its fingerprint")
    g.add_argument("--schedule", action="store_true", help="macOS: run every 6 hours (launchd)")
    g.add_argument("--unschedule", action="store_true")
    a = ap.parse_args()
    spec = dh.FORWARD_SPEC
    if a.schedule or a.unschedule:
        return schedule(a.schedule)
    if a.verify:
        bad, n = verify(spec, read_log()), len(read_log())
        print("\n".join(bad) if bad else f"{n} session(s): files, spec and code match the log")
        return 3 if bad else 0
    with only_run() as alone:
        if not alone:
            print("another vol_forward_log.py is running (the scheduled one?): nothing done, try again when it is finished")
            return 2
        code = None if a.no_fetch else fetch(spec)
        for r in log_sessions(spec):
            print(f"{r['date']}: logged ({r['status']})")
    today = datetime.now(timezone.utc).astimezone(ZoneInfo(dh.ET)).date()
    rows, closed = read_log(), holidays(spec, today)
    print("\n".join(status_lines(spec, rows, today, closed, len(dh.read_forward_log()))))
    if code:
        print(f"the ThetaData fetch stopped with code {code}; the next run tries again")
    elif code == 0:  # thetadata_fetch.py also ends with 0 when only the open interest is refused, and then has no quotes
        left = [d for d in missing_days(spec, rows, today, closed) if not (part(spec["symbol"], d).parent / "_empty").exists()]
        if left:
            print(f"the fetch ended without an error but left {len(left)} day(s) out: see its lines above")
            return 1
    return 1 if code else 0


if __name__ == "__main__":
    sys.exit(main())
