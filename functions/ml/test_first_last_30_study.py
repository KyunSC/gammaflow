"""Offline checks for first_last_30_study on synthetic 1-minute futures bars."""
import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd

import first_last_30_study as fl

ET = fl.ET


def weekdays(n, start=date(2015, 1, 5), skip=()):
    out, d = [], start
    while len(out) < n:
        if d.weekday() < 5 and d not in skip:
            out.append(d)
        d += timedelta(days=1)
    return out


def make_bars(days, seed=0, k_mom=0.0, last_drift=0.0, morning_drift=0.0, sigma=4e-4, overnight=2e-3,
              inst_of=None, offset_of=None, early=(), holes=(), lo=570, hi=960):
    """RTH 1m bars (stamped at their start, UTC index like Databento) on a log random walk.

    k_mom: the last half hour drifts by k_mom * on30 (planted intraday momentum).
    last_drift / morning_drift: per-bar log drift in 15:30-15:59 / 09:30-09:59 on every day (no timing info).
    inst_of(day) -> instrument id; offset_of(inst) -> constant price premium of that contract (a roll gap).
    early: days that stop at 13:00; holes: days missing 15:40-15:49."""
    rng = np.random.default_rng(seed)
    inst_of = inst_of or (lambda d: 1)
    offset_of = offset_of or (lambda i: 0.0)
    rows, idx = [], []
    lp, prev_close = np.log(4000.0), None
    for d in days:
        lp += overnight * rng.standard_normal()
        p_close_prev = prev_close
        inst = inst_of(d)
        t0 = pd.Timestamp(f"{d} 00:00", tz=ET)
        on30 = None
        end = 780 if d in early else hi
        for mnt in range(lo, end):
            o = lp
            drift = morning_drift if mnt < 600 else 0.0
            if mnt >= 930 and on30 is not None:
                drift += k_mom * on30 / 30 + last_drift
            lp = o + drift + sigma * rng.standard_normal()
            if mnt == 599:
                on30 = lp - (p_close_prev if p_close_prev is not None else lp)
            if d in holes and 940 <= mnt < 950:
                continue
            off = offset_of(inst)
            co, cc = np.exp(o) + off, np.exp(lp) + off
            rows.append((co, max(co, cc), min(co, cc), cc, 100.0 + (inst == inst_of(d)) * 1000, inst))
            idx.append((t0 + pd.Timedelta(minutes=mnt)).tz_convert("UTC"))
        prev_close = lp
    df = pd.DataFrame(rows, columns=["open", "high", "low", "close", "volume", "instrument_id"],
                      index=pd.DatetimeIndex(idx, name="ts_event"))
    return df


def days_of(df, start=date(2000, 1, 1), end=date(2030, 1, 1)):
    return fl.day_table(fl.session_table(df), start, end)


