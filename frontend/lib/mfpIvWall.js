/**
 * IV-wall break on MFP's NAS100 perp through the REST API (lib/mfpClient.js). Used by scripts/mfp-iv-wall.mjs.
 *
 * The levels and sizes are lib/ivWallDesk.js's, unchanged. What this adds is how the frozen rules become orders
 * that rest at MFP, so the bot only has to run at three moments of the session and nothing depends on it in between:
 *
 *   place    09:30 to 15:35 ET (12:55 on a half day): one stop-market entry per wall, each with its stop and
 *            target attached. No trade if NAS100 opened outside its walls; a wall already touched since the open is
 *            dead and gets no order. The two entries are not linked: a long from the upper wall is stopped out
 *            long before the lower wall, so they can never be open together, and "one trade per wall" holds
 *            because an entry that filled is gone.
 *   cancel   15:35: entries that never filled are cancelled. Stops and targets of an open trade stay.
 *   flatten  15:55 (12:55): the same, then an open trade from today's entries is closed at market.
 *
 * Every step can be repeated. An entry carries a caller id built from the session, account and wall
 * (`ivw-2026-12-21-<account number>-U`), and the bot looks that id up before it places, so a rerun never places a
 * second order for a wall. It only touches orders with its own ids, and only closes a NAS100 position opened in
 * today's session on the side of an entry of its own that filled.
 *
 * Differences from the frozen backtest (functions/ml): the open gate and the touched-wall check read NAS100's own
 * minute bars (Hyperliquid xyz:XYZ100, real time) against the shifted walls, not NQ; and both entries rest at once
 * instead of one order moved to the nearer wall every 5 minutes, which gives the same fills. The NQ closes and the
 * minute bars for the gap are one quarterly contract's own (lib/deskContract.js), so there is no roll skip: the
 * switch session trades like any other, and minute bars of another symbol than the closes mean no orders.
 */

import { etDateKey, rthCloseMinute } from './ivWalls'
import { etMinuteOfDay } from './backtest/time'
import { deskPlan, measureGap, sizeFor, isTradingDay } from './ivWallDesk'
import { NAS100_MARKET, MfpError } from './mfpClient'

const RTH_OPEN = 9 * 60 + 30
const ORDER_END = 15 * 60 + 35
/** A run this many minutes before the open waits for 09:30; earlier ones do nothing. */
export const WAIT_WINDOW_MIN = 15
/** The gap may come from a bar this many minutes before 09:29 at most (Yahoo's NQ bars can lag). */
export const GAP_MAX_AGE_MIN = 20
const ORDER_GAP_MS = 700
const WALLS = ['U', 'L']
const WORKING = new Set(['resting', 'pending'])

/** Session minutes (ET): open, last minute for entries, flatten time, close. */
export function sessionClock(key) {
  const close = rthCloseMinute(key)
  const flat = close - 5
  return { open: RTH_OPEN, orderEnd: Math.min(ORDER_END, flat), flat, close }
}

/** What a run at epoch second `now` does: 'closed' (no session today), 'early', 'wait', 'place', 'cancel', 'flatten'. */
export function botPhase(now) {
  const key = etDateKey(now)
  if (!isTradingDay(key)) return 'closed'
  const m = etMinuteOfDay(now)
  const c = sessionClock(key)
  if (m < c.open - WAIT_WINDOW_MIN) return 'early'
  if (m < c.open) return 'wait'
  if (m < c.orderEnd) return 'place'
  if (m < c.flat) return 'cancel'
  return 'flatten'
}

/**
 * Seconds until today's next step time (the open, the end of entries, the flatten) when it is at most
 * WAIT_WINDOW_MIN away, else 0. A run started a few minutes early by a scheduler waits this long, then acts.
 */
export function secondsToNextStep(now) {
  const key = etDateKey(now)
  if (!isTradingDay(key)) return 0
  const c = sessionClock(key)
  const into = ((now % 60) + 60) % 60
  for (const at of [c.open, c.orderEnd, c.flat]) {
    const s = (at - etMinuteOfDay(now)) * 60 - into
    if (s > 0 && s <= WAIT_WINDOW_MIN * 60) return s
  }
  return 0
}

