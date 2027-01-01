import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { runKeepAlive, inactivity, keepAliveRequest, nearBotStep, MARKETS, MAX_USD } = await jiti.import('./mfpKeepAlive.js')
const { MfpError } = await jiti.import('./mfpClient.js')

const DAY = 86_400_000
const NOW = Date.UTC(2027, 1, 10, 1, 0)      // Tuesday February 9, 20:00 New York
const ETH = { market_id: MARKETS[0], symbol: 'ETH', min_notional: 10, min_size: 0.001, size_decimals: 3, max_leverage: 8 }
const SOL = { market_id: MARKETS[1], symbol: 'SOL', min_notional: 10, min_size: 0.01, size_decimals: 2, max_leverage: 5 }
const PRICE = { [ETH.market_id]: 3100, [SOL.market_id]: 140 }

const account = (n, extra = {}) => ({ id: `acc${n}`, account_number: `SB-1000${n}`, name: 'Elite 50K', stage: 'evaluation', status: 'active', created_at: NOW - 200 * DAY, ...extra })
const fill = (daysAgo, extra = {}) => ({ id: `f${daysAgo}`, type: 'market', side: 'sell', reduce_only: false, settled_at: NOW - daysAgo * DAY, ...extra })

/** MFP with the given accounts, fills, positions and working orders per account id; `status` is what a new order becomes. */
function fakeMfp({ key = { access_level: 'read_and_trade', account_access: 'all' }, accounts = [account(1)], fills = {}, positions = {}, working = {}, markets = [ETH, SOL], status = ['pending', 'filled'] } = {}) {
  const orders = new Map(), placed = []
  return {
    orders, placed,
    key: async () => key,
    accounts: async () => accounts,
    fills: async id => fills[id] ?? [],
    positions: async id => positions[id] ?? [],
    workingOrders: async id => working[id] ?? [],
    markets: async () => markets,
    quote: async id => ({ mid: PRICE[id] }),
    orderByClientId: async id => {
      const o = orders.get(id)
      if (!o) return null
      if (o.next) { o.status = o.next; o.next = null }
      return o
    },
    placeOrder: async (req, idem) => {
      assert.ok(idem.startsWith(`${req.client_order_id}-`))      // one idempotency key per run
      placed.push(req)
      const o = { ...req, status: status[0], next: status[1] }
      orders.set(req.client_order_id, o)
      if (status.at(-1) === 'filled') (fills[req.account_id] ??= []).unshift(fill(0, { settled_at: NOW }))
      return o
    },
  }
}
const run = (mfp, extra = {}) => runKeepAlive({ mfp, now: NOW, send: true, sleep: async () => {}, ...extra })

test('the clock counts from the last trade that opened something', () => {
  const at = (stage, fills) => inactivity(account(1, { stage }), fills, NOW)
  assert.equal(at('evaluation', [fill(22)]).due, false)
  assert.equal(at('evaluation', [fill(22)]).daysLeft, 8)
  assert.equal(at('evaluation', [fill(23)]).due, true)
  assert.equal(at('funded', [fill(3.9)]).due, false)
  assert.equal(at('funded', [fill(4)]).due, true)
  // An exit, a liquidation and a close-out do not move it; the newest opening fill counts wherever it stands.
  assert.equal(at('evaluation', [fill(1, { reduce_only: true }), fill(2, { type: 'liquidation' }), fill(3, { type: 'close_out' }), fill(25), fill(40)]).daysLeft, 5)
  assert.equal(at('evaluation', [fill(40), fill(10)]).daysLeft, 20)
  // Never traded: from the creation. A fill that has no settlement time counts from its request.
  assert.equal(inactivity(account(1, { created_at: NOW - 10 * DAY }), [], NOW).daysLeft, 20)
  assert.equal(at('evaluation', [fill(0, { settled_at: undefined, requested_at: NOW - 5 * DAY })]).daysLeft, 25)
  assert.throws(() => at('demo', []), /cannot tell/)
  assert.throws(() => inactivity(account(1, { created_at: undefined }), [], NOW), /cannot tell/)
})

