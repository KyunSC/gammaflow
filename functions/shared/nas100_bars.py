"""NAS100 bars (Hyperliquid ``xyz:XYZ100``) saved as gzipped JSON partitions in Azure Blob Storage.

Hyperliquid serves only the newest 5,000 candles per interval, so 1m bars vanish
after ~3.5 days. The ScheduledNas100Bars timer saves them here; the local
collector (functions/ml/hl_nas100_fetch.py) pulls them when needed. Both sides
follow this layout; do not change it on one side only.

Layout
------
Container: ``nas100-bars`` (private) in the Function App's own storage account.
Blob path: ``NAS100/{interval}/{YYYY-MM}.json.gz``; interval is one of
1m 5m 15m 1h 1d and the month is the UTC month of the bar START.

Body: gzip (mtime=0) of compact UTF-8 JSON, content type ``application/gzip``,
no Content-Encoding::

    {"v":1,"symbol":"NAS100","coin":"xyz:XYZ100","interval":"1m",
     "bars":[[t,o,h,l,c,volume,trades], ...]}

``t`` is the int epoch SECONDS (UTC) of the bar start; o h l c volume are floats
(volume is fractional); trades is an int. Sorted by ``t``, no duplicates. Only
closed bars are stored.

Each run fetches the full window Hyperliquid still serves (startTime 0), so a
missed run heals itself. Writes are read-merge-write per partition, merged by
``t`` (incoming wins), skipped when nothing changed, and guarded by the blob's
ETag (or create-only for a new blob) with retry on conflict. A blob that exists
but cannot be read or decoded is never overwritten; the other partitions of
that interval are still written and the run then reports the failure.
"""

import gzip
import json
import logging
import math
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

from azure.core import MatchConditions
from azure.core.exceptions import (
    HttpResponseError,
    ResourceExistsError,
    ResourceModifiedError,
    ResourceNotFoundError,
)

API_URL = 'https://api.hyperliquid.xyz/info'
COIN = 'xyz:XYZ100'
SYMBOL = 'NAS100'
CONTAINER = 'nas100-bars'
INTERVALS = ('1m', '5m', '15m', '1h', '1d')
FORMAT_VERSION = 1
CONTENT_TYPE = 'application/gzip'

FETCH_TIMEOUT_SECONDS = 30
FETCH_ATTEMPTS = 4
FETCH_BACKOFF_SECONDS = 5      # 5 s, 10 s, 20 s between attempts; tests set it to 0
WRITE_ATTEMPTS = 4
WRITE_BACKOFF_SECONDS = 0.2    # multiplied by the attempt number; tests set it to 0


class Nas100BarsError(Exception):
    """Errors raised by this module. Their messages never hold secrets."""


def describe_error(exc):
    """A log-safe description of ``exc``.

    Only messages written by this module are shown in full. Azure SDK errors
    are reduced to status and error code, anything else to its type, so a
    connection string can never end up in the logs.
    """
    if isinstance(exc, Nas100BarsError):
        return f'{type(exc).__name__}: {exc}'
    if isinstance(exc, HttpResponseError):
        return (f'{type(exc).__name__} (status {getattr(exc, "status_code", None)}, '
                f'code {getattr(exc, "error_code", None)})')
    return type(exc).__name__


# ---------------------------------------------------------------------------
# Hyperliquid
# ---------------------------------------------------------------------------

def fetch_candles(interval, now_ms):
    """Every candle Hyperliquid still serves for ``interval`` (raw rows, newest 5,000)."""
    body = json.dumps({'type': 'candleSnapshot',
                       'req': {'coin': COIN, 'interval': interval,
                               'startTime': 0, 'endTime': int(now_ms)}}).encode('utf-8')
    request = urllib.request.Request(API_URL, data=body, headers={'Content-Type': 'application/json'})
    for attempt in range(FETCH_ATTEMPTS):
        try:
            with urllib.request.urlopen(request, timeout=FETCH_TIMEOUT_SECONDS) as response:
                rows = json.load(response)
            if not isinstance(rows, list):
                raise Nas100BarsError(f'{interval}: unexpected response type {type(rows).__name__}')
            return rows
        except Exception as e:
            detail = f'HTTP {e.code}' if isinstance(e, urllib.error.HTTPError) else describe_error(e)
            if attempt == FETCH_ATTEMPTS - 1:
                raise Nas100BarsError(f'{interval}: Hyperliquid fetch failed after '
                                      f'{FETCH_ATTEMPTS} attempts ({detail})') from None
            logging.warning(f'NAS100 {interval}: fetch attempt {attempt + 1} failed ({detail}); retrying')
            if FETCH_BACKOFF_SECONDS:
                time.sleep(FETCH_BACKOFF_SECONDS * 2 ** attempt)
    return []


def _finite(x):
    return not (math.isnan(x) or math.isinf(x))