/** Seconds from `now` to the 09:30:00 open of the same ET day (negative after it). */
export const secondsToOpen = now => (RTH_OPEN - etMinuteOfDay(now)) * 60 - (((now % 60) + 60) % 60)

export const clientId = (key, tag, what) => `ivw-${key}-${tag}-${what}`

/**
 * Which walls can still take an order, from NAS100 1m bars ([{ time, open, high, low }]) since the open and the
 * current mid. `nas` is the plan's shifted orders. Returns { blocked } when the bars cannot tell.
 */
export function wallState(nasBars, nas, key, mid, now) {
  const upper = nas.long.entry, lower = nas.short.entry
  const c = sessionClock(key)
  const s = nasBars
    .filter(b => etDateKey(b.time) === key && etMinuteOfDay(b.time) >= c.open && etMinuteOfDay(b.time) < c.close && b.time <= now)
    .sort((a, b) => a.time - b.time)
  const finished = Math.min(etMinuteOfDay(now), c.close) - c.open   // whole minutes since the open
  if (finished >= 1 && (s.length < finished - 2 || !s.length || etMinuteOfDay(s[0].time) !== c.open)) {
    return { blocked: 'the NAS100 minute bars since the open are incomplete' }
  }
  const open = s.length ? s[0].open : mid
  if (!Number.isFinite(open) || !Number.isFinite(mid)) return { blocked: 'no NAS100 price' }
  return {
    open,
    openedOutside: !(open > lower && open < upper),
    used: {
      U: mid >= upper || s.some(b => b.high >= upper),
      L: mid <= lower || s.some(b => b.low <= lower),
    },
  }
}

/** The stop-market entry for one wall, with its stop and target attached. */
export function entryRequest({ key, account, wall, nas, qty, leverage, id = clientId(key, account.tag, wall) }) {
  const o = wall === 'U' ? nas.long : nas.short
  return {
    client_order_id: id,
    type: 'stop_market',
    account_id: account.id,
    market_id: NAS100_MARKET,
    side: wall === 'U' ? 'buy' : 'sell',
    size: qty,
    trigger_price: o.entry,
    leverage,
    margin_mode: 'cross',
    take_profit_price: o.target,
    stop_loss_price: o.stop,
  }
}

/** An entry may sit this far from the current price at most (fraction of the price). */
export const MAX_ENTRY_DISTANCE = 0.08

/**
 * Last check before an entry is sent: why this request must not go out, or null. Catches a wrong level or size
 * from bad inputs, whatever produced it.
 */
export function entryProblem(req, mid, risk) {
  const { side, size, trigger_price: entry, stop_loss_price: stop, take_profit_price: target } = req
  if (![size, entry, stop, target, mid].every(Number.isFinite) || !(size > 0) || !(mid > 0)) return 'a level or the size is not a number'
  const ordered = side === 'buy' ? stop < entry && entry < target && entry > mid : target < entry && entry < stop && entry < mid
  if (!ordered) return 'the entry, stop and target are not in order around the price'
  if (Math.abs(entry - mid) / mid > MAX_ENTRY_DISTANCE) return `the entry is more than ${MAX_ENTRY_DISTANCE * 100}% from the price`
  if (size * Math.abs(entry - stop) > risk * 1.001 + 0.01) return 'the size risks more than the budget'
  return null
}

/** The market close of a whole position (POST /v1/positions/{id}/close). `mid` is the price just observed. */
export function closeRequest(cid, mid) {
  return { client_order_id: cid, type: 'market', expected_price: mid }   // MFP rejects a market close without expected_price
}

/** An entry that MFP rejected is tried again by a later run, under `-2` then `-3`, and then left alone. */
export const MAX_ENTRY_TRIES = 3

/**
 * Today's entry for one wall: `order` is the newest try (null: none yet) and `nextId` the caller id a new try
 * would use, or null when there must not be one (an order exists that was not rejected, or the tries are used up).
 */
