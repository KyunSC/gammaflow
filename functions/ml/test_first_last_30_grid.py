"""Synthetic checks for first_last_30_grid.py: fills, no look-ahead in the filters, and the null."""
import numpy as np

import first_last_30_grid as G


def _path():
    c = np.r_[np.arange(100, 110.), np.arange(110, 95, -1.)]
    o = np.r_[100, c[:-1]]
    return o, np.maximum(o, c) + .25, np.minimum(o, c) - .25, c


def test_fills():
    pts, fills, mae, mfe, xb = G.simulate(*_path(), 4.0)
    x = {n: i for i, n in enumerate(G.EXITS)}
    assert pts[0, x["time"]] == -4 and pts[1, x["time"]] == 4
    assert pts[0, x["s05_t1"]] == 2 and fills[0, x["s05_t1"]] == 1      # target is a limit: one market fill
    assert pts[1, x["s05"]] == -2 and xb[1, x["s05"]] == 2              # short stopped on the way up
    assert pts[0, x["trail05"]] == 8                                    # trailed 2 below the best close of 110
    assert mae[1, x["s05"]] == -2 and mfe[0, x["s05_t2"]] == 4          # excursions capped at the fill


def test_target_needs_a_tick_through():
    o, h, l, c = _path()
    h = np.minimum(h, 102.0)                                            # touches 102 = entry + 1R, never trades through
    pts, fills, *_ = G.simulate(o, h, l, c, 4.0)
    assert fills[0, G.EXITS.index("s05_t1")] == 2


def _outs(seed, D=900, drift=0.0):
    rng = np.random.default_rng(seed)
    nE, nX = len(G.ENTRIES), len(G.EXITS)
    sig = rng.normal(0, 1, D)
    base = rng.normal(0, 1, (D, nE, 1, nX)) + drift * sig[:, None, None, None]
    pts = np.concatenate([base, -base], axis=2) * 10
    year = 2011 + np.arange(D) // 250
    return {"day": 730000 + np.arange(D), "year": year, "on30": sig * 1e-3, "rth30": sig * 1e-3,
            "p1000": np.full(D, 100.0), "entry": 100 + rng.normal(0, 1, (D, nE)), "U": np.full((D, nE), 10.0),
            "pts": pts, "fills": np.full((D, nE, 2, nX), 2.0), "product": "ES"}


def test_filters_use_only_the_past():
    a = _outs(1)
    b = {k: (v.copy() if isinstance(v, np.ndarray) else v) for k, v in a.items()}
    b["on30"][500:] *= -7
    b["rth30"][500:] *= -7
    assert np.array_equal(G.positions(a)[:, :500], G.positions(b)[:, :500])


def test_random_walk_passes_nothing_and_planted_momentum_is_found():
    for drift, want in ((0.0, False), (0.25, True)):
        es = _outs(2, D=2000, drift=drift)
        nq = {**_outs(3, D=2000, drift=drift), "product": "NQ"}
        res = G.evaluate({"ES": es, "NQ": nq}, (G.date.fromordinal(730000), G.date.fromordinal(732100)), n_perm=200)
        ok = [c for c in G.CELLS if G.passes(res["cells"][c], "search")]
        assert bool(ok) == want and (res["family_p"] < 0.05) == want
