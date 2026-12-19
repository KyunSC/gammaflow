"""Tests for shared.nas100_bars and the ScheduledNas100Bars timer.

Run with: cd functions && python -m unittest tests.test_nas100_bars
(needs azure-storage-blob; no network, no Azure: an in-memory fake container.)
"""

import gzip
import json
import os
import sys
import unittest
from datetime import datetime, timezone
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from azure.core.exceptions import ResourceExistsError, ResourceModifiedError, ResourceNotFoundError

from shared import nas100_bars as nb
import ScheduledNas100Bars

nb.FETCH_BACKOFF_SECONDS = 0
nb.WRITE_BACKOFF_SECONDS = 0


def ts(s):
    """'2026-12-01 00:00' UTC -> epoch seconds."""
    return int(datetime.strptime(s, '%Y-%m-%d %H:%M').replace(tzinfo=timezone.utc).timestamp())


def row(t, o=21000.0, h=21010.0, l=20990.0, c=21005.0, v='1.2345', n=7, span=60):
    """A raw Hyperliquid candle (ms timestamps, values as strings)."""
    return {'t': t * 1000, 'T': (t + span) * 1000 - 1, 's': 'xyz:XYZ100', 'i': '1m',
            'o': str(o), 'h': str(h), 'l': str(l), 'c': str(c), 'v': str(v), 'n': n}


def bar(t, c=21005.0, v=1.5, n=3):
    return [t, 21000.0, 21010.0, 20990.0, c, v, n]


class _Props:
    def __init__(self, etag):
        self.etag = etag


class _Download:
    def __init__(self, data, etag):
        self._data = data
        self.properties = _Props(etag)

    def readall(self):
        return self._data


class FakeBlobClient:
    def __init__(self, container, path):
        self.container = container
        self.path = path

    def download_blob(self):
        if self.path not in self.container.blobs:
            raise ResourceNotFoundError('not found')
        data, etag = self.container.blobs[self.path]
        return _Download(data, etag)

    def upload_blob(self, data, overwrite=False, etag=None, match_condition=None, content_settings=None):
        hook = self.container.before_upload.pop(self.path, None)
        if hook:
            hook(self.container)
        exists = self.path in self.container.blobs
        if not overwrite and exists:
            raise ResourceExistsError('exists')
        if etag is not None and (not exists or self.container.blobs[self.path][1] != etag):
            raise ResourceModifiedError('etag mismatch')
        self.container.put(self.path, data)
        self.container.uploads.append(self.path)
        self.container.content_types[self.path] = content_settings.content_type


class FakeContainer:
    def __init__(self):
        self.blobs = {}          # path -> (bytes, etag)
        self.uploads = []
        self.content_types = {}
        self.before_upload = {}  # path -> fn(container), run once before the next upload
        self._n = 0

    def put(self, path, data):
        self._n += 1
        self.blobs[path] = (data, f'etag-{self._n}')

    def get_blob_client(self, path):
        return FakeBlobClient(self, path)

    def bars(self, path):
        return nb.decode(self.blobs[path][0], path.split('/')[1])