export async function findEntry(mfp, key, tag, wall) {
  let order = null
  for (let n = 1; n <= MAX_ENTRY_TRIES; n++) {
    const id = clientId(key, tag, n === 1 ? wall : `${wall}-${n}`)
    const found = await mfp.orderByClientId(id)
    if (!found) return { order, nextId: id }
    order = found
    if (found.status !== 'rejected') break
  }
  return { order, nextId: null }
}

/**
 * Match `wanted` ([{ account: id | account number | name, risk }]) against GET /v1/accounts. Each entry must name
 * exactly one active account.
 */
export function resolveAccounts(list, wanted) {
  const seen = new Set()
  return wanted.map(w => {
    const want = String(w.account ?? '').trim()
    const hits = list.filter(a => a.status === 'active' && [a.id, a.account_number, a.name, a.display_name].includes(want))
    if (hits.length !== 1) throw new Error(`"${want}" matches ${hits.length} active accounts of this key (need exactly 1)`)
    const risk = Number(w.risk)
    if (!(risk > 0)) throw new Error(`"${want}" needs a risk in dollars above 0`)
    const a = hits[0]
    if (seen.has(a.id)) throw new Error(`"${want}" is listed twice`)
    seen.add(a.id)
    return { id: a.id, tag: String(a.account_number).replace(/[^A-Za-z0-9]/g, ''), name: a.display_name || a.name, stage: a.stage, risk }
  })
}

const errText = e => (e instanceof MfpError ? `${e.code ?? `HTTP ${e.status}`}${e.ruleId ? ` (${e.ruleId})` : ''}` : e.message)
const f2 = x => Number(x).toFixed(2)
const etClock = t => new Date(t * 1000).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false })

/**
 * One run of the bot at `nowMs`. `accounts` from resolveAccounts; `loadInputs(nowMs)` gives
 * { closes, vols, feed, nq1m, nas1m, liveSymbol, liveErrors } (lib/deskData.js; the feed and the live ones may be left out).
 * Without `send` nothing is written to MFP: it reads and reports
 * what it would do. `say` gets status lines without prices, `detail` the lines with levels.
 * Returns { phase, key, results: [{ account, wall, action, note }], failures, note, quiet }; `quiet` marks a run
 * that found nothing to do and nothing wrong (not worth a notification).
 */
