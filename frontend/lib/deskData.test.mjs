import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { dailyInputs, liveInputs, chartInputs, cboeCloses } = await jiti.import('./deskData.js')
const { isTradingDay, deskPlan } = await jiti.import('./ivWallDesk.js')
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

/** Cboe's history file with a row per [date, close]. */
const cboeFile = rows => ['DATE,OPEN,HIGH,LOW,CLOSE', ...rows.map(([d, c]) => {
  const [y, m, day] = d.split('-')
  return `${m}/${day}/${y},1.000000,2.000000,0.500000,${c.toFixed(6)}`
})].join('\r\n') + '\r\n'
/** `bars` with the row of each date in `holes` empty, as Yahoo sends a day it has no value for. */
const withHoles = (bars, holes) => {
  const empty = new Set(holes.map(d => etTime(d, 9, 30)))
  return { time: bars.time, close: bars.close.map((c, i) => (empty.has(bars.time[i]) ? null : c)) }
}
const askedCboe = calls => calls.filter(u => u.includes('cboe.com'))

/** Runs `fn` with fetch answering Yahoo symbols from `routes` (404 for the rest), Hyperliquid with [] and Cboe with
 *  the text in `routes.cboe` (403 without one). The retry sleeps are cut to 0 ms. Returns { result, calls }. */
