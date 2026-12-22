import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { thirdFriday, deskContract, inRollWindow, isDeskSymbol, NO_ROLLS, chooseFeed, chartSessionInput, CHART_ROOT } = await jiti.import('./deskContract.js')
const { isTradingDay } = await jiti.import('./ivWallDesk.js')

test('thirdFriday', () => {
  assert.equal(thirdFriday(2026, 12), '2026-12-18')
  assert.equal(thirdFriday(2026, 6), '2026-06-19')
  assert.equal(thirdFriday(2027, 3), '2027-03-19')
  assert.equal(thirdFriday(2026, 5), '2026-05-15')    // the 1st is a Friday
})

test('deskContract moves to the next quarter on the Monday of expiry week', () => {
  const z26 = deskContract('2026-12-11')
  assert.deepEqual(z26, {
    root: 'NQ', code: 'Z26', symbol: 'NQZ26.CME', micro: 'MNQZ26', expiry: '2026-12-18', switchDate: '2026-12-14', since: '2026-09-14',
  })
  assert.deepEqual(deskContract('2026-12-14'), {
    root: 'NQ', code: 'H27', symbol: 'NQH27.CME', micro: 'MNQH27', expiry: '2027-03-19', switchDate: '2027-03-15', since: '2026-12-14',
  })
  assert.equal(deskContract('2026-12-21').code, 'H27')
  assert.equal(deskContract('2027-03-12').code, 'H27')
  assert.equal(deskContract('2027-03-15').code, 'M27')
  assert.equal(deskContract('2026-06-12').code, 'M26')
  assert.equal(deskContract('2026-06-15').code, 'U26')   // the third Friday (Jun 19) is a holiday: no matter
  assert.equal(deskContract('2026-01-05').code, 'H26')
  assert.equal(deskContract('2026-12-21', 'ES').symbol, 'ESH27.CME')
})

test('deskContract over a full year of switch Mondays', () => {
  const switches = [['2027-03-15', 'H27', 'M27'], ['2027-06-14', 'M27', 'U27'], ['2027-09-13', 'U27', 'Z27'], ['2027-12-13', 'Z27', 'H28']]
  for (const [monday, before, after] of switches) {
    const [y, m, d] = monday.split('-').map(Number)
    assert.equal(new Date(Date.UTC(y, m - 1, d)).getUTCDay(), 1, monday)
    const friday = new Date(Date.UTC(y, m - 1, d - 3)).toISOString().slice(0, 10)
    const sunday = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10)
    assert.equal(deskContract(friday).code, before, friday)
    assert.equal(deskContract(sunday).code, before, sunday)
    assert.equal(deskContract(monday).code, after, monday)
    assert.equal(deskContract(friday).switchDate, monday)
    assert.equal(deskContract(monday).since, monday)
  }
})

test('inRollWindow runs from the Friday before expiry week to the Tuesday after', () => {
  assert.equal(inRollWindow('2026-12-10'), false)
  assert.equal(inRollWindow('2026-12-11'), true)
  assert.equal(inRollWindow('2026-12-18'), true)
  assert.equal(inRollWindow('2026-12-22'), true)
  assert.equal(inRollWindow('2026-12-23'), false)
  assert.equal(inRollWindow('2027-01-04'), false)
  assert.equal(inRollWindow('2026-06-12'), true)
  assert.equal(inRollWindow('2026-11-13'), false)       // not a quarterly month
})

test('isDeskSymbol and NO_ROLLS', () => {
  assert.equal(isDeskSymbol('NQ=F'), true)
  assert.equal(isDeskSymbol('NQH27.CME'), true)
  assert.equal(isDeskSymbol('NQA27.CME'), false)
  assert.equal(isDeskSymbol('ES=F'), false)
  assert.equal(isDeskSymbol('NQH27.CME&x=1'), false)
  assert.equal(isDeskSymbol(null), false)
  assert.equal(NO_ROLLS.has('2026-12-21'), false)
  assert.ok(NO_ROLLS)                                   // truthy: wallsFor then never uses the calendar rule
  assert.ok(Object.isFrozen(NO_ROLLS))
  assert.equal(NO_ROLLS.add, undefined)                 // nothing to add to
  assert.throws(() => { NO_ROLLS.has = () => true }, TypeError)
  assert.equal(NO_ROLLS.has('2026-12-21'), false)
})

