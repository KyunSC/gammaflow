/**
 * Forward log of the NQ IV-wall break: what the morning's orders were, and what they would have filled at.
 * Pure functions; scripts/iv-forward-log.mjs fetches, reads and writes.
 *
 * Two things separate this from functions/ml/iv_wall_paper.py, which replays the chart's 5-minute bars afterwards:
 *   * The orders are saved BEFORE the 09:30 open and the day is scored on those saved prices, so nothing known later
 *     can move a level. A session whose orders were only worked out afterwards is marked `late` and kept out of the
 *     headline numbers.
 *   * Fills follow the backtest's own engine (functions/ml/research_loop_nq/eval/engine.py) on 1-minute bars: a
 *     target needs a tick traded through it, the stop wins a minute that touches both, an entry minute can stop the
 *     trade out but not reach the target, and everything is flat at the open of the last 5-minute bar.
 *
 * Both start times are scored. `live` rests orders from 09:30 (what the desk and the bot do since 2026-11-12);
 * `frozen` starts at 09:35, the rule the +0.115R backtest measured. They differ when a wall trades in the first five
 * minutes, and in the rare five minutes that run from nearer one wall all the way to the other (see RULES).
 *
 * Costs per MNQ, in ticks of slippage plus commission (research_loop_nq/eval/config.py):
 *   base  what the backtest charged: 1 tick on a stop entry, a stop-out and the 15:55 exit, none on a target,
 *         $0.50 a side.
 *   real  a stop entry or stop-out instead costs the distance past the stop price that fill_study measured on NQ at that
 *         time of day (the mean of research_loop_nq/eval/stop_slip_pmf.json; a test keeps the two equal). The rest is
 *         as in base. The backtest's stress costs add that distance ON TOP of its tick, so they are higher than this.
 */

import { etDateKey, rthCloseMinute } from './ivWalls'
import { etMinuteOfDay } from './backtest/time'
import { nqOrders, isTradingDay, NQ_TICK, MNQ_POINT_VALUE } from './ivWallDesk'

const RTH_OPEN = 9 * 60 + 30
const LAST_ORDER_SLOT = 72            // the order placed at 15:30 lives through the 15:30-15:35 bar
const SLOT_MIN = 5
export const COMMISSION = 0.5         // $ per MNQ per side, all in
/**
 * `firstSlot`: the first 5-minute slot an order may fill in. `both`: both walls rest at once, as the desk and the bot
 * place them; otherwise one order rests at the nearer untouched wall and is replaced on each 5-minute close, as in the
 * backtest. The walls are 2 sigma apart, so that only matters when NQ goes from nearer one wall to touching the other
 * (1 sigma or more) between two 5-minute closes: `live` takes that trade, and for `frozen` the wall is dead.
 */
export const RULES = { live: { firstSlot: 0, both: true }, frozen: { firstSlot: 1, both: false } }
/** The backtest this log is compared with: NQ 2022-01 to 2026-08-14, one look (CLOSED_IDEAS.md, IV-wall break grid). */
export const BACKTEST = { meanR: 0.115, sdR: 1.02, trades: 392, perYear: 85 }

// Mean ticks between an NQ stop order's price and its fill, by ET minute: [from, to, ticks].
export const STOP_TICKS = [
  [570, 600, 1.758], [600, 605, 2.257], [605, 840, 1.189], [840, 845, 1.544], [845, 955, 1.186],
]
const stopTicks = m => (STOP_TICKS.find(([a, b]) => m >= a && m < b) ?? STOP_TICKS.at(-1))[2]

const round = (x, n = 2) => Math.round(x * 10 ** n) / 10 ** n
const addDay = (key, n = 1) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10)

/** Epoch second of ET minute `m` on date `key`. */
export function etEpoch(key, m) {
  const [y, mo, d] = key.split('-').map(Number)
  const guess = Date.UTC(y, mo - 1, d, 0, m) / 1000
  for (const h of [4, 5]) {
    const t = guess + h * 3600
    if (etDateKey(t) === key && etMinuteOfDay(t) === m) return t
  }
  throw new Error(`no ET minute ${m} on ${key}`)
}

/** Trading days from `from` through `to` (ET date keys, both included). */
export function tradingDays(from, to) {
  const out = []
  for (let d = from; d <= to; d = addDay(d)) if (isTradingDay(d)) out.push(d)
  return out
}