export async function runIvWall({
  mfp, nowMs, accounts, loadInputs, send = false, leverage, say = () => {}, detail = () => {},
  sleep = ms => new Promise(r => setTimeout(r, ms)),
}) {
  const now = Math.floor(nowMs / 1000)
  const key = etDateKey(now)
  const phase = botPhase(now)
  const out = { phase, key, results: [], failures: 0, note: null, quiet: false }
  const done = (note, quiet = false) => { out.note = note; out.quiet = quiet; say(note); return out }
  // MFP allows one order attempt per account every 0.5 s (a faster one is rejected with `cooldown`).
  let lastAttempt = 0
  const paced = async call => {
    const wait = lastAttempt + ORDER_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    try { return await call() } finally { lastAttempt = Date.now() }
  }
  const add = (account, wall, action, note = '') => {
    out.results.push({ account: account.name, wall, action, note })
    if (action === 'failed') out.failures++
    say(`${account.name} ${wall}: ${action}${note ? ` (${note})` : ''}`)
  }
  if (phase === 'closed') return done(`${key} is not a trading session: nothing to do`, true)
  if (phase === 'early' || phase === 'wait') return done('before the open: nothing to do yet', true)

  if (phase === 'place') {
    const asked = Date.now()
    const { closes, vols, feed = null, nq1m, nas1m, liveSymbol = null, liveErrors = [] } = await loadInputs(nowMs)
    // A slow source can hold the inputs back for a minute: the wall check below needs the time after that wait, or it
    // would leave out the newest bars and miss a wall touched meanwhile.
    const loaded = now + Math.floor((Date.now() - asked) / 1000)
    const plan = deskPlan({
      key, closes, vols, accounts: accounts.map(a => ({ name: a.name, market: 'NAS100', risk: a.risk })),
      gap: measureGap(nq1m, nas1m, key), feed, liveSymbol, liveErrors,
    })
    if (plan.skip) return done(`no trade today: ${plan.skip}`)
    if (plan.warnings.length) { out.failures++; return done(`no orders, the plan needs a look: ${plan.warnings.join(' | ')}`) }
    if (!plan.nas) { out.failures++; return done('no orders: no NAS100 levels') }
    // The plan's gap, not measureGap's: deskPlan drops it when the minute bars are another symbol than the closes.
    const gap = plan.gap
    const gapAge = etDateKey(gap.time) === key ? RTH_OPEN - 1 - etMinuteOfDay(gap.time) : Infinity
    if (gapAge > GAP_MAX_AGE_MIN) { out.failures++; return done(`no orders: the newest NQ − NAS100 gap is from ${etClock(gap.time)} ET, too old`) }
    say(`gap measured at ${etClock(gap.time)} ET${gap.final ? ' (the 09:29 bar)' : ' (the 09:29 bar is not there yet)'}`)

    const quote = await mfp.quote(NAS100_MARKET)
    const ws = wallState(nas1m, plan.nas, key, quote?.mid, loaded)
    if (ws.blocked) { out.failures++; return done(`no orders: ${ws.blocked}`) }
    if (ws.openedOutside) return done('no trade today: NAS100 opened outside the walls')
    const L = plan.nas.long, S = plan.nas.short
    detail(`NAS100 mid ${f2(quote.mid)}, session open ${f2(ws.open)}, gap ${f2(gap.gap)}`)
    detail(`BUY STOP  ${f2(L.entry)}   SL ${f2(L.stop)} (−${f2(L.entry - L.stop)} pts)   TP ${f2(L.target)} (+${f2(L.target - L.entry)} pts)`)
    detail(`SELL STOP ${f2(S.entry)}   SL ${f2(S.stop)} (−${f2(S.stop - S.entry)} pts)   TP ${f2(S.target)} (+${f2(S.entry - S.target)} pts)`)

    for (const account of accounts) {
      const qty = sizeFor({ market: 'NAS100', risk: account.risk }, plan.riskPts).qty
      if (!(qty > 0)) { add(account, '-', 'skipped', 'the stop is too wide for the risk budget'); continue }
      try {
        const existing = {}
        for (const wall of WALLS) existing[wall] = await findEntry(mfp, key, account.tag, wall)
        if (!existing.U.order && !existing.L.order) {
          // First orders of the day on this account: stay out if someone is already trading NAS100 on it by hand.
          const held = (await mfp.positions(account.id)).find(p => p.market_id === NAS100_MARKET && p.status === 'open')
          if (held) { add(account, '-', 'skipped', 'the account already holds a NAS100 position that is not the bot\'s'); continue }
          const manual = (await mfp.workingOrders(account.id)).find(o =>
            o.market_id === NAS100_MARKET && !o.reduce_only && !String(o.client_order_id ?? '').startsWith('ivw-'))
          if (manual) { add(account, '-', 'skipped', 'the account already has a NAS100 entry order that is not the bot\'s'); continue }
        }
        for (const wall of WALLS) {
          const { order: earlier, nextId } = existing[wall]
          if (earlier && !nextId) {
            add(account, wall, earlier.status === 'rejected' ? 'failed' : 'exists', earlier.status === 'rejected' ? `rejected ${MAX_ENTRY_TRIES} times: ${earlier.reject_reason ?? ''}` : earlier.status)
            continue
          }
          if (ws.used[wall]) { add(account, wall, 'dead', 'the wall was already touched this session'); continue }
          const req = entryRequest({ key, account, wall, nas: plan.nas, qty, leverage, id: nextId })
          const retry = earlier ? `, after a rejected try (${earlier.reject_reason ?? 'no reason given'})` : ''
          const problem = entryProblem(req, quote.mid, account.risk)
          if (problem) { add(account, wall, 'failed', `not sent: ${problem}`); continue }
          if (!send) { add(account, wall, 'would place', `${req.side} stop, ${qty} units${retry}`); continue }
          try {
            // The idempotency key is per run: a repeat inside this call is safe, and a later run is stopped by the
            // caller id instead (MFP answers 409 for an id that exists).
            const order = await paced(() => mfp.placeOrder(req, `${req.client_order_id}-${now}`))
            add(account, wall, order.status === 'rejected' ? 'failed' : 'placed', `${req.side} stop, ${qty} units, ${order.status}${order.reject_reason ? `: ${order.reject_reason}` : ''}${retry}`)
          } catch (e) {
            if (e instanceof MfpError && e.status === 409) add(account, wall, 'exists', 'placed by another run')
            else add(account, wall, 'failed', errText(e))
          }
        }
      } catch (e) {
        add(account, '-', 'failed', errText(e))
      }
    }
    out.quiet = out.results.every(r => r.action === 'exists')
    return out
  }

  // cancel / flatten
  const sessionOpenMs = (now - (etMinuteOfDay(now) - RTH_OPEN) * 60 - (now % 60)) * 1000
  let mid
  for (const account of accounts) {
    try {
      const filledSides = new Set()
      for (const wall of WALLS) {
        const { order } = await findEntry(mfp, key, account.tag, wall)
        if (!order) continue
        if (order.status === 'filled') filledSides.add(wall === 'U' ? 'long' : 'short')
        if (!WORKING.has(order.status)) continue
        if (!send) { add(account, wall, 'would cancel', 'entry not filled'); continue }
        add(account, wall, (await paced(() => mfp.cancelOrder(order.id))) ? 'canceled' : 'exists', 'entry not filled')
      }
      if (phase !== 'flatten' || !filledSides.size) continue
      const pos = (await mfp.positions(account.id)).find(p =>
        p.market_id === NAS100_MARKET && p.status === 'open' && filledSides.has(p.side) && p.opened_at >= sessionOpenMs)
      if (!pos) continue
      if (!send) { add(account, '-', 'would close', `${pos.side} ${pos.size} units at market`); continue }
      mid ??= (await mfp.quote(NAS100_MARKET))?.mid
      if (!(mid > 0)) throw new Error('no NAS100 quote for the close')
      // A new id per run: a close that MFP rejected must not block the next run's close, and a second close of the
      // same position can only reduce it.
      const cid = clientId(key, account.tag, `flat-${now}`)
      const order = await paced(() => mfp.closePosition(pos.id, closeRequest(cid, mid), cid))
      add(account, '-', order.status === 'rejected' ? 'failed' : 'closed', `${pos.side} ${pos.size} units, ${order.status}`)
    } catch (e) {
      add(account, '-', 'failed', errText(e))
    }
  }
  if (!out.results.length) return done(phase === 'flatten' ? 'nothing open and nothing resting' : 'no unfilled entries', true)
  return out
}

