"""One row per study: the frozen rule, settings tried, result after costs, data used, verdict.

study_log.json is the source. STUDY_LOG.md is written from it, so edit the JSON, not the page.

    python3 study_log.py --find vwap                       # has this idea been tried?
    python3 study_log.py --used NQ 2022-01-01 2026-08-14   # who has read this data?
    python3 study_log.py --show iv-wall-break-grid-val2    # everything recorded about one study
    python3 study_log.py --write                           # check the JSON, then rebuild STUDY_LOG.md
    python3 study_log.py --check                           # exit 1 if a study is missing or the page is stale
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
LOG = HERE / "study_log.json"
PAGE = HERE / "STUDY_LOG.md"
LEDGER = HERE / "research_loop" / "data_spend_ledger.json"
PULLS = "https://github.com/KyunSC/gammaflow/pull/"

VERDICTS = {
    "fail": "Missed its own pass rule, or the repo closed it.",
    "lead": "Passed on the data it was tuned on. Not confirmed on anything else.",
    "collecting": "Frozen, waiting for new sessions.",
    "info": "Looked at used data on purpose. Cannot support a trade by itself.",
    "measured": "A measurement or a model. No trade rule was judged.",
    "unknown": "The repo does not say what happened. Not the same as a fail.",
    "not-run": "Designed but never run.",
}
USES = {
    "explore": "Tuned on",
    "one-look": "One look",
    "reused": "Reused",
    "forward": "Forward",
    "measure": "Measured on",
    "counts": "Signal counts only",
}
READ = {"yes", "no", "assumed"}  # assumed: the script exists and nothing says it was not run
JUDGED = {"explore", "one-look", "reused", "forward"}  # uses where a rule's results were seen
REQUIRED = ("id", "area", "title", "date", "market", "rule", "variants", "variants_note", "result",
            "verdict", "why", "windows", "families", "ledger_rows", "sources")


def load(path: Path = LOG) -> dict:
    return json.loads(path.read_text())


def _overlaps(w: dict, start: str | None, end: str | None) -> bool:
    if w["start"] is None:  # rolling windows have no fixed dates
        return False
    return (end is None or w["start"] <= end) and (start is None or w["end"] is None or w["end"] >= start)


def readers(log: dict, market: str, start: str | None = None, end: str | None = None) -> list[tuple[dict, dict]]:
    """(study, window) pairs where a rule's results were seen on `market` inside the dates."""
    return [(s, w) for s in log["studies"] for w in s["windows"]
            if market in w["markets"] and w["read"] != "no" and w["use"] in JUDGED and _overlaps(w, start, end)]


# ---- checks ---------------------------------------------------------------------------------

def study_files(root: Path = HERE) -> list[str]:
    """Every pre-registration and *_study.py on disk, as repo paths. Each one needs a row."""
    found = [*root.glob("*_study.py"), *root.glob("*prereg*.json"), *root.glob("research_loop*/**/prereg.json"),
             *root.glob("research_loop*/**/prereg/*.json")]
    return sorted(f"functions/ml/{p.relative_to(root).as_posix()}" for p in found if not p.name.startswith("test_"))


