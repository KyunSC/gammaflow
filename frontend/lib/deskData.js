/**
 * Server-side inputs for the IV-wall desk (app/api/desk/route.js, scripts/iv-wall-desk.mjs, scripts/mfp-iv-wall.mjs):
 * Yahoo bars read directly, like functions/ml/iv_wall_paper.py, plus Hyperliquid's NAS100. The chart's IV-wall
 * indicator reads through here too (chartInputs, via /api/desk?part=chart), so it uses the desk's contract.
 *
 * NQ comes from one quarterly contract's own bars (lib/deskContract.js: NQH27.CME etc.), not the continuous NQ=F,
 * whose intraday bars switch contract at an unpredictable time in expiry week. NQ=F is still fetched, to cross-check
 * the contract and to stand in for it outside roll week. The live minute bars use the same symbol as the closes
 * (the caller passes it), so the NQ − NAS100 gap is measured on the contract the walls come from.
 *
 * VXN/VIX closes are Yahoo's, with Cboe's own daily file as the backup for a session Yahoo lacks (volCloses).
 *
 * Not the Spring backend: its NQ=F intraday bars stop at the 15:45 ET bar (checked 2026-12-13 on every session
 * from Nov 30), so its 16:00 RTH closes are wrong and so would be the walls.
 * Node only (no CORS from a browser); real market data, so local or private use only.
 */

import { rthCloses, dailyCloses, rthLastBarMinutes, rthCloseMinute, etDateKey, IV_WALL_VOL_INDEX } from './ivWalls'
import { targetSession, isTradingDay } from './ivWallDesk'
import { deskContract, chooseFeed, expectedSessions, CHART_ROOT } from './deskContract'

// The bar length of the 1h bars the closes come from: a finished session's last RTH bar starts one bar before its
// close (the 15:00 bar on a full day, the 12:00 bar on a half day). Earlier means the feed stopped inside RTH.
const BAR_MINUTES = 60

const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart/'
const HL = 'https://api.hyperliquid.xyz/info'
const CBOE = 'https://cdn.cboe.com/api/global/us_indices/daily_prices/'
// Yahoo's 3mo of daily bars is at most this many sessions.
const CHART_SESSIONS = 66
const DAY_SECONDS = 86_400
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function fetchBody(url, init = {}, tries = 3, read = res => res.json()) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { cache: 'no-store', ...init, signal: AbortSignal.timeout(20_000) })
      if (res.ok) return await read(res)
      last = new Error(`${new URL(url).hostname} answered HTTP ${res.status}`)
    } catch (e) {
      last = new Error(`${new URL(url).hostname}: ${e.name}`)
    }
    if (i + 1 < tries) await sleep(3000 * (i + 1))
  }
  throw last
}

/** Yahoo chart bars as columns { time: epoch s bar start, open, high, low, close }, rows with a null dropped. */
export async function yahooBars(symbol, range, interval) {
  const url = `${YAHOO}${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`
  const j = await fetchBody(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } })
  const r = j?.chart?.result?.[0]
  if (!r?.timestamp) throw new Error(`Yahoo returned no ${symbol} ${interval} bars`)
  const q = r.indicators.quote[0]
  const out = { time: [], open: [], high: [], low: [], close: [] }
  r.timestamp.forEach((t, i) => {
    if ([q.open[i], q.high[i], q.low[i], q.close[i]].some(x => x == null)) return
    out.time.push(t); out.open.push(q.open[i]); out.high.push(q.high[i]); out.low.push(q.low[i]); out.close.push(q.close[i])
  })
  return out
}

/**
 * The first of `ranges` for which Yahoo has bars, cut to those since `sinceSec`. Since 2026-12-30 (between 09:40 and
 * 12:50 ET) Yahoo answers intraday futures requests of under about a week (1d, 2d, 5d) with HTTP 200 and no rows at
 * all, while 7d and longer still work and are as fresh. So the long range is asked first; a short one is the spare.
 */
async function recentBars(symbol, ranges, interval, sinceSec) {
  let last
  for (const range of ranges) {
    try {
      const b = await yahooBars(symbol, range, interval)
      const from = b.time.findIndex(t => t >= sinceSec)
      if (from < 0) throw new Error(`Yahoo's newest ${symbol} ${interval} bar is too old`)
      return Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.slice(from)]))
    } catch (e) { last = e }
  }
  throw last
}

/** Hyperliquid xyz:XYZ100 1m bars (MFP's NAS100 prices off it) for the last `hours`. */
export async function nas100Bars(nowMs, hours = 6) {
  const rows = await fetchBody(HL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin: 'xyz:XYZ100', interval: '1m', startTime: nowMs - hours * 3600_000, endTime: nowMs } }),
  })
  return rows.map(r => ({ time: Math.floor(r.t / 1000), open: Number(r.o), high: Number(r.h), low: Number(r.l), close: Number(r.c) }))
}