class TestParse(unittest.TestCase):
    def test_unclosed_bar_dropped(self):
        t0 = ts('2026-12-16 10:00')
        now_ms = (t0 + 90) * 1000  # second bar (10:01) still open
        bars = nb.parse_bars([row(t0), row(t0 + 60)], now_ms)
        self.assertEqual([b[0] for b in bars], [t0])

    def test_bar_closing_exactly_now_is_kept_only_after_T(self):
        t0 = ts('2026-12-16 10:00')
        T = (t0 + 60) * 1000 - 1
        self.assertEqual(nb.parse_bars([row(t0)], T), [])
        self.assertEqual(len(nb.parse_bars([row(t0)], T + 1)), 1)

    def test_seconds_not_ms_and_types(self):
        t0 = ts('2026-12-16 10:00')
        b = nb.parse_bars([row(t0, v='0.0123', n=4)], (t0 + 3600) * 1000)[0]
        self.assertEqual(b[0], t0)
        self.assertIsInstance(b[0], int)
        self.assertEqual(b[5], 0.0123)
        self.assertIsInstance(b[5], float)
        self.assertIsInstance(b[6], int)

    def test_non_finite_rows_dropped(self):
        t0 = ts('2026-12-16 10:00')
        rows = [row(t0), row(t0 + 60, h='NaN'), row(t0 + 120, c='inf')]
        with self.assertLogs(level='WARNING') as logs:
            bars = nb.parse_bars(rows, (t0 + 3600) * 1000)
        self.assertEqual([b[0] for b in bars], [t0])
        self.assertIn('dropped 2', ' '.join(logs.output))

    def test_sorted_and_deduplicated(self):
        t0 = ts('2026-12-16 10:00')
        bars = nb.parse_bars([row(t0 + 60), row(t0, c=1.0), row(t0, c=2.0)], (t0 + 3600) * 1000)
        self.assertEqual([b[0] for b in bars], [t0, t0 + 60])
        self.assertEqual(bars[0][4], 2.0)

    def test_fetch_requests_full_window_and_retries(self):
        calls = []

        class _Resp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, *a):
                return b'[]'

        def fake_urlopen(req, timeout):
            calls.append((json.loads(req.data), timeout))
            if len(calls) < 3:
                raise OSError('blip')
            return _Resp()

        with mock.patch('urllib.request.urlopen', fake_urlopen), self.assertLogs(level='WARNING'):
            self.assertEqual(nb.fetch_candles('5m', 123456), [])
        self.assertEqual(len(calls), 3)
        body, timeout = calls[0]
        self.assertEqual(body, {'type': 'candleSnapshot', 'req': {
            'coin': 'xyz:XYZ100', 'interval': '5m', 'startTime': 0, 'endTime': 123456}})
        self.assertEqual(timeout, 30)

    def test_fetch_gives_up_after_four_attempts(self):
        n = []

        def fail(req, timeout):
            n.append(1)
            raise OSError('down')

        with mock.patch('urllib.request.urlopen', fail), self.assertLogs(level='WARNING'):
            with self.assertRaises(nb.Nas100BarsError):
                nb.fetch_candles('1m', 1)
        self.assertEqual(len(n), 4)


class TestFormat(unittest.TestCase):
    def test_fractional_volume_round_trip(self):
        bars = [bar(ts('2026-12-16 10:00'), v=0.0123), bar(ts('2026-12-16 10:01'), v=12.0)]
        back = nb.decode(nb.encode('1m', bars), '1m')
        self.assertEqual(back, bars)
        self.assertEqual(back[0][5], 0.0123)
        self.assertIsInstance(back[1][5], float)

    def test_body_layout(self):
        t0 = ts('2026-12-16 10:00')
        body = nb.encode('1m', [bar(t0)])
        self.assertEqual(body, nb.encode('1m', [bar(t0)]))  # deterministic (mtime=0)
        doc = json.loads(gzip.decompress(body))
        self.assertEqual(doc, {'v': 1, 'symbol': 'NAS100', 'coin': 'xyz:XYZ100', 'interval': '1m',
                               'bars': [[t0, 21000.0, 21010.0, 20990.0, 21005.0, 1.5, 3]]})
        self.assertNotIn(b' ', gzip.decompress(body))

    def test_merge_incoming_wins_and_sorted(self):
        t0 = ts('2026-12-16 10:00')
        merged = nb.merge([bar(t0 + 60, c=1.0), bar(t0)], [bar(t0 + 120), bar(t0 + 60, c=2.0)])
        self.assertEqual([b[0] for b in merged], [t0, t0 + 60, t0 + 120])
        self.assertEqual(merged[1][4], 2.0)

    def test_decode_rejects_wrong_interval_and_garbage(self):
        body = nb.encode('5m', [bar(ts('2026-12-16 10:00'))])
        for data in (body, b'not gzip', gzip.compress(b'{"v":2}')):
            with self.assertRaises(nb.Nas100BarsError):
                nb.decode(data, '1m')


