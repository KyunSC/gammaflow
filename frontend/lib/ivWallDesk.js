/**
 * IV-wall desk: the session's NQ break orders (Lucid, MNQ) and the same orders shifted onto MFP's NAS100 perp,
 * sized per account. Shared by the local /desk panel (components/DeskPanel.jsx) and the morning issue
 * (scripts/iv-wall-desk.mjs), so both always show the same levels.
 *
 * Walls and orders come from lib/ivWalls.js unchanged. On top of it:
 *   * The closes are one quarterly contract's own bars (lib/deskContract.js: NQH27.CME etc., the next contract from
 *     the Monday of expiry week), so there is no roll and no roll skip: the calendar rule is switched off. The
 *     feed says which contract, and may skip the session or warn when its bars are not usable.
 *   * NQ prices go on the 0.25 tick grid like functions/ml/iv_wall_paper.py: entries away from the band, stops
 *     toward it, targets outward.
 *   * NAS100 (Hyperliquid xyz:XYZ100, which MFP's composite prices off) has no futures basis, so each NQ level is
 *     moved by the NQ − NAS100 gap at the 09:29 bar (before the open: the latest minute both feeds have). Checked
 *     on Apr–Nov 2026: the same trade on 158 of 162 sessions; the gap drifts ≤ ~10 pts on 90% of RTH minutes.
 *     The gap must be measured on the closes' own contract: minute bars of another one would move every NAS100
 *     level by the calendar spread (a few hundred points), so deskPlan drops the NAS100 levels on a mismatch.
 *   * Size: whole MNQ = floor(risk $ / (stop pts × $2)), plus one more contract when that one goes over the budget
 *     by at most MNQ_RISK_SLACK (10%: $455 still takes 1 MNQ up to a 250.25-pt stop); NAS100 units (1 unit = $1/pt)
 *     floored to 0.01, which never overshoots by more than a cent a point, so they get no slack.
 */

import { wallsFor, breakOrders, isHalfDay, etDateKey } from './ivWalls'
import { etMinuteOfDay } from './backtest/time'
import { NO_ROLLS } from './deskContract'

export const NQ_TICK = 0.25
export const MNQ_POINT_VALUE = 2
export const NAS100_UNIT_STEP = 0.01
/** How far over its risk budget a whole-MNQ size may go rather than round down (fraction of the budget). */
export const MNQ_RISK_SLACK = 0.1

// NYSE full closures, the same list as NYSE_CLOSED in functions/ml/iv_wall_paper.py. Extend both together.
export const NYSE_CLOSED = new Set([
  '2026-11-26', '2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
])
const LAST_LISTED = [...NYSE_CLOSED].sort().at(-1)

/** Starting accounts; the panel uses the accounts registry and the issue script reads IV_DESK_ACCOUNTS instead. */
export const DEFAULT_ACCOUNTS = [
  { name: 'Lucid Flex 50K', market: 'NQ', risk: 455 },
  { name: 'MFP Elite 50K ($455)', market: 'NAS100', risk: 455 },
  { name: 'MFP Elite 50K #2 ($455)', market: 'NAS100', risk: 455 },
  { name: 'MFP Select 10K', market: 'NAS100', risk: 75 },
]

const RTH_OPEN = 9 * 60 + 30
const RTH_CLOSE = 16 * 60
const GAP_MINUTE = 9 * 60 + 29

function addDay(key) {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)
}

export function isTradingDay(key) {
  const [y, m, d] = key.split('-').map(Number)
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return dow !== 0 && dow !== 6 && !NYSE_CLOSED.has(key)
}

/** ET date of the session to trade at epoch second `t`: today until the 16:00 close, else the next trading day. */
export function targetSession(t) {
  let key = etDateKey(t)
  if (etMinuteOfDay(t) >= RTH_CLOSE) key = addDay(key)
  while (!isTradingDay(key)) key = addDay(key)
  return key
}

/** True when epoch second `t` falls inside session `key`'s RTH (09:30 to its close). */
export function inRth(t, key) {
  const m = etMinuteOfDay(t)
  return etDateKey(t) === key && m >= RTH_OPEN && m < (isHalfDay(key) ? 13 * 60 : RTH_CLOSE)
}

export function snap(px, up, tick = NQ_TICK) {
  const q = px / tick
  return (up ? Math.ceil(q - 1e-9) : Math.floor(q + 1e-9)) * tick
}

const round2 = x => Math.round(x * 100) / 100

/** NQ break orders on the tick grid. */
export function nqOrders(w) {
  const o = breakOrders(w)
  return {
    long: { entry: snap(o.long.entry, true), stop: snap(o.long.stop, false), target: snap(o.long.target, true) },
    short: { entry: snap(o.short.entry, false), stop: snap(o.short.stop, true), target: snap(o.short.target, false) },
  }
}

