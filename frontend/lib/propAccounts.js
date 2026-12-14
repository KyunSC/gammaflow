/**
 * Prop-account progress from the real-PnL ledger (functions/ml/data/live_pnl/ledger.csv) and the account registry
 * beside it (accounts.json). Used by the local /desk panel; the files are read and written by app/api/accounts.
 *
 * An account's ledger rows are the ones whose `firm` and `account` columns equal the account's `firm` and `label`.
 * The ledger only has daily PnL, so every drawdown is tracked on end-of-day balances: an intraday-trailing rule is
 * approximated, and a static floor touched intraday but recovered by the close is not seen.
 *
 * Rule presets: Lucid / Topstep / Alpha / MFF from lib/backtest/prop/firms.js (resolvePlan); MyFundedPerps from
 * functions/ml/research_loop_crypto/eval/fixtures/mfp_plans.json (as of 2026-10-18; Select checked 2026-11-30).
 * Firms reprice and change rules: every value stays editable on the account.
 */

import { FIRM_LIST, resolvePlan, sizesFor } from './backtest/prop/firms'

export const LEDGER_COLUMNS = ['date', 'firm', 'account', 'strategy', 'pnl_usd', 'note', 'logged_at']

// MyFundedPerps (perp, NAS100): static floor, DLL breach fails the account, payouts on demand.
// [size, start, target, maxLoss, dll] per plan; lockOnPayout: the floor moves up to the start on the first withdrawal.
const MFP = {
  elite: { label: 'Elite (3% DLL)', lockOnPayout: false, minPayout: 50, sizes: [['5k', 5000, 500, 250, 150], ['10k', 10000, 1000, 500, 300], ['25k', 25000, 2500, 1250, 750], ['50k', 50000, 5000, 2500, 1500]] },
  select: { label: 'Select', lockOnPayout: true, minPayout: 100, sizes: [['10k', 10000, 900, 300, 300], ['25k', 25000, 2250, 750, 750], ['50k', 50000, 4500, 1500, 1500], ['100k', 100000, 9000, 3000, 3000]] },
  prime: { label: 'Prime', lockOnPayout: true, minPayout: 100, sizes: [['10k', 10000, 1200, 500, 300], ['25k', 25000, 3000, 1250, 750], ['50k', 50000, 6000, 2500, 1500], ['100k', 100000, 12000, 5000, 3000]] },
  signature: { label: 'Signature', lockOnPayout: true, minPayout: 100, sizes: [['10k', 10000, 1000, 600, 300], ['25k', 25000, 2500, 1500, 750], ['50k', 50000, 5000, 3000, 1500], ['100k', 100000, 10000, 6000, 3000]] },
}

const FIRM_SHORT = { lucid: 'Lucid', topstep: 'Topstep', alpha: 'Alpha', mff: 'MFF', mfp: 'MFP' }

/**
 * Rule presets for the add-account form: { id, firm, planLabel, size, label, market, eval, funded }, where eval and
 * funded hold the fields an account takes in that phase.
 */
export function presets() {
  const out = []
  for (const f of FIRM_LIST) {
    for (const p of Object.values(f.plans)) {
      for (const s of sizesFor(f, p)) {
        const r = resolvePlan({ firm: f.id, plan: p.id, size: s.id })
        const common = { start: r.startBalance, maxLoss: r.maxLoss, lockOffset: r.lockOffset, dailyLossLimit: r.dailyLossLimit, dllFails: false, lockOnPayout: false, inactivityDays: null }
        out.push({
          id: `${f.id}:${p.id}:${s.id}`, firm: FIRM_SHORT[f.id] || f.label, planLabel: p.label, size: s.label,
          label: `${p.label.replace(/^Lucid/, '')} ${s.label}`.trim(), market: 'NQ',
          eval: r.hasEval ? { ...common, profitTarget: r.profitTarget, drawdown: r.evalDrawdown, lockOffset: r.evalLockOffset, consistency: r.evalConsistency, minProfitDays: 0, minDayProfit: 0 } : null,
          funded: { ...common, profitTarget: 0, drawdown: r.fundedDrawdown, consistency: r.fundedConsistency, minProfitDays: r.minProfitDays || 0, minDayProfit: r.minDayProfit || 0 },
        })
      }
    }
  }
  for (const [id, p] of Object.entries(MFP)) {
    for (const [size, start, target, maxLoss, dll] of p.sizes) {
      const common = { start, maxLoss, drawdown: 'static', lockOffset: 0, dailyLossLimit: dll, dllFails: true, consistency: 0, minProfitDays: 0, minDayProfit: 0 }
      const label = `${p.label.replace(' (3% DLL)', '')} ${size.toUpperCase()}`
      out.push({
        id: `mfp:${id}:${size}`, firm: 'MFP', planLabel: p.label, size: size.toUpperCase(), label, market: 'NAS100',
        eval: { ...common, profitTarget: target, lockOnPayout: false, inactivityDays: 30 },
        funded: { ...common, profitTarget: 0, lockOnPayout: p.lockOnPayout, inactivityDays: 7 },
      })
    }
  }
  return out
}

