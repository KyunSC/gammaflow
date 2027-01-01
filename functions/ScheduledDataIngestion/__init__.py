import azure.functions as func
import yfinance as yf
import psycopg2
from psycopg2.extras import execute_values
import os
import sys
import math
import logging
import urllib.request
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
import pytz

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared.sanitize import sanitize_bar

TICKER_TIMEOUT_SECONDS = 10

# The daily refresh re-reads this much history, not just the last few days, so
# a stretch of missed 16:25-16:40 ET runs fills itself on the next good one.
DAILY_REFRESH_PERIOD = '3mo'

# Since 2026-12-30 Yahoo answers futures requests of under about a week (1d, 2d,
# 5d; every bar length) with no rows and no error. 7d still works and is as
# fresh, so futures ask for that and keep only the days wanted.
FUTURES_PERIOD = '7d'

WARM_TIMEOUT_SECONDS = 5
BACKFILL_TIMEOUT_SECONDS = 120

def is_valid_number(value):
    """Check if value is a valid, usable number."""
    if value is None:
        return False
    try:
        num = float(value)
        return not (math.isnan(num) or math.isinf(num))
    except (TypeError, ValueError):
        return False

def fetch_ticker_data(symbol):
    """Fetch current price/volume for a ticker."""
    ticker_obj = yf.Ticker(symbol)
    info = ticker_obj.fast_info

    price = info.get('lastPrice')
    volume = info.get('lastVolume')

    result = {"symbol": symbol}

    if is_valid_number(price) and float(price) >= 0:
        result["price"] = float(price)
    else:
        result["price"] = None

    if is_valid_number(volume) and float(volume) >= 0:
        result["volume"] = int(volume)
    else:
        result["volume"] = None

    return result

def fetch_recent_data(symbol, days, interval):
    """Bars of the newest `days` days, as rows for upsert_historical_data, or None.

    Futures ask for FUTURES_PERIOD first and for the short period only when
    that is empty; other symbols ask for the short period as before.
    """
    if symbol.endswith('=F'):
        data = fetch_historical_data(symbol, FUTURES_PERIOD, interval, keep_days=days)
        if data:
            return data
    return fetch_historical_data(symbol, f'{days}d', interval)

def fetch_historical_data(symbol, period='5d', interval='1d', keep_days=None):
    """Fetch OHLC historical data for a ticker.

    `keep_days` keeps only the bars of the newest that many calendar days in
    the exchange's timezone, which is what Yahoo's own 1d and 5d cover.
    """
    logging.info(f'fetch_historical_data called: symbol={symbol}, period={period}, interval={interval}')
    ticker = yf.Ticker(symbol)
    history = ticker.history(period=period, interval=interval)

    if history.empty:
        logging.warning(f'yfinance returned empty history for {symbol} {interval}/{period}')
        return None

    logging.info(f'yfinance returned {len(history)} rows for {symbol} {interval}/{period}')

    if keep_days:
        days = history.index.date
        history = history[days >= sorted(set(days))[-keep_days:][0]]

    is_intraday = interval in ('1m', '2m', '5m', '15m', '30m', '60m', '90m', '1h')

    data = []
    for date, row in history.iterrows():
        data.append({
            'date': date.to_pydatetime() if is_intraday else date.date(),
            'interval_type': interval,
            'open': round(float(row['Open']), 2),
            'high': round(float(row['High']), 2),
            'low': round(float(row['Low']), 2),
            'close': round(float(row['Close']), 2),
            'volume': int(row['Volume']) if is_valid_number(row['Volume']) else 0
        })

    return data

def get_ticker_list():
    """Get list of tickers from environment variable."""
    tickers_env = os.environ.get('TICKER_LIST', 'ES=F,NQ=F,^VIX,XEQT.TO')
    return [t.strip().upper() for t in tickers_env.split(',')]

def should_fetch_historical():
    """Check if we should fetch historical data (once daily around 4:30 PM ET)."""
    et_tz = pytz.timezone('US/Eastern')
    now_et = datetime.now(et_tz)
    return now_et.hour == 16 and 25 <= now_et.minute <= 40

def outside_weekday_window():
    """True on a weekday tick outside 09:00–16:55 ET.

    The timer is a fixed UTC range (13:00–21:55) wide enough for both EDT and
    EST, so one end is always an hour too early or too late; this trims it to
    the same New York hours all year. Sunday (Globex) ticks are not affected.
    """
    now_et = datetime.now(pytz.timezone('US/Eastern'))
    return now_et.weekday() < 5 and not 9 <= now_et.hour <= 16