/**
 * Cboe's own daily closes of a vol index ('^VXN' or '^VIX') as a Map of ET date → close, from its free history file.
 * The day's close is added after the session (2026-12-22's at 17:31 ET). A row that only repeats the day before in
 * every price (2010-04-27) is not that day's close and is left out. Throws when the answer is not that file.
 */
export async function cboeCloses(symbol) {
  const text = await fetchBody(`${CBOE}${symbol.replace('^', '')}_History.csv`, {}, 2, res => res.text())
  const [head, ...rows] = text.trim().split(/\r?\n/).map(line => line.split(',').map(x => x.trim()))
  const [iDate, iClose, ...iRest] = ['DATE', 'CLOSE', 'OPEN', 'HIGH', 'LOW'].map(name => head.indexOf(name))
  if ([iDate, iClose, ...iRest].some(i => i < 0)) throw new Error('cdn.cboe.com did not answer with its daily price file')
  const out = new Map()
  let prev = null
  for (const row of rows) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(row[iDate] ?? '')
    const c = Number(row[iClose])
    if (!m || !(c > 0) || !Number.isFinite(c)) continue
    const repeated = c === prev && iRest.every(i => Number(row[i]) === c)
    prev = c
    if (!repeated) out.set(`${m[3]}-${m[1]}-${m[2]}`, c)
  }
  return out
}

/**
 * Daily closes of vol index `symbol` from `yahoo` (the settled fetch of its 1d bars), with the `sessions` (ET dates)
 * Yahoo lacks taken from Cboe: Yahoo's VXN row for 2026-12-22 stayed empty through the next session, which left the
 * walls on a day-old VXN. Cboe is asked only when a session is missing, and never replaces a close Yahoo has.
 * Returns { vols, filled, missing, error }: the dates Cboe gave, those neither has, and why Cboe failed (or null).
 * Throws when Yahoo failed and Cboe filled nothing.
 */
async function volCloses(symbol, yahoo, sessions) {
  const vols = yahoo.status === 'fulfilled' ? dailyCloses(yahoo.value.time, yahoo.value.close) : []
  const have = new Set(vols.map(x => x.d))
  const lacking = sessions.filter(d => !have.has(d))
  if (!lacking.length) return { vols, filled: [], missing: [], error: null }
  let cboe = new Map(), error = null
  try { cboe = await cboeCloses(symbol) } catch (e) { error = e.message }
  const filled = lacking.filter(d => cboe.has(d))
  const missing = lacking.filter(d => !cboe.has(d))
  if (yahoo.status === 'rejected' && !filled.length) {
    throw new Error(`no ${symbol} closes: ${yahoo.reason?.message ?? yahoo.reason}; Cboe: ${error ?? `none for ${missing.at(-1)}`}`)
  }
  const all = [...vols, ...filled.map(d => ({ d, c: cboe.get(d) }))].sort((a, b) => (a.d < b.d ? -1 : 1))
  return { vols: all, filled, missing, error }
}

export const toBarList = c => c.time.map((t, i) => ({ time: t, high: c.high[i], low: c.low[i], close: c.close[i] }))

/**
 * RTH closes (from 1h bars) and daily ^VXN closes: the walls' inputs, which change once a day. The closes are the
 * desk contract's for the session to trade at `nowMs` (or NQ=F's, see chooseFeed). Returns { closes, vols, feed }
 * with `feed` = chooseFeed's result without its closes; JSON-serialisable for /api/desk. A prior-session VXN close
 * taken from Cboe is a note in `feed`; one that neither source has is a warning, so the bot places nothing.
 */