/** The NQ orders moved onto NAS100 by `gap` = NQ − NAS100 points. */
export function shiftOrders(o, gap) {
  const mv = lv => ({ entry: round2(lv.entry - gap), stop: round2(lv.stop - gap), target: round2(lv.target - gap) })
  return { long: mv(o.long), short: mv(o.short) }
}

/**
 * NQ − NAS100 gap from 1m bars ([{ time: epoch s bar start, high, low, close }], any order). On session `key`
 * it is taken at the 09:29 bar; before that bar exists, at the latest minute both feeds have. Returns null when
 * the feeds share no minute.
 */
export function measureGap(nqBars, nasBars, key) {
  const nas = new Map(nasBars.filter(b => Number.isFinite(b.close)).map(b => [b.time, b]))
  const usable = t => etDateKey(t) < key || (etDateKey(t) === key && etMinuteOfDay(t) <= GAP_MINUTE)
  const common = nqBars
    .filter(b => Number.isFinite(b.close) && nas.has(b.time) && usable(b.time))
    .sort((a, b) => a.time - b.time)
  if (!common.length) return null
  const last = common.at(-1)
  const gaps = common.slice(-30).map(b => b.close - nas.get(b.time).close)
  const gap = gaps.at(-1)
  // NQ pinned at one price for 15+ minutes while NAS100 moves: a CME price-limit lock (2026-11-23), gap is wrong.
  const tail = nqBars.filter(b => b.time <= last.time).sort((a, b) => a.time - b.time).slice(-15)
  const locked = tail.length === 15 && tail.every(b => b.high === tail[0].high && b.low === tail[0].high)
  return {
    gap: round2(gap),
    time: last.time,
    final: etDateKey(last.time) === key && etMinuteOfDay(last.time) === GAP_MINUTE,
    spread: round2(Math.max(...gaps) - Math.min(...gaps)),
    locked,
  }
}

export function sizeFor(account, riskPts) {
  if (!(riskPts > 0) || !(account.risk > 0)) return { qty: 0, riskUsd: 0 }
  if (account.market === 'NAS100') {
    const qty = Math.floor(account.risk / riskPts / NAS100_UNIT_STEP + 1e-9) * NAS100_UNIT_STEP
    return { qty: round2(qty), riskUsd: round2(qty * riskPts) }
  }
  const perContract = riskPts * MNQ_POINT_VALUE
  let qty = Math.floor(account.risk / perContract + 1e-9)
  if ((qty + 1) * perContract <= account.risk * (1 + MNQ_RISK_SLACK) + 1e-9) qty += 1
  const riskUsd = round2(qty * perContract)
  return riskUsd > account.risk ? { qty, riskUsd, over: round2(riskUsd - account.risk) } : { qty, riskUsd }
}

/**
 * Everything the desk shows for session `key`: walls, NQ and NAS100 orders, sizes and warnings.
 * `closes` / `vols` as lib/ivWalls.js takes them; `gap` from measureGap (null: no NAS100 levels). `feed` is
 * lib/deskContract.js chooseFeed's result without its closes (null: plain MNQ, no notes); `liveSymbol` the symbol
 * the gap's NQ minute bars came from; `liveErrors` why a minute feed failed (liveInputs' errors), for the warning.
 */