/** A new account record from a preset and phase, with the desk's sizing fields. */
export function accountFromPreset(preset, phase = 'eval', extra = {}) {
  const rules = (phase === 'eval' ? preset.eval : preset.funded) || preset.funded
  return {
    id: extra.id || `${preset.id}:${Date.now().toString(36)}`,
    firm: preset.firm, label: preset.label, plan: preset.planLabel, preset: preset.id,
    phase: preset.eval ? phase : 'funded', status: 'active', market: preset.market, risk: 0, startDate: '',
    ...rules, payouts: [], ...extra,
  }
}

// ---------------------------------------------------------------- CSV

export function parseCsv(text) {
  const rows = []
  let row = [], field = '', q = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else q = false } else field += ch
    } else if (ch === '"') q = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field); rows.push(row); row = []; field = ''
    } else field += ch
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows.filter(r => r.length > 1 || r[0] !== '')
}

const csvField = v => {
  const s = v == null ? '' : String(v)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
export const csvLine = values => values.map(csvField).join(',')

/** Ledger rows as objects, with `line` (1 = first data row) and a numeric `pnl`. */
export function parseLedger(text) {
  const [head, ...body] = parseCsv(text || '')
  if (!head) return []
  return body.map((r, i) => {
    const o = Object.fromEntries(head.map((h, j) => [h, r[j] ?? '']))
    return { ...o, line: i + 1, pnl: Number(o.pnl_usd) }
  })
}

export const ledgerKey = (firm, account) => `${String(firm).trim().toLowerCase()}|${String(account).trim().toLowerCase()}`

/** Rows no registry account claims, and rows two accounts would both claim (same firm and label). */
export function unmatchedRows(rows, accounts) {
  const count = new Map()
  for (const a of accounts) count.set(ledgerKey(a.firm, a.label), (count.get(ledgerKey(a.firm, a.label)) || 0) + 1)
  return rows.filter(r => (count.get(ledgerKey(r.firm, r.account)) || 0) !== 1)
}

// ---------------------------------------------------------------- progress

const round2 = x => Math.round(x * 100) / 100
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000)

/**
 * Where an account stands: balance, floor and room, target progress (eval), payout readiness (funded), consistency
 * and activity. `today` is an ET 'YYYY-MM-DD'.
 */