class Prices(unittest.TestCase):
    def test_picks_the_right_bars_across_dst(self):
        days = weekdays(10, start=date(2015, 3, 2))   # DST starts 2015-03-08
        df = make_bars(days, seed=1)
        tab = fl.session_table(df)
        et = df.index.tz_convert(ET)
        for d in (days[0], days[-1]):
            row = tab.loc[(pd.Timestamp(d), 1)]
            on_day = df[et.date == d]
            m = et[et.date == d].hour * 60 + et[et.date == d].minute
            self.assertAlmostEqual(row["open0930"], on_day["open"][m == 570].iloc[0])
            self.assertAlmostEqual(row["p1000"], on_day["close"][m == 599].iloc[0])
            self.assertAlmostEqual(row["entry"], on_day["open"][m == 930].iloc[0])
            self.assertAlmostEqual(row["exit"], on_day["close"][m == 959].iloc[0])
            self.assertAlmostEqual(row["p1530"], on_day["close"][m == 929].iloc[0])
            self.assertEqual(row["n_last"], 30)

    def test_returns_are_defined_as_documented(self):
        df = make_bars(weekdays(5), seed=2)
        d, sk = days_of(df)
        self.assertEqual(sk["no_prior_close"], 1)   # the first day has no previous close
        tab = fl.session_table(df)
        r = d.iloc[1]
        prev = tab.loc[(d.iloc[0]["td"], 1), "last_close"]
        self.assertAlmostEqual(r["on30"], np.log(r["p1000"] / prev))
        self.assertAlmostEqual(r["rth30"], np.log(r["p1000"] / r["open0930"]))
        self.assertAlmostEqual(r["move"], r["exit"] - r["entry"])

    def test_skips_early_closes_holes_and_stale_prior(self):
        days = weekdays(30)
        df = make_bars(days, seed=3, early={days[5]}, holes={days[9]})
        d, sk = days_of(df)
        self.assertEqual(sk["early_close"], 1)
        self.assertEqual(sk["data_hole"], 1)
        self.assertNotIn(pd.Timestamp(days[5]), set(d["td"]))
        self.assertNotIn(pd.Timestamp(days[9]), set(d["td"]))
        # the day after an early close still gets a prior close (the 13:00 last price)
        self.assertIn(pd.Timestamp(days[6]), set(d["td"]))
        # a gap of more than 4 calendar days in the data leaves no prior close
        gap = [x for x in days if not (days[15] <= x <= days[20])]
        d2, sk2 = days_of(make_bars(gap, seed=3))
        self.assertEqual(sk2["no_prior_close"], 2)

    def test_roll_does_not_create_a_fake_overnight_move(self):
        days = weekdays(40)
        roll = days[20]
        df_a = make_bars(days, seed=4, inst_of=lambda d: 1)
        # the same price path quoted on two contracts, the new one at a +50 point premium, both trading every day
        new = make_bars(days, seed=4, inst_of=lambda d: 2, offset_of=lambda i: 50.0)
        et_a, et_n = df_a.index.tz_convert(ET).date, new.index.tz_convert(ET).date
        old_vol = np.where(et_a < roll, 2000.0, 10.0)
        new_vol = np.where(et_n < roll, 10.0, 2000.0)
        df_a["volume"], new["volume"] = old_vol, new_vol
        d, _ = days_of(pd.concat([df_a, new]).sort_index())
        r = d[d["td"] == pd.Timestamp(roll)].iloc[0]
        self.assertEqual(r["inst"], 2)
        self.assertLess(abs(r["on30"]), 0.01)   # a 50 point (1.25%) jump would show if the old close were used


class Signals(unittest.TestCase):
    def test_combined_rule_trades_only_on_agreement(self):
        d = pd.DataFrame({"on30": [0.01, 0.01, -0.02, -0.01, 0.0], "r12": [0.002, -0.001, -0.003, 0.004, 0.001]})
        np.testing.assert_array_equal(fl.positions(d, "on30_r12"), [1, 0, -1, 0, 0])
        np.testing.assert_array_equal(fl.positions(d, "on30"), [1, 1, -1, -1, 0])

    def test_perm_p_is_nan_without_variation(self):
        self.assertTrue(np.isnan(fl.perm_p(np.arange(5.0), np.ones(5))))

    def test_ols_recovers_slope(self):
        rng = np.random.default_rng(0)
        x = rng.standard_normal(2000)
        y = 0.3 * x + rng.standard_normal(2000)
        r = fl.ols_hc(y, x[:, None])
        self.assertAlmostEqual(r["beta"][0], 0.3, delta=0.06)
        self.assertGreater(r["t"][0], 8)


class Detection(unittest.TestCase):
    N = 700

    def test_random_walk_passes_nothing(self):
        d, _ = days_of(make_bars(weekdays(self.N), seed=5))
        for sig in fl.SIGNALS:
            res = fl.score(d, sig, "ES", reps=500)
            self.assertEqual(fl.verdict(res, fl.ALPHA / len(fl.CELLS)), "FAIL", sig)
            self.assertLess(res["mean"], 0.5)   # costs make the expected net negative

    def test_planted_momentum_is_found(self):
        d, _ = days_of(make_bars(weekdays(self.N), seed=6, k_mom=0.25))
        res = fl.score(d, "on30", "ES", reps=500)
        self.assertEqual(fl.verdict(res, fl.ALPHA / len(fl.CELLS)), "PASS")
        self.assertGreater(res["reg"]["t"][0], 3)
        # rth30 misses the overnight part that drives it here, so it is weaker
        self.assertLess(fl.score(d, "rth30", "ES", reps=200)["reg"]["t"][0], res["reg"]["t"][0])

    def test_long_bias_alone_is_not_timing(self):
        # mornings mostly up and the last half hour drifts up every day, independently: a sign rule is mostly long
        # and earns money, but the permutation (same long/short mix) shows there is no timing
        d, _ = days_of(make_bars(weekdays(self.N), seed=7, morning_drift=4e-5, last_drift=3e-5, overnight=1e-4))
        res = fl.score(d, "rth30", "ES", reps=1000)
        self.assertGreater(res["long_share"], 0.65)
        self.assertGreater(res["gross"], 0)
        self.assertGreater(res["always"], 0)
        self.assertGreater(res["p"], 0.01)

    def test_diagnostics_present(self):
        d, _ = days_of(make_bars(weekdays(300, start=date(2017, 6, 1)), seed=8))
        res = fl.score(d, "on30", "MES", reps=100)
        self.assertEqual(set(res["terciles"]), {"low", "mid", "high"})
        self.assertGreater(res["pre_pub"]["n"], 0)
        self.assertGreater(res["post_pub"]["n"], 0)
        self.assertAlmostEqual(fl.cost_points("MES"), 0.5 + 1.0 / 5)
        self.assertAlmostEqual(fl.cost_points("ES", 2.0), 2 * (0.5 + 4.5 / 50))


