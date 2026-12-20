"""Start the private IV-wall levels workflow at 08:20 and 09:25 ET on weekdays.

GitHub's own `schedule:` trigger fires hours late or not at all on a quiet repo (Dec 15-17 2026: 6 runs at
01:00-17:00 ET, none in the 08:20/09:25 windows), and the desk script ignores off-time scheduled runs on
purpose. A `workflow_dispatch` run has no schedule, so the script picks pre-market or final from the clock
(before 09:10 ET = pre-market) and always posts. Azure's timer is on time, so it does the triggering.

The cron is a fixed UTC range wide enough for EDT and EST (12:20-14:25 UTC, :20 and :25); dispatch_kind()
keeps only the two New York times. App settings: IV_DESK_REPO (owner/name of the private repo) and
IV_DESK_DISPATCH_TOKEN (fine-grained token, that repo only, Actions: read and write). Either unset: no-op.
The token goes only in the Authorization header and is never logged.
"""

import json
import logging
import os
import urllib.error
import urllib.request
from datetime import datetime

import azure.functions as func
import pytz

WORKFLOW_FILE = 'iv-wall-levels.yml'
TIMEOUT_SECONDS = 15
# (ET hour, first minute) of each run; a firing up to 3 minutes late still counts.
RUNS = {(8, 20): 'pre-market', (9, 25): 'final'}
LATE_MINUTES = 3


def dispatch_kind(now_et):
    """'pre-market' / 'final' when now_et (aware, US/Eastern) is a dispatch time, else None."""
    if now_et.weekday() >= 5:
        return None
    for (hour, minute), kind in RUNS.items():
        if now_et.hour == hour and minute <= now_et.minute <= minute + LATE_MINUTES:
            return kind
    return None


def dispatch(repo, token, ref='main', workflow=WORKFLOW_FILE):
    """POST the workflow_dispatch; returns the HTTP status (204 on success). Raises on network errors."""
    url = f'https://api.github.com/repos/{repo}/actions/workflows/{workflow}/dispatches'
    request = urllib.request.Request(
        url,
        data=json.dumps({'ref': ref}).encode(),
        method='POST',
        headers={
            'Accept': 'application/vnd.github+json',
            'Authorization': f'Bearer {token}',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'market-data-iv-desk-dispatch/1.0',
            'Content-Type': 'application/json',
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return response.status
    except urllib.error.HTTPError as e:
        return e.code


def main(mytimer: func.TimerRequest) -> None:
    now_et = datetime.now(pytz.timezone('US/Eastern'))
    kind = dispatch_kind(now_et)
    if kind is None:
        return  # the other daylight-saving slot, or the :20/:25 tick that is not a run time
    repo = os.environ.get('IV_DESK_REPO', '').strip()
    token = os.environ.get('IV_DESK_DISPATCH_TOKEN', '').strip()
    if not repo or not token:
        logging.info('IV_DESK_REPO / IV_DESK_DISPATCH_TOKEN not set; no IV-desk dispatch.')
        return
    try:
        status = dispatch(repo, token)
    except Exception as e:  # network trouble: log the type only, never the request
        logging.error(f'IV-desk {kind} dispatch failed: {type(e).__name__}')
        return
    if status == 204:
        logging.info(f'IV-desk {kind} workflow dispatched.')
    else:
        logging.error(f'IV-desk {kind} dispatch answered HTTP {status} (401/403: token expired or lacks Actions write; 404: repo or workflow name).')