const usd = x => `${x < 0 ? '-' : ''}$${f2(Math.abs(x))}`
const pts = x => `${f2(Math.abs(x))} pts`
/** ET time to the second of an MFP timestamp (milliseconds; the docs do not say so, the live answers are). */
const etTime = ms => new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
/** " (stop trigger 27345.75, 5.75 pts worse)": how a fill compares with the price it was meant to get. */
function slip(side, fill, ref, what) {
  if (!Number.isFinite(fill) || !Number.isFinite(ref)) return ''
  const worse = side === 'buy' ? fill - ref : ref - fill
  return ` (${what} ${f2(ref)}, ${Math.abs(worse) < 0.005 ? 'no slippage' : `${pts(worse)} ${worse > 0 ? 'worse' : 'better'}`})`
}
function attached(o) {
  const leg = (px, name) => (Number.isFinite(px) ? `${name} ${f2(px)} (${pts(px - o.trigger_price)})` : `NO ${name.toUpperCase()}`)
  return `attached ${leg(o.attached_stop_loss_price, 'stop')}, ${leg(o.attached_take_profit_price, 'target')}`
}

/**
 * Session `key` on one account ({ id, tag }) for the `status` command, as text lines WITH prices. Reads only: the
 * two entries and their attached exits, every NAS100 fill since the entries were placed with its slippage, each
 * closed NAS100 trade with its net dollars (price, fees and funding: this is what the balance moves by, the fills
 * alone leave the funding out), and for an open position whether its stop and target really rest at MFP.
 */
