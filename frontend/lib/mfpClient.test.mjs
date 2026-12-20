import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { createMfp, keyEnvironment, MfpError, MFP_HOSTS, NAS100_MARKET } = await jiti.import('./mfpClient.js')

const TEST_KEY = 'fp_test_abc123'
const res = (status, body, headers = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: new Headers(headers) })

/** A fetch that answers from `answers` in order and records every call. */
function fakeFetch(answers) {
  const calls = []
  const f = async (url, init) => {
    calls.push({ url: String(url), ...init })
    const next = answers.shift()
    if (next instanceof Error) throw next
    return next
  }
  return { f, calls }
}
const client = (answers, extra = {}) => {
  const { f, calls } = fakeFetch(answers)
  const waits = []
  return { mfp: createMfp({ apiKey: TEST_KEY, fetchImpl: f, sleep: async ms => { waits.push(ms) }, ...extra }), calls, waits }
}

test('the key prefix picks the host, and a live key needs allowLive', () => {
  assert.equal(keyEnvironment(TEST_KEY), 'test')
  assert.equal(keyEnvironment('fp_live_x'), 'live')
  assert.throws(() => keyEnvironment(undefined), /No MyFundedPerps API key/)
  assert.throws(() => keyEnvironment('sk-something'), /No MyFundedPerps API key/)
  assert.equal(createMfp({ apiKey: TEST_KEY }).base, MFP_HOSTS.test)
  assert.throws(() => createMfp({ apiKey: 'fp_live_x' }), /--live/)
  assert.equal(createMfp({ apiKey: 'fp_live_x', allowLive: true }).base, MFP_HOSTS.live)
})

test('requests carry the bearer key, encode the market id and unwrap data', async () => {
  const { mfp, calls } = client([res(200, { data: { mid: 25000 } }), res(200, { data: [{ id: 'o1' }], has_more: false }), res(200, { data: [] })])
  assert.deepEqual(await mfp.quote(NAS100_MARKET), { mid: 25000 })
  assert.equal(calls[0].url, 'https://sandbox.myfundedperpetuals.com/v1/markets/composite%7CXYZ100/quote')
  assert.equal(calls[0].headers.Authorization, `Bearer ${TEST_KEY}`)
  assert.deepEqual(await mfp.orderByClientId('ivw-x'), { id: 'o1' })
  assert.equal(calls[1].url, 'https://sandbox.myfundedperpetuals.com/v1/orders?client_order_id=ivw-x')
  assert.equal(await mfp.orderByClientId('ivw-y'), null)
  assert.equal(mfp.getCount, 3)
})

test('an order is posted as JSON with its idempotency key', async () => {
  const { mfp, calls } = client([res(201, { data: { id: 'o1', status: 'resting' } })])
  const order = await mfp.placeOrder({ account_id: 'a', size: 1 }, 'idem-1')
  assert.equal(order.status, 'resting')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers['Idempotency-Key'], 'idem-1')
  assert.equal(calls[0].headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].body), { account_id: 'a', size: 1 })
  assert.equal(mfp.getCount, 0)
})

test('429 and 503 wait for Retry-After and try again; a rule rejection does not', async () => {
  let c = client([res(429, { error: { code: 'rate_limited' } }, { 'Retry-After': '7' }), res(503, {}), res(200, { data: [] })])
  assert.deepEqual(await c.mfp.accounts(), [])
  assert.deepEqual(c.waits, [7000, 2000])

  c = client([res(422, { error: { code: 'min_notional', rule_id: 'min-order-value', message: 'Too small', request_id: 'r1' } })])
  await assert.rejects(c.mfp.placeOrder({}, 'k'), e => {
    assert.ok(e instanceof MfpError)
    assert.equal(e.status, 422)
    assert.equal(e.code, 'min_notional')
    assert.equal(e.ruleId, 'min-order-value')
    assert.equal(e.requestId, 'r1')
    assert.ok(!e.message.includes(TEST_KEY))
    return true
  })
  assert.equal(c.calls.length, 1)
})

test('a lost answer is retried only when the request is safe to repeat', async () => {
  const boom = () => Object.assign(new Error('socket hang up'), { name: 'TypeError' })
  let c = client([boom(), res(201, { data: { id: 'o1' } })])
  assert.deepEqual(await c.mfp.placeOrder({}, 'k'), { id: 'o1' })          // has an idempotency key
  assert.equal(c.calls.length, 2)
  assert.equal(c.calls[1].headers['Idempotency-Key'], 'k')

  c = client([boom(), res(201, { data: { id: 'o2' } })])
  await assert.rejects(c.mfp.placeOrder({}, undefined), /network error/)   // no key: could place twice
  assert.equal(c.calls.length, 1)

  c = client([boom(), boom(), boom(), boom()])
  await assert.rejects(c.mfp.accounts(), e => !e.message.includes(TEST_KEY) && /network error/.test(e.message))
  assert.equal(c.calls.length, 4)
})

test('cancelOrder: true when accepted, false when the order was already final', async () => {
  const { mfp, calls } = client([res(200, { data: { id: 'o1', canceled: true } }), res(409, { error: { code: 'order_terminal' } })])
  assert.equal(await mfp.cancelOrder('o1'), true)
  assert.equal(calls[0].method, 'DELETE')
  assert.equal(await mfp.cancelOrder('o1'), false)
})
