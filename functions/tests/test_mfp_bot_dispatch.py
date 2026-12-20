"""Tests for the ScheduledMfpBotDispatch timer.

Run with: cd functions && python -m unittest tests.test_mfp_bot_dispatch
(no network: urlopen is mocked.)
"""

import os
import sys
import unittest
from datetime import datetime
from unittest import mock

import pytz

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

import ScheduledIvDeskDispatch as desk
import ScheduledMfpBotDispatch as d

ET = pytz.timezone('US/Eastern')
UTC = pytz.utc
RUN_TIMES = ['09:25', '09:40', '12:50', '12:57', '15:30', '15:50', '15:57']


def cron_hits(day):
    """ET run time of every firing of '0 25,30,40,50,57 13-20 * * 1-5' on a UTC day that dispatches."""
    hits = []
    for hour in range(13, 21):
        for minute in (25, 30, 40, 50, 57):
            now = UTC.localize(datetime.strptime(f'{day} {hour:02d}:{minute:02d}', '%Y-%m-%d %H:%M')).astimezone(ET)
            run = d.dispatch_time(now)
            if run:
                hits.append(run)
    return hits


class DispatchTimeTests(unittest.TestCase):
    def test_est_day_dispatches_each_run_once(self):
        self.assertEqual(cron_hits('2026-12-21'), RUN_TIMES)

    def test_edt_day_dispatches_each_run_once(self):
        self.assertEqual(cron_hits('2026-07-15'), RUN_TIMES)

    def test_late_firing_within_two_minutes(self):
        self.assertEqual(d.dispatch_time(ET.localize(datetime(2026, 12, 21, 15, 52))), '15:50')
        self.assertIsNone(d.dispatch_time(ET.localize(datetime(2026, 12, 21, 15, 53))))
        self.assertEqual(d.dispatch_time(ET.localize(datetime(2026, 12, 21, 15, 59))), '15:57')

    def test_weekend(self):
        self.assertIsNone(d.dispatch_time(ET.localize(datetime(2026, 12, 19, 9, 25))))


class MainTests(unittest.TestCase):
    ENV = {'MFP_BOT_WORKFLOW': 'mfp-bot.yml', 'IV_DESK_REPO': 'owner/repo', 'IV_DESK_DISPATCH_TOKEN': 'tok'}

    def run_main(self, env, now_et):
        fake_dt = mock.Mock(wraps=datetime)
        fake_dt.now.return_value = now_et
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(d, 'datetime', fake_dt), \
                mock.patch.object(desk.urllib.request, 'urlopen') as urlopen:
            urlopen.return_value.__enter__.return_value.status = 204
            d.main(None)
            return urlopen

    def test_posts_dispatch_to_the_bot_workflow(self):
        urlopen = self.run_main(self.ENV, ET.localize(datetime(2026, 12, 21, 9, 25)))
        req = urlopen.call_args.args[0]
        self.assertEqual(req.full_url, 'https://api.github.com/repos/owner/repo/actions/workflows/mfp-bot.yml/dispatches')
        self.assertEqual(req.get_method(), 'POST')
        self.assertEqual(req.get_header('Authorization'), 'Bearer tok')

    def test_nothing_off_time_or_without_settings(self):
        self.assertFalse(self.run_main(self.ENV, ET.localize(datetime(2026, 12, 21, 10, 30))).called)
        for missing in self.ENV:
            env = {k: v for k, v in self.ENV.items() if k != missing}
            self.assertFalse(self.run_main(env, ET.localize(datetime(2026, 12, 21, 9, 25))).called)


if __name__ == '__main__':
    unittest.main()
