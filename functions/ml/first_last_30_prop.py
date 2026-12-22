"""Prop-account outcomes for first_last_30_grid cells: Lucid Flex 50K (MNQ / MES) and MFP Elite 50K (NAS100 perp costs
on NQ bars), each against the same trades taken on a random side.

Reads the outcomes saved by first_last_30_grid.py for one split (default: search, 2011-2018), so it opens no new data.
Sizing: contracts = risk$ / (stop points x $ per point); cells without a stop are sized on 1.0U. Lucid: whole micros,
capped at 40 (4 minis). Elite: fractional units, perp costs (0.0025% per fill, 0.4 bp per market fill = 1 pt at NQ 27,000, 0.015%/day swap)
instead of tick slippage + commission. One equity point per session with the trade's worst and best open P&L, so
the daily loss limit and intraday floor see the excursion. Bootstrap: 5-session blocks, 750-session horizon; paths
that never resolve count as no payout and still pay the fee.

    cd functions/ml && .venv/bin/python -B first_last_30_prop.py [--split search] [--cells ...] [--paths 1000]

Output: data/first_last_30_grid/prop_<split>.json
"""
from __future__ import annotations

import argparse
import json

import numpy as np

import first_last_30_grid as G
from flybrain.prop import resolve_plan as lucid_plan, run_prop as lucid_run
from research_loop_crypto.eval.prop import resolve_plan as mfp_plan, run_prop as mfp_run

CAPITAL = 50000.0
RISKS = (300, 600, 1000)
COIN_SEEDS = tuple(range(1, 11))
HORIZON, BLOCK = 750, 5
PRICE = {"lucid": 80.50, "elite": 371.0}     # Flex 50K with the ~30% coupon; Elite 50K at 25% off
DEFAULT_CELLS = ("on30.strong.1200.confirm.s05", "on30.strong.1000.any.s05", "on30.strong.1200.confirm.s10",
                 "on30.any.1530.any.time")


def load(split: str) -> dict:
    outs = {}
    for p in G.PRODUCTS:
        z = np.load(G.OUT / f"outcomes_{split}_{p}.npz")
        outs[p] = {k: z[k] for k in z.files} | {"product": p}
    return outs


def cell_parts(cell: str):
    sig, st, e, sty, x = cell.split(".")
    g = (sig, st, int(e[:2]) * 60 + int(e[2:]), sty)
    return G.GROUPS.index(g), G.ENTRIES.index(g[2]), G.EXITS.index(x), x


def series(o: dict, pos: np.ndarray, ei: int, xi: int, x: str, risk: float, firm: str, window):
    keep = (o["day"] >= window[0].toordinal()) & (o["day"] <= window[1].toordinal())
    pv = G.PV[o["product"]]
    k = G.EXIT_SPEC[x][0] or 1.0
    eq = CAPITAL
    out = {n: [] for n in ("equity", "barLo", "barHi", "barOpen", "time")}
    taken, usd = 0, []
    for d in np.flatnonzero(keep):
        p = pos[d]
        out["barOpen"].append(eq)
        if p == 0 or not np.isfinite(o["U"][d, ei]):
            out["time"].append(float(o["t_close"][d]))
            for n in ("equity", "barLo", "barHi"):
                out[n].append(eq)
            continue
        si = 0 if p > 0 else 1
        stop_pts = k * o["U"][d, ei]
        pts, fills = o["pts"][d, ei, si, xi], o["fills"][d, ei, si, xi]
        if firm == "lucid":
            ct = min(40.0, np.floor(risk / (stop_pts * pv)))
            cost = fills * G.SLIP_TICKS * G.TICK * pv + G.COMM_RT
        else:   # units of 1 MNQ-equivalent (2 perp units), fractional
            ct = risk / (stop_pts * pv)
            px = o["entry"][d, ei]
            hold_days = (o["t_exit"][d, ei, si, xi] - (o["t_close"][d] - (960 - G.ENTRIES[ei]) * 60)) / 86400
            cost = pv * px * (2 * 0.000025 + fills * 0.00004 + 0.00015 * max(hold_days, 0.0))
        out["time"].append(float(o["t_exit"][d, ei, si, xi]))
        if ct <= 0:
            for n in ("equity", "barLo", "barHi"):
                out[n].append(eq)
            continue
        taken += 1
        pnl = ct * (pts * pv - cost)
        usd.append(pnl)
        out["barLo"].append(eq + min(ct * (o["mae"][d, ei, si, xi] * pv - cost), pnl, 0.0))
        out["barHi"].append(eq + max(ct * o["mfe"][d, ei, si, xi] * pv, pnl, 0.0))
        eq += pnl
        out["equity"].append(eq)
    res = {n: np.array(v) for n, v in out.items() if n != "time"}
    res["initialCapital"] = CAPITAL
    usd = np.array(usd)
    daily = np.diff(np.r_[CAPITAL, res["equity"]])
    sharpe = float(daily.mean() / daily.std(ddof=1) * np.sqrt(252)) if daily.std() > 0 else float("nan")
    return res, np.array(out["time"]), {"taken": taken, "usd_per_trade": float(usd.mean()) if taken else 0.0,
                                        "sharpe": sharpe, "total": float(usd.sum())}


