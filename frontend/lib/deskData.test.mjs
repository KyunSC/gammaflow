import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { dailyInputs, liveInputs } = await jiti.import('./deskData.js')
const { isTradingDay } = await jiti.import('./ivWallDesk.js')
const { etOffsetMinutes } = await jiti.import('./backtest/time.js')

// Invented prices only. Epoch second of ET wall time `hh:mm` on date `key`.
function etTime(key, hh, mm = 0) {
  const [y, m, d] = key.split('-').map(Number)
  const wall = Date.UTC(y, m - 1, d, hh, mm) / 1000
  return wall - etOffsetMinutes(wall + 5 * 3600) * 60
}
const addDays = (key, n) => {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

/** The trading days in the 70 calendar days before `key`, oldest first. */
function days(key) {
  const out = []
  for (let i = 70; i >= 1; i--) if (isTradingDay(addDays(key, -i))) out.push(addDays(key, -i))
  return out
}

/** 1h bars 09:00–15:00 ET on each day, every bar of day i at `base + 10 i`; the last day stops at `lastHour`. */
function hourBars(dayList, base, lastHour = 15) {
  const time = [], close = []
  dayList.forEach((d, i) => {
    const stop = i === dayList.length - 1 ? lastHour : 15
    for (let h = 9; h <= stop; h++) { time.push(etTime(d, h)); close.push(base + 10 * i) }
  })
  return { time, close }
}
const dailyBars = dayList => ({ time: dayList.map(d => etTime(d, 9, 30)), close: dayList.map(() => 20) })

const yahoo = ({ time, close }) => ({ chart: { result: [{ timestamp: time, indicators: { quote: [{ open: close, high: close, low: close, close }] } }] } })

/** Runs `fn` with fetch answering Yahoo symbols from `routes` (404 for the rest) and Hyperliquid with []. The
 *  retry sleeps are cut to 0 ms. Returns { result, calls }. */
async function withStubs(routes, fn) {
  const realFetch = globalThis.fetch
  const realTimeout = globalThis.setTimeout
  const calls = []
  globalThis.fetch = async url => {
    const u = String(url)
    calls.push(u)
    if (u.includes('hyperliquid')) return new Response('[]', { status: 200 })
    const sym = decodeURIComponent(u.split('/chart/')[1].split('?')[0])
    const body = routes[sym]
    return body ? new Response(JSON.stringify(yahoo(body)), { status: 200 }) : new Response('{}', { status: 404 })
  }
  globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, 0, ...a)
  try {
    return { result: await fn(), calls }
  } finally {
    globalThis.fetch = realFetch
    globalThis.setTimeout = realTimeout
  }
}

const OUT_KEY = '2027-01-12'                  // outside roll week: NQH27
const OUT_NOW = etTime(OUT_KEY, 8) * 1000
const IN_KEY = '2027-03-16'                   // roll week: NQM27
const IN_NOW = etTime(IN_KEY, 8) * 1000

test('dailyInputs: the contract\'s own closes', async () => {
  const d = days(OUT_KEY)
  const { result } = await withStubs({
    'NQH27.CME': hourBars(d, 20000), 'NQ=F': hourBars(d, 20000.5), '^VXN': dailyBars(d),
  }, () => dailyInputs(OUT_NOW))
  const { closes, feed } = result
  assert.equal(feed.symbol, 'NQH27.CME')
  assert.equal(feed.source, 'contract')
  assert.equal(feed.skip, null)
  assert.deepEqual(feed.warnings, [])
  assert.equal(closes.length, d.length)
  assert.deepEqual(closes.at(-1), { d: d.at(-1), c: 20000 + 10 * (d.length - 1) })   // not NQ=F's .5
  assert.ok(closes.every(x => x.c % 10 === 0))
})

test('dailyInputs: contract 404 outside roll week falls back to NQ=F with a warning', async () => {
  const d = days(OUT_KEY)
  const { result } = await withStubs({ 'NQ=F': hourBars(d, 20000.5), '^VXN': dailyBars(d) }, () => dailyInputs(OUT_NOW))
  const { closes, feed } = result
  assert.equal(feed.symbol, 'NQ=F')
  assert.equal(feed.source, 'continuous')
  assert.equal(closes.at(-1).c, 20000.5 + 10 * (d.length - 1))
  assert.equal(feed.warnings.length, 1)
  assert.match(feed.warnings[0], /^Using NQ=F: NQH27\.CME gave no usable bars \(query1\.finance\.yahoo\.com answered HTTP 404\)/)
})

test('dailyInputs: contract 404 in roll week is a skip', async () => {
  const d = days(IN_KEY)
  const { result } = await withStubs({ 'NQ=F': hourBars(d, 20000.5), '^VXN': dailyBars(d) }, () => dailyInputs(IN_NOW))
  assert.equal(result.feed.symbol, 'NQM27.CME')
  assert.deepEqual(result.closes, [])
  assert.match(result.feed.skip, /^no usable NQM27\.CME bars from Yahoo .*NQ=F cannot be trusted in roll week$/)
})

test('dailyInputs: a contract series that stops at the 11:00 bar of the prior session is refused', async () => {
  const d = days(IN_KEY)
  const routes = { 'NQM27.CME': hourBars(d, 20000, 11), 'NQ=F': hourBars(d, 20000.5), '^VXN': dailyBars(d) }
  const { result } = await withStubs(routes, () => dailyInputs(IN_NOW))
  assert.equal(result.feed.skip, `no usable NQM27.CME bars from Yahoo (bars stop early on ${d.at(-1)}), and NQ=F cannot be trusted in roll week`)
  // Outside roll week the same stall falls back to NQ=F with a warning.
  const o = days(OUT_KEY)
  const out = await withStubs({ 'NQH27.CME': hourBars(o, 20000, 11), 'NQ=F': hourBars(o, 20000.5), '^VXN': dailyBars(o) }, () => dailyInputs(OUT_NOW))
  assert.equal(out.result.feed.source, 'continuous')
  assert.match(out.result.feed.warnings[0], new RegExp(`\\(bars stop early on ${o.at(-1)}\\)`))
})

test('liveInputs asks only for the given symbol\'s NQ bars', async () => {
  const d = days(OUT_KEY)
  const { result, calls } = await withStubs({ 'NQH27.CME': hourBars(d.slice(-2), 20000) }, () => liveInputs(OUT_NOW, 'NQH27.CME'))
  assert.equal(result.symbol, 'NQH27.CME')
  const yahooCalls = calls.filter(u => u.includes('yahoo'))
  assert.equal(yahooCalls.length, 2)
  assert.ok(yahooCalls.every(u => u.includes('/chart/NQH27.CME?')))
  assert.ok(yahooCalls.some(u => u.includes('interval=1m')) && yahooCalls.some(u => u.includes('interval=5m')))
  assert.ok(result.nq1m.length > 0)
  assert.deepEqual(result.errors, [])
})
