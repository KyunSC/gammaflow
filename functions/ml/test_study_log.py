"""The study log stays complete and readable: every study has a row, and the page matches the JSON."""
import copy
import subprocess
import unittest

import study_log as sl


def study(**kw):
    base = {"id": "a", "area": "x", "title": "A", "date": "2026-01-02", "market": "NQ", "rule": "r", "variants": 3,
            "variants_note": "", "result": "+0.1R", "verdict": "fail", "why": "w", "families": [], "ledger_rows": [0],
            "sources": ["local:functions/ml/a_study.py"],
            "windows": [{"data": "NQ 1m", "markets": ["NQ"], "start": "2020-01-01", "end": "2020-12-31", "use": "one-look", "read": "yes"}]}
    return base | kw


def log(*studies):
    return {"areas": [{"key": "x", "title": "X"}], "untested": [], "studies": list(studies),
            "blocks": [{"name": "NQ", "markets": ["NQ"], "start": "2020-01-01", "end": "2020-12-31", "note": ""}]}


LEDGER = [{"study": "a_study.py"}]
FILES = ["functions/ml/a_study.py"]


class RealLog(unittest.TestCase):
    def setUp(self):
        self.log = sl.load()

    def test_every_committed_study_has_a_row(self):
        # Committed files only, so a study still being written does not fail the suite. --check covers those too.
        tracked = set(subprocess.run(["git", "ls-files", "--full-name", "."], cwd=sl.HERE, capture_output=True, text=True, check=True).stdout.split())
        self.assertEqual(sl.problems(self.log, files=[f for f in sl.study_files() if f in tracked]), [])

    def test_page_matches_json(self):
        self.assertEqual(sl.PAGE.read_text(), sl.render(self.log), "run: python3 study_log.py --write")

    def test_known_looks_are_found(self):
        ids = {s["id"] for s, _ in sl.readers(self.log, "NQ", "2022-01-01", "2026-08-14")}
        self.assertLessEqual({"iv-wall-break-grid-val2", "choch-15m-nq-confirm-2022-26"}, ids)
        self.assertNotIn("iv-wall-fade-dev", ids)  # it reserved this window and never opened it
        self.assertEqual(sl.readers(self.log, "BTC", "2025-07-08", "2026-09-30"), [])


class Problems(unittest.TestCase):
    def check(self, *studies, files=FILES, ledger=LEDGER):
        return sl.problems(log(*studies), files, ledger)

    def test_clean(self):
        self.assertEqual(self.check(study()), [])

    def test_study_file_without_a_row(self):
        self.assertEqual(self.check(study(), files=FILES + ["functions/ml/new_study.py"]), ["functions/ml/new_study.py has no study"])

    def test_ledger_row_without_a_study(self):
        self.assertEqual(len(self.check(study(), ledger=LEDGER + [{"study": "b"}])), 1)

    def test_bad_fields(self):
        cases = [dict(verdict="passed"), dict(date="2026-13-01"), dict(result=" "), dict(variants=None), dict(area="y"),
                 dict(verdict="lead"), dict(ledger_rows=[0, 9]), dict(sources=["local:functions/ml/a_study.py", "nope.py"])]
        for kw in cases:
            with self.subTest(kw):
                self.assertEqual(len(self.check(study(**kw))), 1)
        self.assertEqual(self.check(study(), study()), ["a: used twice"])
        s = study()
        del s["why"]
        self.assertIn("a: missing why", self.check(s))

    def test_bad_window(self):
        for kw in (dict(use="peek"), dict(read="maybe"), dict(markets=["CL"]), dict(start="2021-01-01")):
            s = copy.deepcopy(study())
            s["windows"][0] |= kw
            with self.subTest(kw):
                self.assertEqual(len(self.check(s)), 1)


class Readers(unittest.TestCase):
    def ids(self, *a, **kw):
        s = copy.deepcopy(study())
        s["windows"][0] |= kw
        return [x["id"] for x, _ in sl.readers(log(s), *a)]

    def test_overlap(self):
        self.assertEqual(self.ids("NQ", "2020-12-31", "2021-06-01"), ["a"])
        self.assertEqual(self.ids("NQ", "2021-01-01", "2021-06-01"), [])
        self.assertEqual(self.ids("NQ"), ["a"])
        self.assertEqual(self.ids("ES"), [])
        self.assertEqual(self.ids("NQ", "2030-01-01", None, end=None), ["a"])  # still running

    def test_only_results_count_as_reading(self):
        self.assertEqual(self.ids("NQ", read="no"), [])
        self.assertEqual(self.ids("NQ", read="assumed"), ["a"])
        self.assertEqual(self.ids("NQ", use="measure"), [])
        self.assertEqual(self.ids("NQ", use="counts"), [])


class Page(unittest.TestCase):
    def test_pipes_do_not_break_the_table(self):
        row = next(x for x in sl.render(log(study(rule="if |z| < 1"))).splitlines() if 'id="a"' in x)
        self.assertIn("if \\|z\\| &lt; 1", row)

    def test_unopened_windows_say_so(self):
        s = study()
        s["windows"][0]["read"] = "no"
        self.assertEqual(sl.data_used(s), "Not opened: NQ 2020-01 to 2020-12.")
        self.assertEqual(sl.data_used(s | {"verdict": "unknown"}), "No look recorded: NQ 2020-01 to 2020-12.")
        self.assertIn("**None recorded**", sl.render(log(s)))


if __name__ == "__main__":
    unittest.main()
