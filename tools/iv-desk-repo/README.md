# IV-wall levels (private notification repo)

Template for a **private** GitHub repo that posts each session's IV-wall break orders as an issue, so they reach
your phone (GitHub app notifications) with the Mac off. Keep the repo private: the issues hold real levels and
account sizes, and this public repo must not publish either.

What it does, on weekdays:
- ~08:20 ET: opens issue `IV wall <date>: <tag>` with the NQ (Lucid, MNQ) and NAS100 (MFP) orders, stop and target
  distances in points, and sizes per account. Closes the previous session's issue.
- ~09:25 ET: comments on it with the NQ − NAS100 gap re-measured just before the open.
- Nothing on NYSE holidays (`NYSE_CLOSED` in `frontend/lib/ivWallDesk.js`).

Tags: `pre-market`, `final`, `CHECK` (a warning, e.g. VXN not posted yet), `NO TRADE` (no levels today, e.g. the
contract's bars are missing in roll week; there is no roll-day skip), `FAILED`.

The issue names the micro contract month to trade (e.g. `MNQH27`): the levels come from that one contract's bars,
which the desk switches to on the Monday of the third-Friday week.

Setup:
1. Create an empty private repo (e.g. `iv-desk`).
2. Copy `.github/workflows/iv-wall-levels.yml` into it, and `accounts.example.json` as `accounts.json` with your
   accounts (`market` is `NQ` for MNQ sizing or `NAS100` for MFP units; `risk` is $ per trade).
3. The workflow checks out `KyunSC/gammaflow@main`, so the desk code must be pushed there first.
4. Actions tab → "IV-wall levels" → Run workflow, to test. Each issue is assigned to the repo owner and mentions
   them, so GitHub emails it; allow push notifications in the GitHub app to get it on your phone too.

Timing: GitHub's `schedule:` trigger is best-effort and on this repo fired hours off-time (Dec 15–17 2026: no run in
either window, so nothing was posted). The Azure function `ScheduledIvDeskDispatch` (in `functions/`) starts the
workflow by `workflow_dispatch` at 08:20 and 09:25 ET instead; give it app settings `IV_DESK_REPO` and
`IV_DESK_DISPATCH_TOKEN` (fine-grained token, this repo only, Actions: read and write). The workflow has no
`schedule:` of its own (removed 2026-12-22: those runs only ever fired off-time and posted nothing), so if the
token expires or the function stops, no issue is posted until it is fixed.

Data: Yahoo (the desk contract's own 1h bars, e.g. NQH27.CME, for the 16:00 closes and its 1m bars for the 09:29
gap; ^VXN daily; NQ=F only as a cross-check and as a fallback outside roll week) and Hyperliquid `xyz:XYZ100` 1m,
read directly.
Cost: about 45 short runs a month (two per weekday), well inside the free 2,000 private-repo Actions minutes.

## MFP bot (optional)

`.github/workflows/mfp-bot.yml` places the NAS100 orders itself, through MFP's REST API, on the accounts you name.
Each session: at 09:30 ET one stop entry per wall with its stop and target attached, at 15:35 unfilled entries are
cancelled, at 15:55 an open trade is closed (12:55 on a half day). Results are comments on the day's `IV wall`
issue. It only touches orders it placed and a NAS100 position opened by one of them, and it stays out of an
account that already has a NAS100 position or entry order of yours, so do not also place the day's orders by hand.

Setup:
1. On MFP: Settings → API Keys → Create API Key, **Live**, Read And Trade, **Selected Accounts** with only the
   account(s) the bot may trade. The key then cannot reach any other account.
2. In this private repo, Settings → Secrets and variables → Actions:
   - secret `MFP_API_KEY`: the key;
   - secret `MFP_IV_ACCOUNTS`: `[{ "account": "<account number>", "risk": 455 }]` (dollars at risk per trade);
   - variable `MFP_BOT`: `dry` to start (reads, posts what it would do, sends nothing), `on` to trade, anything
     else to stop. Stopping leaves orders and a trade that are already at MFP as they are.
3. Copy `mfp-bot.yml` into `.github/workflows/`. It runs the code on `KyunSC/gammaflow@main`; set `ref:` to a
   commit to pin the version that trades.
4. Azure: deploy `ScheduledMfpBotDispatch` and set app setting `MFP_BOT_WORKFLOW=mfp-bot.yml` (it reuses
   `IV_DESK_REPO` and `IV_DESK_DISPATCH_TOKEN`). It starts the workflow at 09:25, 09:40, 12:50, 12:57, 15:30,
   15:50 and 15:57 ET; the script waits for the exact step time and repeats are harmless.

If a run fails the issue gets `MFP bot: FAILED` and GitHub mails the failed run. The stop and target of an open
trade rest at MFP, so they do not depend on any later run; the 15:55 close does, which is why it is started twice.