def should_fetch_intraday():
    """Check if we should fetch intraday data (during market hours, weekdays)."""
    et_tz = pytz.timezone('US/Eastern')
    now_et = datetime.now(et_tz)
    if now_et.weekday() >= 5:
        return False
    if now_et.hour < 9 or (now_et.hour == 9 and now_et.minute < 30):
        return False
    if now_et.hour > 16 or (now_et.hour == 16 and now_et.minute > 15):
        return False
    return True

def warm_backend():
    """Ping the Spring backend's health URL so it stays awake in market hours.

    The backend ingests its own tickers on a scheduler that only runs while
    the free-tier instance is up, and the instance sleeps after 15 minutes
    without a request. This function already runs every 5 minutes in exactly
    the hours the backend has to be awake, so it does the pinging. A cold
    instance takes longer than the timeout to answer; the request still
    starts the boot. No-op unless WARM_BACKEND_URL is set.
    """
    url = os.environ.get('WARM_BACKEND_URL', '').strip()
    if not url:
        return
    if not url.lower().startswith('https://'):
        logging.warning('WARM_BACKEND_URL is not an https URL; not pinging.')
        return
    try:
        request = urllib.request.Request(url, headers={'User-Agent': 'market-data-ingestion-warm/1.0'})
        with urllib.request.urlopen(request, timeout=WARM_TIMEOUT_SECONDS) as response:
            logging.info(f'Backend warm ping: HTTP {response.status}')
    except Exception as e:
        logging.info(f'Backend warm ping got no answer within {WARM_TIMEOUT_SECONDS}s ({e}); it may be cold-booting.')

def parse_manual_backfill(raw):
    """Parse MANUAL_BACKFILL: '<tickers>|<interval>:<period>,...'.

    Example: 'SPY,NQ=F|1d:3mo,5m:60d'. Returns (tickers, [(interval, period)])
    or None when unset or malformed.
    """
    if not raw or not raw.strip():
        return None
    parts = raw.split('|')
    if len(parts) != 2:
        return None
    tickers = [t.strip().upper() for t in parts[0].split(',') if t.strip()]
    pairs = []
    for item in parts[1].split(','):
        if not item.strip():
            continue
        bits = [b.strip() for b in item.split(':')]
        if len(bits) != 2 or not bits[0] or not bits[1]:
            return None
        pairs.append((bits[0], bits[1]))
    if not tickers or not pairs:
        return None
    return tickers, pairs

def split_by_day(data):
    """Split bars into one list per calendar day of the bar's own timezone.

    The sanitizer's rolling window must not run across a session gap: the
    regular run only ever sees one day per fetch, and a multi-day backfill
    has to look the same to it.
    """
    days = {}
    for row in data:
        when = row['date']
        key = when.date() if isinstance(when, datetime) else when
        days.setdefault(key, []).append(row)
    return [days[key] for key in sorted(days)]

def run_manual_backfill(tickers, pairs):
    """One-off refill of stored bars, through the same fetch and upsert path."""
    logging.warning(f'MANUAL_BACKFILL is set: refilling {pairs} for {tickers}. Remove the setting when done.')
    conn = get_db_connection()
    try:
        cursor = conn.cursor()
        for interval, period in pairs:
            for symbol in tickers:
                try:
                    with ThreadPoolExecutor(max_workers=1) as executor:
                        future = executor.submit(fetch_historical_data, symbol, period, interval)
                        historical = future.result(timeout=BACKFILL_TIMEOUT_SECONDS)
                    if not historical:
                        logging.warning(f'Backfill: no {interval}/{period} data for {symbol}')
                        continue
                    for day_rows in split_by_day(historical):
                        upsert_historical_data(cursor, symbol, day_rows)
                    conn.commit()
                    logging.info(
                        f'Backfill: saved {len(historical)} rows of {interval}/{period} for {symbol} '
                        f'({historical[0]["date"]} to {historical[-1]["date"]})'
                    )
                except FuturesTimeoutError:
                    conn.rollback()
                    logging.error(f'Backfill: timeout fetching {interval}/{period} for {symbol}')
                except Exception as e:
                    conn.rollback()
                    logging.exception(f'Backfill: error on {interval}/{period} for {symbol}: {e}')
    finally:
        conn.close()
    logging.info('Backfill complete')

def get_db_connection():
    """Create connection to Supabase PostgreSQL."""
    return psycopg2.connect(os.environ['DATABASE_URL'])