export async function sessionReport(mfp, account, key) {
  const lines = []
  const filled = []
  for (const wall of WALLS) {
    const { order: o } = await findEntry(mfp, key, account.tag, wall)
    if (!o) continue
    const head = `${wall} entry: ${o.side} ${o.size} units, ${o.status}`
    if (o.status === 'filled') {
      filled.push(o)
      lines.push(`${head} ${etTime(o.settled_at)} ET at ${f2(o.fill_price)}${slip(o.side, o.fill_price, o.trigger_price, 'trigger')}, fee ${usd(o.fee ?? 0)}`)
    } else if (WORKING.has(o.status)) lines.push(`${head} at ${f2(o.trigger_price)}; ${attached(o)}`)
    else lines.push(`${head}${o.reject_reason ? ` (${o.reject_reason})` : ''}`)
  }

  const open = (await mfp.positions(account.id)).filter(p => p.market_id === NAS100_MARKET && p.status === 'open')

  if (filled.length) {
    const entryIds = new Set(filled.map(o => o.id))
    const since = Math.min(...filled.map(o => o.requested_at))
    const fills = (await mfp.fills(account.id))
      .filter(f => f.market_id === NAS100_MARKET && (f.settled_at ?? f.requested_at) >= since)
      .reverse()   // oldest first
    for (const f of fills) {
      if (entryIds.has(f.id)) continue
      const bot = String(f.client_order_id ?? '').startsWith(clientId(key, account.tag, 'flat-'))
      const what = f.bracket_role === 'stop_loss' ? 'stop loss' : f.bracket_role === 'take_profit' ? 'take profit'
        : bot ? 'bot close' : entryIds.has(f.partial_fill_root_order_id) ? 'rest of an entry' : 'order that is not the bot\'s'
      const ref = f.bracket_role ? slip(f.side, f.fill_price, f.trigger_price, 'trigger') : bot ? slip(f.side, f.fill_price, f.expected_price, 'price when sent') : ''
      lines.push(`${what}: ${f.side} ${f.size} units, filled ${etTime(f.settled_at ?? f.requested_at)} ET at ${f2(f.fill_price)}${ref}, fee ${usd(f.fee ?? 0)}`)
    }
    for (const p of await mfp.positions(account.id, 'closed')) {
      if (p.market_id !== NAS100_MARKET || p.opened_at < since) continue
      const fees = p.fees ?? 0, funding = p.funding ?? 0
      lines.push(`closed trade: ${p.side} ${p.size} units, ${f2(p.entry_price)} to ${f2(p.exit_price)}, net ${usd(p.realized_pnl - fees + funding)} (price ${usd(p.realized_pnl)}, fees ${usd(-fees)}, funding ${usd(funding)})`)
    }
  }

  if (open.length) {
    const exits = (await mfp.workingOrders(account.id)).filter(o => o.market_id === NAS100_MARKET && o.reduce_only)
    for (const p of open) {
      lines.push(`open position: ${p.side} ${p.size} units from ${f2(p.entry_price)}`)
      for (const [role, name] of [['stop_loss', 'stop'], ['take_profit', 'target']]) {
        const legs = exits.filter(o => o.bracket_role === role && o.side === (p.side === 'long' ? 'sell' : 'buy'))
        if (!legs.length) lines.push(`NO ${name.toUpperCase()} RESTING for this position`)
        for (const o of legs) {
          const px = o.trigger_price ?? o.limit_price
          lines.push(`${name}: ${o.side} ${o.size} units at ${f2(px)} (${pts(px - p.entry_price)} from the entry), ${o.status}`)
        }
      }
    }
  }
  return lines
}