class TestWrite(unittest.TestCase):
    def test_month_boundary_split(self):
        c = FakeContainer()
        last_nov, first_dec = ts('2026-11-30 23:59'), ts('2026-12-01 00:00')
        added, uploaded = nb.write_bars(c, '1m', [bar(last_nov), bar(first_dec)])
        self.assertEqual((added, uploaded), (2, 2))
        self.assertEqual(sorted(c.blobs), ['NAS100/1m/2026-11.json.gz', 'NAS100/1m/2026-12.json.gz'])
        self.assertEqual([b[0] for b in c.bars('NAS100/1m/2026-11.json.gz')], [last_nov])
        self.assertEqual([b[0] for b in c.bars('NAS100/1m/2026-12.json.gz')], [first_dec])
        self.assertEqual(set(c.content_types.values()), {'application/gzip'})

    def test_merge_with_stored_incoming_wins(self):
        c = FakeContainer()
        t0 = ts('2026-12-16 10:00')
        nb.write_bars(c, '1m', [bar(t0, c=1.0), bar(t0 + 60, c=1.0)])
        added, uploaded = nb.write_bars(c, '1m', [bar(t0 + 120, c=3.0), bar(t0 + 60, c=2.0)])
        self.assertEqual((added, uploaded), (1, 1))
        stored = c.bars('NAS100/1m/2026-12.json.gz')
        self.assertEqual([(b[0], b[4]) for b in stored], [(t0, 1.0), (t0 + 60, 2.0), (t0 + 120, 3.0)])

    def test_unchanged_content_not_reuploaded(self):
        c = FakeContainer()
        t0 = ts('2026-12-16 10:00')
        bars = [bar(t0), bar(t0 + 60, v=0.0123)]
        nb.write_bars(c, '1m', bars)
        etag = c.blobs['NAS100/1m/2026-12.json.gz'][1]
        self.assertEqual(nb.write_bars(c, '1m', bars), (0, 0))
        self.assertEqual(nb.write_bars(c, '1m', bars[:1]), (0, 0))  # subset of stored
        self.assertEqual(len(c.uploads), 1)
        self.assertEqual(c.blobs['NAS100/1m/2026-12.json.gz'][1], etag)

    def test_etag_conflict_retried_and_concurrent_bars_kept(self):
        c = FakeContainer()
        path = 'NAS100/1m/2026-12.json.gz'
        t0 = ts('2026-12-16 10:00')
        nb.write_bars(c, '1m', [bar(t0)])
        # Another writer lands a bar between our read and our upload.
        c.before_upload[path] = lambda cont: cont.put(path, nb.encode('1m', [bar(t0), bar(t0 + 600, c=9.0)]))
        with self.assertLogs(level='WARNING') as logs:
            added, uploaded = nb.write_bars(c, '1m', [bar(t0 + 60)])
        self.assertIn('write conflict', ' '.join(logs.output))
        self.assertEqual(uploaded, 1)
        self.assertEqual([b[0] for b in c.bars(path)], [t0, t0 + 60, t0 + 600])
        self.assertEqual(c.bars(path)[2][4], 9.0)

    def test_create_race_retried(self):
        c = FakeContainer()
        path = 'NAS100/1h/2026-12.json.gz'
        t0 = ts('2026-12-16 10:00')
        c.before_upload[path] = lambda cont: cont.put(path, nb.encode('1h', [bar(t0 + 3600)]))
        with self.assertLogs(level='WARNING'):
            nb.write_bars(c, '1h', [bar(t0)])
        self.assertEqual([b[0] for b in c.bars(path)], [t0, t0 + 3600])

    def test_persistent_conflict_raises(self):
        c = FakeContainer()
        path = 'NAS100/1m/2026-12.json.gz'
        t0 = ts('2026-12-16 10:00')
        nb.write_bars(c, '1m', [bar(t0)])
        bump = {}

        def always(cont):
            cont.put(path, cont.blobs[path][0])
            cont.before_upload[path] = always
            bump['n'] = bump.get('n', 0) + 1

        c.before_upload[path] = always
        with self.assertLogs(level='WARNING'), self.assertRaises(nb.Nas100BarsError) as cm:
            nb.write_bars(c, '1m', [bar(t0 + 60)])
        self.assertIsInstance(cm.exception.__cause__, ResourceModifiedError)
        self.assertEqual(bump['n'], nb.WRITE_ATTEMPTS)

    def test_corrupt_blob_raises_and_is_not_overwritten(self):
        c = FakeContainer()
        path = 'NAS100/1m/2026-12.json.gz'
        c.put(path, b'garbage')
        with self.assertRaises(nb.Nas100BarsError):
            nb.write_bars(c, '1m', [bar(ts('2026-12-16 10:00'))])
        self.assertEqual(c.blobs[path][0], b'garbage')
        self.assertEqual(c.uploads, [])

    def test_unreadable_blob_raises_and_is_not_overwritten(self):
        c = FakeContainer()
        path = 'NAS100/1m/2026-12.json.gz'
        c.put(path, b'whatever')

        def broken_download():
            raise ResourceModifiedError('read failed')

        with mock.patch.object(FakeBlobClient, 'download_blob', lambda self: broken_download()):
            with self.assertRaises(nb.Nas100BarsError) as cm:
                nb.write_bars(c, '1m', [bar(ts('2026-12-16 10:00'))])
        self.assertIsInstance(cm.exception.__cause__, ResourceModifiedError)
        self.assertEqual(c.uploads, [])

    def test_bad_partition_does_not_block_other_months(self):
        c = FakeContainer()
        bad = 'NAS100/1m/2026-11.json.gz'
        c.put(bad, b'corrupt')
        oct_t, nov_t = ts('2026-10-31 23:59'), ts('2026-11-30 23:59')
        dec_t = ts('2026-12-01 00:00')
        with self.assertRaises(nb.Nas100BarsError) as cm:
            nb.write_bars(c, '1m', [bar(oct_t), bar(nov_t), bar(dec_t), bar(dec_t + 60)])
        msg = str(cm.exception)
        self.assertIn(bad, msg)
        self.assertIn('added 3, uploaded 2', msg)
        self.assertEqual(c.blobs[bad][0], b'corrupt')
        self.assertEqual([b[0] for b in c.bars('NAS100/1m/2026-10.json.gz')], [oct_t])
        self.assertEqual([b[0] for b in c.bars('NAS100/1m/2026-12.json.gz')], [dec_t, dec_t + 60])


