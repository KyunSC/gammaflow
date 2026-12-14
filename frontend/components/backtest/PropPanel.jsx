'use client'

import { useMemo, useState } from 'react'
import { scaleLinear } from '@visx/scale'
import { useBacktest } from '../../lib/backtest/store'
import { fmtMoney, fmtMoneySigned, fmtPctAbs, fmtDate, signClass } from '../../lib/backtest/format'
import { attemptCost } from '../../lib/backtest/prop/stats'
import { priceLabel } from '../../lib/backtest/prop/firms'
import { EmptyState } from './Panel'
import useSize from './useSize'
import { THEME } from '../../lib/backtest/theme'

const MARGIN = { top: 8, right: 4, bottom: 22, left: 4 }
const BINS = 24

// `tone` colours the text (legend, table); `color` fills the outcome bar.
const OUTCOMES = [
  { id: 'failed', label: 'Eval failed', tone: 'text-neg', color: THEME.neg },
  { id: 'eval-open', label: 'Eval unfinished', tone: 'text-muted', color: THEME.hairBright, title: 'Data ran out mid-evaluation — excluded from every rate' },
  { id: 'funded-breached', label: 'Funded, breached', tone: 'text-warn', color: THEME.warn },
  { id: 'funded-open', label: 'Funded, data ended', tone: 'text-muted', color: THEME.dim, title: 'Payouts so far are a lower bound' },
  { id: 'graduated', label: 'Moved to live', tone: 'text-pos', color: THEME.pos, title: 'Hit the payout count that moves the account to live — not simulated further' },
]

/**
 * Prop-account economics for the current run.
 *
 * The headline is EV per purchase — expected trader take after the split, minus
 * the fee — shown beside what the same contracts made on your own capital over
 * the same days. A strategy can lose money in cash and still be worth buying
 * accounts for: the fee is the most a failed evaluation can cost, while a good
 * week still pays out.
 */
