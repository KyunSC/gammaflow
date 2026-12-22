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
 * Not the Spring backend: its NQ=F intraday bars stop at the 15:45 ET bar (checked 2026-12-13 on every session
 * from Nov 30), so its 16:00 RTH closes are wrong and so would be the walls.
 * Node only (no CORS from a browser); real market data, so local or private use only.
 */

import { rthCloses, dailyCloses, rthLastBarMinutes, rthCloseMinute, IV_WALL_VOL_INDEX } from './ivWalls'
import { targetSession, isTradingDay } from './ivWallDesk'
import { deskContract, chooseFeed, CHART_ROOT } from './deskContract'

// The bar length of the 1h bars the closes come from: a finished session's last RTH bar starts one bar before its
// close (the 15:00 bar on a full day, the 12:00 bar on a half day). Earlier means the feed stopped inside RTH.
const BAR_MINUTES = 60

const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart/'
const HL = 'https://api.hyperliquid.xyz/info'
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function fetchJson(url, init = {}, tries = 3) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { cache: 'no-store', ...init, signal: AbortSignal.timeout(20_000) })
      if (res.ok) return await res.json()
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
  const j = await fetchJson(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } })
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

/** Hyperliquid xyz:XYZ100 1m bars (MFP's NAS100 prices off it) for the last `hours`. */
export async function nas100Bars(nowMs, hours = 6) {
  const rows = await fetchJson(HL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin: 'xyz:XYZ100', interval: '1m', startTime: nowMs - hours * 3600_000, endTime: nowMs } }),
  })
  return rows.map(r => ({ time: Math.floor(r.t / 1000), open: Number(r.o), high: Number(r.h), low: Number(r.l), close: Number(r.c) }))
}

export const toBarList = c => c.time.map((t, i) => ({ time: t, high: c.high[i], low: c.low[i], close: c.close[i] }))

/**
 * RTH closes (from 1h bars) and daily ^VXN closes: the walls' inputs, which change once a day. The closes are the
 * desk contract's for the session to trade at `nowMs` (or NQ=F's, see chooseFeed). Returns { closes, vols, feed }
 * with `feed` = chooseFeed's result without its closes; JSON-serialisable for /api/desk.
 */
export async function dailyInputs(nowMs = Date.now()) {
  const key = targetSession(Math.floor(nowMs / 1000))
  const contract = deskContract(key)
  const [c, n, v] = await Promise.allSettled([
    yahooBars(contract.symbol, '3mo', '1h'), yahooBars('NQ=F', '3mo', '1h'), yahooBars('^VXN', '3mo', '1d'),
  ])
  if (v.status === 'rejected') throw v.reason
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
  return { closes, vols: dailyCloses(v.value.time, v.value.close), feed }
}

/**
 * Inputs for the chart's IV-wall indicator on `symbol` (NQ=F or ES=F; lib/deskContract.js chartSessionInput picks per
 * session): the RTH closes of the contract the desk would use for the session to trade at `nowMs`, the continuous
 * symbol's RTH closes (for sessions of earlier contracts) and daily VXN/VIX closes. A failed bar fetch gives null /
 * [] and a line in `errors`; a failed vol fetch, or both bar fetches failing, throws. JSON-serialisable.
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
  if (v.status === 'rejected') throw v.reason
  const errorOf = (r, sym) => `${sym}: ${r.reason?.message ?? String(r.reason)}`
  const errors = [[c, contract.symbol], [n, symbol]].filter(([r]) => r.status === 'rejected').map(([r, sym]) => errorOf(r, sym))
  if (errors.length === 2) throw new Error(`no ${root} bars from Yahoo: ${errors.join('; ')}`)
  const closesOf = r => (r.status === 'fulfilled' ? rthCloses(r.value.time, r.value.close) : null)
  return {
    key, root, liveSymbol: contract.symbol, micro: contract.micro, since: contract.since,
    contractCloses: closesOf(c), continuousCloses: closesOf(n) ?? [],
    vols: dailyCloses(v.value.time, v.value.close), volSymbol, errors,
  }
}

/**
 * Today's NQ 1m and 5m bars and NAS100 1m bars: the gap and the session status. The NQ bars are `symbol`'s (the
 * daily feed's symbol; default the desk contract of the session to trade), never another symbol's as a fallback.
 * Failed parts come back empty.
 */
export async function liveInputs(nowMs = Date.now(), symbol = null) {
  const sym = symbol ?? deskContract(targetSession(Math.floor(nowMs / 1000))).symbol
  const [m1, m5, nas] = await Promise.allSettled([
    yahooBars(sym, '1d', '1m'), yahooBars(sym, '5d', '5m'), nas100Bars(nowMs),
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