def parse_bars(rows, now_ms):
    """Closed rows (``T < now_ms``) as sorted, deduplicated ``[t, o, h, l, c, volume, trades]``.

    Rows with a non-finite OHLC or volume are dropped and counted in the log.
    """
    bars = []
    dropped = 0
    for r in rows:
        if int(r['T']) >= now_ms:
            continue  # bar still open
        o, h, l, c, v = (float(r[k]) for k in ('o', 'h', 'l', 'c', 'v'))
        if not all(_finite(x) for x in (o, h, l, c, v)):
            dropped += 1
            continue
        bars.append([int(r['t']) // 1000, o, h, l, c, v, int(r['n'])])
    if dropped:
        logging.warning(f'NAS100: dropped {dropped} rows with non-finite values')
    return merge([], bars)


# ---------------------------------------------------------------------------
# Format
# ---------------------------------------------------------------------------

def month_key(t):
    """UTC ``YYYY-MM`` of a bar starting at epoch seconds ``t``."""
    return datetime.fromtimestamp(int(t), tz=timezone.utc).strftime('%Y-%m')


def blob_path(interval, key):
    return f'{SYMBOL}/{interval}/{key}.json.gz'


def _normalize(bar):
    t, o, h, l, c, v, n = bar
    return [int(t), float(o), float(h), float(l), float(c), float(v), int(n)]


def encode(interval, bars):
    payload = {'v': FORMAT_VERSION, 'symbol': SYMBOL, 'coin': COIN, 'interval': interval,
               'bars': [_normalize(b) for b in bars]}
    raw = json.dumps(payload, separators=(',', ':'), allow_nan=False).encode('utf-8')
    return gzip.compress(raw, mtime=0)


def decode(data, interval):
    """Bars of a partition body; raises Nas100BarsError if it is not a valid partition."""
    try:
        doc = json.loads(gzip.decompress(data).decode('utf-8'))
        if (not isinstance(doc, dict) or doc.get('v') != FORMAT_VERSION
                or doc.get('interval') != interval or not isinstance(doc.get('bars'), list)):
            raise ValueError
        return [_normalize(b) for b in doc['bars']]
    except Exception:
        raise Nas100BarsError(f'{interval}: stored partition is not a valid v{FORMAT_VERSION} body') from None


def merge(existing, incoming):
    """Merge by ``t``; incoming wins. Sorted, no duplicates."""
    by_t = {}
    for bar in list(existing or ()) + list(incoming or ()):
        nb = _normalize(bar)
        by_t[nb[0]] = nb
    return [by_t[t] for t in sorted(by_t)]


# ---------------------------------------------------------------------------
# Azure Blob
# ---------------------------------------------------------------------------

def get_container_client():
    """The ``nas100-bars`` container from env ``AzureWebJobsStorage``, created (private) if missing."""
    from azure.storage.blob import BlobServiceClient

    conn = os.environ.get('AzureWebJobsStorage')
    if not conn:
        raise Nas100BarsError('AzureWebJobsStorage is not set')
    container = BlobServiceClient.from_connection_string(conn).get_container_client(CONTAINER)
    try:
        container.create_container()
        logging.info(f'Created blob container {CONTAINER}')
    except ResourceExistsError:
        pass
    return container


def _read_blob(blob_client):
    """``(bytes, etag)``, or ``(None, None)`` when the blob does not exist. Other errors propagate."""
    try:
        downloader = blob_client.download_blob()
    except ResourceNotFoundError:
        return None, None
    return downloader.readall(), downloader.properties.etag


def _upload_blob(blob_client, data, etag):
    from azure.storage.blob import ContentSettings

    settings = ContentSettings(content_type=CONTENT_TYPE)
    if etag is not None:
        blob_client.upload_blob(data, overwrite=True, etag=etag,
                                match_condition=MatchConditions.IfNotModified,
                                content_settings=settings)
    else:
        # overwrite=False sends If-None-Match: * so a concurrent create fails.
        blob_client.upload_blob(data, overwrite=False, content_settings=settings)


def _is_conflict(exc):
    if isinstance(exc, (ResourceModifiedError, ResourceExistsError)):
        return True
    return isinstance(exc, HttpResponseError) and exc.status_code in (409, 412)


def _write_partition(container, interval, path, bars):
    """Merge ``bars`` into one partition. Returns ``(added, uploaded)``."""
    for attempt in range(WRITE_ATTEMPTS):
        blob_client = container.get_blob_client(path)
        data, etag = _read_blob(blob_client)
        stored = decode(data, interval) if data is not None else []
        merged = merge(stored, bars)
        added = len(merged) - len(stored)
        if data is not None and merged == stored:
            return 0, False
        try:
            _upload_blob(blob_client, encode(interval, merged), etag)
            return added, True
        except HttpResponseError as e:
            if not _is_conflict(e) or attempt == WRITE_ATTEMPTS - 1:
                raise
            logging.warning(f'NAS100 {interval}: write conflict on {path} (attempt {attempt + 1}); retrying')
            if WRITE_BACKOFF_SECONDS:
                time.sleep(WRITE_BACKOFF_SECONDS * (attempt + 1))
    raise Nas100BarsError(f'{interval}: write retries exhausted for {path}')


def write_bars(container, interval, bars):
    """Merge ``bars`` into their monthly partitions. Returns ``(bars_added, partitions_uploaded)``.

    A partition that fails (e.g. an unreadable stored blob, which is left as it
    is) does not stop the others: every other partition is still written, then
    one Nas100BarsError names the failed ones.
    """
    partitions = {}
    for bar in bars:
        partitions.setdefault(month_key(bar[0]), []).append(bar)
    added = uploaded = 0
    failed = []
    for key in sorted(partitions):
        path = blob_path(interval, key)
        try:
            a, u = _write_partition(container, interval, path, partitions[key])
        except Exception as e:
            failed.append((path, e))
            continue
        added += a
        uploaded += int(u)
    if failed:
        details = '; '.join(f'{path} ({describe_error(e)})' for path, e in failed)
        raise Nas100BarsError(f'{interval}: {len(failed)} partition(s) not written: {details}; '
                              f'other partitions: added {added}, uploaded {uploaded}') from failed[0][1]
    return added, uploaded