// Invented closes on weekdays before `key`, `n` of them, starting at `start`, each step `step` pts.
function series(endBefore, n, start, step = 10) {
  const out = []
  let [y, m, d] = endBefore.split('-').map(Number)
  while (out.length < n) {
    d -= 1
    const t = new Date(Date.UTC(y, m - 1, d))
    const dow = t.getUTCDay()
    if (dow !== 0 && dow !== 6) out.push(t.toISOString().slice(0, 10))
  }
  return out.reverse().map((dd, i) => ({ d: dd, c: start + i * step }))
}
const shift = (s, pts) => s.map(x => ({ ...x, c: x.c + pts }))

test('chooseFeed (a, b): the contract series is used, NQ=F on the same contract', () => {
  const key = '2027-01-11'
  const contract = deskContract(key)
  const c = series(key, 40, 20000)
  const feed = chooseFeed({ key, contract, contractCloses: c, nqfCloses: shift(c, 0.5) })
  assert.equal(feed.source, 'contract')
  assert.equal(feed.symbol, 'NQH27.CME')
  assert.equal(feed.micro, 'MNQH27')
  assert.equal(feed.closes, c)
  assert.equal(feed.skip, null)
  assert.deepEqual(feed.warnings, [])
  assert.deepEqual(feed.notes, ['Bars: NQH27.CME, one contract (no roll skip).', `NQ=F is on the same contract (${c.at(-1).d} close).`])
  // NQ=F down: no cross-check, still the contract.
  const alone = chooseFeed({ key, contract, contractCloses: c, nqfCloses: null, nqfError: 'HTTP 500' })
  assert.equal(alone.source, 'contract')
  assert.equal(alone.notes[1], 'NQ=F not available for the cross-check.')
})

test('chooseFeed (b): NQ=F on another contract, a warning only outside roll week', () => {
  const inWeek = '2026-12-15'
  const c = series(inWeek, 30, 20000)
  const feed = chooseFeed({ key: inWeek, contract: deskContract(inWeek), contractCloses: c, nqfCloses: shift(c, -250) })
  assert.equal(feed.notes[1], `NQ=F is on another contract: -250.00 pts against H27 at the ${c.at(-1).d} close.`)
  assert.deepEqual(feed.warnings, [])

  const out = '2027-01-11'
  const c2 = series(out, 30, 20000)
  const odd = chooseFeed({ key: out, contract: deskContract(out), contractCloses: c2, nqfCloses: shift(c2, 12.5) })
  assert.equal(odd.source, 'contract')
  assert.equal(odd.notes[1], `NQ=F is on another contract: +12.50 pts against H27 at the ${c2.at(-1).d} close.`)
  assert.deepEqual(odd.warnings, ['NQH27.CME and NQ=F disagree by 12.50 pts outside roll week: check which contract month you trade before using these levels.'])
})

test('chooseFeed (c): no usable contract bars in roll week is a skip, never NQ=F', () => {
  const key = '2026-12-14'
  const contract = deskContract(key)
  const nqf = series(key, 40, 20000)
  const failed = chooseFeed({ key, contract, contractCloses: null, contractError: 'query1.finance.yahoo.com answered HTTP 404', nqfCloses: nqf })
  assert.equal(failed.source, 'contract')
  assert.equal(failed.symbol, 'NQH27.CME')
  assert.equal(failed.micro, 'MNQH27')
  assert.deepEqual(failed.closes, [])
  assert.equal(failed.skip, 'no usable NQH27.CME bars from Yahoo (query1.finance.yahoo.com answered HTTP 404), and NQ=F cannot be trusted in roll week')
  // A session missing from the back month.
  const holey = nqf.filter((_, i) => i !== 35)
  const missing = chooseFeed({ key, contract, contractCloses: holey, nqfCloses: nqf })
  assert.match(missing.skip, new RegExp(`\\(missing sessions ${nqf[35].d}\\)`))
  const short = chooseFeed({ key, contract, contractCloses: nqf.slice(-10), nqfCloses: nqf })
  assert.match(short.skip, /\(only 10 sessions\)/)
  for (const f of [failed, missing, short]) assert.notEqual(f.closes, nqf)
})

test('chooseFeed: a missing session older than the last 21 does not matter', () => {
  const key = '2027-01-11'
  const nqf = series(key, 40, 20000)
  const feed = chooseFeed({ key, contract: deskContract(key), contractCloses: nqf.filter((_, i) => i !== 5), nqfCloses: nqf })
  assert.equal(feed.source, 'contract')
  assert.equal(feed.skip, null)
})

