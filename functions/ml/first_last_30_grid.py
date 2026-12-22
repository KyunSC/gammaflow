"""First 30 minutes -> rest of the day on ES and NQ: a grid of entries and exits, searched, validated, then one look.

Sunny (2026-12-12): "have a bunch of different entries and exits ... give this the best shot before closing it".
Companion to PR #20 (first_last_30_study.py), which tests only the 15:30 -> 16:00 trade with no stop.

Direction comes from the morning only (known at 10:00 ET):
  on30    previous RTH close -> 10:00 (Gao et al. 2018; includes the overnight move)
  rth30   09:30 open -> 10:00
Strength filter: any | strong (|signal| at or above the median |signal| of the previous 60 sessions).
Entry time (market order at the open of that minute): 10:00, 12:00, 14:00, 15:00, 15:30.
Entry style (entries after 10:00): any | confirm (price at entry is beyond the 10:00 price in the signal's direction)
  | pullback (price at entry is on the other side of the 10:00 price).
Exit: always flat at the 15:59 close, plus
  time      nothing else
  s05/s10   stop 0.5U / 1.0U
  ..._t1/t2 that stop with a target at 1R / 2R
  trail05   stop 0.5U trailed behind the best 1m close
U = mean high-low range from the entry minute to 16:00 over the previous 20 sessions (known before the trade).
2 x 2 x (1 + 4 x 3) x 8 = 416 cells per product.

Fills: market and stop fills pay 1 tick; a stop fills at its level or at the bar's open if it gapped; a target is a
limit and fills only after price trades one tick through it; stop wins a bar that touches both. Commission $1 round
trip per micro (MES $5/pt, MNQ $2/pt). Everything is also scored at 2x friction. P&L is in U units (pts / U) so
quiet and wild years weigh alike.

Null: a cell is long/short/flat on each day. Shuffle that whole day's positions (all cells together) onto another
day of the same calendar year, ES and NQ with the same shuffle. Long/short/flat counts and the cells' overlap are
kept; only "which day" is lost. Per-cell p is one-sided on z = sum / sqrt(sum of squares) of the pooled (ES + NQ)/2
daily P&L; the family p compares the best cell with the best cell of each shuffle (all 416 at once).

Gates, fixed before the first run:
  search   2011-01-03 -> 2018-12-31. A cell passes if on ES and on NQ it has >= 200 trades, net > 0 and net at 2x
           friction > 0; pooled per-cell p < 0.01; pooled net > 0 in at least 5 of the 8 years.
  validate 2019-01-02 -> 2021-12-31, only cells that passed the search. Passes if >= 75 trades per product, net > 0
           on both, pooled net at 2x > 0, pooled per-cell p < 0.05.
           Amendment 2026-12-12 (Sunny, after the search showed 0/416): on30.strong.1200.confirm.s05 goes to
           validation although it failed 2x friction on ES (--amend); the validation gate itself is unchanged.
           It failed (p 0.82). Sunny then asked for 2022-2026 anyway: --confirm --amend, information only.
  freeze   at most 2 validated cells (highest search z, second must differ in signal or entry time).
  confirm  2022-01-03 -> 2026-08-14, once, frozen cells only: net > 0 on both, pooled 2x > 0, pooled p < 0.05 / k.
Nothing from 2022 on is loaded before --confirm, and nothing after 2026-08-14 ever (holdout.py verify block).

    cd functions/ml && .venv/bin/python -B first_last_30_grid.py --search
    .venv/bin/python -B first_last_30_grid.py --validate
    .venv/bin/python -B first_last_30_grid.py --freeze CELL [CELL]
    .venv/bin/python -B first_last_30_grid.py --confirm          # once, after Sunny says go

Output: data/first_last_30_grid/{search,validate,confirm}.json, outcomes_<split>_<product>.npz (for the prop sim).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
OUT = HERE / "data" / "first_last_30_grid"
PREREG, LOOKS = HERE / "first_last_30_grid_prereg.json", HERE / "first_last_30_grid_looks.log"

SPLITS = {"search": (date(2011, 1, 3), date(2018, 12, 31)), "validate": (date(2019, 1, 2), date(2021, 12, 31)),
          "confirm": (date(2022, 1, 3), date(2026, 8, 14))}
RESEARCH_END = date(2026, 8, 14)
PRODUCTS = ("ES", "NQ")
PV = {"ES": 5.0, "NQ": 2.0}          # traded as MES / MNQ
TICK, SLIP_TICKS, COMM_RT = 0.25, 1, 1.00

SIGNALS = ("on30", "rth30")
STRENGTHS = ("any", "strong")
ENTRIES = (600, 720, 840, 900, 930)   # ET minutes
STYLES = ("any", "confirm", "pullback")
EXITS = ("time", "s05", "s05_t1", "s05_t2", "s10", "s10_t1", "s10_t2", "trail05")
EXIT_SPEC = {"time": (None, None, False), "s05": (0.5, None, False), "s05_t1": (0.5, 1.0, False),
             "s05_t2": (0.5, 2.0, False), "s10": (1.0, None, False), "s10_t1": (1.0, 1.0, False),
             "s10_t2": (1.0, 2.0, False), "trail05": (0.5, None, True)}
U_LOOKBACK, STRONG_LOOKBACK = 20, 60
LAST_BAR_MIN = 955                    # a full session's last 1m bar starts at or after 15:55
N_PERM, SEED = 2000, 20261212

GATE = {"search": dict(min_trades=200, p_max=0.01, min_pos_years=5),
        "validate": dict(min_trades=75, p_max=0.05), "confirm": dict(p_max=0.05)}

GROUPS = [(sig, st, e, sty) for sig in SIGNALS for st in STRENGTHS for e in ENTRIES
          for sty in (STYLES if e > 600 else ("any",))]


def cell_name(g, x) -> str:
    sig, st, e, sty = g
    return f"{sig}.{st}.{e // 60:02d}{e % 60:02d}.{sty}.{x}"


CELLS = [cell_name(g, x) for g in GROUPS for x in EXITS]


# ---------------------------------------------------------------- outcomes

def simulate(o, h, l, c, U):
    """Both sides of every exit for one entry at o[0], flat at c[-1]. Returns arrays [side(long, short), exit]:
    gross points, market fills (entry + exit; a target is a limit), worst and best open P&L in points, exit bar."""
    n_x = len(EXITS)
    pts, fills = np.empty((2, n_x)), np.empty((2, n_x))
    mae, mfe, xbar = np.empty((2, n_x)), np.empty((2, n_x)), np.empty((2, n_x), dtype=int)
    e = o[0]
    for si, s in enumerate((1.0, -1.0)):
        fav = (h - e) if s > 0 else (e - l)          # best of each bar
        adv = (l - e) if s > 0 else (e - h)          # worst of each bar (<= 0 when against)
        op, cl = s * (o - e), s * (c - e)
        for xi, name in enumerate(EXITS):
            k, rr, trail = EXIT_SPEC[name]
            j, val, f = len(o) - 1, cl[-1], 2.0
            if k is not None:
                S = k * U
                level = (np.maximum.accumulate(np.r_[0.0, cl[:-1]]) - S) if trail else np.full(len(o), -S)
                hit = np.flatnonzero(adv <= level)
                js = hit[0] if len(hit) else len(o)
                jt = len(o)
                if rr is not None:
                    th = np.flatnonzero(fav >= rr * S + TICK)
                    jt = th[0] if len(th) else len(o)
                if js < len(o) and js <= jt:
                    j, val = js, min(level[js], op[js])
                elif jt < len(o):
                    j, val, f = jt, rr * S, 1.0
            pts[si, xi], fills[si, xi], xbar[si, xi] = val, f, j
            stopped = k is not None and f == 2.0 and (j < len(o) - 1 or val < cl[-1] - 1e-12 or js == j)
            if stopped:                                 # nothing worse than the fill counts
                mae[si, xi] = min(adv[:j].min() if j else 0.0, val, 0.0)
                mfe[si, xi] = max(fav[:j + 1].max(), 0.0)
            elif f == 1.0:                              # target: nothing better than the fill counts
                mae[si, xi], mfe[si, xi] = min(adv[:j + 1].min(), 0.0), val
            else:
                mae[si, xi], mfe[si, xi] = min(adv.min(), val, 0.0), max(fav.max(), val, 0.0)
    return pts, fills, mae, mfe, xbar


def build(sessions, product: str, flat_mod: int | None = None) -> dict:
    """Per-day signals, entry prices and both-side outcomes for every entry time and exit. flat_mod (ET minutes)
    closes every trade at that minute instead of the 15:59 close; U and the signals are unchanged."""
    ses = [s for s in sessions if not s.half and s.mod[-1] >= LAST_BAR_MIN]
    D, nE, nX = len(ses), len(ENTRIES), len(EXITS)
    out = {"day": np.array([s.day.toordinal() for s in ses]), "year": np.array([s.day.year for s in ses]),
           "on30": np.full(D, np.nan), "rth30": np.full(D, np.nan), "p1000": np.full(D, np.nan),
           "entry": np.full((D, nE), np.nan), "U": np.full((D, nE), np.nan), "t_exit": np.zeros((D, nE, 2, nX)),
           "pts": np.full((D, nE, 2, nX), np.nan), "fills": np.full((D, nE, 2, nX), np.nan),
           "mae": np.full((D, nE, 2, nX), np.nan), "mfe": np.full((D, nE, 2, nX), np.nan),
           "t_close": np.array([float(s.t[-1]) + 60 for s in ses])}
    rng_hist = [[] for _ in ENTRIES]
    for d, s in enumerate(ses):
        m10 = np.flatnonzero((s.mod >= 595) & (s.mod <= 599))
        if len(m10) and s.mod[0] <= 574:
            p10 = s.c[m10[-1]]
            out["p1000"][d] = p10
            out["rth30"][d] = np.log(p10 / s.o[0])
            if s.prev_close:
                out["on30"][d] = np.log(p10 / s.prev_close)
        end = len(s.mod) if flat_mod is None else int(np.searchsorted(s.mod, flat_mod))
        for ei, E in enumerate(ENTRIES):
            a = np.flatnonzero((s.mod >= E) & (s.mod < E + 5))
            hist = rng_hist[ei]
            U = float(np.mean(hist[-U_LOOKBACK:])) if len(hist) >= U_LOOKBACK else np.nan
            if len(a):
                a = a[0]
                hist.append(float(s.h[a:].max() - s.l[a:].min()))
                if np.isfinite(U) and U > 0 and a < end:
                    out["entry"][d, ei], out["U"][d, ei] = s.o[a], U
                    p, f, mae, mfe, xb = simulate(s.o[a:end], s.h[a:end], s.l[a:end], s.c[a:end], U)
                    out["pts"][d, ei], out["fills"][d, ei], out["mae"][d, ei], out["mfe"][d, ei] = p, f, mae, mfe
                    out["t_exit"][d, ei] = s.t[a + xb] + 60.0
    out["product"] = product
    return out


def net_u(o: dict, friction: float = 1.0) -> np.ndarray:
    """Net P&L in U units, [day, entry, side, exit]."""
    cost = friction * (o["fills"] * SLIP_TICKS * TICK + COMM_RT / PV[o["product"]])
    return (o["pts"] - cost) / o["U"][:, :, None, None]


def positions(o: dict) -> np.ndarray:
    """[group, day] in {+1, -1, 0}."""
    D = len(o["day"])
    pos = np.zeros((len(GROUPS), D))
    strong = {}
    for sig in SIGNALS:
        a = np.abs(o[sig])
        med = np.full(D, np.nan)
        for d in range(D):
            w = a[max(0, d - STRONG_LOOKBACK):d]
            w = w[np.isfinite(w)]
            if len(w) >= STRONG_LOOKBACK // 2:
                med[d] = np.median(w)
        strong[sig] = a >= med
    for gi, (sig, st, e, sty) in enumerate(GROUPS):
        ei = ENTRIES.index(e)
        p = np.nan_to_num(np.sign(o[sig]))
        p[~np.isfinite(o["U"][:, ei])] = 0
        if st == "strong":
            p[~strong[sig]] = 0
        if sty != "any":
            move = np.nan_to_num(p * (o["entry"][:, ei] - o["p1000"]))
            p[(move <= 0) if sty == "confirm" else (move >= 0)] = 0
        pos[gi] = p
    return pos


def cell_pnl(pos: np.ndarray, r: np.ndarray) -> np.ndarray:
    """[group, day, exit] from positions [group, day] and outcomes [day, entry, side, exit]."""
    ei = np.array([ENTRIES.index(g[2]) for g in GROUPS])
    rg = np.nan_to_num(r[:, ei].transpose(1, 0, 2, 3))           # [group, day, side, exit]
    return (pos > 0)[:, :, None] * rg[:, :, 0] + (pos < 0)[:, :, None] * rg[:, :, 1]


def zstat(p: np.ndarray) -> np.ndarray:
    ss = np.sqrt((p ** 2).sum(axis=1))
    return np.divide(p.sum(axis=1), ss, out=np.zeros_like(ss), where=ss > 0)


# ---------------------------------------------------------------- scoring

def align(a: dict, b: dict) -> tuple[np.ndarray, np.ndarray]:
    common = np.intersect1d(a["day"], b["day"])
    return np.searchsorted(a["day"], common), np.searchsorted(b["day"], common)


def take(o: dict, idx: np.ndarray) -> dict:
    return {k: (v[idx] if isinstance(v, np.ndarray) else v) for k, v in o.items()}


def evaluate(outs: dict, window, n_perm: int = N_PERM, seed: int = SEED) -> dict:
    """Score every cell on the sessions inside `window` (outs may include earlier warmup sessions)."""
    ia, ib = align(outs["ES"], outs["NQ"])
    o = {"ES": take(outs["ES"], ia), "NQ": take(outs["NQ"], ib)}
    keep = (o["ES"]["day"] >= window[0].toordinal()) & (o["ES"]["day"] <= window[1].toordinal())
    pos = {p: positions(o[p])[:, keep] for p in PRODUCTS}            # computed on the full history, then cut
    o = {p: take(o[p], np.flatnonzero(keep)) for p in PRODUCTS}
    year = o["ES"]["year"]
    r1 = {p: net_u(o[p], 1.0) for p in PRODUCTS}
    r2 = {p: net_u(o[p], 2.0) for p in PRODUCTS}
    pnl1 = {p: cell_pnl(pos[p], r1[p]) for p in PRODUCTS}
    pnl2 = {p: cell_pnl(pos[p], r2[p]) for p in PRODUCTS}
    pooled = 0.5 * (pnl1["ES"] + pnl1["NQ"])
    z = zstat(pooled)
    zp = {p: zstat(pnl1[p]) for p in PRODUCTS}

    rng = np.random.default_rng(seed)
    blocks = [np.flatnonzero(year == y) for y in np.unique(year)]
    ge = np.zeros_like(z)
    gep = {p: np.zeros_like(z) for p in PRODUCTS}
    zmax = np.empty(n_perm)
    for i in range(n_perm):
        perm = np.arange(len(year))
        for b in blocks:
            perm[b] = rng.permutation(b)
        pn = {p: cell_pnl(pos[p][:, perm], r1[p]) for p in PRODUCTS}
        zz = zstat(0.5 * (pn["ES"] + pn["NQ"]))
        ge += zz >= z - 1e-12
        zmax[i] = zz.max()
        for p in PRODUCTS:
            gep[p] += zstat(pn[p]) >= zp[p] - 1e-12
    pval = (1 + ge) / (n_perm + 1)

    rows = {}
    years = np.unique(year)
    for gi, g in enumerate(GROUPS):
        ei = ENTRIES.index(g[2])
        for xi, x in enumerate(EXITS):
            row = {"z": float(z[gi, xi]), "p": float(pval[gi, xi]),
                   "pos_years": int(sum(pooled[gi, year == y, xi].sum() > 0 for y in years)), "n_years": len(years)}
            for p in PRODUCTS:
                tr = pos[p][gi] != 0
                n = int(tr.sum())
                a = pnl1[p][gi, tr, xi]
                side = np.where(pos[p][gi] > 0, 0, 1)
                d_idx = np.arange(len(year))
                cost = o[p]["fills"][d_idx, ei, side, xi] * SLIP_TICKS * TICK + COMM_RT / PV[p]
                pts = np.where(tr, o[p]["pts"][d_idx, ei, side, xi] - cost, 0.0)
                gross = np.where(tr, o[p]["pts"][d_idx, ei, side, xi], 0.0)
                daily = np.nan_to_num(pts) * PV[p]
                sd = daily.std(ddof=1)
                eq = np.cumsum(daily)
                row[p] = {"n": n, "long": float((pos[p][gi][tr] > 0).mean()) if n else float("nan"),
                          "net_u": float(a.mean()) if n else float("nan"),
                          "net2_u": float(pnl2[p][gi, tr, xi].mean()) if n else float("nan"),
                          "gross_pts": float(np.nan_to_num(gross)[tr].mean()) if n else float("nan"),
                          "net_pts": float(np.nan_to_num(pts)[tr].mean()) if n else float("nan"),
                          "win": float((a > 0).mean()) if n else float("nan"),
                          "usd_per_trade": float(daily[tr].mean()) if n else float("nan"),
                          "usd_total": float(daily.sum()),
                          "sharpe": float(daily.mean() / sd * np.sqrt(252)) if sd > 0 else float("nan"),
                          "maxdd_usd": float((np.maximum.accumulate(np.r_[0.0, eq])[1:] - eq).max()) if len(eq) else 0.0,
                          "p": float((1 + gep[p][gi, xi]) / (n_perm + 1)), "z": float(zp[p][gi, xi]),
                          "stop_pts": float(np.nanmean((EXIT_SPEC[x][0] or 1.0) * o[p]["U"][tr, ei])) if n else float("nan")}
            rows[cell_name(g, x)] = row
    best = max(rows, key=lambda k: rows[k]["z"])
    return {"window": [str(window[0]), str(window[1])], "sessions": int(len(year)), "cells": rows, "best": best,
            "family_p": float((1 + (zmax >= rows[best]["z"] - 1e-12).sum()) / (n_perm + 1)),
            "null_zmax_q": [float(q) for q in np.quantile(zmax, [0.5, 0.9, 0.95, 0.99])], "n_perm": n_perm}


def passes(row: dict, split: str, k: int = 1) -> bool:
    g = GATE[split]
    es, nq = row["ES"], row["NQ"]
    if not (es["n"] and nq["n"]) or not (es["net_u"] > 0 and nq["net_u"] > 0):
        return False
    if split == "search":
        return (min(es["n"], nq["n"]) >= g["min_trades"] and es["net2_u"] > 0 and nq["net2_u"] > 0
                and row["p"] < g["p_max"] and row["pos_years"] >= g["min_pos_years"])
    pooled2 = 0.5 * (es["net2_u"] + nq["net2_u"]) > 0
    if split == "validate":
        return min(es["n"], nq["n"]) >= g["min_trades"] and pooled2 and row["p"] < g["p_max"]
    return pooled2 and row["p"] < g["p_max"] / k


# ---------------------------------------------------------------- data

def load(product: str, window, warm_days: int = 150, flat_mod: int | None = None) -> dict:
    if window[1] > RESEARCH_END:
        raise ValueError(f"window ends {window[1]}, past the research end {RESEARCH_END}")
    from research_loop_nq.eval import data as D
    lo, hi = window[0] - timedelta(days=warm_days), window[1] + timedelta(days=1)
    ses = [s for s in D.build_sessions(D._raw(lo, hi, product)) if lo <= s.day < hi]
    assert ses[-1].day <= window[1], "LEAK: session past the window"
    return build(ses, product, flat_mod)


def load_outs(split: str) -> dict:
    OUT.mkdir(parents=True, exist_ok=True)
    outs = {}
    for p in PRODUCTS:
        outs[p] = load(p, SPLITS[split])
        np.savez_compressed(OUT / f"outcomes_{split}_{p}.npz", **{k: v for k, v in outs[p].items() if k != "product"})
    return outs


HEAD = (f"{'cell':<32}{'z':>6}{'p':>7}{'yrs+':>5} | " + " | ".join(
    f"{p + ' n':>7}{'long':>5}{'win':>5}{'netU':>7}{'2xU':>7}{'pts':>7}{'$/tr':>7}{'SR':>6}{'p':>6}" for p in PRODUCTS))


def line(name: str, row: dict) -> str:
    s = f"{name:<32}{row['z']:>+6.2f}{row['p']:>7.4f}{row['pos_years']:>3}/{row['n_years']} | "
    return s + " | ".join(
        f"{row[p]['n']:>7}{row[p]['long']:>5.0%}{row[p]['win']:>5.0%}{row[p]['net_u']:>+7.3f}{row[p]['net2_u']:>+7.3f}"
        f"{row[p]['net_pts']:>+7.2f}{row[p]['usd_per_trade']:>+7.1f}{row[p]['sharpe']:>+6.2f}{row[p]['p']:>6.3f}"
        for p in PRODUCTS)


def script_sha() -> str:
    return hashlib.sha256(Path(__file__).resolve().read_bytes()).hexdigest()[:16]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--search", action="store_true")
    mode.add_argument("--validate", action="store_true")
    mode.add_argument("--freeze", nargs="+", metavar="CELL")
    mode.add_argument("--confirm", action="store_true")
    ap.add_argument("--amend", nargs="+", metavar="CELL", default=[],
                    help="with --validate: cells Sunny approved for validation although they failed the search gate")
    ap.add_argument("--perms", type=int, default=N_PERM)
    ap.add_argument("--top", type=int, default=25)
    a = ap.parse_args(argv)
    OUT.mkdir(parents=True, exist_ok=True)

    if a.search:
        res = evaluate(load_outs("search"), SPLITS["search"], a.perms)
        rows = res["cells"]
        ok = [c for c in CELLS if passes(rows[c], "search")]
        res["passed"] = ok
        (OUT / "search.json").write_text(json.dumps(res, indent=1))
        print(f"search {res['window']}: {res['sessions']} sessions, {len(CELLS)} cells, {a.perms} shuffles")
        print(f"best cell {res['best']} z {rows[res['best']]['z']:+.2f}; family p {res['family_p']:.4f} "
              f"(shuffled best-cell z: median {res['null_zmax_q'][0]:.2f}, 95% {res['null_zmax_q'][2]:.2f})")
        pos = sum(1 for c in CELLS if rows[c]["ES"]["net_u"] > 0 and rows[c]["NQ"]["net_u"] > 0)
        print(f"cells net > 0 on both products: {pos}/{len(CELLS)}; passing the search gate: {len(ok)}")
        print("\ntop by pooled z\n" + HEAD)
        for c in sorted(CELLS, key=lambda k: -rows[k]["z"])[:a.top]:
            print(line(c, rows[c]) + ("  PASS" if c in ok else ""))
        print("\nbottom by pooled z (the fade side)\n" + HEAD)
        for c in sorted(CELLS, key=lambda k: rows[k]["z"])[:8]:
            print(line(c, rows[c]))
        print("\nthe published trade (15:30 -> close, no stop)\n" + HEAD)
        for c in ("on30.any.1530.any.time", "rth30.any.1530.any.time", "on30.any.1530.confirm.time",
                  "on30.strong.1530.any.time", "on30.any.1000.any.time", "rth30.any.1000.any.time"):
            print(line(c, rows[c]))
        return 0

    if a.validate:
        s = json.loads((OUT / "search.json").read_text())
        cand = s["passed"] + [c for c in a.amend if c in CELLS and c not in s["passed"]]
        if not cand:
            print("no cell passed the search gate: validation window not opened")
            return 1
        res = evaluate(load_outs("validate"), SPLITS["validate"], a.perms)
        rows = {c: res["cells"][c] for c in cand}           # only search survivors are read
        ok = [c for c in cand if passes(rows[c], "validate")]
        out = {"window": res["window"], "sessions": res["sessions"], "cells": rows, "passed": ok, "amended": a.amend,
               "search_z": {c: s["cells"][c]["z"] for c in cand}}
        (OUT / "validate.json").write_text(json.dumps(out, indent=1))
        print(f"validate {res['window']}: {res['sessions']} sessions, {len(cand)} search survivors\n" + HEAD)
        for c in sorted(cand, key=lambda k: -s["cells"][k]["z"]):
            print(line(c, rows[c]) + ("  PASS" if c in ok else ""))
        print(f"\nvalidated: {', '.join(ok) or 'none'}")
        return 0

    if a.freeze:
        v = json.loads((OUT / "validate.json").read_text())
        bad = [c for c in a.freeze if c not in v["passed"]]
        if bad or len(a.freeze) > 2 or PREREG.exists():
            print(f"refusing: not validated {bad}" if bad else "refusing: at most 2 cells, and only one freeze")
            return 1
        pin = {"cells": a.freeze, "script_sha": script_sha(), "window": [str(d) for d in SPLITS["confirm"]],
               "gate": "net > 0 on ES and NQ, pooled net at 2x > 0, pooled p < 0.05 / k"}
        PREREG.write_text(json.dumps(pin, indent=1) + "\n")
        print(f"frozen {a.freeze} at {pin['script_sha']}")
        return 0

    if a.amend:   # information only: Sunny asked for the 2022-2026 numbers after the cell failed validation
        cells = [c for c in a.amend if c in CELLS]
        outs = load_outs("confirm")
        with LOOKS.open("a") as f:
            f.write(f"INFO ONLY (failed validation) cells={','.join(cells)} at {date.today()}\n")
        res = evaluate(outs, SPLITS["confirm"], a.perms)
        rows = {c: res["cells"][c] for c in cells}
        (OUT / "confirm_info.json").write_text(json.dumps({"window": res["window"], "sessions": res["sessions"],
                                                           "cells": rows, "note": "information only"}, indent=1))
        print(f"confirm window, information only {res['window']}: {res['sessions']} sessions\n" + HEAD)
        for c in cells:
            print(line(c, rows[c]))
        return 0
    if not PREREG.exists():
        print("nothing frozen")
        return 1
    pin = json.loads(PREREG.read_text())
    if pin["script_sha"] != script_sha():
        print("script changed since the freeze; refusing")
        return 1
    if LOOKS.exists() and LOOKS.read_text().strip():
        print("already looked; refusing a second look")
        return 1
    outs = load_outs("confirm")
    with LOOKS.open("a") as f:
        f.write(f"cells={','.join(pin['cells'])} script={pin['script_sha']} at {date.today()}\n")
    res = evaluate(outs, SPLITS["confirm"], a.perms)
    k = len(pin["cells"])
    rows = {c: res["cells"][c] for c in pin["cells"]}
    verdict = {c: "PASS" if passes(rows[c], "confirm", k) else "FAIL" for c in pin["cells"]}
    (OUT / "confirm.json").write_text(json.dumps({"prereg": pin, "window": res["window"], "cells": rows,
                                                  "verdict": verdict}, indent=1))
    print(f"confirm {res['window']}: {res['sessions']} sessions\n" + HEAD)
    for c in pin["cells"]:
        print(line(c, rows[c]) + f"  {verdict[c]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
