/**
 * Keeps MyFundedPerps accounts from being closed for inactivity. Run by scripts/mfp-keepalive.mjs.
 *
 * MFP fails an evaluation after 30 calendar days without an executed trade and a funded account after 7 (Terms section 5).
 * Resting orders, open positions, liquidations and automatic close-outs do not count. So when an account has gone so long
 * without a trade that LEAD_DAYS or less are left, this places the smallest trade MFP takes: about $11 to $14 of ETH bought
 * at market, with a stop and a target 1% away that rest at MFP. It ends by itself and wins or loses about 12 cents.
 *
 * It is not sold again right away on purpose: MFP forbids transactions that "economically cancel one another for the purpose
 * of [...] satisfying account requirements" (FAQ, wash trading). This is one small trade with its own risk.
 *
 * Crypto because it trades around the clock, and not NAS100 because a position there would keep the IV-wall bot out of the
 * account (lib/mfpIvWall.js). Always a buy, never in a market where one of the accounts is short: opposite positions across
 * accounts are forbidden. Any other trade on an account restarts its clock too, so an account that trades gets none of these.
 *
 * Counted on the safe side: only fills that open or add to a position restart the clock (MFP does not say whether an exit
 * does), and MFP's holiday pause (December 15, 2026 to January 5, 2027) is ignored, because its Terms do not mention it.
 */

import { secondsToNextStep } from './mfpIvWall'
import { MfpError } from './mfpClient'

const DAY = 86_400_000
export const WINDOW_DAYS = { evaluation: 30, funded: 7 }
/** A trade is due with this many days left: enough for several runs to fail, over a weekend too. */
export const LEAD_DAYS = { evaluation: 7, funded: 3 }
/** The first one that is open and free on the account is used. */
export const MARKETS = ['binance|ETHUSDT', 'binance|SOLUSDT']
export const EXIT_DISTANCE = 0.01
/** More dollars than this is a wrong price or a changed minimum: no order. */
export const MAX_USD = 30
export const MAX_TRIES = 3
const WORKING = new Set(['pending', 'resting'])

/** When the account last traded (or was created), when MFP would close it, and whether a trade is due. Times in ms. */
export function inactivity(account, fills, now) {
  const window = WINDOW_DAYS[account.stage]
  if (!window || !(account.created_at > 0)) throw new Error(`cannot tell the inactivity limit (stage "${account.stage}")`)
  const opening = fills.filter(f => !f.reduce_only && f.type !== 'liquidation' && f.type !== 'close_out')
  const last = Math.max(account.created_at, ...opening.map(f => f.settled_at ?? f.requested_at))
  const daysLeft = (last + window * DAY - now) / DAY
  return { last, daysLeft, due: daysLeft <= LEAD_DAYS[account.stage] }
}

/** The smallest buy of a market (an entry of GET /v1/markets) at `mid`, a tenth above MFP's minimum, with its exits. */
export function keepAliveRequest({ account, market, mid, id }) {
  const step = 10 ** market.size_decimals
  const size = Math.max(Math.ceil((market.min_notional * 1.1 * step) / mid - 1e-9) / step, market.min_size)
  if (!(mid > 0) || !(size * mid >= market.min_notional) || size * mid > MAX_USD) throw new Error(`no order: ${size} ${market.symbol} is not a smallest trade`)
  const px = x => Number(x.toFixed(2))
  return {
    client_order_id: id, type: 'market', account_id: account.id, market_id: market.market_id, side: 'buy', size,
    expected_price: mid, leverage: 1, margin_mode: 'cross',
    take_profit_price: px(mid * (1 + EXIT_DISTANCE)), stop_loss_price: px(mid * (1 - EXIT_DISTANCE)),
  }
}

/** An IV-wall step is less than 13 minutes away or 2 minutes past: MFP takes one order per account every half second. */
export const nearBotStep = now => secondsToNextStep(Math.floor(now / 1000) - 120) > 0

const errText = e => (e instanceof MfpError ? `${e.code ?? `HTTP ${e.status}`}${e.ruleId ? ` (${e.ruleId})` : ''}` : e.message)
const label = a => `${a.display_name || a.name} …${String(a.account_number).slice(-4)}`