def prop(res, time, firm: str, paths: int) -> dict:
    if firm == "lucid":
        plan = lucid_plan("flex", "50k", True)
        plan["price"] = PRICE["lucid"]
        r = lucid_run(res, time, plan=plan, initial_capital=CAPITAL, paths=paths, block_size=BLOCK, horizon=HORIZON,
                      keep_attempts=False, replay_history=False)
    else:
        plan = mfp_plan("elite", "50k", True, firm="mfp")
        plan["price"] = PRICE["elite"]
        r = mfp_run(res, time, plan=plan, initial_capital=CAPITAL, paths=paths, block_size=BLOCK, horizon=HORIZON,
                    keep_attempts=False, replay_history=False)
    b = r["bootstrap"]
    frac = b["resolved"] / b["attempts"] if b["attempts"] else 0.0
    take = (b["meanTake"] if b["resolved"] else 0.0) * frac
    return {"p_pass": (b["passRate"] if b["resolved"] else 0.0) * frac,
            "p_payout": (b["pPayout"] if b["resolved"] else 0.0) * frac, "take": take,
            "ev": take - plan["price"], "unresolved": 1 - frac, "days": b["meanDaysUsed"]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--split", default="search", choices=("search", "validate", "confirm"))
    ap.add_argument("--cells", nargs="+", default=list(DEFAULT_CELLS))
    ap.add_argument("--paths", type=int, default=1000)
    a = ap.parse_args()
    outs, window = load(a.split), G.SPLITS[a.split]
    pos = {p: G.positions(outs[p]) for p in G.PRODUCTS}
    rows = []
    print(f"{a.split} {window[0]} -> {window[1]}; coin = same trades, random side, mean of {len(COIN_SEEDS)} seeds")
    print(f"{'cell':<30}{'acct':>12}{'risk':>6}{'trades':>7}{'$/tr':>7}{'SR':>6} | {'pass':>5}{'payout':>7}{'EV':>7}"
          f"{'days':>6} | {'coin pass':>9}{'payout':>7}{'EV':>7} | {'edge EV':>8}")
    for cell in a.cells:
        gi, ei, xi, x = cell_parts(cell)
        for firm, prod in (("lucid", "NQ"), ("lucid", "ES"), ("elite", "NQ")):
            o = outs[prod]
            for risk in RISKS:
                res, t, st = series(o, pos[prod][gi], ei, xi, x, risk, firm, window)
                real = prop(res, t, firm, a.paths)
                coins = []
                for seed in COIN_SEEDS:
                    rnd = np.random.default_rng(seed).choice([-1.0, 1.0], size=pos[prod].shape[1])
                    cr, ct, _ = series(o, np.where(pos[prod][gi] != 0, rnd, 0.0), ei, xi, x, risk, firm, window)
                    coins.append(prop(cr, ct, firm, a.paths))
                coin = {k: float(np.mean([c[k] for c in coins])) for k in coins[0]}
                coin["ev_sd"] = float(np.std([c["ev"] for c in coins], ddof=1))
                rows.append({"cell": cell, "firm": firm, "product": prod, "risk": risk, **st, "real": real, "coin": coin})
                acct = f"{'Flex' if firm == 'lucid' else 'Elite'} {'MNQ' if prod == 'NQ' else 'MES'}" if firm == "lucid" \
                    else "Elite NAS100"
                print(f"{cell:<30}{acct:>12}{risk:>6}{st['taken']:>7}{st['usd_per_trade']:>+7.1f}{st['sharpe']:>+6.2f} | "
                      f"{real['p_pass']:>5.0%}{real['p_payout']:>7.0%}{real['ev']:>+7.0f}{real['days']:>6.0f} | "
                      f"{coin['p_pass']:>9.0%}{coin['p_payout']:>7.0%}{coin['ev']:>+7.0f} | "
                      f"{real['ev'] - coin['ev']:>+8.0f}", flush=True)
    (G.OUT / f"prop_{a.split}.json").write_text(json.dumps({"window": [str(d) for d in window], "paths": a.paths,
                                                            "price": PRICE, "rows": rows}, indent=1))


if __name__ == "__main__":
    main()