/** True when session `key` closed at least `slackMin` minutes before epoch second `now`. */
export const finished = (key, now, slackMin = 20) => now >= etEpoch(key, rthCloseMinute(key)) + slackMin * 60

// ---------------------------------------------------------------- orders

export const PLAN_COLS = ['date', 'made_at', 'when', 'symbol', 'prior_close', 'prior_close_date', 'vxn', 'vxn_date', 'sigma',
  'upper', 'lower', 'buy_stop', 'buy_sl', 'buy_tp', 'sell_stop', 'sell_sl', 'sell_tp', 'half_day', 'warnings', 'code']

/**
 * One plans.csv row from lib/ivWallDesk.js deskPlan's result. `madeAt` is an epoch second. Throws when the plan has no
 * orders: here that only ever means data is missing (the rule itself skips no session), so there is nothing to save.
 */
export function planRow(plan, madeAt, code = '') {
  if (plan.skip) throw new Error(plan.skip)
  const w = plan.walls, o = nqOrders(w)
  return {
    date: plan.key, made_at: new Date(madeAt * 1000).toISOString(),
    when: madeAt < etEpoch(plan.key, RTH_OPEN) ? 'pre' : 'late', symbol: plan.symbol ?? '',
    prior_close: round(w.pc), prior_close_date: w.pcDate, vxn: round(w.vol), vxn_date: w.volDate, sigma: round(w.sigma, 4),
    upper: round(w.upper, 4), lower: round(w.lower, 4),
    buy_stop: o.long.entry, buy_sl: o.long.stop, buy_tp: o.long.target,
    sell_stop: o.short.entry, sell_sl: o.short.stop, sell_tp: o.short.target,
    half_day: plan.halfDay ? 'yes' : '', warnings: plan.warnings.join(' | '), code,
  }
}

const LEVELS = PLAN_COLS.filter(c => !['made_at', 'code'].includes(c))
/** True when two plan rows would place the same orders for the same reasons (only the time and code differ). */
export const samePlan = (a, b) => !!a && !!b && LEVELS.every(c => String(a[c] ?? '') === String(b[c] ?? ''))

/** The orders a session is scored on: the last ones saved before its open, else the first saved after it. */
export function planFor(plans, key) {
  const mine = plans.filter(p => p.date === key)
  return mine.filter(p => p.when === 'pre').at(-1) ?? mine.find(p => p.when === 'late') ?? null
}

// ---------------------------------------------------------------- bars

/** `key`'s RTH bars out of columns { time, open, high, low, close }, as [{ m, slot, o, h, l, c, t }] in time order. */
export function rthBars(cols, key) {
  const close = rthCloseMinute(key)
  const seen = new Map()
  cols.time.forEach((t, i) => {
    if (etDateKey(t) !== key) return
    const m = etMinuteOfDay(t)
    if (m < RTH_OPEN || m >= close) return
    seen.set(m, { m, slot: Math.floor((m - RTH_OPEN) / SLOT_MIN), t, o: cols.open[i], h: cols.high[i], l: cols.low[i], c: cols.close[i] })
  })
  return [...seen.values()].sort((a, b) => a.m - b.m)
}

/** Why these RTH bars can't score session `key` (null: they can): a late start, an early end, or a hole. */
export function barsProblem(bars, key, step) {
  if (!bars.length) return 'no bars'
  const close = rthCloseMinute(key)
  if (bars[0].m !== RTH_OPEN) return 'no 09:30 bar'
  if (bars.at(-1).m < close - SLOT_MIN) return 'the bars stop early'
  const slack = Math.max(step, 3)     // up to two quiet minutes in a row can have no trade
  const hole = bars.findIndex((b, i) => i && b.m - bars[i - 1].m > slack)
  if (hole > 0) return `no bars from ${clock(bars[hole - 1].m + step)} to ${clock(bars[hole].m)}`
  return null
}