test('chooseFeed (d): outside roll week NQ=F stands in with a warning', () => {
  const key = '2027-01-11'
  const contract = deskContract(key)
  const nqf = series(key, 40, 20000)
  const feed = chooseFeed({ key, contract, contractCloses: null, contractError: 'Yahoo returned no NQH27.CME 1h bars', nqfCloses: nqf })
  assert.equal(feed.source, 'continuous')
  assert.equal(feed.symbol, 'NQ=F')
  assert.equal(feed.micro, 'MNQ')
  assert.equal(feed.closes, nqf)
  assert.equal(feed.skip, null)
  assert.deepEqual(feed.notes, ['Bars: NQ=F (continuous).'])
  assert.deepEqual(feed.warnings, ['Using NQ=F: NQH27.CME gave no usable bars (Yahoo returned no NQH27.CME 1h bars). For 20 sessions after a roll its 20-day volatility holds one cross-contract return, so the walls can be a few points off.'])
  const holey = chooseFeed({ key, contract, contractCloses: nqf.filter((_, i) => i !== 39), nqfCloses: nqf })
  assert.equal(holey.source, 'continuous')
  assert.match(holey.warnings[0], new RegExp(`missing sessions ${nqf[39].d}`))
})

// Invented closes on the trading days (isTradingDay: weekdays, NYSE holidays out) before `key`.
function tradingSeries(endBefore, n, start, step = 10) {
  const out = []
  let d = endBefore
  while (out.length < n) {
    const [y, m, dd] = d.split('-').map(Number)
    d = new Date(Date.UTC(y, m - 1, dd - 1)).toISOString().slice(0, 10)
    if (isTradingDay(d)) out.push(d)
  }
  return out.reverse().map((x, i) => ({ d: x, c: start + i * step }))
}

test('chooseFeed: with isTradingDay a hole is caught even when NQ=F is down', () => {
  const key = '2027-01-11'
  const contract = deskContract(key)
  const c = tradingSeries(key, 40, 20000)
  const holey = c.filter((_, i) => i !== 37)
  const without = chooseFeed({ key, contract, contractCloses: holey, nqfCloses: null, nqfError: 'HTTP 500' })
  assert.equal(without.source, 'contract')              // the old blind spot, kept when isTradingDay is not given
  assert.throws(
    () => chooseFeed({ key, contract, contractCloses: holey, nqfCloses: null, nqfError: 'HTTP 500', isTradingDay }),
    { message: `no NQ bars from Yahoo: missing sessions ${c[37].d}; NQ=F HTTP 500` },
  )
  // Both checks together: each date once, sorted.
  const two = c.filter((_, i) => i !== 37 && i !== 30)
  const nqf = c.filter((_, i) => i !== 37)
  assert.throws(
    () => chooseFeed({ key, contract, contractCloses: two, nqfCloses: nqf, isTradingDay }),
    { message: `no NQ bars from Yahoo: missing sessions ${c[30].d}, ${c[37].d}; NQ=F missing sessions ${c[37].d}` },
  )
  // In roll week the same hole is a skip.
  const wk = '2027-03-16'
  const cw = tradingSeries(wk, 40, 20000).filter((_, i) => i !== 39)
  const skip = chooseFeed({ key: wk, contract: deskContract(wk), contractCloses: cw, nqfCloses: null, isTradingDay })
  assert.match(skip.skip, /\(missing sessions 2027-03-15\)/)
})

test('chooseFeed: a NYSE holiday inside the lookback is not a missing session', () => {
  const key = '2027-01-25'                              // the lookback holds 2027-01-18 (MLK) and 2027-01-01
  const c = tradingSeries(key, 40, 20000)
  assert.ok(!c.some(x => x.d === '2027-01-18' || x.d === '2027-01-01'))
  const feed = chooseFeed({ key, contract: deskContract(key), contractCloses: c, nqfCloses: null, isTradingDay })
  assert.equal(feed.source, 'contract')
  assert.equal(feed.skip, null)
  assert.deepEqual(feed.warnings, [])
})