export function deskPlan({ key, closes, vols, accounts = DEFAULT_ACCOUNTS, gap = null, feed = null, liveSymbol = null, liveErrors = [] }) {
  const warnings = []
  if (key > LAST_LISTED) warnings.push(`The holiday list ends at ${LAST_LISTED}: extend NYSE_CLOSED in lib/ivWallDesk.js and iv_wall_paper.py.`)
  if (feed?.key && feed.key !== key) warnings.push(`The closes were loaded for session ${feed.key}, not ${key}: refresh.`)
  warnings.push(...(feed?.warnings ?? []))
  // Here, not in the callers: a gap measured on another contract than the closes' would move every NAS100 level
  // by the calendar spread.
  const otherSymbol = !!(feed?.symbol && liveSymbol && liveSymbol !== feed.symbol)
  if (otherSymbol) {
    gap = null
    warnings.push(`The NQ minute bars are ${liveSymbol} but the closes are ${feed.symbol}: no NAS100 levels until both come from one symbol.`)
  }
  const base = { key, halfDay: isHalfDay(key), warnings, gap, micro: feed?.micro ?? 'MNQ', symbol: feed?.symbol ?? null, notes: feed?.notes ?? [] }
  if (feed?.skip) return { ...base, walls: { date: key, skip: feed.skip }, skip: feed.skip }
  // One contract's closes have no roll, so the calendar roll rule stays off.
  const walls = wallsFor(key, closes, vols, { rollSessions: NO_ROLLS })
  const plan = { ...base, walls }
  if (walls.skip) return { ...plan, skip: walls.skip }
  if (walls.volDate !== walls.pcDate) {
    plan.warnings.push(`VXN close is from ${walls.volDate}, the prior close from ${walls.pcDate}: the VXN close may not be posted yet. The walls could be off; check before trading.`)
  }
  if ((Date.parse(key) - Date.parse(walls.pcDate)) / 86400000 > 4) {
    plan.warnings.push(`The prior close is from ${walls.pcDate}: a session may be missing from the feed.`)
  }
  const nq = nqOrders(walls)
  const riskPts = Math.max(nq.long.entry - nq.long.stop, nq.short.stop - nq.short.entry)
  let nas = null
  if (gap) {
    nas = shiftOrders(nq, gap.gap)
    if (gap.locked) plan.warnings.push('NQ looks limit-locked before the open, so the NQ − NAS100 gap is wrong: skip the NAS100 levels or shift by hand.')
    if (gap.spread > 25) plan.warnings.push(`The NQ − NAS100 gap moved ${gap.spread} pts over its last 30 minutes: re-check it at 09:29.`)
  } else if (!otherSymbol && accounts.some(a => a.market === 'NAS100')) {
    plan.warnings.push(`No NAS100 levels: no minute shared by the NQ and NAS100 feeds${liveErrors?.length ? ` (${liveErrors.join('; ')})` : ''}.`)
  }
  const sizes = accounts.map(a => ({ ...a, ...sizeFor(a, riskPts) }))
  return { ...plan, nq, nas, riskPts, sizes }
}

const f2 = x => (Number.isFinite(x) ? x.toFixed(2) : '–')
const etClock = t => new Date(t * 1000).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false })

/** Lines for one market's orders, with stop and target distances in points. */
export function orderLines(o) {
  const L = o.long, S = o.short
  return [
    `BUY STOP  ${f2(L.entry)}   SL ${f2(L.stop)} (−${f2(L.entry - L.stop)} pts)   TP ${f2(L.target)} (+${f2(L.target - L.entry)} pts)`,
    `SELL STOP ${f2(S.entry)}   SL ${f2(S.stop)} (−${f2(S.stop - S.entry)} pts)   TP ${f2(S.target)} (+${f2(S.entry - S.target)} pts)`,
  ]
}

export function gapLabel(gap) {
  if (!gap) return 'no gap'
  return `NQ − NAS100 gap ${f2(gap.gap)} pts at ${etClock(gap.time)} ET${gap.final ? ' (09:29 bar)' : ' (latest; the rule uses 09:29)'}`
}

/** Plain-text plan, used as the issue body. */
export function planText(plan) {
  const out = [`IV-wall break, session ${plan.key}${plan.halfDay ? ' (HALF DAY: flat 12:55)' : ''}`, '']
  const notes = plan.notes ?? []
  if (plan.skip) {
    out.push(`NO TRADE: ${plan.skip}`)
    if (notes.length) out.push(...notes)
  } else {
    const w = plan.walls
    out.push(`Prior close ${f2(w.pc)} (${w.pcDate})   VXN ${f2(w.vol)} (${w.volDate})`)
    out.push(`Sigma ${f2(w.sigma)} = (implied ${f2(w.sigmaIv)} + 20d hist ${f2(w.sigmaHv)}) / 2`)
    out.push(`NQ walls: upper ${f2(w.upper)}   lower ${f2(w.lower)}`, ...notes, '')
    out.push(`NQ (Lucid, ${plan.micro ?? 'MNQ'})`, ...orderLines(plan.nq), '')
    if (plan.nas) out.push(`NAS100 (MFP), ${gapLabel(plan.gap)}`, ...orderLines(plan.nas), '')
    out.push(`Risk ${f2(plan.riskPts)} pts per trade`)
    for (const s of plan.sizes) {
      const unit = s.market === 'NAS100' ? 'units' : 'MNQ'
      out.push(`  ${s.name}: ${s.qty} ${unit} (risks $${f2(s.riskUsd)} of $${s.risk})${s.qty === 0 ? '  SKIP: stop too wide for the budget' : ''}${s.over ? `  ($${f2(s.over)} over budget, within the ${MNQ_RISK_SLACK * 100}% slack)` : ''}`)
    }
    out.push('', `Orders live 09:30–15:30 ET as an OCO pair, one trade per wall, flat at ${plan.halfDay ? '12:55' : '15:55'} ET.`,
      'No trade if NQ opens outside the walls. A wall touched while you are in a trade is dead for the day.')
  }
  if (plan.warnings.length) out.push('', ...plan.warnings.map(x => `WARNING: ${x}`))
  return out.join('\n')
}
