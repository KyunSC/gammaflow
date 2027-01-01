"""vol_forward_log: what it logs, and that nothing after 09:35 or any P&L can reach the log or the screen."""
import contextlib
import io
import os
import plistlib
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

import pandas as pd

import delta_hedge as dh
import vol_forward_log as vf
from test_delta_hedge import write_day

SPEC = {**dh.FORWARD_SPEC, "symbol": "TST", "min_sessions": 4}
DAYS = {"2026-09-25": ["2026-09-25"], "2026-09-28": ["2026-09-28", "2026-09-30"], "2026-09-29": ["2026-09-30"],
        "2026-09-30": ["2026-09-30"], "2026-11-27": ["2026-11-27"]}


def quote(root: Path, day: str, strike: float, right: str, **values) -> None:
    """Overwrite one same-day contract's 09:35 quote in write_day's partition."""
    p = root / "symbol=TST" / f"date={day}" / "part.parquet"
    df = pd.read_parquet(p)
    at = (df["timestamp"] == pd.Timestamp(f"{day} 09:35", tz=dh.ET)) & (df["strike"] == strike) & (df["right"] == right) & (df["expiration"] == day)
    assert at.sum() == 1
    for k, v in values.items():
        df.loc[at, k] = v
    df.to_parquet(p, index=False)


class VolForwardLogTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "thetadata" / "iv_5m"
        self.log = Path(tmp.name) / "delta_hedge" / "forward_sessions.csv"
        for day, exps in DAYS.items():
            write_day(self.root, day, exps)
        boom = mock.Mock(side_effect=AssertionError("P&L code was called"))
        for name, value in (("IV_ROOT", self.root), ("OUT_DIR", self.log.parent), ("hedge_pnl", boom), ("forward_day", boom),
                            ("run_forward", boom)):
            p = mock.patch.object(dh, name, value)
            p.start()
            self.addCleanup(p.stop)

    def rows(self):
        vf.log_sessions(SPEC, self.log)
        return vf.read_log(self.log)

    def test_logs_each_forward_session_once(self):
        rows = self.rows()
        self.assertEqual([(r["date"], r["status"]) for r in rows],
                         [("2026-09-28", "traded"), ("2026-09-29", "no same-day expiry"), ("2026-09-30", "traded"),
                          ("2026-11-27", "half day")])  # 09-25 is before the spec's start
        text = self.log.read_text()
        self.assertEqual(vf.log_sessions(SPEC, self.log), [])
        self.assertEqual(self.log.read_text(), text)
        write_day(self.root, "2026-10-01", ["2026-10-01"])
        self.assertEqual([r["date"] for r in vf.log_sessions(SPEC, self.log)], ["2026-10-01"])
        self.assertTrue(self.log.read_text().startswith(text))

    def test_entry_is_the_one_the_scorer_will_sell(self):
        quote(self.root, "2026-09-28", 99.0, "PUT", bid=0.01, ask=0.02)  # 99 is quoted too, but 101 is nearer 100.34
        r = self.rows()[0]
        self.assertEqual((float(r["strike"]), r["note"]), (101.0, ""))
        d = dh.load_day("TST", "2026-09-28", 0, research=False)
        self.assertEqual(float(r["strike"]), d["strike"])
        for leg in ("call", "put"):
            self.assertAlmostEqual(float(r[f"{leg}_bid"]), d[f"{leg}_bid"][0])
            self.assertAlmostEqual(float(r[f"{leg}_ask"]), d[f"{leg}_ask"][0])
        self.assertAlmostEqual(float(r["credit_bid"]), 100 * dh.straddle_path(d)["fills"][0], places=2)
        self.assertEqual(float(r["fee"]), 1.3)

    def test_a_crossed_entry_quote_is_marked_and_not_called_a_fill(self):
        day = "2026-09-28"
        quote(self.root, day, 101.0, "CALL", bid=0.50, ask=0.40)
        r = self.rows()[0]
        self.assertEqual((r["status"], float(r["strike"]), float(r["call_bid"])), ("traded", 101.0, 0.5))
        self.assertIn("bid above ask", r["note"])
        self.assertEqual((r["credit_bid"], r["credit_mid"], r["spread_usd"]), ("", "", ""))
        d = dh.load_day("TST", day, 0, research=False)  # the scorer trades the same strike, at the 09:40 quote
        self.assertEqual(d["strike"], 101.0)
        self.assertLess(d["call_bid"][0], 0.4)

    def test_a_missing_0935_bar_is_not_called_a_missing_expiry(self):
        p = vf.part("TST", "2026-09-28")
        df = pd.read_parquet(p)
        df[df["timestamp"] != pd.Timestamp("2026-09-28 09:35", tz=dh.ET)].to_parquet(p, index=False)
        self.assertEqual(self.rows()[0]["status"], "no 09:35 bar in the quotes")
        self.assertIsNone(dh.load_day("TST", "2026-09-28", 0, research=False))  # the scorer drops the day too

    def test_nothing_after_0935_moves_a_logged_value(self):
        day = "2026-09-28"
        before = self.rows()[0]
        p = vf.part("TST", day)
        df = pd.read_parquet(p)
        later = df["timestamp"] > pd.Timestamp(f"{day} 09:35", tz=dh.ET)
        self.assertGreater(later.sum(), 100)
        df.loc[later, ["bid", "ask", "underlying_price"]] *= 3
        df.to_parquet(p, index=False)
        self.log.unlink()
        after = self.rows()[0]
        skip = {"file_sha256", "logged_at"}
        self.assertEqual({k: v for k, v in before.items() if k not in skip}, {k: v for k, v in after.items() if k not in skip})
        self.assertNotEqual(before["file_sha256"], after["file_sha256"])

    def test_no_pnl_column_and_none_in_the_output(self):
        self.assertFalse([c for c in vf.COLS if any(w in c for w in ("pnl", "rv", "close", "settle", "exit"))])
        out = io.StringIO()
        with mock.patch.object(dh, "FORWARD_SPEC", SPEC), mock.patch.object(vf, "LOG", self.log), \
                mock.patch.object(dh, "read_forward_log", return_value=[]), \
                mock.patch.object(vf.sys, "argv", ["x", "--no-fetch"]), contextlib.redirect_stdout(out):
            self.assertEqual(vf.main(), 0)
        self.assertIn("2 of 4 sessions traded", out.getvalue())
        self.assertIn("P&L not computed", out.getvalue())
        self.assertNotIn("$", out.getvalue())

    def test_status_counts_gaps_and_says_when(self):
        rows = self.rows()
        lines = "\n".join(vf.status_lines(SPEC, rows, date(2026, 10, 3), {date(2026, 10, 1)}, 0))
        self.assertIn("1 day(s) without quotes: 2026-10-02", lines)  # 10-01 is a closure here
        self.assertIn("the 4th comes around October 2026", lines)
        (self.root / "symbol=TST" / "date=2026-10-02").mkdir()
        (self.root / "symbol=TST" / "date=2026-10-02" / "_empty").touch()
        self.assertIn("ThetaData answered with no rows for 2026-10-02",
                      "\n".join(vf.status_lines(SPEC, rows, date(2026, 10, 3), set(), 0)))
        double = "\n".join(vf.status_lines(SPEC, rows[::-1] + rows, date(2026, 10, 3), set(), 0))  # dates count once
        self.assertIn("2 of 4 sessions traded, 2026-09-28 to 2026-09-30", double)
        full = {**SPEC, "min_sessions": 2}
        self.assertIn("Enough sessions", "\n".join(vf.status_lines(full, rows, date(2026, 10, 1), set(), 0)))
        self.assertIn("may be spent", "\n".join(vf.status_lines(full, rows, date(2026, 10, 1), set(), 1)))

    def test_verify_names_changed_and_missing_files(self):
        rows = self.rows()
        self.assertEqual(vf.verify(SPEC, rows), [])
        with vf.part("TST", "2026-09-28").open("ab") as f:
            f.write(b"x")
        vf.part("TST", "2026-09-30").unlink()
        self.assertEqual(vf.verify(SPEC, rows), ["2026-09-28: the quote file changed since it was logged",
                                                 "2026-09-30: the quote file is gone"])
        self.assertIn("another spec", "\n".join(vf.verify({**SPEC, "hedge_cost_bps": 1}, rows)))
        rows[-1]["code_sha256"] = "0"
        self.assertIn("changed since the log began", vf.verify(SPEC, rows)[-1])

    def test_verify_names_a_session_that_was_never_logged(self):
        rows = self.rows()
        write_day(self.root, "2026-10-01", ["2026-10-01"])
        self.assertEqual(vf.verify(SPEC, rows), ["2026-10-01: downloaded but never logged, run vol_forward_log.py --no-fetch"])

    def test_the_code_fingerprint_covers_the_calculators_constants(self):
        rows = self.rows()
        for name in ("RISK_FREE_RATE", "MIN_IV"):
            with mock.patch.object(dh, name, 0.035):
                self.assertIn(name, "\n".join(vf.verify(SPEC, rows)))

    def test_a_second_run_does_nothing_while_one_is_going(self):
        holder = subprocess.Popen(  # another process, as with --schedule
            [sys.executable, "-B", "-c", "import sys, pathlib, delta_hedge as dh, vol_forward_log as vf\n"
             "dh.OUT_DIR = pathlib.Path(sys.argv[1])\nwith vf.only_run() as ok:\n"
             "    print('held' if ok else 'refused', flush=True)\n    sys.stdin.read()", str(dh.OUT_DIR)],
            cwd=vf.HERE, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(holder.stdout.close)
        self.assertEqual(holder.stdout.readline(), "held\n")
        out = io.StringIO()
        with mock.patch.object(dh, "FORWARD_SPEC", SPEC), mock.patch.object(vf, "LOG", self.log), \
                mock.patch.object(dh, "read_forward_log", return_value=[]), mock.patch.object(vf, "fetch", return_value=None), \
                mock.patch.object(vf.sys, "argv", ["x"]), contextlib.redirect_stdout(out):
            self.assertEqual(vf.main(), 2)
            self.assertFalse(self.log.exists())
            holder.communicate()
            self.assertEqual(vf.main(), 0)
        self.assertIn("another vol_forward_log.py is running", out.getvalue())
        self.assertEqual(len(vf.read_log(self.log)), 4)

    def test_fetch_asks_for_the_forward_sessions_only_and_yields_to_a_backfill(self):
        lock = self.root.parent / ".backfill.lock"
        held = []
        answer = lambda *a, **k: held.append((lock / "pid").read_text().strip()) or mock.Mock(returncode=1)  # noqa: E731
        with mock.patch.object(vf.subprocess, "run", side_effect=answer) as run:
            self.assertEqual(vf.fetch(dh.FORWARD_SPEC), 1)
            cmd = run.call_args.args[0]
            self.assertEqual(cmd[2:], ["oi", "iv_5m", "--download", "--symbols", "QQQ", "--start", "2026-09-28"])
            self.assertEqual(held, [str(os.getpid())])  # run_backfill.sh's lock is ours meanwhile, and given back
            self.assertFalse(lock.exists())
            lock.mkdir()
            (lock / "pid").write_text("999999999\n")  # left by a killed run
            self.assertEqual(vf.fetch(dh.FORWARD_SPEC), 1)
            lock.mkdir()
            for name in ("pid", "vol_forward_log"):  # a killed run of ours whose pid is a live program's by now
                (lock / name).write_text(f"{os.getppid()}\n")
            self.assertEqual(vf.fetch(dh.FORWARD_SPEC), 1)
            run.reset_mock()
            lock.mkdir()
            (lock / "pid").write_text(f"{os.getpid()}\n")
            (lock / "vol_forward_log").write_text("999999999\n")  # run_backfill.sh took over a lock of ours
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertIsNone(vf.fetch(dh.FORWARD_SPEC))
            run.assert_not_called()

    def test_a_kill_or_a_hang_stops_the_download_and_gives_the_lock_back(self):
        real, lock, children = subprocess.Popen, self.root.parent / ".backfill.lock", []

        def slow(cmd, **kw):  # stands in for thetadata_fetch.py
            children.append(real([sys.executable, "-c", "import time; time.sleep(60)"]))
            if kill:
                threading.Timer(0.3, os.kill, (os.getpid(), signal.SIGTERM)).start()
            return children[-1]

        before = signal.getsignal(signal.SIGTERM)
        for kill in (True, False):
            with mock.patch.object(vf.subprocess, "Popen", side_effect=slow), mock.patch.object(vf, "FETCH_LIMIT_S", 30 if kill else 0.3), \
                    contextlib.redirect_stdout(io.StringIO()):
                if kill:
                    with self.assertRaises(SystemExit) as e:
                        vf.fetch(dh.FORWARD_SPEC)
                    self.assertEqual(e.exception.code, 128 + signal.SIGTERM)
                else:
                    self.assertEqual(vf.fetch(dh.FORWARD_SPEC), 1)
            self.assertIsNotNone(children[-1].poll())  # the download is gone
            self.assertFalse(lock.exists())
            self.assertIs(signal.getsignal(signal.SIGTERM), before)

    def test_a_fetch_that_leaves_days_out_is_a_failed_run(self):
        def main(code):
            out = io.StringIO()
            with mock.patch.object(dh, "FORWARD_SPEC", SPEC), mock.patch.object(vf, "LOG", self.log), \
                    mock.patch.object(dh, "read_forward_log", return_value=[]), mock.patch.object(vf, "fetch", return_value=code), \
                    mock.patch.object(vf.sys, "argv", ["x"]), contextlib.redirect_stdout(out):
                return vf.main(), out.getvalue()
        code, text = main(0)
        self.assertEqual(code, 1)
        self.assertIn("left", text.splitlines()[-1])
        self.assertEqual(main(None)[0], 0)  # a running backfill is still at it
        with mock.patch.object(vf, "missing_days", return_value=[]):
            self.assertEqual(main(0)[0], 0)

    def test_launchd_job(self):
        p = plistlib.loads(plistlib.dumps(vf.plist()))
        self.assertEqual(p["StartInterval"], 21600)
        self.assertTrue(p["ProgramArguments"][-1].endswith("vol_forward_log.py"))


if __name__ == "__main__":
    unittest.main()
