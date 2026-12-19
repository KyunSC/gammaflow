# IV-wall levels (private notification repo)

Template for a **private** GitHub repo that posts each session's IV-wall break orders as an issue, so they reach
your phone (GitHub app notifications) with the Mac off. Keep the repo private: the issues hold real levels and
account sizes, and this public repo must not publish either.

What it does, on weekdays:
- ~08:20 ET: opens issue `IV wall <date>: <tag>` with the NQ (Lucid, MNQ) and NAS100 (MFP) orders, stop and target
  distances in points, and sizes per account. Closes the previous session's issue.
- ~09:25 ET: comments on it with the NQ − NAS100 gap re-measured just before the open.
- Nothing on NYSE holidays (`NYSE_CLOSED` in `frontend/lib/ivWallDesk.js`).

Tags: `pre-market`, `final`, `CHECK` (a warning, e.g. VXN not posted yet), `NO TRADE` (roll day etc.), `FAILED`.

Setup:
1. Create an empty private repo (e.g. `iv-desk`).
2. Copy `.github/workflows/iv-wall-levels.yml` into it, and `accounts.example.json` as `accounts.json` with your
   accounts (`market` is `NQ` for MNQ sizing or `NAS100` for MFP units; `risk` is $ per trade).
3. The workflow checks out `KyunSC/gammaflow@main`, so the desk code must be pushed there first.
4. Actions tab → "IV-wall levels" → Run workflow, to test. Watch the repo (owners do by default) and allow push
   notifications in the GitHub app.

Timing: GitHub's `schedule:` trigger is best-effort and on this repo fired hours off-time (Dec 15–17 2026: no run in
either window, so nothing was posted). The Azure function `ScheduledIvDeskDispatch` (in `functions/`) starts the
workflow by `workflow_dispatch` at 08:20 and 09:25 ET instead; give it app settings `IV_DESK_REPO` and
`IV_DESK_DISPATCH_TOKEN` (fine-grained token, this repo only, Actions: read and write). The cron lines stay as a
fallback; an off-time scheduled run posts nothing.

Data: Yahoo (NQ=F 1h for the 16:00 closes, ^VXN daily, NQ=F 1m) and Hyperliquid `xyz:XYZ100` 1m, read directly.
Cost: about 90 short runs a month (half are the other daylight-saving slot and exit early), well inside the free
2,000 private-repo Actions minutes.
