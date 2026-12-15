"""Tests for the manual backfill helpers in ScheduledDataIngestion.

Run with: cd functions && python -m unittest tests.test_ingestion_backfill
"""

import os
import sys
import unittest
from datetime import date, datetime
from unittest import mock

import pytz

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

import ScheduledDataIngestion as ingestion


class TestParseManualBackfill(unittest.TestCase):
    def test_unset_is_none(self):
        self.assertIsNone(ingestion.parse_manual_backfill(''))
        self.assertIsNone(ingestion.parse_manual_backfill('   '))
        self.assertIsNone(ingestion.parse_manual_backfill(None))

    def test_tickers_and_pairs(self):
        tickers, pairs = ingestion.parse_manual_backfill(' spy, NQ=F ,^vix | 1d:3mo, 5m:60d ')
        self.assertEqual(tickers, ['SPY', 'NQ=F', '^VIX'])
        self.assertEqual(pairs, [('1d', '3mo'), ('5m', '60d')])

    def test_malformed_is_none(self):
        for raw in ('SPY', 'SPY|', '|1d:3mo', 'SPY|1d', 'SPY|1d:', 'SPY|1d:3mo|x', 'SPY|:3mo'):
            self.assertIsNone(ingestion.parse_manual_backfill(raw), raw)


class TestSplitByDay(unittest.TestCase):
    def test_intraday_bars_group_by_exchange_day(self):
        et = pytz.timezone('America/New_York')
        # 19:55 ET and 20:00 ET on Dec 9 are both Dec 10 in UTC; they must
        # stay with Dec 9, the day the bar's own timezone says.
        rows = [
            {'date': et.localize(datetime(2026, 12, 9, 19, 55)), 'close': 1.0},
            {'date': et.localize(datetime(2026, 12, 9, 20, 0)), 'close': 2.0},
            {'date': et.localize(datetime(2026, 12, 10, 0, 0)), 'close': 3.0},
            {'date': et.localize(datetime(2026, 12, 10, 9, 30)), 'close': 4.0},
        ]
        groups = ingestion.split_by_day(rows)
        self.assertEqual([[r['close'] for r in g] for g in groups], [[1.0, 2.0], [3.0, 4.0]])

    def test_daily_bars_are_one_group_each(self):
        rows = [{'date': date(2026, 12, 10)}, {'date': date(2026, 12, 9)}, {'date': date(2026, 12, 11)}]
        groups = ingestion.split_by_day(rows)
        self.assertEqual([g[0]['date'] for g in groups],
                         [date(2026, 12, 9), date(2026, 12, 10), date(2026, 12, 11)])

    def test_sanitizer_window_does_not_cross_a_gap(self):
        """A gap-open bar that also moved over 0.3% must reach the sanitizer
        without yesterday's closes, exactly as a single-day fetch delivers it."""
        et = pytz.timezone('America/New_York')
        day1 = [{'date': et.localize(datetime(2026, 12, 9, 15, minute)),
                 'interval_type': '5m', 'open': 100.0, 'high': 100.1, 'low': 99.9,
                 'close': 100.0, 'volume': 1} for minute in (50, 55)]
        gap_open = {'date': et.localize(datetime(2026, 12, 10, 9, 30)), 'interval_type': '5m',
                    'open': 102.0, 'high': 102.9, 'low': 101.9, 'close': 102.8, 'volume': 1}
        seen = []

        def fake_execute_values(cursor, sql, rows, page_size=None):
            seen.extend(rows)

        with mock.patch.object(ingestion, 'execute_values', fake_execute_values):
            for group in ingestion.split_by_day(day1 + [gap_open]):
                ingestion.upsert_historical_data(None, 'SPY', group)
            alone = []
            with mock.patch.object(ingestion, 'execute_values',
                                   lambda c, s, rows, page_size=None: alone.extend(rows)):
                ingestion.upsert_historical_data(None, 'SPY', [gap_open])

        # (symbol, date, interval, open, high, low, close, volume, fetched_at)
        self.assertEqual(seen[-1][1:8], alone[0][1:8])
        # and its open was not dragged to yesterday's 100.0
        self.assertNotEqual(seen[-1][3], 100.0)


class TestWarmBackend(unittest.TestCase):
    def test_no_url_makes_no_request(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('WARM_BACKEND_URL', None)
            with mock.patch.object(ingestion.urllib.request, 'urlopen') as urlopen:
                ingestion.warm_backend()
                urlopen.assert_not_called()

    def test_non_https_url_is_refused(self):
        with mock.patch.dict(os.environ, {'WARM_BACKEND_URL': 'http://example.invalid/health'}):
            with mock.patch.object(ingestion.urllib.request, 'urlopen') as urlopen:
                ingestion.warm_backend()
                urlopen.assert_not_called()

    def test_timeout_is_swallowed(self):
        with mock.patch.dict(os.environ, {'WARM_BACKEND_URL': 'https://example.invalid/health'}):
            with mock.patch.object(ingestion.urllib.request, 'urlopen',
                                   side_effect=TimeoutError('timed out')) as urlopen:
                ingestion.warm_backend()  # must not raise
                urlopen.assert_called_once()
                self.assertEqual(urlopen.call_args.kwargs['timeout'], ingestion.WARM_TIMEOUT_SECONDS)


if __name__ == '__main__':
    unittest.main()