def problems(log: dict, files: list[str] | None = None, ledger: list[dict] | None = None) -> list[str]:
    files = study_files() if files is None else files
    ledger = json.loads(LEDGER.read_text())["rows"] if ledger is None else ledger
    out, areas, seen = [], {a["key"] for a in log["areas"]}, set()
    known = {m for b in log["blocks"] for m in b["markets"]} | {"SOL"}
    for s in log["studies"]:
        sid = s.get("id", "?")
        gone = [k for k in REQUIRED if k not in s]
        if gone:
            out.append(f"{sid}: missing {', '.join(gone)}")
            continue
        if sid in seen:
            out.append(f"{sid}: used twice")
        seen.add(sid)
        if s["area"] not in areas:
            out.append(f"{sid}: unknown area {s['area']!r}")
        if s["verdict"] not in VERDICTS:
            out.append(f"{sid}: verdict {s['verdict']!r} is not one of {', '.join(VERDICTS)}")
        if s["variants"] is None and not s["variants_note"]:
            out.append(f"{sid}: say how many settings were tried, or why that is not known")
        if s["verdict"] in ("lead", "collecting") and not s.get("next"):
            out.append(f"{sid}: a {s['verdict']} needs 'next', the step that would settle it")
        for k in ("rule", "result", "why"):
            if not s[k].strip():
                out.append(f"{sid}: {k} is empty")
        dates = [s["date"]]
        for w in s["windows"]:
            if w["use"] not in USES or w["read"] not in READ:
                out.append(f"{sid}: window use/read {w['use']!r}/{w['read']!r} not recognised")
            if unknown := [m for m in w["markets"] if m not in known]:
                out.append(f"{sid}: no data block covers {', '.join(unknown)}")
            if w["start"] and w["end"] and w["start"] > w["end"]:
                out.append(f"{sid}: window ends before it starts")
            dates += [d for d in (w["start"], w["end"]) if d]
        for d in dates:
            try:
                date.fromisoformat(d)
            except ValueError:
                out.append(f"{sid}: bad date {d!r}")
        for i in s["ledger_rows"]:
            if not 0 <= i < len(ledger):
                out.append(f"{sid}: spend-ledger row {i} does not exist")
        for src in s["sources"]:
            if ":" not in src and not src.startswith("PR #") and not (REPO / src).exists():
                out.append(f"{sid}: source {src} does not exist")
    out += [f"untested idea points to unknown study {u['seen_in']}" for u in log["untested"] if u["seen_in"] not in seen]
    claimed = {i for s in log["studies"] for i in s.get("ledger_rows", [])}
    out += [f"spend-ledger row {i} ({r['study'][:70]}) has no study" for i, r in enumerate(ledger) if i not in claimed]
    named = {src.split(":", 1)[-1] for s in log["studies"] for src in s.get("sources", [])}
    out += [f"{f} has no study" for f in files if f not in named]
    return out


# ---- page -----------------------------------------------------------------------------------

def _cell(text: str) -> str:
    return re.sub(r"\s+", " ", str(text)).replace("|", "\\|").replace("<", "&lt;").strip()


def _month(d: str | None) -> str:
    return d[:7] if d else "now on"


def _span(w: dict) -> str:
    if w["start"] is None:
        return "rolling"
    return f"from {_month(w['start'])}" if w["end"] is None else f"{_month(w['start'])} to {_month(w['end'])}"


def _names(markets: list[str]) -> str:
    bare = [m.split("-")[0] for m in markets]
    kinds = {m.split("-")[1] for m in markets if "-" in m}
    label = {"ticks": " trade prints", "options": " options", "daily": " daily"}
    return "+".join(bare) + "".join(label[k] for k in sorted(kinds))


def data_used(s: dict) -> str:
    """Windows grouped by what they were used for; the ones it has not read come last."""
    groups: dict[str, list[str]] = {}
    for w in s["windows"]:
        key = "Not opened" if w["read"] == "no" else USES[w["use"]] + (" (assumed)" if w["read"] == "assumed" else "")
        groups.setdefault(key, []).append(f"{_names(w['markets'])} {_span(w)}")
    shut = groups.pop("Not opened", None)
    parts = [f"{k}: {', '.join(dict.fromkeys(v))}." for k, v in groups.items()]
    if shut:
        label = "No look recorded" if s["verdict"] == "unknown" else "Not opened"
        parts.append(f"{label}: {', '.join(dict.fromkeys(shut))}.")
    return "<br>".join(parts) or "No market data."


def source_links(s: dict, most: int = 2) -> str:
    """Links to the files and pull requests that define the study."""
    out = []
    for src in s["sources"]:
        kind, _, path = src.rpartition(":")
        name = path.rsplit("/", 1)[-1]
        if name in ("CLOSED_IDEAS.md", "README.md", "ledger.jsonl") or kind == "project-files":
            continue
        if kind == "local":
            out.append(f"`{name}` (not in git)")
        elif m := re.match(r"PR #(\d+)", src):
            out.append(f"[PR {m[1]}]({PULLS}{m[1]})")
        else:
            rel = path.removeprefix("functions/ml/")
            out.append(f"[{name}]({rel if rel != path else '../../' + path})")
    return ", ".join(list(dict.fromkeys(out))[:most])


def _tried(s: dict) -> str:
    return "not known" if s["variants"] is None else f"{s['variants']:,}"


