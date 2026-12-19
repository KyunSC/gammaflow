import logging
import os
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared import nas100_bars

# Every 6 h (00:20, 06:20, 12:20, 18:20 UTC) save the NAS100 bars Hyperliquid
# still serves (1m lasts ~3.5 days there) to blob storage. See
# shared/nas100_bars.py for the layout.


def _utc(t):
    return datetime.fromtimestamp(t, tz=timezone.utc).strftime('%Y-%m-%d %H:%M')


def main(mytimer):
    container = nas100_bars.get_container_client()
    now_ms = int(time.time() * 1000)
    failed = []
    for interval in nas100_bars.INTERVALS:
        try:
            rows = nas100_bars.fetch_candles(interval, now_ms)
            bars = nas100_bars.parse_bars(rows, now_ms)
            if not bars:
                raise nas100_bars.Nas100BarsError(f'{interval}: no closed bars in {len(rows)} rows')
            added, uploaded = nas100_bars.write_bars(container, interval, bars)
            logging.info(f'NAS100 {interval}: fetched {len(rows)} rows, {len(bars)} closed, '
                         f'added {added}, partitions uploaded {uploaded}, '
                         f'first {_utc(bars[0][0])} last {_utc(bars[-1][0])} UTC')
        except Exception as e:
            failed.append(interval)
            logging.error(f'NAS100 {interval}: failed ({nas100_bars.describe_error(e)})')
    if failed:
        raise RuntimeError(f'NAS100 bars failed for {", ".join(failed)}')