export function accountProgress(account, rows, today) {
  const a = account
  const mine = rows.filter(r => ledgerKey(r.firm, r.account) === ledgerKey(a.firm, a.label) && Number.isFinite(r.pnl))
    .filter(r => !a.startDate || r.date >= a.startDate)
  const byDay = new Map()
  for (const r of mine) byDay.set(r.date, (byDay.get(r.date) || 0) + r.pnl)
  const days = [...byDay.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([date, pnl]) => ({ date, pnl: round2(pnl) }))
  const payouts = [...(a.payouts || [])].filter(p => Number(p.amount) > 0).sort((x, y) => (x.date < y.date ? -1 : 1))

  const start = Number(a.start) || 0
  const maxLoss = Number(a.maxLoss) || 0
  const lockAt = a.lockOffset == null || a.lockOffset === '' ? null : start + Number(a.lockOffset)
  let balance = start, peak = start, paid = 0, nPaid = 0, pi = 0
  const curve = []
  const applyPayouts = upTo => {
    while (pi < payouts.length && payouts[pi].date <= upTo) { balance -= Number(payouts[pi].amount); paid += Number(payouts[pi].amount); nPaid++; pi++ }
  }
  for (const d of days) {
    balance += d.pnl
    peak = Math.max(peak, balance)
    applyPayouts(d.date)
    curve.push({ date: d.date, balance: round2(balance) })
  }
  applyPayouts('9999-12-31')

  let floor
  if (a.drawdown === 'static') {
    floor = a.lockOnPayout && nPaid ? start : start - maxLoss
  } else {
    floor = peak - maxLoss
    if (lockAt != null) floor = nPaid ? lockAt : Math.min(floor, lockAt)
  }
  const profit = balance - start
  const cycleStart = payouts.length ? payouts.at(-1).date : ''
  const cycle = days.filter(d => d.date > cycleStart)
  const best = days.reduce((m, d) => Math.max(m, d.pnl), 0)
  const judged = a.phase === 'eval' ? profit : cycle.reduce((s, d) => s + d.pnl, 0)
  const c = Number(a.consistency) || 0
  const consistency = c > 0 && best > 0
    ? { limit: c, best, share: judged > 0 ? best / judged : null, ok: judged > 0 && best <= c * judged, needProfit: round2(best / c) }
    : null
  const target = a.phase === 'eval' ? Number(a.profitTarget) || 0 : 0
  const minDayProfit = Number(a.minDayProfit) || 0
  const profitDays = cycle.filter(d => d.pnl >= Math.max(minDayProfit, 0.01)).length
  const last = days.at(-1)?.date || null
  const todayRow = days.find(d => d.date === today)

  const flags = []
  if (balance <= floor) flags.push({ tone: 'neg', text: 'At or below the drawdown floor (end-of-day ledger balance)' })
  if (a.dailyLossLimit && todayRow && -todayRow.pnl >= a.dailyLossLimit) flags.push({ tone: 'neg', text: `Today's loss reached the $${a.dailyLossLimit} daily limit${a.dllFails ? ' (breach fails this account)' : ''}` })
  if (target && profit >= target && (!consistency || consistency.ok)) flags.push({ tone: 'pos', text: 'Profit target reached' })
  if (target && profit >= target && consistency && !consistency.ok) flags.push({ tone: 'warn', text: `Target reached but the best day is over ${Math.round(c * 100)}% of profit: need $${consistency.needProfit} total` })
  const idle = last ? daysBetween(last, today) : null
  if (a.inactivityDays && idle != null && idle >= a.inactivityDays - 2) flags.push({ tone: 'warn', text: `Last trade ${idle} days ago; inactivity limit ${a.inactivityDays} days` })

  return {
    days, curve, balance: round2(balance), profit: round2(profit), paid: round2(paid), payouts: nPaid,
    floor: round2(floor), room: round2(balance - floor), roomPct: maxLoss ? Math.max(0, (balance - floor) / maxLoss) : null,
    target, targetPct: target ? Math.max(0, Math.min(1, profit / target)) : null, toTarget: target ? round2(Math.max(0, target - profit)) : null,
    consistency, tradingDays: days.length, winDays: days.filter(d => d.pnl > 0).length, best: round2(best),
    worst: round2(days.reduce((m, d) => Math.min(m, d.pnl), 0)),
    cycleProfit: round2(cycle.reduce((s, d) => s + d.pnl, 0)), profitDays, minProfitDays: Number(a.minProfitDays) || 0,
    payoutReady: a.phase === 'funded' && (Number(a.minProfitDays) || 0) > 0 ? profitDays >= Number(a.minProfitDays) : null,
    last, idle, today: todayRow?.pnl ?? null, flags, approx: a.drawdown === 'intraday',
  }
}

/** The private iv-desk repo's accounts.json (desk sizing) from the active registry accounts that have a risk set. */
export function sizingAccounts(accounts) {
  return accounts.filter(a => a.status === 'active' && Number(a.risk) > 0)
    .map(a => ({ name: `${a.firm} ${a.label}`, market: a.market === 'NAS100' ? 'NAS100' : 'NQ', risk: Number(a.risk) }))
}