def render(log: dict) -> str:
    studies = log["studies"]
    n = Counter(s["verdict"] for s in studies)
    judged = [s for s in studies if s["verdict"] in ("fail", "lead", "info", "collecting") and s["area"] != "prop"]
    tried = sum(s["variants"] or 0 for s in judged)
    link = lambda sid: f"[{sid}](#{sid})"
    L = [
        "<!-- Written by study_log.py from study_log.json. Edit the JSON, not this page. -->",
        "# Study log",
        "",
        f"One row per study: the frozen rule, how many settings were tried, the result after costs, the data it used, and the verdict. {len(studies)} studies.",
        "",
        "## Before you test an idea",
        "",
        "Run these from `functions/ml`:",
        "",
        "1. Has it been tried? `python3 study_log.py --find vwap`",
        "2. Is the data still fresh? `python3 study_log.py --used NQ 2022-01-01 2026-08-14`",
        "3. Add a row to `study_log.json` when you freeze the rule, before you see a result. Copy a similar row and set the verdict to `not-run`.",
        "4. After the run, fill in the result and run `python3 study_log.py --write`. It refuses to write if a pre-registration, a `*_study.py` file or a spend-ledger row has no study.",
        "",
        "Every look counts, including a fail, an invalid run and a second look at used data.",
        "",
        "## Where things stand",
        "",
        "| Verdict | Studies | Meaning |",
        "|---|---|---|",
        *[f"| {v} | {n[v]} | {m} |" for v, m in VERDICTS.items()],
        "",
        f"The trading rules that were run tried at least {tried:,} settings between them. If those were independent, about {tried / 100:.0f} would show a p-value under 0.01 by luck alone.",
        "",
        "### Still open",
        "",
        "| Study | Verdict | What would settle it |",
        "|---|---|---|",
        *[f"| {link(s['id'])} | {s['verdict']} | {_cell(s['next'])} |" for s in sorted((s for s in studies if s.get("next")), key=lambda s: ["lead", "collecting"].index(s["verdict"]) if s["verdict"] in ("lead", "collecting") else 2)],
        "",
        "### No recorded outcome",
        "",
        "These may have been run on the Mac. Until someone checks, treat the data marked \"assumed\" as used.",
        "",
        "| Study | What is known, and where the result would be |",
        "|---|---|",
        *[f"| {link(s['id'])} | {_cell(s.get('missing') or s['why'])} |" for s in studies if s["verdict"] == "unknown"],
        "",
        "## Which data is used up",
        "",
        "\"Read by\" counts the studies that saw a rule's results on that data, including the ones marked \"assumed\". Measurements without an entry rule are left out. "
        "Data that one idea has used can still test an unrelated idea, but it is weaker evidence each time, and it is never a clean holdout again for the same idea.",
        "",
        "| Data | Market | Read by | One-look tests spent here | Note |",
        "|---|---|---|---|---|",
    ]
    for b in log["blocks"]:
        for i, m in enumerate(b["markets"]):
            pairs = readers(log, m, b["start"], b["end"])
            ids = list(dict.fromkeys(s["id"] for s, _ in pairs))
            looks = list(dict.fromkeys(s["id"] for s, w in pairs if w["use"] == "one-look"))
            L.append(f"| {b['name'] + '<br>' + b['start'] + (' to ' + b['end'] if b['end'] else ' on') if not i else ''} | {m.split('-')[0]} | {len(ids) or '**None recorded**'} | "
                     f"{', '.join(map(link, looks)) or '-'} | {_cell(b['note']) if not i else ''} |")
    holes = [s for s in studies if not s["ledger_rows"] and any(w["read"] != "no" and w["use"] in JUDGED for w in s["windows"])]
    L += [
        "",
        "### Looks that `data_spend_ledger.json` does not have",
        "",
        f"The research loops read that ledger to refuse reused data. {len(holes)} studies here read data and have no row in it, so the loops cannot see them:",
        "",
        ", ".join(link(s["id"]) for s in holes) + ".",
        "",
        "## Seen after the fact, never tested",
        "",
        "Each of these looked better than the rule being tested, on the same data. That is where the idea came from, so that data cannot support it. None has been run as its own study.",
        "",
        "| Idea | Seen in |",
        "|---|---|",
        *[f"| {_cell(u['idea'])} | {link(u['seen_in'])} |" for u in log["untested"]],
        "",
        "## Studies",
        "",
        "R is profit divided by the amount risked on the trade. \"Random-direction p\" compares a rule with the same trades taken on a random side. "
        "`python3 study_log.py --show <id>` prints the notes, sources and gaps for one study.",
    ]
    for a in log["areas"]:
        L += ["", f"### {a['title']}", "",
              "| Verdict | Study | Frozen rule | Settings tried | Result after costs, and why | Data used |",
              "|---|---|---|---|---|---|"]
        for s in (s for s in studies if s["area"] == a["key"]):
            links = source_links(s)
            L.append(f"| **{s['verdict']}** | <a id=\"{s['id']}\"></a>**{_cell(s['title'])}**<br>`{s['id']}`<br>{s['date']}, {_cell(s['market'])}"
                     f"{'<br>' + links if links else ''} | {_cell(s['rule'])} | {_tried(s)} | {_cell(s['result'])}<br><br>{_cell(s['why'])} | {data_used(s)} |")
    return "\n".join(L) + "\n"