export async function dailyInputs(nowMs = Date.now()) {
  const key = targetSession(Math.floor(nowMs / 1000))
  const contract = deskContract(key)
  const [c, n, v] = await Promise.allSettled([
    yahooBars(contract.symbol, '3mo', '1h'), yahooBars('NQ=F', '3mo', '1h'), yahooBars('^VXN', '3mo', '1d'),
  ])
  const vol = await volCloses('^VXN', v, expectedSessions(key, 1, isTradingDay))
  const closesOf = r => (r.status === 'fulfilled' ? rthCloses(r.value.time, r.value.close) : null)
  const errorOf = r => (r.status === 'rejected' ? r.reason?.message ?? String(r.reason) : undefined)
  const incompleteOf = r => (r.status !== 'fulfilled' ? [] : [...rthLastBarMinutes(r.value.time)]
    .filter(([d, m]) => d < key && m < rthCloseMinute(d) - BAR_MINUTES).map(([d]) => d))
  const { closes, ...feed } = chooseFeed({
    key, contract,
    contractCloses: closesOf(c), contractError: errorOf(c), contractIncomplete: incompleteOf(c),
    nqfCloses: closesOf(n), nqfError: errorOf(n), nqfIncomplete: incompleteOf(n),
    // NYSE_CLOSED (lib/ivWallDesk.js) starts at 2026-11-26, which covers the 21-session lookback from 2026-12-21 on.
    isTradingDay,
  })
  for (const d of vol.filled) feed.notes.push(`VXN close for ${d} is Cboe's (Yahoo has none).`)
  for (const d of vol.missing) feed.warnings.push(`No VXN close for ${d} from Yahoo or Cboe${vol.error ? ` (${vol.error})` : ''}.`)
  return { closes, vols: vol.vols, feed }
}

/**
 * Inputs for the chart's IV-wall indicator on `symbol` (NQ=F or ES=F; lib/deskContract.js chartSessionInput picks per
 * session): the RTH closes of the contract the desk would use for the session to trade at `nowMs`, the continuous
 * symbol's RTH closes (for sessions of earlier contracts) and daily VXN/VIX closes. A failed bar fetch gives null /
 * [] and a line in `errors`, and so do vol closes that neither Yahoo nor Cboe has; no vol closes at all, or both
 * bar fetches failing, throws. JSON-serialisable.
 */
export async function chartInputs(symbol, nowMs = Date.now()) {
  if (!Object.hasOwn(CHART_ROOT, symbol)) throw new Error(`no IV walls for ${symbol}`)
  const root = CHART_ROOT[symbol]
  const volSymbol = IV_WALL_VOL_INDEX[symbol]
  const key = targetSession(Math.floor(nowMs / 1000))
  const contract = deskContract(key, root)
  const [c, n, v] = await Promise.allSettled([
    yahooBars(contract.symbol, '3mo', '1h'), yahooBars(symbol, '3mo', '1h'), yahooBars(volSymbol, '3mo', '1d'),
  ])
  const first = v.status === 'fulfilled' ? etDateKey(v.value.time.find(Number.isFinite) ?? 0) : ''
  const vol = await volCloses(volSymbol, v, expectedSessions(key, CHART_SESSIONS, isTradingDay).filter(d => d >= first))
  const errorOf = (r, sym) => `${sym}: ${r.reason?.message ?? String(r.reason)}`
  const errors = [[c, contract.symbol], [n, symbol]].filter(([r]) => r.status === 'rejected').map(([r, sym]) => errorOf(r, sym))
  if (errors.length === 2) throw new Error(`no ${root} bars from Yahoo: ${errors.join('; ')}`)
  if (vol.missing.length) errors.push(`no ${volSymbol} close for ${vol.missing.join(', ')} from Yahoo or Cboe${vol.error ? ` (${vol.error})` : ''}`)
  const closesOf = r => (r.status === 'fulfilled' ? rthCloses(r.value.time, r.value.close) : null)
  return {
    key, root, liveSymbol: contract.symbol, micro: contract.micro, since: contract.since,
    contractCloses: closesOf(c), continuousCloses: closesOf(n) ?? [],
    vols: vol.vols, volSymbol, errors,
  }
}

/**
 * Today's NQ 1m and 5m bars and NAS100 1m bars: the gap and the session status. The NQ bars are `symbol`'s (the
 * daily feed's symbol; default the desk contract of the session to trade), never another symbol's as a fallback.
 * 1m bars of the last day, 5m bars of the last week. Failed parts come back empty, with the reason in `errors`.
 */
export async function liveInputs(nowMs = Date.now(), symbol = null) {
  const sym = symbol ?? deskContract(targetSession(Math.floor(nowMs / 1000))).symbol
  const [m1, m5, nas] = await Promise.allSettled([
    recentBars(sym, ['7d', '1d'], '1m', nowMs / 1000 - DAY_SECONDS),
    recentBars(sym, ['1mo', '5d'], '5m', nowMs / 1000 - 7 * DAY_SECONDS), nas100Bars(nowMs),
  ])
  const empty = { time: [], open: [], high: [], low: [], close: [] }
  return {
    symbol: sym,
    nq1m: m1.status === 'fulfilled' ? toBarList(m1.value) : [],
    bars5: m5.status === 'fulfilled' ? m5.value : empty,
    nas1m: nas.status === 'fulfilled' ? nas.value : [],
    errors: [m1, m5, nas].filter(x => x.status === 'rejected').map(x => x.reason.message),
  }
}