/** How many 5-minute bars have a high or low more than `tol` points from the 1-minute bars inside them. */
export function barMismatch(bars1, bars5, tol = 2 * NQ_TICK) {
  const by = new Map()
  for (const b of bars1) {
    const x = by.get(b.slot) ?? { h: -Infinity, l: Infinity }
    by.set(b.slot, { h: Math.max(x.h, b.h), l: Math.min(x.l, b.l) })
  }
  return bars5.filter(b => by.has(b.slot) && (Math.abs(by.get(b.slot).h - b.h) > tol || Math.abs(by.get(b.slot).l - b.l) > tol)).length
}

const clock = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

// ---------------------------------------------------------------- fills

/** Exit on one bar or null: { kind, px }. `o` is the bar open, or the fill on the entry bar (engine.check_bar). */
function exitOn(o, b, side, stop, target, allowTarget) {
  if (side > 0 ? o <= stop : o >= stop) return { kind: 'stop', px: o }
  if (side > 0 ? b.l <= stop : b.h >= stop) return { kind: 'stop', px: stop }
  if (allowTarget && (side > 0 ? b.h >= target + NQ_TICK : b.l <= target - NQ_TICK)) return { kind: 'target', px: target }
  return null
}

/**
 * The break trades of one session on its RTH bars (1m or 5m, from rthBars), by the backtest engine's rules.
 * `plan` has the plans.csv fields as numbers; `rule` is one of RULES. Returns { openedOutside, trades: [{ side, wall,
 * entryT, entryM, entry, stop, target, exitT, exitM, exit, kind, riskPts }] } where entry and exit are the prices
 * before slippage. A wall touched while a trade is open is dead for the day.
 */
export function simulate(bars, plan, key, rule) {
  const { upper: U, lower: L } = plan
  if (!(bars[0].o > L && bars[0].o < U)) return { openedOutside: true, trades: [] }
  const flatSlot = (rthCloseMinute(key) - SLOT_MIN - RTH_OPEN) / SLOT_MIN
  const order = {
    U: { side: 1, px: plan.buy_stop, stop: plan.buy_sl, target: plan.buy_tp },
    L: { side: -1, px: plan.sell_stop, stop: plan.sell_sl, target: plan.sell_tp },
  }
  const slots = new Map()
  for (const b of bars) slots.set(b.slot, [...(slots.get(b.slot) ?? []), b])
  const used = { U: false, L: false }, touched = { U: false, L: false }
  const trades = []
  let pos = null
  let ref = bars[0].o
  const close = (b, kind, px) => {
    trades.push({ ...pos, exitT: b.t, exitM: b.m, exit: px, kind, riskPts: Math.max(Math.abs(pos.entry - pos.stop), NQ_TICK) })
    pos = null
  }
  for (const [slot, group] of slots) {
    if (slot >= flatSlot) {
      if (pos) close(group[0], 'flat', group[0].o)
      break
    }
    const open = ['U', 'L'].filter(w => !used[w] && slot >= rule.firstSlot && slot <= LAST_ORDER_SLOT)
    let resting = pos ? [] : open
    if (!rule.both) {
      const gap = w => (w === 'U' ? U - ref : ref - L)
      resting = resting.filter(w => gap(w) > 0).sort((a, b) => gap(a) - gap(b)).slice(0, 1)
    }
    for (const b of group) {
      if (pos) {
        const out = exitOn(b.o, b, pos.side, pos.stop, pos.target, true)
        if (out) close(b, out.kind, out.px)
      } else {
        if (rule.both) resting = open.filter(w => !used[w])
        const hit = resting.filter(w => (w === 'U' ? b.h >= order.U.px : b.l <= order.L.px))
          .sort((x, y) => Math.abs(order[x].px - b.o) - Math.abs(order[y].px - b.o))[0]
        if (hit) {
          const { side, px, stop, target } = order[hit]
          const entry = side > 0 ? Math.max(b.o, px) : Math.min(b.o, px)
          pos = { side, wall: hit, entryT: b.t, entryM: b.m, entry, stop, target }
          resting = []
          const out = exitOn(entry, b, side, stop, target, entry === b.o)
          if (out) close(b, out.kind, out.px)
        }
      }
      if (b.h >= U) touched.U = true
      if (b.l <= L) touched.L = true
      if (rule.both) Object.assign(used, touched)
    }
    Object.assign(used, touched)
    ref = group.at(-1).c
  }
  if (pos) close(bars.at(-1), 'flat', bars.at(-1).c)
  return { openedOutside: false, trades }
}