test('the order is the smallest MFP takes, with a stop and a target', () => {
  assert.deepEqual(keepAliveRequest({ account: account(1), market: ETH, mid: 3100, id: 'x' }), {
    client_order_id: 'x', type: 'market', account_id: 'acc1', market_id: ETH.market_id, side: 'buy', size: 0.004, expected_price: 3100,
    leverage: 1, margin_mode: 'cross', take_profit_price: 3131, stop_loss_price: 3069,
  })
  for (const [market, mids] of [[ETH, [900, 2750, 3666.67, 11000, 19999]], [SOL, [20, 110, 140.37, 999]]]) {
    for (const mid of mids) {
      const { size } = keepAliveRequest({ account: account(1), market, mid, id: 'x' })
      assert.ok(size * mid >= 10.99 && size * mid <= 22, `${size} at ${mid}`)
      assert.equal(size, Number(size.toFixed(market.size_decimals)))
    }
  }
  for (const mid of [0, null, undefined, NaN, -5, 40_000]) assert.throws(() => keepAliveRequest({ account: account(1), market: ETH, mid, id: 'x' }), /no order/)
  assert.throws(() => keepAliveRequest({ account: account(1), market: { ...ETH, min_notional: MAX_USD }, mid: 3100, id: 'x' }), /no order/)
})

test('only the accounts near their limit trade, and only once', async () => {
  const accounts = [account(1), account(2), account(3, { stage: 'funded' }), account(4, { status: 'failed' })]
  const mfp = fakeMfp({ accounts, fills: { acc1: [fill(10)], acc2: [fill(25)], acc3: [fill(5)], acc4: [fill(60)] } })
  const out = await run(mfp)
  assert.deepEqual(out.results.map(r => r.action), ['ok', 'traded', 'traded'])
  assert.deepEqual(mfp.placed.map(o => [o.client_order_id, o.account_id, o.side]), [['kpa-2027-02-10-SB10002-1', 'acc2', 'buy'], ['kpa-2027-02-10-SB10003-1', 'acc3', 'buy']])
  assert.equal(out.failures, 0)
  assert.equal(out.quiet, false)
  const again = await run(mfp, { now: NOW + 3_600_000 })
  assert.deepEqual(again.results.map(r => r.action), ['ok', 'ok', 'ok'])
  assert.equal(again.quiet, true)
  assert.equal(mfp.placed.length, 2)
  assert.match(out.results[1].account, /…0002$/)      // accounts of one plan have the same name
})

test('a dry run sends nothing', async () => {
  const mfp = fakeMfp({ fills: { acc1: [fill(25)] } })
  const out = await run(mfp, { send: false })
  assert.equal(out.results[0].action, 'would trade')
  assert.match(out.results[0].note, /0\.004 ETH, about \$12/)
  assert.equal(mfp.placed.length, 0)
  assert.equal(out.quiet, false)
})

test('a market that is in use or closed is left for the next one', async () => {
  const pick = async o => { const mfp = fakeMfp({ fills: { acc1: [fill(25)] }, ...o }); const out = await run(mfp); return mfp.placed[0]?.market_id ?? out.results[0].note }
  assert.equal(await pick({}), ETH.market_id)
  assert.equal(await pick({ positions: { acc1: [{ market_id: ETH.market_id, side: 'long' }] } }), SOL.market_id)
  assert.equal(await pick({ working: { acc1: [{ market_id: ETH.market_id }] } }), SOL.market_id)
  assert.equal(await pick({ markets: [{ ...ETH, trading_enabled: false }, SOL] }), SOL.market_id)
  // Another account that is short: a buy here would be a hedge across accounts. A long there is not in the way.
  const accounts = [account(1), account(2)], two = () => ({ acc1: [fill(25)], acc2: [fill(1)] })
  assert.equal(await pick({ accounts, fills: two(), positions: { acc2: [{ market_id: ETH.market_id, side: 'short' }] } }), SOL.market_id)
  assert.equal(await pick({ accounts, fills: two(), positions: { acc2: [{ market_id: ETH.market_id, side: 'long' }] } }), ETH.market_id)
  assert.match(await pick({ markets: [] }), /trade by hand/)
})