def insert_market_data(cursor, symbol, price, volume, timestamp):
    """Upsert the current market data snapshot (one row per symbol)."""
    cursor.execute("""
        INSERT INTO market_data (symbol, price, volume, timestamp)
        VALUES (%s, %s, %s, %s)
        ON CONFLICT (symbol) DO UPDATE SET
            price = EXCLUDED.price,
            volume = EXCLUDED.volume,
            timestamp = EXCLUDED.timestamp
    """, (symbol, price, volume, timestamp))

SANITIZE_WINDOW_SIZE = 5  # bars of recent cleaned closes used as the median
                          # witness. Big enough that one phantom doesn't tip
                          # the median; small enough to follow real moves.

SANITIZE_INTERVALS = {'1m', '2m', '5m'}  # phantom ticks are an intraday-feed
                                          # problem; the 0.3% threshold is too
                                          # tight for ≥15m bars where real
                                          # moves routinely exceed it.


def upsert_historical_data(cursor, symbol, data):
    """Upsert historical OHLC data.

    For ≤5m bars, each row is sanitized against a rolling window of recent
    CLEANED closes (see shared.sanitize). The window's median is used as the
    witness, so a single dirty neighbor can't poison the check. Without this,
    re-ingestion would stamp the same bad OHLC back into Supabase every 5 min.

    For higher timeframes, sanitize is skipped — the 0.3% threshold flagged
    almost every legitimate daily/weekly bar as a phantom.
    """
    if not data:
        return

    interval_type = data[0].get('interval_type')
    sanitize_enabled = interval_type in SANITIZE_INTERVALS

    recent_closes = []
    prev_close = None
    fetched_at = datetime.utcnow()
    rows = []
    for row in data:
        clean = (sanitize_bar(row, prev_close=prev_close, recent_closes=recent_closes)
                 if sanitize_enabled else row)
        if clean is not row and (
            clean['open'] != row['open']
            or clean['high'] != row['high']
            or clean['low'] != row['low']
        ):
            logging.warning(
                'Sanitized phantom tick for %s %s @ %s: open %s→%s, high %s→%s, low %s→%s',
                symbol, row.get('interval_type'), row.get('date'),
                row['open'], clean['open'],
                row['high'], clean['high'],
                row['low'], clean['low'],
            )
        rows.append((
            symbol,
            clean['date'],
            clean['interval_type'],
            clean['open'],
            clean['high'],
            clean['low'],
            clean['close'],
            clean['volume'],
            fetched_at,
        ))
        prev_close = clean['close']
        recent_closes.append(clean['close'])
        if len(recent_closes) > SANITIZE_WINDOW_SIZE:
            recent_closes.pop(0)

    execute_values(
        cursor,
        """
        INSERT INTO historical_data
            (symbol, date, interval_type, open, high, low, close_price, volume, fetched_at)
        VALUES %s
        ON CONFLICT (symbol, date, interval_type)
        DO UPDATE SET
            open = EXCLUDED.open,
            high = EXCLUDED.high,
            low = EXCLUDED.low,
            close_price = EXCLUDED.close_price,
            volume = EXCLUDED.volume,
            fetched_at = EXCLUDED.fetched_at
        """,
        rows,
        page_size=500,
    )

