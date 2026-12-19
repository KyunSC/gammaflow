"""Offline checks for hl_nas100_fetch --pull: az and Hyperliquid are faked; no network, no Azure."""
import contextlib
import gzip
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import pandas as pd

import hl_nas100_fetch as hl

T0 = 1_796_083_200  # 2026-12-01 00:00 UTC
NOV = 1_793_491_200  # 2026-11-01 00:00 UTC


def bar(t, price=21000.0, volume=1.25, trades=7):
    return [t, price, price + 2.0, price - 2.0, price + 1.0, volume, trades]


def blob(interval, bars, **override):
    doc = {"v": 1, "symbol": "NAS100", "coin": "xyz:XYZ100", "interval": interval, "bars": bars}
    doc.update(override)
    return gzip.compress(json.dumps(doc, separators=(",", ":")).encode(), mtime=0)


class FakeAz:
    """Stands in for subprocess.run: writes the 'container' into --destination like download-batch."""

    def __init__(self, blobs=None, returncode=0, stderr="", missing=False):
        self.blobs = blobs or {}  # blob name -> bytes
        self.returncode, self.stderr, self.missing = returncode, stderr, missing
        self.calls = []

    def __call__(self, cmd, **kw):
        self.calls.append((cmd, kw))
        if self.missing:
            raise FileNotFoundError(2, "No such file or directory: 'az'")
        if self.returncode == 0:
            dest = Path(cmd[cmd.index("--destination") + 1])
            for name, data in self.blobs.items():
                (dest / name).parent.mkdir(parents=True, exist_ok=True)
                (dest / name).write_bytes(data)
        return subprocess.CompletedProcess(cmd, self.returncode, stdout="az stdout dump", stderr=self.stderr)


class PullTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.out = Path(self._tmp.name) / "NAS100"
        patcher = patch.object(hl, "OUT", self.out)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.events = []
        # update() asks Hyperliquid for bars; the fake returns nothing so only pull writes.
        cp = patch.object(hl, "candles", side_effect=self.fake_candles)
        cp.start()
        self.addCleanup(cp.stop)

    def tearDown(self):
        self._tmp.cleanup()

    def fake_candles(self, interval, start_ms, end_ms):
        self.events.append(("candles", interval, start_ms))
        return []

    def local(self, interval, rows):
        """Seed local partitions with the given bars (merge() writes them like a past run)."""
        hl.merge(interval, pd.DataFrame(rows, columns=hl.COLS).astype(hl.DTYPES))

    def snapshot(self):
        return {p.relative_to(self.out).as_posix(): p.read_bytes()
                for p in sorted(self.out.rglob("*")) if p.is_file()}

    def run_main(self, az, *args):
        with patch.object(hl.subprocess, "run", az), \
                contextlib.redirect_stdout(io.StringIO()) as out, \
                contextlib.redirect_stderr(io.StringIO()) as err:
            code = hl.main(list(args))
        return code, out.getvalue(), err.getvalue()

    # ---- happy path -------------------------------------------------------

    def test_pull_fills_local_hole_and_keeps_existing_bars(self):
        self.local("1m", [bar(T0), bar(T0 + 60), bar(T0 + 300, volume=9.5)])
        az = FakeAz({"NAS100/1m/2026-12.json.gz": blob("1m", [bar(T0 + 120), bar(T0 + 180), bar(T0 + 240)])})
        code, out, err = self.run_main(az, "--pull")
        self.assertEqual(code, 0, err)
        df = hl.load("1m")
        self.assertEqual(df["time"].tolist(), [T0 + 60 * i for i in range(6)])
        self.assertEqual(df.loc[df["time"] == T0 + 300, "volume"].item(), 9.5)  # local-only bar kept
        self.assertIn("pull 1m: +3 new, 0 refreshed", out)
        self.assertIn("longest gap 0 bars", out)

    def test_pull_creates_new_months_and_intervals(self):
        az = FakeAz({"NAS100/1m/2026-11.json.gz": blob("1m", [bar(T0 - 60)]),
                     "NAS100/1m/2026-12.json.gz": blob("1m", [bar(T0)]),
                     "NAS100/1d/2026-11.json.gz": blob("1d", [bar(NOV), bar(NOV + 86400)])})
        code, _, err = self.run_main(az, "--pull")
        self.assertEqual(code, 0, err)
        self.assertEqual(sorted(p.name for p in (self.out / "1m").iterdir()), ["2026-11.parquet", "2026-12.parquet"])
        self.assertEqual(hl.load("1d")["time"].tolist(), [NOV, NOV + 86400])

    def test_dtypes_match_existing_parquet(self):
        # Integral prices/volume in JSON must still land as float64; fractional volume is never cast.
        az = FakeAz({"NAS100/5m/2026-12.json.gz": blob("5m", [[T0, 21000, 21002, 20998, 21001, 3, 4],
                                                               [T0 + 300, 21001.5, 21003.0, 21000.0, 21002.25, 0.375, 2]])})
        self.local("5m", [bar(T0 + 600)])
        self.run_main(az, "--pull")
        df = pd.read_parquet(self.out / "5m" / "2026-12.parquet")
        self.assertEqual({c: str(t) for c, t in df.dtypes.items()}, hl.DTYPES)
        self.assertEqual(df["volume"].tolist(), [3.0, 0.375, 1.25])

    def test_pull_refreshes_overlapping_bar(self):
        self.local("1h", [bar(T0, price=1.0)])
        az = FakeAz({"NAS100/1h/2026-12.json.gz": blob("1h", [bar(T0, price=2.0)])})
        _, out, _ = self.run_main(az, "--pull")
        self.assertEqual(hl.load("1h")["open"].tolist(), [2.0])
        self.assertIn("pull 1h: +0 new, 1 refreshed", out)

    def test_pull_runs_before_update_so_hole_check_sees_merged_bars(self):
        self.local("1m", [bar(T0)])
        az = FakeAz({"NAS100/1m/2026-12.json.gz": blob("1m", [bar(T0 + 60 * i) for i in range(1, 11)])})
        with patch.object(hl.subprocess, "run", side_effect=lambda *a, **k: (self.events.append(("az",)), az(*a, **k))[1]):
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                hl.main(["--pull"])
        self.assertEqual(self.events[0], ("az",))
        first_1m = next(e for e in self.events if e[:2] == ("candles", "1m"))
        self.assertEqual(first_1m[2], (T0 + 540) * 1000)  # update() started from the pulled last bar

    def test_az_called_with_argument_list_and_account(self):
        az = FakeAz({"NAS100/1m/2026-12.json.gz": blob("1m", [bar(T0)])})
        with patch.dict("os.environ", {"NAS100_STORAGE_ACCOUNT": "envacct"}):
            self.run_main(az, "--pull")
            self.run_main(az, "--pull", "--account", "cliacct")
        (cmd, kw), (cmd2, _) = az.calls
        self.assertIsInstance(cmd, list)
        self.assertFalse(kw.get("shell", False))
        self.assertEqual(cmd[:4], ["az", "storage", "blob", "download-batch"])
        for flag, value in [("--account-name", "envacct"), ("--auth-mode", "key"), ("--source", "nas100-bars"),
                            ("--pattern", "NAS100/*"), ("--output", "none")]:
            self.assertEqual(cmd[cmd.index(flag) + 1], value)
        self.assertIn("--only-show-errors", cmd)
        self.assertIn("--no-progress", cmd)
        self.assertEqual(cmd2[cmd2.index("--account-name") + 1], "cliacct")

    def test_default_account(self):
        az = FakeAz({"NAS100/1m/2026-12.json.gz": blob("1m", [bar(T0)])})
        with patch.dict("os.environ", {}, clear=True):
            self.run_main(az, "--pull")
        cmd = az.calls[0][0]
        self.assertEqual(cmd[cmd.index("--account-name") + 1], "marketdatastorage37180")

    # ---- other modes unchanged --------------------------------------------

    def test_default_mode_never_calls_az(self):
        az = FakeAz()
        code, _, _ = self.run_main(az)
        self.assertEqual(code, 0)
        self.assertEqual(az.calls, [])
        self.assertEqual({e[1] for e in self.events}, set(hl.INTERVALS))

    def test_check_mode_neither_downloads_nor_updates(self):
        az = FakeAz()
        code, out, _ = self.run_main(az, "--check")
        self.assertEqual((code, az.calls, self.events), (0, [], []))
        self.assertIn(" 1m: no data", out)

    def test_pull_with_check_is_usage_error(self):
        az = FakeAz()
        with self.assertRaises(SystemExit) as cm:
            self.run_main(az, "--pull", "--check")
        self.assertEqual(cm.exception.code, 2)
        self.assertEqual((az.calls, self.events), ([], []))

    # ---- failures: message, nothing local changed, update still runs, exit 1 ----

    def assert_failed_cleanly(self, az, expect):
        self.local("1m", [bar(T0), bar(T0 + 60)])
        before = self.snapshot()
        code, out, err = self.run_main(az, "--pull")
        self.assertEqual(code, 1)
        self.assertIn(expect, err)
        self.assertIn("local bars unchanged", err)
        self.assertNotIn("Traceback", err + out)
        self.assertNotIn("az stdout dump", err + out)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual({e[1] for e in self.events}, set(hl.INTERVALS))  # update() still ran
        self.assertIn(" 1m:       2 bars", out)  # coverage still printed
        return err

    def test_az_missing(self):
        self.assert_failed_cleanly(FakeAz(missing=True), "az CLI not found")

    def test_not_logged_in(self):
        self.assert_failed_cleanly(FakeAz(returncode=1, stderr="ERROR: Please run 'az login' to setup account.\n"),
                                   "not logged in")

    def test_container_missing(self):
        stderr = "ERROR: The specified container does not exist.\nRequestId:abc\nErrorCode:ContainerNotFound\n"
        self.assert_failed_cleanly(FakeAz(returncode=1, stderr=stderr), "container nas100-bars does not exist")

    def test_container_empty(self):
        self.assert_failed_cleanly(FakeAz({}), "has no NAS100 blobs")

    def test_unknown_az_error_is_short_and_redacted(self):
        stderr = ("ERROR: something odd DefaultEndpointsProtocol=https;AccountName=x;AccountKey=c2VjcmV0c2VjcmV0;"
                  "EndpointSuffix=core.windows.net " + "Q" * 60 + "\n" + "more\n" * 50)
        err = self.assert_failed_cleanly(FakeAz(returncode=1, stderr=stderr), "az said: ERROR: something odd")
        self.assertNotIn("c2VjcmV0c2VjcmV0", err)
        self.assertNotIn("Q" * 60, err)
        self.assertNotIn("more", err)

    def test_malformed_blobs_leave_local_files_byte_identical(self):
        good = blob("1m", [bar(T0 + 120)])
        cases = {
            "bad version": {"NAS100/1m/2026-12.json.gz": good,
                            "NAS100/5m/2026-12.json.gz": blob("5m", [bar(T0)], v=2)},
            "wrong interval": {"NAS100/1m/2026-12.json.gz": good,
                               "NAS100/5m/2026-12.json.gz": blob("1m", [bar(T0)])},
            "short row": {"NAS100/1m/2026-12.json.gz": good,
                          "NAS100/1h/2026-12.json.gz": blob("1h", [bar(T0)[:6]])},
            "not gzip": {"NAS100/1m/2026-12.json.gz": good, "NAS100/1d/2026-12.json.gz": b"plain"},
            "truncated gzip": {"NAS100/1m/2026-12.json.gz": good, "NAS100/1d/2026-12.json.gz": good[:-6]},
            "duplicate t": {"NAS100/1m/2026-11.json.gz": blob("1m", [bar(T0 - 120), bar(T0 - 120)]),
                            "NAS100/1m/2026-12.json.gz": good},
            "wrong month": {"NAS100/1m/2026-11.json.gz": blob("1m", [bar(T0)]),
                            "NAS100/1m/2026-12.json.gz": good},
            "float time": {"NAS100/1m/2026-12.json.gz": blob("1m", [[float(T0)] + bar(T0)[1:]])},
            "null price": {"NAS100/1m/2026-12.json.gz": blob("1m", [[T0, None, 1.0, 1.0, 1.0, 1.0, 1]])},
            "unknown interval": {"NAS100/1m/2026-12.json.gz": good, "NAS100/2m/2026-12.json.gz": good},
        }
        for label, blobs in cases.items():
            with self.subTest(label):
                self.events.clear()
                err = self.assert_failed_cleanly(FakeAz(blobs), "malformed blob")
                self.assertIn("nothing merged", err)


class DecodeTests(unittest.TestCase):
    def test_round_trip(self):
        interval, df = hl.decode_blob("NAS100/15m/2026-12.json.gz", blob("15m", [bar(T0), bar(T0 + 900)]))
        self.assertEqual(interval, "15m")
        self.assertEqual(df["time"].tolist(), [T0, T0 + 900])
        self.assertEqual({c: str(t) for c, t in df.dtypes.items()}, hl.DTYPES)

    def test_empty_bars_list_is_valid(self):
        _, df = hl.decode_blob("NAS100/1m/2026-12.json.gz", blob("1m", []))
        self.assertTrue(df.empty)

    def test_rejects_wrong_symbol(self):
        with self.assertRaises(ValueError):
            hl.decode_blob("NAS100/1m/2026-12.json.gz", blob("1m", [bar(T0)], symbol="BTC-USD"))


if __name__ == "__main__":
    unittest.main()