test('a refused order is tried again, three times a day; one that is filled or still open never', async () => {
  const mfp = fakeMfp({ fills: { acc1: [fill(25)] }, status: ['rejected', null] })
  for (let n = 1; n <= 5; n++) {
    const out = await run(mfp)
    assert.equal(out.failures, 1)
    assert.equal(mfp.placed.length, Math.min(n, 3))
  }
  assert.deepEqual(mfp.placed.map(o => o.client_order_id.slice(-2)), ['-1', '-2', '-3'])
  await run(mfp, { now: NOW + DAY })
  assert.equal(mfp.placed.length, 4)

  for (const status of ['pending', 'filled']) {
    const one = fakeMfp({ fills: { acc1: [fill(25)] } })
    one.orders.set('kpa-2027-02-10-SB10001-1', { status })      // MFP's fills do not show it
    const out = await run(one)
    assert.equal(one.placed.length, 0)
    assert.match(out.results[0].note, new RegExp(`is ${status}, look at the account`))
  }
})

test('an order that never fills, and an account that fails, are reported; the others still trade', async () => {
  const stuck = await run(fakeMfp({ fills: { acc1: [fill(25)] }, status: ['pending', null] }))
  assert.equal(stuck.results[0].action, 'failed')
  const mfp = fakeMfp({ accounts: [account(1), account(2)], fills: { acc1: [fill(25)], acc2: [fill(25)] } })
  const place = mfp.placeOrder
  mfp.placeOrder = async (req, idem) => { if (req.account_id === 'acc1') throw new MfpError(422, { code: 'account_trader_lockout_active', rule_id: 'trader-lockout' }, 'POST', '/v1/orders'); return place(req, idem) }
  const out = await run(mfp)
  assert.deepEqual(out.results.map(r => r.action), ['failed', 'traded'])
  assert.match(out.results[0].note, /account_trader_lockout_active \(trader-lockout\)/)
  assert.equal(out.failures, 1)
})

test('a refusal that MFP does not record leaves the next run free to trade', async () => {
  const mfp = fakeMfp({ fills: { acc1: [fill(25)] } }), place = mfp.placeOrder, keys = []
  mfp.placeOrder = async (req, idem) => {
    keys.push(idem)
    if (keys.length === 1) throw new MfpError(422, { code: 'market_venue_suspended' }, 'POST', '/v1/orders')
    assert.ok(!keys.slice(0, -1).includes(idem))      // MFP repeats the refusal for a key it has refused
    return place(req, idem)
  }
  assert.equal((await run(mfp)).results[0].action, 'failed')
  assert.equal((await run(mfp, { now: NOW + 3_600_000 })).results[0].action, 'traded')
})

test('a key that does not cover every account says so, one that cannot trade fails', async () => {
  const all = await run(fakeMfp({ fills: { acc1: [fill(1)] } }))
  assert.equal(all.warning, null)
  const some = await run(fakeMfp({ key: { access_level: 'read_and_trade', account_access: 'selected' }, fills: { acc1: [fill(1)] } }))
  assert.match(some.warning, /selected accounts only/)
  assert.equal(some.failures, 0)
  await assert.rejects(run(fakeMfp({ key: { access_level: 'read_only', account_access: 'all' } })), /read-only/)
  const none = await run(fakeMfp({ accounts: [account(1, { status: 'failed' })] }))
  assert.deepEqual([none.results.length, none.failures, none.quiet], [0, 0, true])
})

test('no order goes out around an IV-wall step', async () => {
  const et = (h, m) => Date.UTC(2027, 1, 9, h + 5, m, 30)      // Tuesday
  assert.deepEqual([[9, 10], [9, 20], [9, 31], [9, 33], [12, 58], [15, 24], [15, 36], [15, 56], [15, 58], [20, 0]].map(([h, m]) => nearBotStep(et(h, m))),
    [false, true, true, false, false, true, true, true, false, false])
  const mfp = fakeMfp({ fills: { acc1: [fill(25)] } })
  const out = await run(mfp, { now: et(9, 29) })
  assert.equal(out.results[0].action, 'later')
  assert.equal(mfp.placed.length, 0)
  assert.equal(out.quiet, true)
})
