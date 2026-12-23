import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { botPhase, secondsToOpen, sessionClock, wallState, entryRequest, resolveAccounts, runIvWall, clientId, findEntry, closeRequest, entryProblem, secondsToNextStep, sessionReport } = await jiti.import('./mfpIvWall.js')
const { deskPlan, measureGap } = await jiti.import('./ivWallDesk.js')
const { MfpError, NAS100_MARKET } = await jiti.import('./mfpClient.js')

// December 2026 is EST: ET = UTC − 5h.
const et = (day, hh, mm, ss = 0) => Date.UTC(2026, 11, day, hh + 5, mm, ss) / 1000
const key = (day, month = 12) => `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
const KEY = key(14)
const GAP = 280

function history() {
  const days = []
  for (let d = 1; d <= 30; d++) {
    const dow = new Date(Date.UTC(2026, 10, d)).getUTCDay()
    if (dow !== 0 && dow !== 6 && d !== 26) days.push(d)
  }
  for (let d = 1; d <= 11; d++) {
    const dow = new Date(Date.UTC(2026, 11, d)).getUTCDay()
    if (dow !== 0 && dow !== 6) days.push(100 + d)
  }
  let c = 25000
  return days.map((d, i) => { if (i) c *= i % 2 ? 1.01 : 1 / 1.01; return { d: d > 100 ? key(d - 100) : key(d, 11), c } })
}
const vols = [{ d: key(10), c: 22 }, { d: key(11), c: 22 }]
const PC = history().at(-1).c

/** Minute bars from hh:mm for `n` minutes, flat at `px` unless `shape(minuteIndex)` gives { high, low }. */
function bars(hh, mm, n, px, shape = () => ({})) {
  return Array.from({ length: n }, (_, i) => ({ time: et(14, hh, mm) + i * 60, open: px, high: px + 1, low: px - 1, close: px, ...shape(i) }))
}
const preOpen = () => ({ nq1m: bars(9, 0, 30, PC), nas: bars(9, 0, 30, PC - GAP) })
const plan0 = deskPlan({ key: KEY, closes: history(), vols, accounts: [], gap: measureGap(preOpen().nq1m, preOpen().nas, KEY) })
const ACCOUNT = { id: 'acc1', tag: '10001', name: 'Sandbox', stage: 'evaluation', risk: 455 }

function fakeMfp({ mid = PC - GAP, positions = [], working = [] } = {}) {
  const orders = new Map()
  const calls = { place: [], cancel: [], close: [] }
  return {
    orders, calls,
    quote: async () => ({ mid }),
    orderByClientId: async id => orders.get(id) ?? null,
    positions: async () => positions,
    workingOrders: async () => working,
    placeOrder: async (req, idem) => {
      assert.ok(idem.startsWith(`${req.client_order_id}-`))   // one idempotency key per run
      calls.place.push(req)
      const order = { id: `o${orders.size + 1}`, ...req, status: 'resting' }
      orders.set(req.client_order_id, order)
      return order
    },
    cancelOrder: async id => { calls.cancel.push(id); for (const o of orders.values()) if (o.id === id) o.status = 'canceled'; return true },
    closePosition: async (id, body, idem) => { calls.close.push({ id, body, idem }); return { id: 'c1', status: 'pending' } },
  }
}

/** Inputs for a run at ET `hh:mm`: flat pre-open bars, then session NAS100 bars (optionally shaped). */
function inputs(hh, mm, { shape, nasOpen = PC - GAP, volRows = vols } = {}) {
  const pre = preOpen()
  const n = (hh * 60 + mm) - (9 * 60 + 30) + 1
  return async () => ({ closes: history(), vols: volRows, nq1m: pre.nq1m, nas1m: [...pre.nas, ...bars(9, 30, Math.max(n, 0), nasOpen, shape)] })
}
const runAt = (hh, mm, mfp, extra = {}, inputOpts = {}) => runIvWall({
  mfp, nowMs: et(14, hh, mm, 10) * 1000, accounts: [ACCOUNT], loadInputs: inputs(hh, mm, inputOpts), leverage: 12, sleep: async () => {}, ...extra,
})

test('botPhase follows the session clock, half days and closed days', () => {
  assert.equal(botPhase(et(14, 9, 0)), 'early')
  assert.equal(botPhase(et(14, 9, 15)), 'wait')
  assert.equal(botPhase(et(14, 9, 30)), 'place')
  assert.equal(botPhase(et(14, 15, 34)), 'place')
  assert.equal(botPhase(et(14, 15, 35)), 'cancel')
  assert.equal(botPhase(et(14, 15, 55)), 'flatten')
  assert.equal(botPhase(et(14, 18, 0)), 'flatten')
  assert.equal(botPhase(et(13, 12, 0)), 'closed')     // Sunday
  assert.equal(botPhase(et(25, 12, 0)), 'closed')     // Christmas
  // Dec 24 2026 is a 13:00 half day: entries until 12:55, when everything is flattened.
  assert.deepEqual(sessionClock(key(24)), { open: 570, orderEnd: 775, flat: 775, close: 780 })
  assert.equal(botPhase(et(24, 12, 54)), 'place')
  assert.equal(botPhase(et(24, 12, 55)), 'flatten')
  assert.equal(secondsToOpen(et(14, 9, 25, 30)), 270)
})

test('secondsToNextStep waits for a step time at most 15 minutes away', () => {
  assert.equal(secondsToNextStep(et(14, 9, 25, 30)), 270)      // the open
  assert.equal(secondsToNextStep(et(14, 9, 10)), 0)            // too early
  assert.equal(secondsToNextStep(et(14, 9, 40)), 0)            // nothing near: act now
  assert.equal(secondsToNextStep(et(14, 12, 50)), 0)           // a normal day's 12:50 run
  assert.equal(secondsToNextStep(et(14, 15, 30)), 300)         // the end of entries
  assert.equal(secondsToNextStep(et(14, 15, 50, 20)), 280)     // the flatten
  assert.equal(secondsToNextStep(et(14, 15, 57)), 0)
  assert.equal(secondsToNextStep(et(24, 12, 50)), 300)         // half day: flatten at 12:55
  assert.equal(secondsToNextStep(et(19, 9, 25)), 0)            // Saturday
})

test('entryProblem stops an order whose levels or size are off', () => {
  const buy = { side: 'buy', size: 3.5, trigger_price: 27300, stop_loss_price: 27170, take_profit_price: 27560 }
  assert.equal(entryProblem(buy, 27000, 455), null)                       // 3.5 x 130 = $455
  assert.match(entryProblem({ ...buy, size: 3.6 }, 27000, 455), /more than the budget/)
  assert.match(entryProblem({ ...buy, stop_loss_price: 27400 }, 27000, 455), /not in order/)
  assert.match(entryProblem(buy, 27350, 455), /not in order/)             // a buy stop below the price would fill at once
  assert.match(entryProblem(buy, 24000, 455), /more than 8%/)
  assert.match(entryProblem({ ...buy, trigger_price: NaN }, 27000, 455), /not a number/)
  const sell = { side: 'sell', size: 3.5, trigger_price: 26700, stop_loss_price: 26830, take_profit_price: 26440 }
  assert.equal(entryProblem(sell, 27000, 455), null)
  assert.match(entryProblem(sell, 26650, 455), /not in order/)
})

test('wallState: open gate, touched walls and incomplete bars', () => {
  const nas = plan0.nas
  const now = et(14, 10, 0, 10)
  const inside = bars(9, 30, 31, PC - GAP)
  assert.deepEqual(wallState(inside, nas, KEY, PC - GAP, now), { open: PC - GAP, openedOutside: false, used: { U: false, L: false } })
  const touched = bars(9, 30, 31, PC - GAP, i => (i === 12 ? { high: nas.long.entry } : {}))
  assert.deepEqual(wallState(touched, nas, KEY, PC - GAP, now).used, { U: true, L: false })
  assert.deepEqual(wallState(inside, nas, KEY, nas.short.entry - 1, now).used, { U: false, L: true })   // the mid is past the wall
  assert.equal(wallState(bars(9, 30, 31, nas.long.entry + 5), nas, KEY, PC - GAP, now).openedOutside, true)
  assert.ok(wallState(inside.slice(10), nas, KEY, PC - GAP, now).blocked)      // the 09:30 bar is missing
  assert.ok(wallState([], nas, KEY, PC - GAP, now).blocked)
  // In the first minute there may be no bar yet: the mid is the open.
  assert.equal(wallState([], nas, KEY, PC - GAP, et(14, 9, 30, 5)).open, PC - GAP)
})

test('entryRequest is a stop-market entry with its stop and target attached', () => {
  const nas = plan0.nas
  assert.deepEqual(entryRequest({ key: KEY, account: ACCOUNT, wall: 'U', nas, qty: 3.5, leverage: 12 }), {
    client_order_id: 'ivw-2026-12-14-10001-U', type: 'stop_market', account_id: 'acc1', market_id: NAS100_MARKET, side: 'buy',
    size: 3.5, trigger_price: nas.long.entry, leverage: 12, margin_mode: 'cross', take_profit_price: nas.long.target, stop_loss_price: nas.long.stop,
  })
  const s = entryRequest({ key: KEY, account: ACCOUNT, wall: 'L', nas, qty: 3.5, leverage: 12 })
  assert.equal(s.side, 'sell')
  assert.ok(s.stop_loss_price > s.trigger_price && s.take_profit_price < s.trigger_price)
})

test('resolveAccounts needs exactly one active account per entry', () => {
  const list = [
    { id: 'a', account_number: 'SB-10001', name: 'Sandbox 1', display_name: 'Mine', stage: 'evaluation', status: 'active' },
    { id: 'b', account_number: 'SB-10002', name: 'Sandbox 2', display_name: 'Sandbox 2', stage: 'evaluation', status: 'failed' },
  ]
  assert.deepEqual(resolveAccounts(list, [{ account: 'SB-10001', risk: 455 }]), [{ id: 'a', tag: 'SB10001', name: 'Mine', stage: 'evaluation', risk: 455 }])
  assert.equal(resolveAccounts(list, [{ account: 'Mine', risk: 75 }])[0].id, 'a')
  assert.throws(() => resolveAccounts(list, [{ account: 'SB-10002', risk: 455 }]), /matches 0/)   // not active
  assert.throws(() => resolveAccounts(list, [{ account: 'a', risk: 0 }]), /risk/)
  assert.throws(() => resolveAccounts(list, [{ account: 'a', risk: 1 }, { account: 'Mine', risk: 1 }]), /twice/)
})

test('place: a dry run writes nothing, --send places both walls once', async () => {
  const mfp = fakeMfp()
  const dry = await runAt(9, 30, mfp)
  assert.equal(dry.phase, 'place')
  assert.deepEqual(dry.results.map(r => r.action), ['would place', 'would place'])
  assert.equal(mfp.calls.place.length, 0)

  const sent = await runAt(9, 30, mfp, { send: true })
  assert.deepEqual(sent.results.map(r => [r.wall, r.action]), [['U', 'placed'], ['L', 'placed']])
  assert.equal(sent.failures, 0)
  const [u, l] = mfp.calls.place
  assert.equal(u.trigger_price, plan0.nas.long.entry)
  assert.equal(l.trigger_price, plan0.nas.short.entry)
  assert.equal(u.size, Math.floor(455 / plan0.riskPts * 100 + 1e-9) / 100)
  assert.ok(u.size * (u.trigger_price - u.stop_loss_price) <= 455)

  assert.equal(dry.quiet, false)
  assert.equal(sent.quiet, false)
  const again = await runAt(9, 45, mfp, { send: true })
  assert.deepEqual(again.results.map(r => r.action), ['exists', 'exists'])
  assert.equal(again.quiet, true)                    // nothing new: no notification
  assert.equal(mfp.calls.place.length, 2)
})

test('place: a wall touched since the open gets no order', async () => {
  const mfp = fakeMfp()
  const shape = i => (i === 20 ? { high: plan0.nas.long.entry + 2 } : {})
  const out = await runAt(10, 30, mfp, { send: true }, { shape })
  assert.deepEqual(out.results.map(r => [r.wall, r.action]), [['U', 'dead'], ['L', 'placed']])
  assert.equal(mfp.calls.place.length, 1)
  assert.equal(mfp.calls.place[0].side, 'sell')
})

test('place: no orders when the session opened outside, the plan has a warning or the gap is old', async () => {
  let mfp = fakeMfp()
  let out = await runAt(9, 31, mfp, { send: true }, { nasOpen: plan0.nas.long.entry + 10 })
  assert.match(out.note, /opened outside/)
  assert.equal(out.failures, 0)
  assert.equal(mfp.calls.place.length, 0)

  mfp = fakeMfp()
  out = await runAt(9, 31, mfp, { send: true }, { volRows: [{ d: key(10), c: 22 }] })   // VXN close a day behind
  assert.match(out.note, /needs a look/)
  assert.equal(out.failures, 1)
  assert.equal(mfp.calls.place.length, 0)

  mfp = fakeMfp()
  const pre = { nq1m: bars(8, 30, 30, PC), nas: bars(8, 30, 30, PC - GAP) }           // newest shared minute 08:59
  out = await runIvWall({
    mfp, nowMs: et(14, 9, 30, 10) * 1000, accounts: [ACCOUNT], send: true, leverage: 12,
    loadInputs: async () => ({ closes: history(), vols, nq1m: pre.nq1m, nas1m: [...pre.nas, ...bars(9, 30, 1, PC - GAP)] }),
  })
  assert.match(out.note, /too old/)
  assert.equal(mfp.calls.place.length, 0)
})

test('place: a wall touched while the inputs were slow to load is dead', async () => {
  const realNow = Date.now
  let late = 0
  Date.now = () => realNow() + late
  try {
    // The run starts at 09:40:10; the inputs arrive 60 s later with the 09:41 bar, which went through the upper wall.
    const touch = i => (i === 11 ? { high: plan0.nas.long.entry + 1 } : {})
    const load = inputs(9, 41, { shape: touch })
    const mfp = fakeMfp()
    const out = await runAt(9, 40, mfp, { send: true, loadInputs: async () => { late = 60_000; return load() } })
    assert.deepEqual(out.results.map(r => [r.wall, r.action]), [['U', 'dead'], ['L', 'placed']])
  } finally {
    Date.now = realNow
  }
})

test('place: an account holding a NAS100 position of its own is left alone, a rejection is a failure', async () => {
  let mfp = fakeMfp({ positions: [{ id: 'p', market_id: NAS100_MARKET, status: 'open', side: 'long', size: 1, opened_at: 0 }] })
  let out = await runAt(9, 30, mfp, { send: true })
  assert.deepEqual(out.results.map(r => r.action), ['skipped'])
  assert.equal(mfp.calls.place.length, 0)

  // A resting entry placed by hand counts too; the bot's own orders and protective exits do not.
  const order = (extra = {}) => ({ id: 'w', market_id: NAS100_MARKET, status: 'resting', reduce_only: false, ...extra })
  mfp = fakeMfp({ working: [order()] })
  out = await runAt(9, 30, mfp, { send: true })
  assert.deepEqual(out.results.map(r => r.action), ['skipped'])
  assert.match(out.results[0].note, /entry order that is not the bot/)
  mfp = fakeMfp({ working: [order({ reduce_only: true }), order({ client_order_id: 'ivw-2026-12-11-10001-U' }), order({ market_id: 'binance|BTCUSDT' })] })
  out = await runAt(9, 30, mfp, { send: true })
  assert.equal(mfp.calls.place.length, 2)

  mfp = fakeMfp()
  mfp.placeOrder = async () => { throw new MfpError(422, { code: 'insufficient_margin', rule_id: 'margin' }, 'POST', '/v1/orders') }
  out = await runAt(9, 30, mfp, { send: true })
  assert.equal(out.failures, 2)
  assert.match(out.results[0].note, /insufficient_margin \(margin\)/)
})

test('place: order attempts on one account are spaced out', async () => {
  const mfp = fakeMfp()
  const waits = []
  await runAt(9, 30, mfp, { send: true, sleep: async ms => { waits.push(ms) } })
  assert.equal(mfp.calls.place.length, 2)
  assert.equal(waits.length, 1)                       // before the second order only
  assert.ok(waits[0] > 0 && waits[0] <= 700)
})

test('place: a rejected entry is tried again under -2 and -3, then left alone', async () => {
  const mfp = fakeMfp()
  const u = clientId(KEY, '10001', 'U')
  mfp.orders.set(u, { id: 'r1', status: 'rejected', reject_reason: 'cooldown' })
  assert.deepEqual(await findEntry(mfp, KEY, '10001', 'U'), { order: mfp.orders.get(u), nextId: `${u}-2` })
  assert.deepEqual(await findEntry(mfp, KEY, '10001', 'L'), { order: null, nextId: clientId(KEY, '10001', 'L') })

  let out = await runAt(9, 31, mfp, { send: true })
  assert.deepEqual(out.results.map(r => [r.wall, r.action]), [['U', 'placed'], ['L', 'placed']])
  assert.deepEqual(mfp.calls.place.map(r => r.client_order_id), [`${u}-2`, clientId(KEY, '10001', 'L')])
  assert.match(out.results[0].note, /after a rejected try \(cooldown\)/)
  // The retry rests: the next run sees it and places nothing.
  out = await runAt(9, 32, mfp, { send: true })
  assert.deepEqual(out.results.map(r => r.action), ['exists', 'exists'])

  // Rejected three times: no fourth try, and the run counts as failed.
  for (const id of [`${u}-2`, `${u}-3`]) mfp.orders.set(id, { id, status: 'rejected', reject_reason: 'exposure_cap' })
  out = await runAt(9, 33, mfp, { send: true })
  assert.deepEqual(out.results.map(r => [r.wall, r.action]), [['U', 'failed'], ['L', 'exists']])
  assert.equal(mfp.calls.place.length, 2)
  // Cancel and flatten look at the newest try.
  mfp.orders.set(`${u}-3`, { id: 'r3', status: 'resting' })
  await runAt(15, 40, mfp, { send: true })
  assert.ok(mfp.calls.cancel.includes('r3'))
})

test('cancel: unfilled entries go, filled ones and their exits stay', async () => {
  const mfp = fakeMfp()
  mfp.orders.set(clientId(KEY, '10001', 'U'), { id: 'o1', status: 'filled' })
  mfp.orders.set(clientId(KEY, '10001', 'L'), { id: 'o2', status: 'resting' })
  const dry = await runAt(15, 40, mfp)
  assert.deepEqual(dry.results.map(r => [r.wall, r.action]), [['L', 'would cancel']])
  assert.equal(mfp.calls.cancel.length, 0)
  const out = await runAt(15, 40, mfp, { send: true })
  assert.equal(out.phase, 'cancel')
  assert.deepEqual(mfp.calls.cancel, ['o2'])
  assert.equal(mfp.calls.close.length, 0)
})

test('flatten: closes only today\'s position on the side of a filled entry', async () => {
  const open = (side, at) => ({ id: `p-${side}`, market_id: NAS100_MARKET, status: 'open', side, size: 3.5, opened_at: at * 1000 })
  let mfp = fakeMfp({ positions: [open('long', et(14, 11, 0))] })
  mfp.orders.set(clientId(KEY, '10001', 'U'), { id: 'o1', status: 'filled' })
  mfp.orders.set(clientId(KEY, '10001', 'L'), { id: 'o2', status: 'resting' })
  const out = await runAt(15, 55, mfp, { send: true })
  assert.equal(out.phase, 'flatten')
  assert.deepEqual(mfp.calls.cancel, ['o2'])
  const cid = `ivw-2026-12-14-10001-flat-${et(14, 15, 55, 10)}`      // a new id per run
  assert.deepEqual(mfp.calls.close, [{ id: 'p-long', body: { client_order_id: cid, type: 'market', expected_price: PC - GAP }, idem: cid }])
  assert.deepEqual(closeRequest('x', 27000), { client_order_id: 'x', type: 'market', expected_price: 27000 })

  // A short (not the filled side), a long from before the open, or no filled entry at all: not the bot's.
  for (const [positions, filled] of [[[open('short', et(14, 11, 0))], true], [[open('long', et(14, 8, 0))], true], [[open('long', et(14, 11, 0))], false]]) {
    mfp = fakeMfp({ positions })
    if (filled) mfp.orders.set(clientId(KEY, '10001', 'U'), { id: 'o1', status: 'filled' })
    const none = await runAt(15, 56, mfp, { send: true })
    assert.equal(mfp.calls.close.length, 0)
    assert.equal(none.quiet, true)
  }
})

test('nothing happens outside a session or before the open', async () => {
  const mfp = fakeMfp()
  const never = async () => { throw new Error('inputs must not be loaded') }
  for (const nowMs of [et(13, 12, 0) * 1000, et(14, 9, 0) * 1000, et(14, 9, 20) * 1000]) {
    const out = await runIvWall({ mfp, nowMs, accounts: [ACCOUNT], loadInputs: never, send: true, leverage: 12 })
    assert.equal(out.results.length, 0)
    assert.equal(out.quiet, true)
  }
  assert.equal(mfp.calls.place.length, 0)
})

// The one-contract feed (lib/deskContract.js chooseFeed's shape without its closes); invented values.
const feedFor = (k, extra = {}) => ({
  key: k, symbol: 'NQH27.CME', micro: 'MNQH27', source: 'contract', skip: null, warnings: [],
  notes: ['Bars: NQH27.CME, one contract (no roll skip).'], ...extra,
})
const withFeed = (hh, mm, feed, liveSymbol = 'NQH27.CME', inputOpts = {}) => async nowMs => ({ ...(await inputs(hh, mm, inputOpts)(nowMs)), feed, liveSymbol })

test('place with a feed: a feed skip is no trade, not a failure', async () => {
  const mfp = fakeMfp()
  const skip = 'no usable NQH27.CME bars from Yahoo (only 3 sessions), and NQ=F cannot be trusted in roll week'
  const out = await runAt(9, 30, mfp, { send: true, loadInputs: withFeed(9, 30, feedFor(KEY, { skip })) })
  assert.equal(out.note, `no trade today: ${skip}`)
  assert.equal(out.failures, 0)
  assert.equal(mfp.calls.place.length, 0)
})

test('place with a feed: a feed warning or minute bars of another symbol send nothing', async () => {
  let mfp = fakeMfp()
  const warn = 'NQH27.CME and NQ=F disagree by 12.50 pts outside roll week: check which contract month you trade before using these levels.'
  let out = await runAt(9, 30, mfp, { send: true, loadInputs: withFeed(9, 30, feedFor(KEY, { warnings: [warn] })) })
  assert.match(out.note, /needs a look: NQH27\.CME and NQ=F disagree/)
  assert.equal(out.failures, 1)
  assert.equal(mfp.calls.place.length, 0)

  mfp = fakeMfp()
  out = await runAt(9, 30, mfp, { send: true, loadInputs: withFeed(9, 30, feedFor(KEY), 'NQ=F') })
  assert.match(out.note, /needs a look: The NQ minute bars are NQ=F but the closes are NQH27\.CME/)
  assert.equal(out.failures, 1)
  assert.equal(mfp.calls.place.length, 0)
})

test('place with a feed: the switch Monday trades like any session', async () => {
  const mfp = fakeMfp()
  const out = await runAt(9, 30, mfp, { send: true, loadInputs: withFeed(9, 30, feedFor(KEY)) })
  assert.deepEqual(out.results.map(r => [r.wall, r.action]), [['U', 'placed'], ['L', 'placed']])
  assert.equal(out.failures, 0)
  assert.equal(mfp.calls.place[0].trigger_price, plan0.nas.long.entry)
})

test('place with a feed: the first session after the third Friday places both entries', async () => {
  // Invented closes through Fri Dec 18 and a run on Mon Dec 21 at 09:30.
  const closes = history()
  let c = closes.at(-1).c
  for (const d of [14, 15, 16, 17, 18]) { c *= d % 2 ? 1.01 : 1 / 1.01; closes.push({ d: key(d), c }) }
  const v = [...vols, { d: key(18), c: 22 }]
  const at = (hh, mm, n, px) => Array.from({ length: n }, (_, i) => ({ time: et(21, hh, mm) + i * 60, open: px, high: px + 1, low: px - 1, close: px }))
  const mfp = fakeMfp({ mid: c - GAP })
  const out = await runIvWall({
    mfp, nowMs: et(21, 9, 30, 10) * 1000, accounts: [ACCOUNT], send: true, leverage: 12, sleep: async () => {},
    loadInputs: async () => ({
      closes, vols: v, feed: feedFor(key(21)), liveSymbol: 'NQH27.CME',
      nq1m: at(9, 0, 30, c), nas1m: [...at(9, 0, 30, c - GAP), ...at(9, 30, 1, c - GAP)],
    }),
  })
  assert.equal(out.key, key(21))
  assert.deepEqual(out.results.map(r => [r.wall, r.action]), [['U', 'placed'], ['L', 'placed']])
  assert.equal(out.failures, 0)
  const plan = deskPlan({ key: key(21), closes, vols: v, accounts: [], gap: measureGap(at(9, 0, 30, c), at(9, 0, 30, c - GAP), key(21)) })
  assert.equal(mfp.calls.place[0].trigger_price, plan.nas.long.entry)
  assert.equal(mfp.calls.place[1].trigger_price, plan.nas.short.entry)
})

/** An account whose lower wall filled at 11:20:29 ET; `later` fills are newest first, as MFP lists them. */
function filledShort({ later = [], positions = [], closed = [], working = [] } = {}) {
  const mfp = fakeMfp({ working })
  const ms = (hh, mm, ss = 0) => et(14, hh, mm, ss) * 1000
  const entry = {
    id: 'e1', client_order_id: clientId(KEY, '10001', 'L'), market_id: NAS100_MARKET, side: 'sell', size: 2, status: 'filled',
    trigger_price: 27000, fill_price: 26996, fee: 1.35, realized_pnl: 0, requested_at: ms(9, 30, 15), settled_at: ms(11, 20, 29),
  }
  mfp.orders.set(entry.client_order_id, entry)
  const old = { ...entry, id: 'old', client_order_id: 'x', settled_at: ms(9, 0) }   // before today's entries
  const other = { ...entry, id: 'btc', market_id: 'binance|BTCUSDT', settled_at: ms(12, 0) }
  mfp.fills = async () => [...later, other, entry, old]
  mfp.positions = async (id, status) => (status === 'closed' ? closed : positions)
  return mfp
}

test('sessionReport: fills with their slippage, and the net of today\'s closed NAS100 trade', async () => {
  const trade = {
    market_id: NAS100_MARKET, status: 'closed', side: 'short', size: 2, entry_price: 26996, exit_price: 27110,
    realized_pnl: -228, fees: 2.71, funding: -1.46, opened_at: et(14, 11, 20, 29) * 1000,
  }
  const mfp = filledShort({
    later: [{
      id: 'c1', client_order_id: clientId(KEY, '10001', 'flat-1'), market_id: NAS100_MARKET, side: 'buy', size: 2, status: 'filled',
      expected_price: 27100, fill_price: 27110, fee: 1.36, settled_at: et(14, 15, 55, 9) * 1000,
    }],
    closed: [trade, { ...trade, market_id: 'binance|BTCUSDT' }, { ...trade, opened_at: et(11, 11, 0) * 1000 }],
  })
  assert.deepEqual(await sessionReport(mfp, ACCOUNT, KEY), [
    'L entry: sell 2 units, filled 11:20:29 ET at 26996.00 (trigger 27000.00, 4.00 pts worse), fee $1.35',
    'bot close: buy 2 units, filled 15:55:09 ET at 27110.00 (price when sent 27100.00, 10.00 pts worse), fee $1.36',
    'closed trade: short 2 units, 26996.00 to 27110.00, net -$232.17 (price -$228.00, fees -$2.71, funding -$1.46)',
  ])
  assert.deepEqual([mfp.calls.place, mfp.calls.cancel, mfp.calls.close], [[], [], []])
})

test('sessionReport: a stop fill is named, and so is an order that is not the bot\'s', async () => {
  const fill = { market_id: NAS100_MARKET, side: 'buy', size: 1, status: 'filled', fee: 1 }
  const lines = await sessionReport(filledShort({ later: [
    { ...fill, id: 'm', fill_price: 27050, settled_at: et(14, 13, 0) * 1000 },
    { ...fill, id: 's', bracket_role: 'stop_loss', trigger_price: 27200, fill_price: 27200, settled_at: et(14, 12, 0) * 1000 },
  ] }), ACCOUNT, KEY)
  assert.deepEqual(lines.slice(1), [
    'stop loss: buy 1 units, filled 12:00:00 ET at 27200.00 (trigger 27200.00, no slippage), fee $1.00',
    'order that is not the bot\'s: buy 1 units, filled 13:00:00 ET at 27050.00, fee $1.00',
  ])
})

test('sessionReport: an open position shows its resting exits, or says which one is missing', async () => {
  const positions = [{ market_id: NAS100_MARKET, status: 'open', side: 'short', size: 2, entry_price: 26996 }]
  const stop = { market_id: NAS100_MARKET, reduce_only: true, bracket_role: 'stop_loss', side: 'buy', size: 2, trigger_price: 27213, status: 'resting' }
  const target = { ...stop, bracket_role: 'take_profit', trigger_price: 26574 }
  let lines = await sessionReport(filledShort({ positions, working: [stop, target] }), ACCOUNT, KEY)
  assert.deepEqual(lines.slice(1), [
    'open position: short 2 units from 26996.00',
    'stop: buy 2 units at 27213.00 (217.00 pts from the entry), resting',
    'target: buy 2 units at 26574.00 (422.00 pts from the entry), resting',
  ])
  lines = await sessionReport(filledShort({ positions, working: [target, { ...stop, market_id: 'binance|BTCUSDT' }] }), ACCOUNT, KEY)
  assert.ok(lines.includes('NO STOP RESTING for this position'))
})

test('sessionReport: resting entries show their attached exits; an account without bot orders costs three GETs', async () => {
  const mfp = fakeMfp()
  mfp.fills = async () => assert.fail('no entry filled: the fills are not needed')
  mfp.workingOrders = async () => assert.fail('no position: the working orders are not needed')
  assert.deepEqual(await sessionReport(mfp, ACCOUNT, KEY), [])
  const id = clientId(KEY, '10001', 'U')
  const order = { id: 'u', client_order_id: id, side: 'buy', size: 2, status: 'resting', trigger_price: 28000, attached_stop_loss_price: 27787, attached_take_profit_price: 28425.25 }
  mfp.orders.set(id, order)
  assert.deepEqual(await sessionReport(mfp, ACCOUNT, KEY), ['U entry: buy 2 units, resting at 28000.00; attached stop 27787.00 (213.00 pts), target 28425.25 (425.25 pts)'])
  mfp.orders.set(id, { ...order, attached_stop_loss_price: undefined })
  assert.match((await sessionReport(mfp, ACCOUNT, KEY))[0], /NO STOP/)
  mfp.orders.set(id, { ...order, status: 'canceled' })
  assert.deepEqual(await sessionReport(mfp, ACCOUNT, KEY), ['U entry: buy 2 units, canceled'])
})