class Holdout(unittest.TestCase):
    def test_nq_after_2021_is_never_read(self):
        self.assertEqual(fl.DIRS["NQ"], (fl.DATA / "nq-ohlcv-1m-early" / "NQ",))
        self.assertEqual(fl.CONFIRM_PRODUCT, "ES")
        self.assertLessEqual(fl.CONFIRM[1], fl.RESEARCH_END)
        self.assertLessEqual(fl.EXPLORE[1], date(2021, 12, 31))

    def test_load_refuses_past_research_end_and_filters(self):
        with tempfile.TemporaryDirectory() as tmp:
            days = weekdays(15, start=date(2026, 8, 3))
            make_bars(days, seed=9).to_parquet(Path(tmp) / "x.parquet")
            with self.assertRaises(ValueError):
                fl.load("ES", (date(2026, 8, 1), date(2026, 8, 20)), dirs=(tmp,))
            df = fl.load("ES", (date(2026, 8, 10), date(2026, 8, 14)), dirs=(tmp,))
            self.assertLessEqual(df.index.tz_convert(ET).date.max(), date(2026, 8, 14))
            self.assertGreaterEqual(df.index.tz_convert(ET).date.min(), date(2026, 8, 3))

    def _confirm_env(self, tmp, n_days):
        tmp = Path(tmp)
        days = weekdays(n_days, start=date(2022, 1, 3))
        (tmp / "bars").mkdir()
        make_bars(days, seed=10).to_parquet(tmp / "bars" / "a.parquet")
        return [mock.patch.object(fl, "PREREG", tmp / "prereg.json"), mock.patch.object(fl, "LOOKS", tmp / "looks.log"),
                mock.patch.object(fl, "OUT", tmp / "out"), mock.patch.dict(fl.DIRS, {"ES": (tmp / "bars",)})]

    def test_freeze_confirm_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            patches = self._confirm_env(tmp, 1200)
            for p in patches:
                p.start()
            try:
                self.assertEqual(fl.main(["--confirm"]), 1)              # nothing frozen
                self.assertEqual(fl.main(["--freeze", "on30"]), 0)
                self.assertEqual(fl.main(["--freeze", "rth30"]), 1)      # no re-freeze
                pin = json.loads(fl.PREREG.read_text())
                self.assertEqual((pin["signal"], pin["contract"]), ("on30", "ES"))
                self.assertEqual(fl.main(["--check"]), 0)
                self.assertFalse(fl.LOOKS.exists())
                self.assertEqual(fl.main(["--confirm", "--perms", "100"]), 0)
                self.assertEqual(len(fl.looks()), 1)
                self.assertEqual(fl.main(["--confirm", "--perms", "100"]), 1)   # no second look
            finally:
                for p in patches:
                    p.stop()

    def test_incomplete_download_does_not_spend_the_look(self):
        with tempfile.TemporaryDirectory() as tmp:
            patches = self._confirm_env(tmp, 600)
            for p in patches:
                p.start()
            try:
                fl.main(["--freeze", "on30"])
                self.assertEqual(fl.main(["--confirm"]), 1)
                self.assertFalse(fl.LOOKS.exists())
            finally:
                for p in patches:
                    p.stop()

    def test_changed_script_refuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            patches = self._confirm_env(tmp, 10)
            for p in patches:
                p.start()
            try:
                fl.main(["--freeze", "on30"])
                pin = json.loads(fl.PREREG.read_text())
                pin["script_sha"] = "0" * 16
                fl.PREREG.write_text(json.dumps(pin))
                self.assertEqual(fl.main(["--confirm"]), 1)
                self.assertFalse(fl.LOOKS.exists())
            finally:
                for p in patches:
                    p.stop()


if __name__ == "__main__":
    unittest.main()