def main(mytimer: func.TimerRequest) -> None:
    utc_timestamp = datetime.utcnow()

    if mytimer.past_due:
        logging.warning('Timer trigger is past due!')

    # One-off refill, any hour. The normal run below still follows, so a
    # setting left behind costs time but never stops ingestion.
    backfill = parse_manual_backfill(os.environ.get('MANUAL_BACKFILL', ''))
    if backfill:
        run_manual_backfill(*backfill)
    elif os.environ.get('MANUAL_BACKFILL', '').strip():
        logging.error("MANUAL_BACKFILL is malformed; expected '<tickers>|<interval>:<period>,...'. Ignored.")

    if outside_weekday_window():
        logging.info('Outside 09:00-16:55 ET — skipping.')
        return

    logging.info(f'ScheduledDataIngestion started at {utc_timestamp}')

    warm_backend()

    tickers = get_ticker_list()
    logging.info(f'Fetching data for tickers: {tickers}')

    # Equity tickers (^VIX, XEQT.TO, etc.) only quote during regular session,
    # so polling them every 5 min around the clock just burns Azure credits.
    # Futures (=F suffix) trade nearly 23/5 on Globex and stay in the loop.
    is_market_hours = should_fetch_intraday()
    price_fetch_symbols = [s for s in tickers if s.endswith('=F') or is_market_hours]
    skipped_equity = [s for s in tickers if s not in price_fetch_symbols]
    if skipped_equity:
        logging.info(f'Equity session closed — skipping price fetch for {skipped_equity}')

    conn = None
    try:
        conn = get_db_connection()
        cursor = conn.cursor()

        # Fetch and persist current market data
        success_count = 0
        for symbol in price_fetch_symbols:
            try:
                with ThreadPoolExecutor(max_workers=1) as executor:
                    future = executor.submit(fetch_ticker_data, symbol)
                    data = future.result(timeout=TICKER_TIMEOUT_SECONDS)

                if data and data.get('price') is not None:
                    insert_market_data(
                        cursor,
                        symbol=symbol,
                        price=data['price'],
                        volume=data.get('volume'),
                        timestamp=utc_timestamp
                    )
                    success_count += 1
                    logging.info(f'Saved {symbol}: ${data["price"]}')
                else:
                    logging.warning(f'No valid price data for {symbol}')

            except FuturesTimeoutError:
                logging.error(f'Timeout fetching {symbol}')
            except Exception as e:
                logging.error(f'Error fetching {symbol}: {e}')

        conn.commit()
        logging.info(f'Market data: {success_count}/{len(price_fetch_symbols)} tickers saved')

        # Fetch historical data once daily
        if should_fetch_historical():
            logging.info('Fetching historical data (daily run)')
            for symbol in tickers:
                try:
                    with ThreadPoolExecutor(max_workers=1) as executor:
                        future = executor.submit(fetch_historical_data, symbol, DAILY_REFRESH_PERIOD, '1d')
                        historical = future.result(timeout=TICKER_TIMEOUT_SECONDS)

                    if historical:
                        upsert_historical_data(cursor, symbol, historical)
                        logging.info(f'Saved historical data for {symbol}')
                    else:
                        logging.warning(f'No historical data for {symbol}')

                except FuturesTimeoutError:
                    logging.error(f'Timeout fetching historical for {symbol}')
                except Exception as e:
                    logging.error(f'Error fetching historical for {symbol}: {e}')

            conn.commit()
            logging.info('Historical data fetch complete')

        # Fetch intraday data — futures always, equities only during market hours
        et_tz = pytz.timezone('US/Eastern')
        now_et = datetime.now(et_tz)
        futures_symbols = [s for s in tickers if s.endswith('=F')]
        equity_symbols = [s for s in tickers if not s.endswith('=F')]
        intraday_symbols = futures_symbols + (equity_symbols if is_market_hours else [])
        logging.info(f'Intraday check: ET={now_et.strftime("%Y-%m-%d %H:%M")} weekday={now_et.weekday()} market_hours={is_market_hours} symbols={intraday_symbols}')

        if intraday_symbols and now_et.weekday() < 5:
            logging.info(f'Fetching intraday data for {intraday_symbols}')
            # Only ingest the intervals we can't derive: 1m (lookback-limited),
            # 5m (covers up to 3mo windows), and 1h (covers 1y/2y windows).
            # 15m, 30m, and 4h are aggregated from these on read in
            # HistoricalDataService.storedIntervalFor / aggregate.
            #
            # Windows (in days) are sized to "smallest period that covers a
            # normal multi-tick gap" — not the maximum yfinance allows. Each tick
            # only needs to land the last 1–2 bars; re-pulling 5d of 5m every
            # 5 min was paying for ~1,500 unchanged rows per symbol per tick.
            # If the function is offline longer than the window below, set
            # MANUAL_BACKFILL (see parse_manual_backfill) for one run.
            intraday_intervals = [
                ('1m', 1),
                ('5m', 1),
                ('1h', 5),
            ]
            for interval, days in intraday_intervals:
                for symbol in intraday_symbols:
                    try:
                        with ThreadPoolExecutor(max_workers=1) as executor:
                            future = executor.submit(fetch_recent_data, symbol, days, interval)
                            historical = future.result(timeout=30)

                        if historical:
                            upsert_historical_data(cursor, symbol, historical)
                            conn.commit()
                            logging.info(f'Saved {len(historical)} rows of {interval} data for {symbol}')
                        else:
                            logging.warning(f'No {interval} data for {symbol}')

                    except FuturesTimeoutError:
                        logging.error(f'Timeout fetching {interval} for {symbol}')
                    except Exception as e:
                        logging.exception(f'Error fetching {interval} for {symbol}: {e}')

            logging.info('Intraday data fetch complete')

    except Exception as e:
        logging.error(f'Database error: {e}')
        raise
    finally:
        if conn:
            conn.close()

    logging.info(f'ScheduledDataIngestion completed at {datetime.utcnow()}')
