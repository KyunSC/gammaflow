/**
 * When a live tick may be painted onto the chart's last candle.
 *
 * Crypto candles come from London Strategic Edge, whose stored candles can end
 * hours before now (its export publishes completed UTC days) while its live
 * stream is current. Painting a current price onto an old candle draws a tall
 * false candle, so for crypto (`*-USD`) the tick is painted only when the
 * tick's own time (`asOf`, UTC epoch seconds, sent with the quote) falls
 * inside the last bar's bucket [barStart, barStart + interval). Otherwise
 * nothing is painted and the chart shows its bars as they are.
 *
 * Every other symbol is painted as before: its quote carries no `asOf` and
 * none is required.
 */

const DAY = 86400
const INTRADAY_SECONDS = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400 }

export const isCryptoSymbol = (symbol) => /-USD$/i.test(String(symbol ?? ''))

/**
 * The unit of a crypto bar's volume, saved with cached crypto bars. The backend
 * once passed London Strategic Edge's candle volume through as sent (1e-8
 * coins, 456606000 for 4.56606 BTC); it now sends coins. /since polls append to
 * the cached bars, so a cache entry written before the change would put both
 * units in one series: an entry without this mark is not used for crypto, and
 * the next full fetch overwrites it. Other symbols' entries need no mark.
 */
export const CRYPTO_VOLUME_UNIT = 'coins'

/** Whether a cached entry ({volumeUnit, ...}) may seed the chart of `symbol`. */
export const cachedVolumeUsable = (symbol, entry) =>
  !isCryptoSymbol(symbol) || entry?.volumeUnit === CRYPTO_VOLUME_UNIT

/**
 * [start, end) in UTC epoch seconds of the bar stamped `time` on an `interval`
 * chart, or null when it can't be told. Intraday bars are stamped with their
 * start in epoch seconds (number or digit string), on the UTC grid; daily bars
 * with their UTC date; weekly bars with a date in their Monday-to-Sunday week.
 */
export function barBucket(time, interval) {
  if (interval === '1d' || interval === '1wk') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof time === 'string' ? time : '')
    if (!m) return null
    const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000
    if (!Number.isFinite(start)) return null
    if (interval === '1d') return [start, start + DAY]
    const monday = start - ((new Date(start * 1000).getUTCDay() + 6) % 7) * DAY
    return [monday, monday + 7 * DAY]
  }
  const width = INTRADAY_SECONDS[interval]
  if (!width) return null
  const t = typeof time === 'number' ? time : typeof time === 'string' && /^\d+$/.test(time) ? Number(time) : NaN
  if (!Number.isFinite(t)) return null
  const start = Math.floor(t / width) * width
  return [start, start + width]
}

/** True when `asOf` (UTC epoch seconds) lies inside the bucket of the bar stamped `time`. */
export function tickInBar(time, interval, asOf) {
  if (typeof asOf !== 'number' || !Number.isFinite(asOf)) return false
  const bucket = barBucket(time, interval)
  return !!bucket && asOf >= bucket[0] && asOf < bucket[1]
}

/**
 * Whether the live price may be merged into the last bar.
 * `interval` is the interval of the bars on screen (null while they load),
 * `lastBarTime` the raw `time` of the last one, `asOf` the tick's time.
 * Tick-bar mode groups N one-minute bars from the start of the data, so its
 * last bar has no fixed time bucket: crypto is never painted there.
 */
export function canPaintLiveTick({ symbol, interval, tickBars, lastBarTime, asOf }) {
  if (!isCryptoSymbol(symbol)) return true
  if (tickBars) return false
  return tickInBar(lastBarTime, interval, asOf)
}

/**
 * Live-built bars (crypto). A response's `liveBars` says how many bars at the
 * END of its `data` were built from the live tick stream instead of read from
 * the stored candles. They are provisional: when the vendor publishes that
 * time, stored candles replace them and fill any hole before them; and the
 * server may drop one (a minute cut by a disconnect, a restart). So the client
 * never treats them as settled:
 *  - an incremental poll asks from the last STORED bar, so the answer replaces
 *    the whole live tail (and brings whatever now fills the hole);
 *  - they are not written to the localStorage cache.
 * Every response without the field (all non-crypto symbols, the synthetic
 * build) counts 0 and behaves exactly as before.
 */
export function liveBarCount(result) {
  const n = result?.liveBars
  const len = Array.isArray(result?.data) ? result.data.length : 0
  return Number.isInteger(n) && n > 0 ? Math.min(n, len) : 0
}

/**
 * Index of the held bar an incremental poll should ask "since": the last bar
 * when none is live, else the last stored bar. -1 when every held bar is live
 * (or there is none): there is nothing settled to splice onto, fetch in full.
 */
export function sinceAnchorIndex(barCount, liveCount) {
  const live = Number.isInteger(liveCount) && liveCount > 0 ? liveCount : 0
  if (!Number.isInteger(barCount) || barCount <= 0) return -1
  return live === 0 ? barCount - 1 : barCount - live - 1
}

/** The bars that may be cached: all of them minus the live tail. */
export function storedBars(bars, liveCount) {
  const live = Number.isInteger(liveCount) && liveCount > 0 ? liveCount : 0
  return live === 0 ? bars : bars.slice(0, Math.max(0, bars.length - live))
}