/** Fill prices, dollars per MNQ and R of a trade from simulate(), at 'base' or 'real' costs. */
export function price(t, costs) {
  const stopSlip = m => (costs === 'real' ? stopTicks(m) : 1)
  const slipIn = stopSlip(t.entryM)
  const slipOut = t.kind === 'target' ? 0 : t.kind === 'stop' ? stopSlip(t.exitM) : 1
  const fillIn = t.entry + t.side * slipIn * NQ_TICK
  const fillOut = t.exit - t.side * slipOut * NQ_TICK
  const usd = t.side * (fillOut - fillIn) * MNQ_POINT_VALUE - 2 * COMMISSION
  return { fillIn, fillOut, usd, r: usd / (t.riskPts * MNQ_POINT_VALUE) }
}

// ---------------------------------------------------------------- rows

export const SESSION_COLS = ['date', 'when', 'orders_saved_at', 'symbol', 'warned', 'bars', 'bar_mismatch', 'result', 'live_trades', 'live_r',
  'frozen_trades', 'frozen_r', 'logged_at']
export const TRADE_COLS = ['date', 'when', 'rule', 'side', 'entry_et', 'order_price', 'entry_fill', 'stop', 'target', 'exit_et',
  'exit_kind', 'exit_fill', 'risk_pts', 'r_gross', 'r_base', 'r_real', 'usd_per_mnq', 'bars']

/**
 * { session, trades } rows for one finished session. `bars` from rthBars, `barSize` '1m' | '5m', `mismatch` from
 * barMismatch. A trade both start times take is one row with rule `both`. `warned` marks orders that came with a data
 * warning (plans.csv has the text): they count, but the MFP bot places nothing when it sees the same warning.
 */
export function scoreSession({ plan, bars = [], barSize = '', mismatch = '', loggedAt }) {
  const session = {
    date: plan.date, when: plan.when, orders_saved_at: plan.made_at, symbol: plan.symbol,
    warned: plan.warnings ? 'yes' : '', bars: barSize, bar_mismatch: mismatch,
    result: '', live_trades: 0, live_r: 0, frozen_trades: 0, frozen_r: 0, logged_at: new Date(loggedAt * 1000).toISOString(),
  }
  const p = { ...plan }
  for (const c of ['upper', 'lower', 'buy_stop', 'buy_sl', 'buy_tp', 'sell_stop', 'sell_sl', 'sell_tp']) p[c] = Number(plan[c])
  const rows = new Map()
  let outside = false
  for (const [name, rule] of Object.entries(RULES)) {
    const { openedOutside, trades } = simulate(bars, p, plan.date, rule)
    outside = openedOutside
    for (const t of trades) {
      const id = `${t.wall}|${t.entryT}|${t.exitT}|${t.exit}`
      const base = price(t, 'base'), real = price(t, 'real')
      session[`${name}_trades`] += 1
      session[`${name}_r`] += real.r
      const hit = rows.get(id)
      if (hit) { hit.rule = 'both'; continue }
      rows.set(id, {
        date: plan.date, when: plan.when, rule: name, side: t.side > 0 ? 'long' : 'short', entry_et: clock(t.entryM),
        order_price: t.side > 0 ? p.buy_stop : p.sell_stop, entry_fill: round(real.fillIn), stop: t.stop, target: t.target,
        exit_et: clock(t.exitM), exit_kind: t.kind, exit_fill: round(real.fillOut), risk_pts: round(t.riskPts),
        r_gross: round(t.side * (t.exit - t.entry) / t.riskPts, 3), r_base: round(base.r, 3), r_real: round(real.r, 3),
        usd_per_mnq: round(real.usd), bars: barSize,
      })
    }
  }
  session.live_r = round(session.live_r, 3)
  session.frozen_r = round(session.frozen_r, 3)
  const touched = bars.some(b => b.h >= p.upper || b.l <= p.lower)     // also after the last order, or short of its tick
  session.result = outside ? 'opened outside the walls' : rows.size ? 'traded' : touched ? 'wall touched, no fill' : 'no wall touched'
  return { session, trades: [...rows.values()].sort((a, b) => (a.entry_et < b.entry_et ? -1 : 1)) }
}

// ---------------------------------------------------------------- summary

