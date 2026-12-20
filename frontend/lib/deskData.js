/**
 * Server-side inputs for the IV-wall desk (app/api/desk/route.js and scripts/iv-wall-desk.mjs): Yahoo bars read
 * directly, like functions/ml/iv_wall_paper.py, plus Hyperliquid's NAS100.
 *
 * Not the Spring backend: its NQ=F intraday bars stop at the 15:45 ET bar (checked 2026-12-13 on every session
 * from Nov 30), so its 16:00 RTH closes are wrong and so would be the walls.
 * Node only (no CORS from a browser); real market data, so local or private use only.
 */

import { rthCloses, dailyCloses } from './ivWalls'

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

/** RTH closes of NQ=F (from 1h bars) and daily ^VXN closes: the walls' inputs, which change once a day. */
export async function dailyInputs() {
  const [h, v] = await Promise.all([yahooBars('NQ=F', '3mo', '1h'), yahooBars('^VXN', '3mo', '1d')])
  return { closes: rthCloses(h.time, h.close), vols: dailyCloses(v.time, v.close) }
}

/** Today's NQ=F 1m and 5m bars and NAS100 1m bars: the gap and the session status. Failed parts come back empty. */
export async function liveInputs(nowMs = Date.now()) {
  const [m1, m5, nas] = await Promise.allSettled([
    yahooBars('NQ=F', '1d', '1m'), yahooBars('NQ=F', '5d', '5m'), nas100Bars(nowMs),
  ])
  const empty = { time: [], open: [], high: [], low: [], close: [] }
  return {
    nq1m: m1.status === 'fulfilled' ? toBarList(m1.value) : [],
    bars5: m5.status === 'fulfilled' ? m5.value : empty,
    nas1m: nas.status === 'fulfilled' ? nas.value : [],
    errors: [m1, m5, nas].filter(x => x.status === 'rejected').map(x => x.reason.message),
  }
}