async function withStubs(routes, fn) {
  const realFetch = globalThis.fetch
  const realTimeout = globalThis.setTimeout
  const calls = []
  globalThis.fetch = async url => {
    const u = String(url)
    calls.push(u)
    if (u.includes('hyperliquid')) return new Response('[]', { status: 200 })
    if (u.includes('cboe.com')) return new Response(routes.cboe ?? 'blocked', { status: routes.cboe ? 200 : 403 })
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
  const { result, calls } = await withStubs({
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
  assert.deepEqual(askedCboe(calls), [])   // Yahoo has every close the walls need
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

// 2026-12-23: Yahoo's VXN row for the prior session was empty all day.
test('dailyInputs: a prior VXN close Yahoo lacks comes from Cboe, and the plan is clean', async () => {
  const d = days(OUT_KEY)
  const prior = d.at(-1)
  const { result, calls } = await withStubs({
    'NQH27.CME': hourBars(d, 20000), 'NQ=F': hourBars(d, 20000), '^VXN': withHoles(dailyBars(d), [prior]),
    cboe: cboeFile([[d.at(-2), 99], [prior, 23.72]]),
  }, () => dailyInputs(OUT_NOW))
  assert.equal(askedCboe(calls).length, 1)
  assert.match(askedCboe(calls)[0], /\/VXN_History\.csv$/)
  assert.deepEqual(result.vols.at(-1), { d: prior, c: 23.72 })
  assert.deepEqual(result.vols.at(-2), { d: d.at(-2), c: 20 })   // Yahoo's own close is not replaced
  assert.equal(result.vols.length, d.length)
  assert.deepEqual(result.feed.warnings, [])
  assert.ok(result.feed.notes.includes(`VXN close for ${prior} is Cboe's (Yahoo has none).`))
  const plan = deskPlan({ key: OUT_KEY, closes: result.closes, vols: result.vols, accounts: [], feed: result.feed })
  assert.equal(plan.walls.volDate, plan.walls.pcDate)
  assert.equal(plan.walls.vol, 23.72)
  assert.deepEqual(plan.warnings, [])
})

test('dailyInputs: without a usable Cboe answer the plan keeps its warnings, so nothing is traded', async () => {
  const d = days(OUT_KEY)
  const prior = d.at(-1)
  const yahooRoutes = { 'NQH27.CME': hourBars(d, 20000), 'NQ=F': hourBars(d, 20000), '^VXN': withHoles(dailyBars(d), [prior]) }
  const cases = [
    [undefined, /\(cdn\.cboe\.com answered HTTP 403\)\.$/],
    ['<html>Attention Required!</html>', /\(cdn\.cboe\.com did not answer with its daily price file\)\.$/],
    [cboeFile([[d.at(-2), 21]]), /from Yahoo or Cboe\.$/],                      // not posted yet
    [cboeFile([[d.at(-2), 21], [prior, 0]]), /from Yahoo or Cboe\.$/],           // no real value
  ]
  for (const [cboe, why] of cases) {
    const { result } = await withStubs({ ...yahooRoutes, cboe }, () => dailyInputs(OUT_NOW))
    assert.equal(result.vols.at(-1).d, d.at(-2))
    assert.equal(result.feed.warnings.length, 1)
    assert.ok(result.feed.warnings[0].startsWith(`No VXN close for ${prior} from Yahoo or Cboe`))
    assert.match(result.feed.warnings[0], why)
    const plan = deskPlan({ key: OUT_KEY, closes: result.closes, vols: result.vols, accounts: [], feed: result.feed })
    assert.equal(plan.warnings.length, 2)   // this one and deskPlan's own date check
  }
})

test('dailyInputs: an older hole does not call Cboe; a failed Yahoo VXN call does', async () => {
  const d = days(OUT_KEY)
  const prior = d.at(-1)
  const nq = { 'NQH27.CME': hourBars(d, 20000), 'NQ=F': hourBars(d, 20000) }
  const older = await withStubs({ ...nq, '^VXN': withHoles(dailyBars(d), [d.at(-2)]) }, () => dailyInputs(OUT_NOW))
  assert.deepEqual(askedCboe(older.calls), [])
  assert.deepEqual(older.result.feed.warnings, [])
  const down = await withStubs({ ...nq, cboe: cboeFile([[prior, 23.72]]) }, () => dailyInputs(OUT_NOW))
  assert.deepEqual(down.result.vols, [{ d: prior, c: 23.72 }])
  assert.deepEqual(down.result.feed.warnings, [])
  await assert.rejects(withStubs(nq, () => dailyInputs(OUT_NOW)), /^Error: no \^VXN closes: query1.*HTTP 404; Cboe: cdn\.cboe\.com answered HTTP 403$/)
})

test('chartInputs: every session Yahoo\'s range lacks is filled from Cboe, for VIX too', async () => {
  const d = days(OUT_KEY)
  const holes = [d[1], d.at(-1)]
  const routes = { 'ESH27.CME': hourBars(d, 6000), 'ES=F': hourBars(d, 6000), '^VIX': withHoles(dailyBars(d), holes) }
  const file = cboeFile([[addDays(d[0], -30), 50], ...d.map((x, i) => [x, 30 + i])])
  const { result, calls } = await withStubs({ ...routes, cboe: file }, () => chartInputs('ES=F', OUT_NOW))
  assert.match(askedCboe(calls)[0], /\/VIX_History\.csv$/)
  assert.deepEqual(result.vols.map(x => x.d), d)   // in order, nothing from before Yahoo's range
  assert.deepEqual(result.vols.filter(x => x.c !== 20), holes.map(h => ({ d: h, c: 30 + d.indexOf(h) })))
  assert.deepEqual(result.errors, [])
  const blocked = await withStubs(routes, () => chartInputs('ES=F', OUT_NOW))
  assert.equal(blocked.result.vols.length, d.length - 2)
  assert.deepEqual(blocked.result.errors, [`no ^VIX close for ${holes.join(', ')} from Yahoo or Cboe (cdn.cboe.com answered HTTP 403)`])
  const notPosted = await withStubs({ ...routes, cboe: cboeFile([[d[1], 31]]) }, () => chartInputs('ES=F', OUT_NOW))
  assert.deepEqual(notPosted.result.errors, [`no ^VIX close for ${d.at(-1)} from Yahoo or Cboe`])
  // Yahoo's vol call down: Cboe alone, for as many sessions as Yahoo's 3 months.
  const long = [...days(d[0]), ...d]
  const down = await withStubs({ ...routes, '^VIX': null, cboe: cboeFile(long.map((x, i) => [x, 30 + i])) }, () => chartInputs('ES=F', OUT_NOW))
  assert.deepEqual(down.result.vols, long.map((x, i) => ({ d: x, c: 30 + i })).slice(-66))
  assert.deepEqual(down.result.errors, [])
})

test('cboeCloses reads by column name and drops rows without a value or that repeat the day before', async () => {
  const read = async rows => [...(await withStubs({ cboe: ['DATE,CLOSE,OPEN,HIGH,LOW', ...rows].join('\n') }, () => cboeCloses('^VXN'))).result]
  assert.deepEqual(await read(['12/21/2026,22.7,23,24,22', '12/22/2026,,1,1,1', '12/23/2026,n/a,1,1,1', 'not a date,5,1,1,1']), [['2026-12-21', 22.7]])
  assert.deepEqual(await read(['04/26/2010,17.81,16.59,18.07,16.59', '04/27/2010,17.81,17.81,17.81,17.81', '04/28/2010,20.51,21.27,22.12,20.45']),
    [['2010-04-26', 17.81], ['2010-04-28', 20.51]])
  // Flat at a new price, or an equal close after a day that moved, is a real close.
  assert.deepEqual(await read(['12/21/2026,22,22,22,22', '12/22/2026,23,23,23,23', '12/23/2026,23,22,24,21']),
    [['2026-12-21', 22], ['2026-12-22', 23], ['2026-12-23', 23]])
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

test('liveInputs: the long ranges first, cut to the last day, and the short one as the spare', async () => {
  const bars = { time: [], close: [] }
  for (let t = OUT_NOW / 1000 - 3 * 86400; t < OUT_NOW / 1000; t += 60) { bars.time.push(t); bars.close.push(20000) }
  const rangeOf = u => new URL(u).searchParams.get('range')
  // Yahoo since 2026-12-30: a futures request under a week is a 200 without rows. `has` says which ranges have bars.
  const ask = async has => {
    const real = globalThis.fetch, calls = []
    globalThis.fetch = async url => {
      const u = String(url)
      if (u.includes('hyperliquid')) return new Response('[]', { status: 200 })
      calls.push(`${new URL(u).searchParams.get('interval')} ${rangeOf(u)}`)
      return new Response(JSON.stringify(has(rangeOf(u)) ? yahoo(bars) : { chart: { result: [{ meta: {}, indicators: { quote: [{}] } }], error: null } }), { status: 200 })
    }
    try { return { live: await liveInputs(OUT_NOW, 'NQH27.CME'), calls } } finally { globalThis.fetch = real }
  }
  const now = await ask(r => ['7d', '1mo'].includes(r))
  assert.deepEqual(now.calls.sort(), ['1m 7d', '5m 1mo'])
  assert.equal(now.live.nq1m.length, 1440)                       // the last 24 hours of three days
  assert.equal(now.live.nq1m.at(-1).time, OUT_NOW / 1000 - 60)
  assert.equal(now.live.bars5.time.length, bars.time.length)
  assert.deepEqual(now.live.errors, [])
  const spare = await ask(r => ['1d', '5d'].includes(r))
  assert.equal(spare.live.nq1m.length, 1440)
  const none = await ask(() => false)
  assert.deepEqual([none.live.nq1m, none.live.bars5.time], [[], []])
  assert.deepEqual(none.live.errors, ['Yahoo returned no NQH27.CME 1m bars', 'Yahoo returned no NQH27.CME 5m bars'])
})

test('chartInputs: the contract\'s closes and the continuous symbol\'s, side by side', async () => {
  const d = days(OUT_KEY)
  const { result } = await withStubs({
    'NQH27.CME': hourBars(d, 20000), 'NQ=F': hourBars(d, 20000.5), '^VXN': dailyBars(d),
  }, () => chartInputs('NQ=F', OUT_NOW))
  assert.equal(result.key, OUT_KEY)
  assert.equal(result.root, 'NQ')
  assert.equal(result.liveSymbol, 'NQH27.CME')
  assert.equal(result.micro, 'MNQH27')
  assert.equal(result.since, '2026-12-14')
  assert.equal(result.volSymbol, '^VXN')
  assert.equal(result.contractCloses.length, d.length)
  assert.ok(result.contractCloses.every(x => x.c % 10 === 0))
  assert.equal(result.continuousCloses.length, d.length)
  assert.ok(result.continuousCloses.every(x => x.c % 10 === 0.5))
  assert.equal(result.vols.length, d.length)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test('chartInputs: a contract 404 gives null closes and an error line', async () => {
  const d = days(OUT_KEY)
  const { result } = await withStubs({ 'NQ=F': hourBars(d, 20000.5), '^VXN': dailyBars(d) }, () => chartInputs('NQ=F', OUT_NOW))
  assert.equal(result.contractCloses, null)
  assert.equal(result.continuousCloses.length, d.length)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /^NQH27\.CME: .*HTTP 404/)
  // Both bar fetches failing, or the vol index, throws.
  await assert.rejects(withStubs({ '^VXN': dailyBars(d) }, () => chartInputs('NQ=F', OUT_NOW)), /^Error: no NQ bars from Yahoo/)
  await assert.rejects(withStubs({ 'NQ=F': hourBars(d, 20000.5) }, () => chartInputs('NQ=F', OUT_NOW)), /HTTP 404/)
})

test('chartInputs: ES=F reads an ES contract and ^VIX; other symbols throw', async () => {
  const d = days(OUT_KEY)
  const { result, calls } = await withStubs({
    'ESH27.CME': hourBars(d, 6000), 'ES=F': hourBars(d, 6000.5), '^VIX': dailyBars(d),
  }, () => chartInputs('ES=F', OUT_NOW))
  const syms = calls.map(u => decodeURIComponent(u.split('/chart/')[1].split('?')[0])).sort()
  assert.deepEqual(syms, ['ES=F', 'ESH27.CME', '^VIX'])
  assert.equal(result.liveSymbol, 'ESH27.CME')
  assert.equal(result.micro, 'MESH27')
  assert.equal(result.volSymbol, '^VIX')
  assert.equal(result.contractCloses.at(-1).c, 6000 + 10 * (d.length - 1))
  await assert.rejects(chartInputs('AAPL', OUT_NOW), { message: 'no IV walls for AAPL' })
  await assert.rejects(chartInputs('toString', OUT_NOW), { message: 'no IV walls for toString' })
})