/** Trades needed to tell a mean of `meanR` from zero (one-sided 5%, 80% power). */
export const tradesNeeded = (meanR = BACKTEST.meanR, sdR = BACKTEST.sdR) => Math.ceil(((1.645 + 0.842) * sdR / meanR) ** 2)

export function stats(rs) {
  const n = rs.length
  const mean = n ? rs.reduce((s, x) => s + x, 0) / n : NaN
  const sd = n > 1 ? Math.sqrt(rs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : NaN
  return { n, mean, total: n ? mean * n : 0, win: n ? rs.filter(x => x > 0).length / n : NaN, half: n > 1 ? 1.96 * sd / Math.sqrt(n) : NaN }
}

const signed = (x, d = 2) => (Number.isFinite(x) ? `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(d)}` : '–')

/** The log folder's README: running totals, what they can and can't show, and the last trades. */
export function summaryMarkdown({ plans = [], sessions, trades, waiting = [], updated }) {
  const pre = sessions.filter(s => s.when === 'pre'), late = sessions.length - pre.length
  const warned = pre.filter(s => s.warned === 'yes').map(s => s.date)
  const known = new Set([...sessions, ...waiting].map(s => s.date))
  const ahead = [...new Set(plans.filter(p => p.when === 'pre').map(p => p.date))].filter(d => !known.has(d))
  const need = tradesNeeded()
  const line = (label, rule) => {
    const rows = trades.filter(t => t.when === 'pre' && (t.rule === 'both' || t.rule === rule))
    const s = stats(rows.map(t => Number(t.r_real))), b = stats(rows.map(t => Number(t.r_base)))
    const range = s.n >= 20 ? `${signed(s.mean - s.half)} to ${signed(s.mean + s.half)}` : 'after 20 trades'
    return `| ${label} | ${s.n} | ${s.n ? `${Math.round(s.win * 100)}%` : '–'} | ${signed(s.mean, 3)} | ${signed(b.mean, 3)} | ${range} | ${signed(s.total)} |`
  }
  const out = [
    '# IV wall forward log', '',
    `Updated ${updated}. ${pre.length} session${pre.length === 1 ? '' : 's'} scored on orders saved before the open`
      + `${late ? `, ${late} worked out afterwards (marked \`late\`, not counted below)` : ''}.`
      + `${warned.length ? ` Orders with a data warning (they count here; the MFP bot places none when it sees the same warning): ${warned.slice(-10).join(', ')}.` : ''}`
      + `${ahead.length ? ` Orders saved, session not over yet: ${ahead.join(', ')}.` : ''}`, '',
    '| Orders from | Trades | Win | Mean R, realistic fills | Mean R, backtest costs | 95% range | Total R |', '|---|---|---|---|---|---|---|',
    line('09:30 (the desk\'s orders)', 'live'), line('09:35 (the backtested rule)', 'frozen'), '',
    `The backtest made ${signed(BACKTEST.meanR, 3)}R a trade on ${BACKTEST.trades} trades. Telling that from zero takes about ${need} trades, `
      + `roughly ${Math.round(need / BACKTEST.perYear)} years at ${BACKTEST.perYear} a year, so a good or bad month here is not a verdict. `
      + 'This log can show much sooner whether your real fills match the modelled ones.', '',
  ]
  if (waiting.length) out.push(`Not scored: ${waiting.map(w => `${w.date} (${w.why})`).join(', ')}.`, '')
  const last = trades.slice(-15).reverse()
  if (last.length) {
    out.push('## Last trades', '', '| Date | Side | In | Fill | Out | Fill | Exit | R |', '|---|---|---|---|---|---|---|---|')
    for (const t of last) {
      const tag = [t.rule === 'both' ? '' : `${t.rule === 'live' ? '09:30' : '09:35'} rule only`, t.when === 'late' ? 'late' : ''].filter(Boolean).join(', ')
      out.push(`| ${t.date}${tag ? ` (${tag})` : ''} | ${t.side} | ${t.entry_et} | ${t.entry_fill} | ${t.exit_et} | ${t.exit_fill} | ${t.exit_kind} | ${signed(Number(t.r_real))} |`)
    }
    out.push('')
  }
  out.push('Files: `plans.csv` (orders, with the time they were saved), `sessions.csv` (one row a day), `trades.csv`. Rows are only ever added.', '')
  return out.join('\n')
}