export default function PropPanel() {
  const prop = useBacktest((s) => s.prop)
  const setProp = useBacktest((s) => s.setProp)
  const result = useBacktest((s) => s.result)
  const running = useBacktest((s) => s.running)
  const [source, setSource] = useState('bootstrap')

  if (!prop.enabled) {
    return (
      <EmptyState action={<button className="btn btn-primary" onClick={() => setProp({ enabled: true })}>Switch to prop firm</button>}>
        Prop mode trades NQ/ES futures under Lucid Trading&apos;s rules and prices each account, so you can see
        whether a strategy pays as a funded account even when it doesn&apos;t on your own capital.
      </EmptyState>
    )
  }
  const pr = result?.prop
  if (!pr) return <EmptyState>{running ? 'Simulating accounts…' : 'Run the strategy to simulate prop accounts.'}</EmptyState>

  const plan = pr.plan
  const s = source === 'bootstrap' && pr.bootstrap ? pr.bootstrap : pr.historical
  const inst = result.config?.costs?.instrument

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto px-4 pb-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[12px] font-medium text-muted">
          {plan.planLabel} {plan.sizeLabel} · {priceLabel(plan, true)}
          {inst && <> · {inst.contracts} × {inst.contract}</>}
        </span>
        <span className="flex-1" />
        <div className="flex gap-1" role="group" aria-label="Sample of purchases">
          {[['bootstrap', 'Bootstrap'], ['historical', 'Historical']].map(([id, label]) => (
            <button key={id} onClick={() => setSource(id)} disabled={id === 'bootstrap' && !pr.bootstrap} aria-pressed={source === id} className={`btn ${source === id ? 'btn-active' : ''}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Tile label="EV per purchase" value={fmtMoneySigned(s.ev)} tone={signClass(s.ev)} title={`Mean trader take ${fmtMoney(s.meanTake)} − ${fmtMoney(s.cost)} average cost. 5–95%: ${fmtMoneySigned(s.evP05)} to ${fmtMoneySigned(s.evP95)}`} />
        <Tile label={plan.hasEval ? 'Pass rate' : 'Evaluation'} value={plan.hasEval ? fmtPctAbs(s.passRate) : 'None'} sub={plan.hasEval && Number.isFinite(s.medianDaysToPass) ? `Median ${s.medianDaysToPass.toFixed(0)} days` : null} />
        <Tile label="P(any payout)" value={fmtPctAbs(s.pPayout)} sub={`${s.meanPayouts?.toFixed(2) ?? '—'} payouts on average`} />
        <Tile label="Cost per funded account" value={Number.isFinite(s.costPerFunded) ? fmtMoney(s.costPerFunded) : '∞'} sub={plan.hasEval ? 'Average cost ÷ pass rate' : 'Fee'} title="Everything paid across all purchases (fees, monthly rebills, activations) per account that got funded" />
      </div>

      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <div className="tile">
          <p className="stat-label">Own capital · same contracts, same days</p>
          <p className={`text-[20px] leading-tight font-extrabold ${signClass(pr.historical.meanCashPnl)}`}>{fmtMoneySigned(pr.historical.meanCashPnl)}</p>
          <p className="text-[12px] text-muted">Average per historical attempt window</p>
          <p className="text-[12px] leading-relaxed text-muted">
            Whole run: <span className={`font-semibold ${signClass(pr.cashPnl)}`}>{fmtMoneySigned(pr.cashPnl)}</span> over {pr.days} days ({pr.activeDays} traded)
          </p>
        </div>
        <div className="tile">
          <p className="stat-label">As a prop account</p>
          <p className={`text-[20px] leading-tight font-extrabold ${signClass(pr.historical.ev)}`}>{fmtMoneySigned(pr.historical.ev)}</p>
          <p className="text-[12px] text-muted">Net per purchase, historical starts</p>
          <p className="text-[12px] leading-relaxed text-muted">{verdict(pr)}</p>
        </div>
      </div>

      <OutcomeBar outcomes={s.outcomes} dllHitRate={s.dllHitRate} />

      <NetHistogram nets={s.nets} cost={s.cost} />

      <div className="tile text-[12px] leading-relaxed text-muted">
        <p className="text-[12px] font-semibold text-ink">What this does not tell you</p>
        <p>
          {source === 'bootstrap' && pr.bootstrap
            ? `${pr.bootstrap.paths} purchases on ${pr.bootstrap.blockSize}-day blocks resampled from ${pr.days} days, up to ${pr.bootstrap.horizon} days each. Only as good as the days it resamples.`
            : `${pr.historical.attempts} purchases, one per session start. Neighbouring starts share almost every day, so these are far from independent.`}
          {s.censored > 0 && ` ${s.censored} ran out of data mid-evaluation and are excluded.`}
          {s.fundedOpen > 0 && ` ${s.fundedOpen} were still funded when data ended — their payouts are a lower bound.`}
        </p>
        <p>
          Rules are replayed on bar extremes: a bar that touches a limit is assumed to hit it, and within a bar the
          high comes before the low. News and the 5-second hold rule are not modelled.
          {inst?.priceScale !== 1 && ` Futures are priced from ETF bars × ${inst?.priceScale} — a proxy that ignores basis and rolls.`}
          {plan.overridden?.length > 0 && ` Edited rules: ${plan.overridden.join(', ')}.`}
        </p>
      </div>

      {pr.historical.list && <AttemptTable list={pr.historical.list} plan={plan} />}
    </div>
  )
}

function verdict(pr) {
  const cash = pr.historical.meanCashPnl
  const ev = pr.historical.ev
  if (!Number.isFinite(ev)) return 'Not enough resolved attempts to judge.'
  if (ev > 0 && cash <= 0) return 'Prop-only edge: the fee caps the losing paths while the winners still pay out.'
  if (ev > 0 && cash > 0) return 'Profitable both ways — compare the numbers for which uses capital better.'
  if (ev <= 0 && cash > 0) return 'Works on your own capital but the rules or payout caps eat it as a prop account.'
  return 'Loses both ways.'
}

function Tile({ label, value, tone, sub, title }) {
  return (
    <div className="tile" title={title}>
      <span className="stat-label">{label}</span>
      <span className={`stat-value truncate ${tone || ''}`}>{value}</span>
      {sub && <span className="text-[12px] text-muted">{sub}</span>}
    </div>
  )
}

/** How the purchases ended: one stacked bar, with the counts spelled out under it. */
function OutcomeBar({ outcomes, dllHitRate }) {
  const total = OUTCOMES.reduce((n, o) => n + (outcomes[o.id] || 0), 0)
  return (
    <div className="tile gap-2.5">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <p className="stat-label flex-1">How purchases ended</p>
        <p className="text-[12px] text-muted" title="Share of simulated days that hit the daily loss limit">
          Daily loss limit hit on <span className="font-semibold text-ink">{fmtPctAbs(dllHitRate)}</span> of days
        </p>
      </div>
      {total > 0 && (
        <div className="flex h-3 gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
          {OUTCOMES.map((o) => {
            const n = outcomes[o.id] || 0
            return n > 0 ? <span key={o.id} style={{ flexGrow: n, flexBasis: 0, minWidth: 3, background: o.color }} title={`${o.label}: ${n}`} /> : null
          })}
        </div>
      )}
      <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[12px] font-medium">
        {OUTCOMES.map((o) => (
          <span key={o.id} className="flex items-center gap-1.5 text-muted" title={o.title}>
            <span className="h-2.5 w-2.5 flex-none rounded-full" style={{ background: o.color }} />
            {o.label}
            <span className="font-bold text-ink">{outcomes[o.id] || 0}</span>
          </span>
        ))}
      </div>
    </div>
  )
}

/** Net $ per purchase. Losses bottom out at −fee, which is the whole point. */
function NetHistogram({ nets, cost }) {
  const [ref, { width }] = useSize()
  const [hover, setHover] = useState(null)
  const height = 180

  const geom = useMemo(() => {
    if (!nets?.length || width < 80) return null
    const lo = nets[0]
    const hi = Math.max(nets[nets.length - 1], lo + 1)
    const w = (hi - lo) / BINS
    const bins = Array.from({ length: BINS }, (_, b) => ({ b, from: lo + b * w, to: lo + (b + 1) * w, n: 0 }))
    for (const v of nets) bins[Math.min(BINS - 1, Math.floor((v - lo) / w))].n++
    const innerW = width - MARGIN.left - MARGIN.right
    const innerH = height - MARGIN.top - MARGIN.bottom
    const x = scaleLinear({ domain: [lo, hi], range: [0, innerW] })
    const y = scaleLinear({ domain: [0, Math.max(...bins.map((b) => b.n))], range: [innerH, 0] })
    return { bins, x, y, innerW, innerH, lo, hi }
  }, [nets, width])

  return (
    <div className="tile flex-none">
      <p className="stat-label">Net $ per purchase (take − what it cost, average {fmtMoney(cost)})</p>
      <div ref={ref} className="relative" style={{ height }}>
        {geom && (
          <svg width={width} height={height} onMouseLeave={() => setHover(null)}>
            <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
              {geom.bins.map((b) => {
                const x0 = geom.x(b.from) + 1
                const w = Math.max(1, geom.x(b.to) - geom.x(b.from) - 2)
                const h = geom.innerH - geom.y(b.n)
                const mid = (b.from + b.to) / 2
                return (
                  <g key={b.b} onMouseEnter={() => setHover(b)}>
                    <rect x={x0 - 1} y={0} width={w + 2} height={geom.innerH} fill="transparent" />
                    {b.n > 0 && (
                      <rect x={x0} y={geom.y(b.n)} width={w} height={h} rx={Math.min(3, w / 2)} fill={mid >= 0 ? THEME.pos : THEME.neg} opacity={hover && hover.b !== b.b ? 0.45 : 1} />
                    )}
                  </g>
                )
              })}
              {geom.lo < 0 && geom.hi > 0 && (
                <line x1={geom.x(0)} x2={geom.x(0)} y1={0} y2={geom.innerH} stroke={THEME.muted} strokeDasharray="2,3" />
              )}
              <line x1={0} x2={geom.innerW} y1={geom.innerH} y2={geom.innerH} stroke={THEME.hairBright} />
              {[geom.lo, geom.hi].map((v, i) => (
                <text key={i} x={i ? geom.innerW : 0} y={geom.innerH + 16} textAnchor={i ? 'end' : 'start'} fill={THEME.muted} fontSize={11} fontFamily={THEME.font}>
                  {fmtMoneySigned(v)}
                </text>
              ))}
            </g>
          </svg>
        )}
        {hover && geom && (
          <div
            className="pointer-events-none absolute top-1 rounded-lg bg-panel-3 px-2.5 py-1.5 text-[11px] font-medium text-muted shadow-lg"
            style={{ left: Math.min(width - 150, Math.max(0, MARGIN.left + geom.x(hover.from))) }}
          >
            <div className="font-semibold text-ink">{fmtMoneySigned(hover.from)} to {fmtMoneySigned(hover.to)}</div>
            <div>
              {hover.n} purchase{hover.n === 1 ? '' : 's'} · {fmtPctAbs(hover.n / nets.length)}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function AttemptTable({ list, plan }) {
  const th = 'px-3 py-2 text-[11px] font-semibold text-muted'
  const td = 'px-3 py-1.5'
  return (
    <div>
      <p className="px-1 pt-1 pb-1 text-[13px] font-bold text-ink">Historical purchases</p>
      <table className="w-full border-collapse text-[12px]">
        <thead>
          <tr className="text-left">
            <th className={th}>Start</th>
            <th className={th}>Outcome</th>
            <th className={`${th} text-right`}>Eval days</th>
            <th className={`${th} text-right`}>Funded days</th>
            <th className={`${th} text-right`}>Payouts</th>
            <th className={`${th} text-right`}>Net</th>
            <th className={`${th} text-right`} title="Same contracts on your own capital over the same days">Own capital</th>
          </tr>
        </thead>
        <tbody>
          {list.map((a) => {
            const o = OUTCOMES.find((x) => x.id === a.outcome)
            const net = a.take - attemptCost(a, plan)
            return (
              <tr key={a.startDay} className="border-t border-hair text-muted">
                <td className={td}>{fmtDate(a.startTime)}</td>
                <td className={`${td} font-medium ${o?.tone || ''}`}>{o?.label || a.outcome}</td>
                <td className={`num ${td}`}>{a.evalDays}</td>
                <td className={`num ${td}`}>{a.fundedDays}</td>
                <td className={`num ${td}`} title={a.payouts.map((p) => fmtMoney(p)).join(' + ')}>{a.payouts.length}</td>
                <td className={`num ${td} font-semibold ${a.outcome === 'eval-open' ? 'text-muted' : signClass(net)}`}>{fmtMoneySigned(net)}</td>
                <td className={`num ${td} font-semibold ${signClass(a.cashPnl)}`}>{fmtMoneySigned(a.cashPnl)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