/**
 * One run over every active account of the key. Without `send` nothing is written to MFP. Can be repeated: an account is
 * left alone once its trade shows in the fills, and there is at most one trade per account and UTC day whatever they show.
 * Returns { results: [{ account, action, note }], failures, quiet, warning }; quiet = no trade was due and nothing is wrong,
 * warning = accounts this key cannot see may be running out unnoticed.
 */
export async function runKeepAlive({ mfp, now = Date.now(), send = false, say = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const out = { results: [], failures: 0, quiet: true, warning: null }
  const add = (account, action, note) => {
    out.results.push({ account: label(account), action, note })
    if (action === 'failed') out.failures++
    if (action !== 'ok' && action !== 'later') out.quiet = false
    say(`${label(account)}: ${action} (${note})`)
  }
  const key = await mfp.key()
  if (key.access_level === 'read_only') throw new Error('this key is read-only, it cannot trade')
  if (key.account_access !== 'all') say(out.warning = 'this key covers selected accounts only: others, and a funded account you get later, are NOT looked after')
  const accounts = (await mfp.accounts()).filter(a => a.status === 'active')
  if (!accounts.length) say('no active account')

  let markets, shorts
  for (const account of accounts) {
    try {
      const { last, daysLeft, due } = inactivity(account, await mfp.fills(account.id), now)
      const since = `last trade ${new Date(last).toISOString().slice(0, 10)}, ${daysLeft.toFixed(1)} days left`
      if (!due) { add(account, 'ok', since); continue }
      if (nearBotStep(now)) { add(account, 'later', `${since}; an IV-wall step is near, the next run trades`); continue }

      const base = `kpa-${new Date(now).toISOString().slice(0, 10)}-${String(account.account_number).replace(/[^A-Za-z0-9]/g, '')}`
      let id = null, earlier = null
      for (let n = 1; n <= MAX_TRIES && !id; n++) {
        const order = await mfp.orderByClientId(`${base}-${n}`)
        if (!order) id = `${base}-${n}`
        else { earlier = order; if (order.status === 'filled' || WORKING.has(order.status)) break }
      }
      if (!id) { add(account, 'failed', `${since}; today's order is ${earlier.status}${earlier.reject_reason ? `: ${earlier.reject_reason}` : ''}, look at the account`); continue }

      markets ??= await mfp.markets()
      if (!shorts) {
        const all = []
        for (const a of accounts) all.push(...await mfp.positions(a.id))
        shorts = new Set(all.filter(p => p.side === 'short').map(p => p.market_id))
      }
      const busy = new Set([...await mfp.positions(account.id), ...await mfp.workingOrders(account.id)].map(x => x.market_id))
      const market = MARKETS.map(m => markets.find(x => x.market_id === m)).find(m => m && m.trading_enabled !== false && !busy.has(m.market_id) && !shorts.has(m.market_id))
      if (!market) { add(account, 'failed', `${since}; ETH and SOL are both closed or in use, trade by hand`); continue }

      const req = keepAliveRequest({ account, market, mid: (await mfp.quote(market.market_id))?.mid, id })
      const what = `${req.size} ${market.symbol}, about $${(req.size * req.expected_price).toFixed(0)}, stop and target 1% away`
      if (!send) { add(account, 'would trade', `${since}; buy ${what}`); continue }
      // The idempotency key is per run: MFP answers a refused one the same way for good. The caller id stops a second order.
      let order = await mfp.placeOrder(req, `${id}-${Math.floor(now / 1000)}`)
      for (let n = 0; n < 6 && WORKING.has(order.status); n++) { await sleep(1000); order = await mfp.orderByClientId(id) ?? order }
      if (order.status === 'filled') add(account, 'traded', `bought ${what}; the ${WINDOW_DAYS[account.stage]} days start again`)
      else add(account, 'failed', `${since}; the order is ${order.status}${order.reject_reason ? `: ${order.reject_reason}` : ''}`)
    } catch (e) { add(account, 'failed', errText(e)) }
  }
  return out
}
