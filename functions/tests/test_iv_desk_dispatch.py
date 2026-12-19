"""Tests for the ScheduledIvDeskDispatch timer.

Run with: cd functions && python -m unittest tests.test_iv_desk_dispatch
(no network: urlopen is mocked.)
"""

import json
import os
import sys
import unittest
from datetime import datetime
from unittest import mock

import pytz

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

import ScheduledIvDeskDispatch as d

ET = pytz.timezone('US/Eastern')
UTC = pytz.utc


def et_of_utc(s):
    """'2026-12-17 13:20' UTC -> aware ET datetime, as the timer would see it."""
    return UTC.localize(datetime.strptime(s, '%Y-%m-%d %H:%M')).astimezone(ET)


def cron_ticks(day):
    """Every firing of '0 20,25 12-14 * * 1-5' on a UTC day."""
    return [f'{day} {h:02d}:{m:02d}' for h in (12, 13, 14) for m in (20, 25)]


class DispatchKindTests(unittest.TestCase):
    def test_est_day_keeps_exactly_two_ticks(self):
        hits = {t: d.dispatch_kind(et_of_utc(t)) for t in cron_ticks('2026-12-17')}
        self.assertEqual({t: k for t, k in hits.items() if k},
                         {'2026-12-17 13:20': 'pre-market', '2026-12-17 14:25': 'final'})

    def test_edt_day_keeps_exactly_two_ticks(self):
        hits = {t: d.dispatch_kind(et_of_utc(t)) for t in cron_ticks('2026-07-15')}
        self.assertEqual({t: k for t, k in hits.items() if k},
                         {'2026-07-15 12:20': 'pre-market', '2026-07-15 13:25': 'final'})

    def test_late_firing_within_three_minutes(self):
        self.assertEqual(d.dispatch_kind(ET.localize(datetime(2026, 12, 17, 9, 28))), 'final')
        self.assertIsNone(d.dispatch_kind(ET.localize(datetime(2026, 12, 17, 9, 29))))

    def test_weekend(self):
        self.assertIsNone(d.dispatch_kind(ET.localize(datetime(2026, 12, 19, 8, 20))))


class MainTests(unittest.TestCase):
    def run_main(self, env, now_et):
        fake_dt = mock.Mock(wraps=datetime)
        fake_dt.now.return_value = now_et
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(d, 'datetime', fake_dt), \
                mock.patch.object(d.urllib.request, 'urlopen') as urlopen:
            urlopen.return_value.__enter__.return_value.status = 204
            d.main(None)
            return urlopen

    def test_posts_dispatch_at_run_time(self):
        urlopen = self.run_main({'IV_DESK_REPO': 'owner/repo', 'IV_DESK_DISPATCH_TOKEN': 'tok'},
                                ET.localize(datetime(2026, 12, 17, 8, 20)))
        req = urlopen.call_args.args[0]
        self.assertEqual(req.full_url,
                         'https://api.github.com/repos/owner/repo/actions/workflows/iv-wall-levels.yml/dispatches')
        self.assertEqual(req.get_method(), 'POST')
        self.assertEqual(json.loads(req.data), {'ref': 'main'})
        self.assertEqual(req.get_header('Authorization'), 'Bearer tok')

    def test_no_call_off_time(self):
        urlopen = self.run_main({'IV_DESK_REPO': 'owner/repo', 'IV_DESK_DISPATCH_TOKEN': 'tok'},
                                ET.localize(datetime(2026, 12, 17, 8, 25)))
        urlopen.assert_not_called()

    def test_no_call_without_settings(self):
        urlopen = self.run_main({'IV_DESK_REPO': 'owner/repo'}, ET.localize(datetime(2026, 12, 17, 9, 25)))
        urlopen.assert_not_called()

    def test_http_error_is_logged_without_token(self):
        err = d.urllib.error.HTTPError('u', 401, 'Unauthorized', {}, None)
        with mock.patch.dict(os.environ, {'IV_DESK_REPO': 'o/r', 'IV_DESK_DISPATCH_TOKEN': 'secret-tok'}, clear=True), \
                mock.patch.object(d, 'datetime', mock.Mock(now=mock.Mock(return_value=ET.localize(datetime(2026, 12, 17, 9, 25))))), \
                mock.patch.object(d.urllib.request, 'urlopen', side_effect=err), \
                self.assertLogs(level='ERROR') as logs:
            d.main(None)
        self.assertIn('HTTP 401', logs.output[0])
        self.assertNotIn('secret-tok', ''.join(logs.output))


if __name__ == '__main__':
    unittest.main()