# ---- lookups -------------------------------------------------------------------------------

def find(log: dict, words: list[str]) -> list[dict]:
    """Studies whose text has every word."""
    def text(s: dict) -> str:
        return " ".join([s["id"], s["title"], s["market"], s["rule"], s["why"], *s["families"]]).lower().replace("_", " ")
    return [s for s in log["studies"] if all(w.lower().replace("_", " ") in text(s) for w in words)]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--find", nargs="+", metavar="WORD")
    g.add_argument("--used", nargs="+", metavar="ARG", help="MARKET [START [END]], for example: NQ 2022-01-01 2026-08-14")
    g.add_argument("--show", metavar="ID")
    g.add_argument("--write", action="store_true")
    g.add_argument("--check", action="store_true")
    a = ap.parse_args(argv)
    log = load()
    if a.find:
        hits = find(log, a.find)
        for s in hits:
            print(f"{s['verdict']:<10} {s['id']}\n           {s['title']}\n           {s['result']}\n")
        print(f"{len(hits)} of {len(log['studies'])} studies match.")
    elif a.used:
        if len(a.used) > 3:
            ap.error("--used takes MARKET [START [END]]")
        market, start, end = (a.used + [None, None])[:3]
        for d in (start, end):
            if d:
                date.fromisoformat(d)
        known = sorted({m for b in log["blocks"] for m in b["markets"]})
        if market not in known:
            ap.error(f"unknown market {market!r}; use one of {', '.join(known)}")
        pairs = readers(log, market, start, end)
        for s, w in sorted(pairs, key=lambda p: (p[1]["start"], p[0]["date"])):
            sure = " (assumed)" if w["read"] == "assumed" else ""
            print(f"{w['start']} to {w['end'] or 'now':<10}  {USES[w['use']] + sure:<20} {s['verdict']:<10} {s['id']}")
        print(f"{len({s['id'] for s, _ in pairs})} studies have read {market} in that period." if pairs
              else f"No study in the log has read {market} in that period.")
        if rolling := {s["id"] for s in log["studies"] for w in s["windows"] if market in w["markets"] and w["start"] is None}:
            print(f"Also reads recent {market} bars on a schedule: {', '.join(sorted(rolling))}")
    elif a.show:
        s = next((s for s in log["studies"] if s["id"] == a.show), None)
        if s is None:
            ap.error(f"no study {a.show!r}; try --find")
        for k, v in s.items():
            if k == "windows":
                v = "".join(f"\n    {w['data']}, {w['start'] or 'rolling'} to {w['end'] or 'now'}, {w['use']}, read: {w['read']}" for w in v)
            elif isinstance(v, list):
                v = ", ".join(map(str, v))
            print(f"{k}: {v}")
    else:
        bad = problems(log)
        if a.write and not bad:
            PAGE.write_text(render(log))
            print(f"Wrote {PAGE.name}: {len(log['studies'])} studies.")
        elif not bad and (not PAGE.exists() or PAGE.read_text() != render(log)):
            bad = [f"{PAGE.name} is out of date. Run: python3 study_log.py --write"]
        if bad:
            print("\n".join(bad), file=sys.stderr)
            return 1
        if a.check:
            print(f"OK: {len(log['studies'])} studies, every pre-registration, study file and spend-ledger row has one.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
