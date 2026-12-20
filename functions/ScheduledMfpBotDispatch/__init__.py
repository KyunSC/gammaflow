"""Start the private MFP bot workflow at the IV-wall break's step times, on weekdays.

The bot itself (frontend/scripts/mfp-iv-wall.mjs, run by the workflow with --wait) decides from the New York clock
what to do and can be repeated, so this only has to start it a few minutes before each step, plus a second run
after the two steps that must not be missed:

    09:25  waits for the 09:30 open, places the entries        09:40  again, for an entry that failed
    15:30  waits for 15:35, cancels unfilled entries
    15:50  waits for 15:55, closes the open trade               15:57  again, in case that run never started
    12:50 / 12:57  the same pair for a 13:00 half day; on a normal day they find nothing to do

The cron is a fixed UTC range wide enough for EDT and EST; dispatch_time() keeps only the New York times.
GitHub's own `schedule:` is not used: it fires hours late on that repo (see ScheduledIvDeskDispatch).

App settings: MFP_BOT_WORKFLOW (the workflow file in the private repo, e.g. mfp-bot.yml; unset: this function does
nothing), and the IV desk's IV_DESK_REPO and IV_DESK_DISPATCH_TOKEN. The token goes only in the Authorization
header and is never logged. Whether orders are really sent is the private repo's MFP_BOT variable, not decided here.
"""

import logging
import os
from datetime import datetime

import azure.functions as func
import pytz

from ScheduledIvDeskDispatch import dispatch

# (ET hour, first minute) of each run; a firing up to 2 minutes late still counts.
RUNS = ((9, 25), (9, 40), (12, 50), (12, 57), (15, 30), (15, 50), (15, 57))
LATE_MINUTES = 2


def dispatch_time(now_et):
    """'HH:MM' of the run when now_et (aware, US/Eastern) is a dispatch time on a weekday, else None."""
    if now_et.weekday() >= 5:
        return None
    for hour, minute in RUNS:
        if now_et.hour == hour and minute <= now_et.minute <= minute + LATE_MINUTES:
            return f'{hour:02d}:{minute:02d}'
    return None


def main(mytimer: func.TimerRequest) -> None:
    now_et = datetime.now(pytz.timezone('US/Eastern'))
    run = dispatch_time(now_et)
    if run is None:
        return  # the other daylight-saving slot, or a tick that is not a run time
    workflow = os.environ.get('MFP_BOT_WORKFLOW', '').strip()
    repo = os.environ.get('IV_DESK_REPO', '').strip()
    token = os.environ.get('IV_DESK_DISPATCH_TOKEN', '').strip()
    if not workflow or not repo or not token:
        logging.info('MFP_BOT_WORKFLOW / IV_DESK_REPO / IV_DESK_DISPATCH_TOKEN not set; no MFP bot dispatch.')
        return
    try:
        status = dispatch(repo, token, workflow=workflow)
    except Exception as e:  # network trouble: log the type only, never the request
        logging.error(f'MFP bot {run} dispatch failed: {type(e).__name__}')
        return
    if status == 204:
        logging.info(f'MFP bot {run} workflow dispatched.')
    else:
        logging.error(f'MFP bot {run} dispatch answered HTTP {status} (401/403: token expired or lacks Actions write; 404: repo or workflow name).')
