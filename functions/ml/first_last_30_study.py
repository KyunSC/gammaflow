"""Does the first half hour of the ES / NQ cash session predict the last half hour? Explore 2012-2021, one look on ES 2022-2026.

Sunny's question (2026-12-12): "test if the first 30 mins of ES or NQ predicts the last 30 mins of RTH".

This is a replication of a published effect, not a new idea: Gao, Han, Li & Zhou (2018, JFE 129(2) 394-414,
"Market intraday momentum") found that on SPY 1993-2013 the return from the previous close to 10:00 ET predicts the
15:30-16:00 return (R^2 about 1.6%), and that adding the 15:00-15:30 return helps. Baltussen, Da, Lammers & Martens
(2021, JFE, "Hedging demand and market intraday momentum") report the same pattern in 60+ futures and tie it to
dealers' gamma hedging. Published effects tend to shrink after publication (McLean & Pontiff 2016), so the honest
question is whether it still pays on CME futures after costs, and whether it beats a long-only last half hour.

Predictors (all log returns; times are ET bar starts, a 1m bar starting at 09:59 closes at 10:00):
  on30   previous session's last RTH close -> 10:00 (09:59 bar close). Gao et al.'s definition: it includes the
         overnight move.
  rth30  09:30 open -> 10:00. The literal "first 30 minutes of RTH".
  r12    15:00 -> 15:30 (14:59 close -> 15:29 close), the second predictor in Gao et al.
Target: the last half hour, 15:30 open -> 15:59 close (cash close 16:00; the futures keep trading, we do not).

Cells (3 signals x 2 products = 6):
  on30        at 15:30 go long if on30 > 0, short if < 0; flat at 15:59 close.
  rth30       same with rth30.
  on30_r12    trade only when on30 and r12 agree in sign, in that direction (Gao et al.'s combined timing rule).
One contract per day, 1 tick of slippage per fill plus round-trip commission (ES $4.50 / MES $1.00, NQ $4.50 /
MNQ $1.00; micros ~ Lucid's $0.50 per side). Every cell is also scored at 2x friction.

Nulls. The last half hour has its own drift, and up mornings are more common than down ones, so a sign rule is
partly a long bias. Two comparisons:
  always    long every eligible day over the same window (what the long bias alone earns).
  p         one-sided permutation p: shuffle the day's position (+1 / -1 / 0) across days, keeping the counts, so
            the null has the same long/short/flat mix and only the day-to-day timing is destroyed.
Regression: r_last = a + b * predictor with White (HC0) t-stats and R^2, the Gao et al. table, for reference.

Diagnostics printed but not cells (no selection on them): by year, before vs from 2018 (publication), and by
tercile of |predictor| (Gao et al. find it stronger on volatile days).

Data: Databento GLBX.MDP3 ohlcv-1m, volume-rolled front (ES.v.0 / NQ.v.0), all hours; only 09:30-16:00 is read.
  data/databento/es-ohlcv-1m-early/ES, nq-ohlcv-1m-early/NQ   2012-2021 (the PR #16 jobs, repeated here)
  data/databento/es-ohlcv-1m/ES                              2022-01-01 -> 2026-08-15 (new job, the one look)
Each day uses the highest-volume contract of that session, and the previous close comes from the same contract, so a
roll never makes a fake overnight gap. With the continuous (.v.0) symbol the contract switches overnight, so the
new contract has no previous close in the file and the roll day itself is skipped (about 4 days a year, counted
as no_prior_close). Early closes (no 15:30-15:59 bars), sessions with more than 2 missing bars in
the last half hour, and days with no prior close within 4 calendar days are skipped and counted.

Windows and holdouts.
  Explore = 2012-01-03 -> 2021-12-31, ES and NQ, repeatable. Already read for other rules (PR #16 spent it, PR #19
            explores NQ there), never for this one.
  Confirm = ES only, 2022-01-03 -> 2026-08-14, one look, one frozen signal. ES 2022 -> 2026-04 has never been
            downloaded in this repo; 2026-04-24 -> 08-14 was read by other studies (fut-ohlcv-1m), not for this
            question. NQ 2022+ is NOT used: it is PR #19's one-look window.
  Nothing after 2026-08-14 is loaded: the sealed verify block starts 2026-08-24 (holdout.py), with a one-week gap.

    python functions/ml/databento_fetch.py es-ohlcv-1m-early nq-ohlcv-1m-early --start 2012-01-01 --end 2022-01-01
    python functions/ml/first_last_30_study.py --explore                    # 6 cells, 2012-2021, as often as you like
    python functions/ml/first_last_30_study.py --explore --micro            # MES / MNQ costs
    python functions/ml/first_last_30_study.py --freeze on30                # writes first_last_30_prereg.json; commit it
    python functions/ml/databento_fetch.py es-ohlcv-1m --start 2022-01-01 --end 2026-08-15  # free quote, then --download
    python functions/ml/first_last_30_study.py --check                      # confirm coverage; reads no prices
    python functions/ml/first_last_30_study.py --confirm                    # once; then commit first_last_30_looks.log
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import date
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
ET = "America/New_York"
DATA = HERE / "data" / "databento"
DIRS = {
    "ES": (DATA / "es-ohlcv-1m-early" / "ES", DATA / "es-ohlcv-1m" / "ES"),
    "NQ": (DATA / "nq-ohlcv-1m-early" / "NQ",),   # NQ 2022+ belongs to PR #19's one look: never read here
}
OUT = HERE / "data" / "first_last_30"
PREREG, LOOKS = HERE / "first_last_30_prereg.json", HERE / "first_last_30_looks.log"   # committed, unlike OUT

EXPLORE = (date(2012, 1, 3), date(2021, 12, 31))
CONFIRM = (date(2022, 1, 3), date(2026, 8, 14))
CONFIRM_PRODUCT = "ES"
RESEARCH_END = date(2026, 8, 14)   # holdout.VERIFY_START 2026-08-24 minus the one-week gap
PUBLISHED = date(2018, 1, 1)       # Gao et al. in the JFE (SSRN version 2014)
MIN_SESSIONS = {2022: 240, 2023: 240, 2024: 240, 2025: 240, 2026: 150}   # 2026 runs Jan -> Aug 14

TICK = 0.25
CONTRACTS = {"ES": dict(pv=50.0, comm_rt=4.50), "MES": dict(pv=5.0, comm_rt=1.00),
             "NQ": dict(pv=20.0, comm_rt=4.50), "MNQ": dict(pv=2.0, comm_rt=1.00)}
MICRO = {"ES": "MES", "NQ": "MNQ"}
SLIP_TICKS = 1
MAX_PRIOR_DAYS = 4        # Friday -> Tuesday after a Monday holiday
MAX_MISSING_LAST = 2      # bars missing in 15:30-15:59 before a day is called a data hole
ALPHA = 0.05
N_PERM = 5000

SIGNALS = ("on30", "rth30", "on30_r12")
PRODUCTS = ("ES", "NQ")
CELLS = tuple(f"{p}/{s}" for p in PRODUCTS for s in SIGNALS)

# Bar START minutes after midnight ET.
RTH = (570, 960)              # 09:30 <= start < 16:00
OPEN_BAR = (570, 574)         # first bar: its open
TEN = (595, 599)              # last bar: its close (the 10:00 price)
T1500 = (895, 899)            # close at 15:00
T1530C = (925, 929)           # close at 15:30 (end of r12, start of the regression target)
ENTRY = (930, 934)            # first bar at/after 15:30: its open (the trade entry)
EXIT = (955, 959)             # last bar: its close (the 16:00 price)
LAST = (930, 959)             # the last half hour, for the data-hole count


# ---------------------------------------------------------------- data

def load(product: str, window: tuple[date, date], dirs=None,
         columns=("open", "high", "low", "close", "volume", "instrument_id")) -> pd.DataFrame:
    """1m bars from a week before the window (for the prior close) to the end of its last day."""
    if window[1] > RESEARCH_END:
        raise ValueError(f"window ends {window[1]}, past the research end {RESEARCH_END}")
    dirs = DIRS[product] if dirs is None else dirs
    files = [f for d in dirs for f in sorted(Path(d).glob("*.parquet"))]
    if not files:
        raise FileNotFoundError(f"no bars in {', '.join(map(str, dirs))}; see databento_fetch.py")
    lo = (pd.Timestamp(window[0], tz=ET) - pd.Timedelta(days=7)).tz_convert("UTC")
    hi = (pd.Timestamp(window[1], tz=ET) + pd.Timedelta(hours=17)).tz_convert("UTC")
    df = pd.concat([pd.read_parquet(f, columns=list(columns), filters=[("ts_event", ">=", lo), ("ts_event", "<", hi)])
                    for f in files])
    df = df.reset_index().drop_duplicates(["ts_event", "instrument_id"]).set_index("ts_event").sort_index(kind="stable")
    assert len(df) == 0 or df.index.max() < hi, "LEAK: bar read reaches past the window"
    return df


def session_table(df: pd.DataFrame) -> pd.DataFrame:
    """One row per (ET date, instrument) of the cash session: RTH volume, the prices the study needs (NaN when
    missing) and the number of bars in the last half hour."""
    et = df.index.tz_convert(ET).tz_localize(None)
    mod = np.asarray(et.hour * 60 + et.minute)
    keep = (mod >= RTH[0]) & (mod < RTH[1])
    b = pd.DataFrame({
        "td": et[keep].normalize(), "inst": df["instrument_id"].to_numpy(np.int64)[keep], "mod": mod[keep],
        "o": df["open"].to_numpy(float)[keep], "c": df["close"].to_numpy(float)[keep],
        "v": df["volume"].to_numpy(float)[keep],
    })
    keys = ["td", "inst"]
    g = b.groupby(keys)
    tab = g.agg(volume=("v", "sum"), last_close=("c", "last"))

    def pick(window, col, how, name):
        m = (b["mod"] >= window[0]) & (b["mod"] <= window[1])
        tab[name] = b[m].groupby(keys)[col].agg(how)

    pick(OPEN_BAR, "o", "first", "open0930")
    pick(TEN, "c", "last", "p1000")
    pick(T1500, "c", "last", "p1500")
    pick(T1530C, "c", "last", "p1530")
    pick(ENTRY, "o", "first", "entry")
    pick(EXIT, "c", "last", "exit")
    m = (b["mod"] >= LAST[0]) & (b["mod"] <= LAST[1])
    tab["n_last"] = b[m].groupby(keys)["c"].size()
    tab["n_last"] = tab["n_last"].fillna(0).astype(int)
    return tab


def sessions_per_year(df: pd.DataFrame) -> dict[int, int]:
    et = df.index.tz_convert(ET).tz_localize(None)
    mod = np.asarray(et.hour * 60 + et.minute)
    td = pd.DatetimeIndex(et[(mod >= RTH[0]) & (mod < RTH[1])].normalize().unique())
    return {int(y): int(n) for y, n in pd.Series(td.year).value_counts().sort_index().items()}


# ---------------------------------------------------------------- days

def day_table(tab: pd.DataFrame, start: date, end: date) -> tuple[pd.DataFrame, dict]:
    """One row per usable session in [start, end] on its front contract, with the three predictors and the
    last-half-hour move; plus counts of skipped sessions by reason."""
    tab = tab.sort_index()
    parts = []
    for inst, sub in tab.groupby(level="inst"):
        s = sub.droplevel("inst").copy()
        prev_td = s.index.to_series().shift(1)
        ok = (s.index.to_series() - prev_td) <= pd.Timedelta(days=MAX_PRIOR_DAYS)
        s["prev_close"] = s["last_close"].shift(1).where(ok)
        s["inst"] = inst
        parts.append(s)
    allc = pd.concat(parts)
    front = tab["volume"].groupby(level="td").idxmax().map(lambda k: k[1])
    allc = allc.reset_index().rename(columns={"index": "td"})
    allc = allc.merge(front.rename("front").reset_index(), on="td")
    d = allc[allc["inst"] == allc["front"]].drop(columns="front")
    d = d[(d["td"] >= pd.Timestamp(start)) & (d["td"] <= pd.Timestamp(end))].sort_values("td").reset_index(drop=True)

    skipped = {"sessions": len(d)}
    early = d["entry"].isna() | d["exit"].isna()
    hole = ~early & (d["n_last"] < (LAST[1] - LAST[0] + 1) - MAX_MISSING_LAST)
    noprior = ~early & ~hole & d["prev_close"].isna()
    nomorning = ~early & ~hole & ~noprior & (d["p1000"].isna() | d["open0930"].isna())
    skipped.update(early_close=int(early.sum()), data_hole=int(hole.sum()), no_prior_close=int(noprior.sum()),
                   no_morning=int(nomorning.sum()))
    d = d[~(early | hole | noprior | nomorning)].reset_index(drop=True)

    d["on30"] = np.log(d["p1000"] / d["prev_close"])
    d["rth30"] = np.log(d["p1000"] / d["open0930"])
    d["r12"] = np.log(d["p1530"] / d["p1500"])
    d["r_last"] = np.log(d["exit"] / d["p1530"])   # Gao et al.'s target (close to close)
    d["move"] = d["exit"] - d["entry"]             # points, what the trade earns long
    skipped["used"] = len(d)
    return d, skipped


def positions(d: pd.DataFrame, signal: str) -> np.ndarray:
    """+1 long / -1 short / 0 flat for each day."""
    if signal == "on30_r12":
        a, b = np.sign(d["on30"].to_numpy()), np.sign(d["r12"].to_numpy())
        return np.where(a == b, a, 0.0)
    return np.sign(d[signal].to_numpy(float))


# ---------------------------------------------------------------- statistics

def ols_hc(y: np.ndarray, X: np.ndarray) -> dict:
    """OLS with an intercept: slopes, White (HC0) t-stats, R^2."""
    X = np.column_stack([np.ones(len(y)), X])
    beta, *_ = np.linalg.lstsq(X, y, rcond=None)
    e = y - X @ beta
    xtx_inv = np.linalg.inv(X.T @ X)
    cov = xtx_inv @ (X.T * e ** 2) @ X @ xtx_inv
    tss = ((y - y.mean()) ** 2).sum()
    return dict(beta=beta[1:].tolist(), t=(beta[1:] / np.sqrt(np.diag(cov)[1:])).tolist(),
                r2=float(1 - (e ** 2).sum() / tss) if tss > 0 else float("nan"), n=int(len(y)))


def perm_p(move: np.ndarray, pos: np.ndarray, reps: int = N_PERM, seed: int = 0) -> float:
    """One-sided p that shuffled positions (same long/short/flat counts) earn as much per trade as the real ones."""
    traded = pos != 0
    if not traded.any() or len(np.unique(pos)) == 1:
        return float("nan")
    rng = np.random.default_rng(seed)
    obs = (pos * move)[traded].mean()
    n_tr = int(traded.sum())
    null = np.empty(reps)
    for i in range(reps):
        null[i] = (rng.permutation(pos) * move).sum() / n_tr
    return float((1 + (null >= obs - 1e-12).sum()) / (reps + 1))


def max_drawdown(pnl: np.ndarray) -> float:
    eq = np.cumsum(pnl)
    return float((np.maximum.accumulate(np.r_[0.0, eq])[1:] - eq).max()) if len(pnl) else 0.0


def cost_points(contract: str, friction: float = 1.0) -> float:
    c = CONTRACTS[contract]
    return friction * (2 * SLIP_TICKS * TICK + c["comm_rt"] / c["pv"])


def _sub_mean(x: np.ndarray, m: np.ndarray) -> dict:
    return dict(n=int(m.sum()), mean=float(x[m].mean()) if m.any() else float("nan"),
                t=float(x[m].mean() / x[m].std(ddof=1) * np.sqrt(m.sum())) if m.sum() > 2 and x[m].std() > 0
                else float("nan"))


def score(d: pd.DataFrame, signal: str, contract: str, reps: int = N_PERM) -> dict:
    pos = positions(d, signal)
    move = d["move"].to_numpy(float)
    traded = pos != 0
    gross = (pos * move)[traded]
    if not len(gross):
        return dict(signal=signal, contract=contract, n_days=len(d), n_trades=0)
    cost = cost_points(contract)
    net, net2 = gross - cost, gross - 2 * cost
    pv = CONTRACTS[contract]["pv"]
    sd = net.std(ddof=1)
    daily = np.zeros(len(d))
    daily[traded] = net * pv
    pred = d["on30"] if signal == "on30_r12" else d[signal]
    X = d[["on30", "r12"]].to_numpy(float) if signal == "on30_r12" else pred.to_numpy(float)[:, None]
    reg = ols_hc(d["r_last"].to_numpy(float), X)

    td = d["td"][traded].reset_index(drop=True)
    years = td.dt.year.to_numpy()
    by_year = {int(y): _sub_mean(net, years == y) for y in np.unique(years)}
    post = (td >= pd.Timestamp(PUBLISHED)).to_numpy()
    mag = np.abs(pred.to_numpy(float))[traded]
    cuts = np.quantile(mag, [1 / 3, 2 / 3])
    terc = np.digitize(mag, cuts)
    return dict(
        signal=signal, contract=contract, n_days=len(d), n_trades=int(traded.sum()),
        long_share=float((pos[traded] > 0).mean()),
        gross=float(gross.mean()), mean=float(net.mean()), mean_2x=float(net2.mean()),
        t=float(net.mean() / sd * np.sqrt(len(net))) if sd > 0 else float("nan"),
        win=float((net > 0).mean()), usd_per_trade=float(net.mean() * pv), usd_total=float(net.sum() * pv),
        always=float(move.mean() - cost), p=perm_p(move, pos, reps),
        mde_gross=float(2.486 * gross.std(ddof=1) / np.sqrt(len(gross))),   # 80% power, one-sided 5%
        sharpe=float(daily.mean() / daily.std(ddof=1) * np.sqrt(252)) if daily.std(ddof=1) > 0 else float("nan"),
        maxdd_usd=max_drawdown(net * pv), reg=reg, by_year=by_year,
        pre_pub=_sub_mean(net, ~post), post_pub=_sub_mean(net, post),
        terciles={k: _sub_mean(net, terc == i) for i, k in enumerate(("low", "mid", "high"))},
    )


def verdict(res: dict, alpha: float = ALPHA) -> str:
    if not res.get("n_trades"):
        return "NO TRADES"
    return "PASS" if res["mean"] > 0 and res["mean_2x"] > 0 and res["p"] < alpha else "FAIL"


HEADER = (f"{'cell':<14}{'contract':>8}{'trades':>8}{'long':>6}{'win':>6}{'gross':>8}{'net':>8}{'2x':>8}{'t':>7}"
          f"{'$/tr':>8}{'always':>8}{'p':>8}{'SR':>7}{'maxDD$':>9}{'slope_t':>9}{'R2%':>7}{'mde':>7}")


def print_row(cell: str, res: dict) -> None:
    if not res.get("n_trades"):
        print(f"{cell:<14} no trades")
        return
    print(f"{cell:<14}{res['contract']:>8}{res['n_trades']:>8}{res['long_share']:>6.0%}{res['win']:>6.1%}"
          f"{res['gross']:>+8.2f}{res['mean']:>+8.2f}{res['mean_2x']:>+8.2f}{res['t']:>+7.2f}"
          f"{res['usd_per_trade']:>+8.1f}{res['always']:>+8.2f}{res['p']:>8.4f}{res['sharpe']:>+7.2f}"
          f"{res['maxdd_usd']:>9.0f}{res['reg']['t'][0]:>+9.2f}{100 * res['reg']['r2']:>7.2f}{res['mde_gross']:>7.2f}")


def print_detail(cell: str, res: dict) -> None:
    if not res.get("n_trades"):
        return
    print(f"\n{cell}: regression r_last ~ {'on30 + r12' if res['signal'] == 'on30_r12' else res['signal']}: "
          f"beta {['%+.4f' % b for b in res['reg']['beta']]}, HC t {['%+.2f' % t for t in res['reg']['t']]}, "
          f"R^2 {100 * res['reg']['r2']:.2f}% (n={res['reg']['n']})")
    print(f"  net points per trade by year: " + "  ".join(
        f"{y} {v['mean']:+.2f}(n{v['n']})" for y, v in res["by_year"].items()))
    print(f"  before 2018: {res['pre_pub']['mean']:+.2f} (t {res['pre_pub']['t']:+.2f}, n {res['pre_pub']['n']})   "
          f"from 2018: {res['post_pub']['mean']:+.2f} (t {res['post_pub']['t']:+.2f}, n {res['post_pub']['n']})")
    print("  by |predictor| tercile: " + "  ".join(
        f"{k} {v['mean']:+.2f} (t {v['t']:+.2f})" for k, v in res["terciles"].items()))


# ---------------------------------------------------------------- one look

def script_sha() -> str:
    return hashlib.sha256(Path(__file__).resolve().read_bytes()).hexdigest()[:16]


def looks() -> list[str]:
    return [x for x in LOOKS.read_text().splitlines() if x.strip()] if LOOKS.exists() else []


def coverage_problems(per_year: dict[int, int]) -> list[str]:
    return [f"{y}: {per_year.get(y, 0)} sessions (need {n})" for y, n in MIN_SESSIONS.items() if per_year.get(y, 0) < n]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--explore", action="store_true", help="all 6 cells on 2012-2021; repeatable")
    mode.add_argument("--freeze", metavar="SIGNAL", choices=SIGNALS, help="pin one signal (scored on ES) and this file's hash")
    mode.add_argument("--check", action="store_true", help="confirm-window coverage only; reads no prices")
    mode.add_argument("--confirm", action="store_true", help="the one look: ES 2022-01-03 -> 2026-08-14")
    ap.add_argument("--micro", action="store_true", help="MES / MNQ costs instead of ES / NQ")
    ap.add_argument("--products", nargs="+", choices=PRODUCTS, default=list(PRODUCTS), help="with --explore")
    ap.add_argument("--perms", type=int, default=N_PERM)
    a = ap.parse_args(argv)
    OUT.mkdir(parents=True, exist_ok=True)

    if a.explore:
        results = {}
        print(f"explore {EXPLORE[0]} -> {EXPLORE[1]}. Points per contract; net = after {SLIP_TICKS} tick per fill + "
              f"commission. always = long every eligible day, same window. p = permutation of the day's position "
              f"(timing only). mde = smallest gross edge this sample detects at 80% power. {len(CELLS)} cells: "
              f"Bonferroni alpha {ALPHA / len(CELLS):.4f}.")
        for prod in a.products:
            d, skipped = day_table(session_table(load(prod, EXPLORE)), *EXPLORE)
            d.to_csv(OUT / f"explore_days_{prod}.csv", index=False)
            print(f"\n{prod}: {skipped}")
            print(HEADER)
            contract = MICRO[prod] if a.micro else prod
            for sig in SIGNALS:
                cell = f"{prod}/{sig}"
                results[cell] = score(d, sig, contract, a.perms)
                print_row(cell, results[cell])
        for cell, res in results.items():
            print_detail(cell, res)
        passing = [c for c, r in results.items() if verdict(r, ALPHA / len(CELLS)) == "PASS"]
        print(f"\ncells passing net > 0, 2x > 0 and p < {ALPHA / len(CELLS):.4f}: {', '.join(passing) or 'none'}")
        (OUT / "explore.json").write_text(json.dumps(results, indent=1, default=float))
        print(f"all rows: {OUT / 'explore.json'}")
        return 0

    if a.freeze:
        if PREREG.exists():
            print(f"{PREREG.name} already exists: {PREREG.read_text().strip()}; refusing to re-freeze")
            return 1
        contract = MICRO[CONFIRM_PRODUCT] if a.micro else CONFIRM_PRODUCT
        pin = dict(signal=a.freeze, product=CONFIRM_PRODUCT, contract=contract, script_sha=script_sha(), alpha=ALPHA,
                   window=[str(CONFIRM[0]), str(CONFIRM[1])], frozen_at=pd.Timestamp.now(tz="UTC").isoformat())
        PREREG.write_text(json.dumps(pin, indent=1) + "\n")
        print(f"frozen {a.freeze} on {contract} at {pin['script_sha']}: commit {PREREG.name} before --confirm")
        return 0

    if not PREREG.exists():
        print("no frozen signal: run --explore, then --freeze SIGNAL, and commit the prereg file")
        return 1
    pin = json.loads(PREREG.read_text())
    if pin["script_sha"] != script_sha():
        print(f"script changed since the freeze ({pin['script_sha']} -> {script_sha()}); refusing")
        return 1
    if looks():
        print(f"already scored ({'; '.join(looks())}); refusing a second look")
        return 1
    per_year = sessions_per_year(load(CONFIRM_PRODUCT, CONFIRM, columns=("instrument_id",)))
    print(f"confirm window sessions per year: {per_year}")
    gaps = coverage_problems(per_year)
    if gaps:
        print(f"download incomplete ({'; '.join(gaps)}): nothing scored, the look is not spent")
        return 1
    if a.check:
        print(f"coverage ok; frozen {pin['signal']} on {pin['contract']} at {pin['script_sha']}: ready for --confirm")
        return 0
    with LOOKS.open("a") as f:
        f.write(f"signal={pin['signal']} contract={pin['contract']} script={pin['script_sha']} "
                f"at {pd.Timestamp.now(tz='UTC').isoformat()}\n")
    print(f"look logged in {LOOKS.name}: commit it with the results\n")
    d, skipped = day_table(session_table(load(CONFIRM_PRODUCT, CONFIRM)), *CONFIRM)
    print(f"{CONFIRM_PRODUCT}: {skipped}")
    res = score(d, pin["signal"], pin["contract"], a.perms)
    res["verdict"] = verdict(res)
    cell = f"{CONFIRM_PRODUCT}/{pin['signal']}"
    print(HEADER)
    print_row(cell, res)
    print_detail(cell, res)
    print(f"\n{cell} on {CONFIRM[0]} -> {CONFIRM[1]}: {res['verdict']} (needs net > 0, 2x > 0, p < {ALPHA})")
    (OUT / "confirm.json").write_text(json.dumps(dict(prereg=pin, skipped=skipped, result=res), indent=1, default=float))
    return 0


if __name__ == "__main__":
    sys.exit(main())