class TestTimer(unittest.TestCase):
    def setUp(self):
        self.c = FakeContainer()
        self.now = ts('2026-12-16 12:20')
        self.rows = [row(self.now - 3600), row(self.now - 1800), row(self.now - 30)]  # last still open

    def run_main(self, fetch):
        with mock.patch.object(nb, 'get_container_client', return_value=self.c), \
                mock.patch.object(nb, 'fetch_candles', side_effect=fetch), \
                mock.patch('time.time', return_value=self.now):
            ScheduledNas100Bars.main(None)

    def test_all_intervals_written(self):
        with self.assertLogs(level='INFO') as logs:
            self.run_main(lambda interval, now_ms: self.rows)
        self.assertEqual(sorted(p.split('/')[1] for p in self.c.blobs), sorted(nb.INTERVALS))
        self.assertEqual(len(self.c.bars('NAS100/1m/2026-12.json.gz')), 2)
        summary = [m for m in logs.output if 'NAS100 1m:' in m]
        self.assertEqual(len(summary), 1)
        self.assertIn('fetched 3 rows, 2 closed, added 2', summary[0])
        self.assertIn('first 2026-12-16 11:20 last 2026-12-16 11:50 UTC', summary[0])

    def test_one_failed_interval_still_writes_others_then_raises(self):
        def fetch(interval, now_ms):
            if interval == '5m':
                raise nb.Nas100BarsError('5m: Hyperliquid fetch failed after 4 attempts (HTTP 500)')
            if interval == '1d':
                return [row(self.now - 30)]  # only an open bar -> zero closed bars
            return self.rows

        with self.assertLogs(level='INFO') as logs, self.assertRaises(RuntimeError) as ctx:
            self.run_main(fetch)
        self.assertEqual(sorted(p.split('/')[1] for p in self.c.blobs), ['15m', '1h', '1m'])
        self.assertIn('5m', str(ctx.exception))
        self.assertIn('1d', str(ctx.exception))
        errors = [m for m in logs.output if m.startswith('ERROR')]
        self.assertEqual(len(errors), 2)

    def test_azure_error_text_not_logged(self):
        secret = 'AccountKey=SECRETSECRET'

        def fetch(interval, now_ms):
            return self.rows

        def boom(*a, **k):
            raise ResourceModifiedError(f'failure {secret}')

        with mock.patch.object(nb, 'write_bars', side_effect=boom), \
                self.assertLogs(level='INFO') as logs, self.assertRaises(RuntimeError) as ctx:
            self.run_main(fetch)
        self.assertNotIn('SECRETSECRET', ' '.join(logs.output))
        self.assertNotIn('SECRETSECRET', str(ctx.exception))


if __name__ == '__main__':
    unittest.main()
