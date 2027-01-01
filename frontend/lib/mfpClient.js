/**
 * MyFundedPerps REST client (docs.myfundedperpetuals.com; the API is in beta and may change).
 *
 * The key picks the host: `fp_test_` keys only work on the sandbox host and only reach sandbox accounts,
 * `fp_live_` keys only on the live host. A live key is refused unless the caller passes `allowLive`, so a script
 * can never reach a real account by accident. The key goes only in the Authorization header: never in a URL, a
 * log line or an error message.
 *
 * Budgets (2026-12): GETs are limited per user to 30/min and 60/hour on the sandbox, 60/min and 120/hour live;
 * writes are not counted. Keep reads few. Every order and close needs an Idempotency-Key; reusing it with the same
 * body after a lost answer returns the first result instead of placing twice.
 */

export const MFP_HOSTS = {
  test: 'https://sandbox.myfundedperpetuals.com',
  live: 'https://developers.myfundedperpetuals.com',
}
export const NAS100_MARKET = 'composite|XYZ100'

const RETRY_STATUS = new Set([429, 500, 503])
const MAX_WAIT_MS = 60_000

export class MfpError extends Error {
  constructor(status, err, method, path) {
    const fields = Array.isArray(err?.details) ? err.details.map(d => `${d.field}: ${d.issue}`).join('; ') : ''
    super(`MFP ${method} ${path}: HTTP ${status} ${err?.code ?? ''}${err?.rule_id ? ` (${err.rule_id})` : ''} ${err?.message ?? ''}${fields ? ` [${fields}]` : ''}`.trim())
    this.name = 'MfpError'
    this.status = status
    this.code = err?.code ?? null
    this.ruleId = err?.rule_id ?? null
    this.requestId = err?.request_id ?? null
    this.details = err?.details ?? null
  }
}

/** 'test' or 'live' from the key's prefix. */
export function keyEnvironment(apiKey) {
  if (typeof apiKey === 'string' && apiKey.startsWith('fp_test_')) return 'test'
  if (typeof apiKey === 'string' && apiKey.startsWith('fp_live_')) return 'live'
  throw new Error('No MyFundedPerps API key: expected one that starts with fp_test_ (sandbox) or fp_live_')
}

export function createMfp({
  apiKey,
  allowLive = false,
  fetchImpl = globalThis.fetch,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  clock = Date.now,
  maxTries = 4,
  timeoutMs = 20_000,
} = {}) {
  const env = keyEnvironment(apiKey)
  if (env === 'live' && !allowLive) throw new Error('This is a live key (fp_live_). Pass --live to trade real accounts.')
  const base = MFP_HOSTS[env]
  let gets = 0

  /** `by`: no try starts after this time (ms), and none may still be on its way much later. */
  async function request(method, path, { query, body, idem, by = Infinity } = {}) {
    const url = new URL(base + path)
    for (const [k, v] of Object.entries(query ?? {})) if (v != null) url.searchParams.set(k, String(v))
    const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (idem) headers['Idempotency-Key'] = idem
    const safeToRepeat = method === 'GET' || method === 'DELETE' || !!idem
    let last
    const pause = async ms => { if (clock() + ms > by) throw last; await sleep(ms) }
    for (let i = 0; i < maxTries; i++) {
      let res
      try {
        if (method === 'GET') gets++
        res = await fetchImpl(url, {
          method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(Math.min(timeoutMs, Math.max(by - clock(), 1000))),
        })
      } catch (e) {
        last = new Error(`MFP ${method} ${path}: ${e.name === 'TimeoutError' ? 'timed out' : 'network error'}`)
        if (!safeToRepeat) throw last
        if (i + 1 < maxTries) await pause(1000 * 2 ** i)
        continue
      }
      let json = null
      try { json = await res.json() } catch { /* an empty or non-JSON body */ }
      if (res.ok) return json
      last = new MfpError(res.status, json?.error, method, path)
      if (!RETRY_STATUS.has(res.status) || !safeToRepeat || i + 1 >= maxTries) throw last
      const after = Number(res.headers?.get?.('Retry-After'))
      await pause(Math.min(MAX_WAIT_MS, after > 0 ? after * 1000 : 1000 * 2 ** i))
    }
    throw last
  }

  const data = async (...a) => (await request(...a))?.data
  const enc = encodeURIComponent
  return {
    env,
    base,
    /** GETs sent so far (they are the budgeted calls). */
    get getCount() { return gets },
    /** { access_level, account_access }: 'all' also covers accounts added later, 'selected' only those chosen once. */
    key: () => data('GET', '/v1/key'),
    accounts: () => data('GET', '/v1/accounts'),
    account: id => data('GET', `/v1/accounts/${enc(id)}`),
    markets: () => data('GET', '/v1/markets'),
    /** Macro releases; `payout_restricted` and the window say where the news rule for funded accounts applies. */
    calendar: () => data('GET', '/v1/economic-calendar'),
    quote: (marketId, side, size) => data('GET', `/v1/markets/${enc(marketId)}/quote`, { query: { side, size } }),
    /** The order placed with this caller id, in any state, or null. */
    orderByClientId: async id => (await data('GET', '/v1/orders', { query: { client_order_id: id } }))?.[0] ?? null,
    /** The account's newest orders in any state, newest first (the first page). */
    orders: (accountId, limit = 100) => data('GET', '/v1/orders', { query: { account_id: accountId, limit } }),
    workingOrders: accountId => data('GET', '/v1/orders', { query: { account_id: accountId, status: 'working' } }),
    /** Open positions, or with status 'closed' the first page of closed ones. */
    positions: (accountId, status) => data('GET', '/v1/positions', { query: { account_id: accountId, status } }),
    /** The account's newest filled orders, one per execution, newest first (the first page). */
    fills: (accountId, limit = 50) => data('GET', '/v1/fills', { query: { account_id: accountId, limit } }),
    placeOrder: (order, idem, by) => data('POST', '/v1/orders', { body: order, idem, by }),
    /** Cancels a working order; false when it was already filled, canceled or rejected. */
    cancelOrder: async id => {
      try { await request('DELETE', `/v1/orders/${enc(id)}`); return true } catch (e) {
        if (e instanceof MfpError && e.status === 409) return false
        throw e
      }
    },
    closePosition: (positionId, body, idem) => data('POST', `/v1/positions/${enc(positionId)}/close`, { body, idem }),
  }
}