test('chooseFeed: bars that stop early inside the lookback are refused, older ones do not matter', () => {
  const key = '2027-01-11'
  const contract = deskContract(key)
  const c = tradingSeries(key, 40, 20000)
  const nqf = shift(c, 0.5)
  const last = c.at(-1).d
  // Prior session stalled at 11:00: refused, NQ=F stands in outside roll week.
  const feed = chooseFeed({ key, contract, contractCloses: c, nqfCloses: nqf, isTradingDay, contractIncomplete: [last] })
  assert.equal(feed.source, 'continuous')
  assert.match(feed.warnings[0], new RegExp(`\\(bars stop early on ${last}\\)`))
  // NQ=F stalled too: nothing usable.
  assert.throws(
    () => chooseFeed({ key, contract, contractCloses: c, nqfCloses: nqf, isTradingDay, contractIncomplete: [last], nqfIncomplete: [last] }),
    { message: `no NQ bars from Yahoo: bars stop early on ${last}; NQ=F bars stop early on ${last}` },
  )
  // Older than the last 21 sessions: fine.
  const old = chooseFeed({ key, contract, contractCloses: c, nqfCloses: nqf, isTradingDay, contractIncomplete: [c[5].d] })
  assert.equal(old.source, 'contract')
  assert.equal(old.skip, null)
  // In roll week: a skip.
  const wk = '2027-03-16'
  const cw = tradingSeries(wk, 40, 20000)
  const skip = chooseFeed({ key: wk, contract: deskContract(wk), contractCloses: cw, nqfCloses: cw, isTradingDay, contractIncomplete: [cw.at(-1).d] })
  assert.equal(skip.skip, `no usable NQM27.CME bars from Yahoo (bars stop early on ${cw.at(-1).d}), and NQ=F cannot be trusted in roll week`)
})

test('chooseFeed (e): neither series usable throws', () => {
  const key = '2027-01-11'
  assert.throws(
    () => chooseFeed({ key, contract: deskContract(key), contractCloses: null, contractError: 'HTTP 404', nqfCloses: null, nqfError: 'HTTP 500' }),
    { message: 'no NQ bars from Yahoo: HTTP 404; NQ=F HTTP 500' },
  )
  const few = series(key, 5, 20000)
  assert.throws(
    () => chooseFeed({ key, contract: deskContract(key), contractCloses: few, nqfCloses: few }),
    { message: 'no NQ bars from Yahoo: only 5 sessions; NQ=F only 5 sessions' },
  )
})

// The chart: invented closes, the live contract H27 (from 2026-12-14), the continuous symbol on Z26 (250 pts lower)
// to the 2026-12-11 close and on H27 from the 2026-12-14 close (Yahoo switched inside that session).
const chartSeries = () => {
  const contract = series('2026-12-24', 80, 20000)
  const continuous = contract.map(x => ({ d: x.d, c: x.d <= '2026-12-11' ? x.c - 250 : x.c }))
  return { contract, continuous }
}

test('chartSessionInput (a): the live contract\'s closes, the switch session skipped', () => {
  const { contract, continuous } = chartSeries()
  const args = { root: 'NQ', liveSymbol: 'NQH27.CME', contractCloses: contract, continuousCloses: continuous }
  assert.equal(chartSessionInput('2026-12-14', args).skip, 'the chart\'s bars are on another contract')
  assert.equal(chartSessionInput('2026-12-14', args).closes, undefined)
  assert.equal(chartSessionInput('2026-12-15', args).closes, contract)
  assert.equal(chartSessionInput('2026-12-21', args).closes, contract)
  // Within 2 pts is the same contract.
  const near = continuous.map(x => (x.d === '2026-12-11' ? { ...x, c: contract.find(y => y.d === x.d).c + 1.75 } : x))
  assert.equal(chartSessionInput('2026-12-14', { ...args, continuousCloses: near }).closes, contract)
  // No prior contract close: the contract's closes, and wallsFor answers 'no prior close'.
  const late = contract.filter(x => x.d >= '2026-12-15')
  assert.equal(chartSessionInput('2026-12-15', { ...args, contractCloses: late }).closes, late)
  // The contract series misses the last session before the key.
  const holey = contract.filter(x => x.d !== '2026-12-21')
  assert.equal(chartSessionInput('2026-12-22', { ...args, contractCloses: holey }).skip, 'the contract\'s bars miss a session')
})

test('chartSessionInput (b): other sessions get only continuous closes after their roll window', () => {
  const { contract, continuous } = chartSeries()
  const args = { root: 'NQ', liveSymbol: 'NQH27.CME', contractCloses: contract, continuousCloses: continuous }
  // 2026-12-10 is a Z26 session; Z26 began 2026-09-14, its roll window ends 2026-09-22.
  const z = chartSessionInput('2026-12-10', args)
  assert.equal(z.skip, undefined)
  assert.ok(z.closes.length > 21)
  assert.ok(z.closes.every(x => x.d > '2026-09-22'))
  assert.deepEqual(z.closes, continuous.filter(x => x.d > '2026-09-22'))
  assert.ok(z.closes.filter(x => x.d < '2026-12-10').every(x => x.c === contract.find(y => y.d === x.d).c - 250))
  assert.ok(continuous.some(x => x.d <= '2026-09-22'))    // the filter did drop something
  // No contract data: a live-contract session falls to the same rule (H27's window ends 2026-12-22).
  const none = chartSessionInput('2026-12-15', { ...args, contractCloses: null })
  assert.deepEqual(none.closes, continuous.filter(x => x.d > '2026-12-22'))
  assert.deepEqual(chartSessionInput('2026-12-15', { ...args, contractCloses: [] }).closes, none.closes)
  // The closes of another contract (a stale Z26 load): rule (b) too.
  const z26 = contract.map(x => ({ ...x, c: x.c - 250 }))
  assert.deepEqual(chartSessionInput('2026-12-15', { ...args, liveSymbol: 'NQZ26.CME', contractCloses: z26 }).closes, none.closes)
})

test('chartSessionInput: no walls when the chart\'s contract cannot be checked', () => {
  const { contract, continuous } = chartSeries()
  const args = { root: 'NQ', liveSymbol: 'NQH27.CME', contractCloses: contract, continuousCloses: continuous }
  const why = 'no continuous close to check the chart\'s contract'
  // The continuous fetch failed: the switch session must not get walls, and nor does any live-contract session.
  assert.equal(chartSessionInput('2026-12-14', { ...args, continuousCloses: [] }).skip, why)
  assert.equal(chartSessionInput('2026-12-21', { ...args, continuousCloses: [] }).skip, why)
  assert.equal(chartSessionInput('2026-12-14', { ...args, continuousCloses: null }).skip, why)
  // The continuous series lacks only the prior session.
  const hole = continuous.filter(x => x.d !== '2026-12-11')
  assert.equal(chartSessionInput('2026-12-14', { ...args, continuousCloses: hole }).skip, why)
})

test('chartSessionInput: Yahoo switching before our Monday gives no walls on the mixed sessions', () => {
  const { contract, continuous } = chartSeries()
  const other = 'the chart\'s bars are on another contract'
  const onLive = d => contract.find(x => x.d === d)
  // Seen later (live contract H27): the continuous series switched inside Friday 2026-12-11, a Z26 session by the calendar.
  const friday = continuous.map(x => (x.d === '2026-12-11' ? { ...x, c: onLive(x.d).c } : x))
  const later = { root: 'NQ', liveSymbol: 'NQH27.CME', contractCloses: contract, continuousCloses: friday }
  assert.equal(chartSessionInput('2026-12-11', later).skip, other)
  assert.equal(chartSessionInput('2026-12-10', later).skip, undefined)
  assert.equal(chartSessionInput('2026-12-14', later).closes, contract)
  // Switched on Thursday: Friday's lookback would end on the next contract's close.
  const thursday = continuous.map(x => (x.d >= '2026-12-10' ? { ...x, c: onLive(x.d).c } : x))
  assert.equal(chartSessionInput('2026-12-10', { ...later, continuousCloses: thursday }).skip, other)
  assert.equal(chartSessionInput('2026-12-11', { ...later, continuousCloses: thursday }).skip, other)
  assert.equal(chartSessionInput('2026-12-09', { ...later, continuousCloses: thursday }).skip, undefined)
  // Seen live on that Friday (live contract Z26, its closes one spread below H27's): entered on Z26, left on H27.
  const z26 = contract.map(x => ({ ...x, c: x.c - 250 }))
  const live = { root: 'NQ', liveSymbol: 'NQZ26.CME', contractCloses: z26, continuousCloses: friday }
  assert.equal(chartSessionInput('2026-12-11', live).skip, other)
  assert.equal(chartSessionInput('2026-12-10', live).closes, z26)
  // The session's own close may still be developing, the two reads a moment apart: 0.1% is the same contract.
  const moving = continuous.map(x => (x.d === '2026-12-21' ? { ...x, c: x.c + 12 } : x))
  assert.equal(chartSessionInput('2026-12-21', { ...later, continuousCloses: moving }).closes, contract)
})

test('chartSessionInput: root ES uses the ES contract', () => {
  const { contract, continuous } = chartSeries()
  assert.deepEqual(CHART_ROOT, { 'NQ=F': 'NQ', 'ES=F': 'ES' })
  assert.ok(Object.isFrozen(CHART_ROOT))
  const es = { root: CHART_ROOT['ES=F'], liveSymbol: 'ESH27.CME', contractCloses: contract, continuousCloses: continuous }
  assert.equal(chartSessionInput('2026-12-15', es).closes, contract)
  // An NQ symbol is not the ES contract.
  assert.notEqual(chartSessionInput('2026-12-15', { ...es, liveSymbol: 'NQH27.CME' }).closes, contract)
})
