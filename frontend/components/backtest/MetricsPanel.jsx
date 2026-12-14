'use client'

import { useEffect, useRef, useState } from 'react'
import { animate } from 'framer-motion'
import { useBacktest } from '../../lib/backtest/store'
import { fmtSigned, fmtPct, fmtPctAbs, fmtRatio, fmtMoney, fmtMoneySigned, signClass } from '../../lib/backtest/format'
import Panel, { NoRunYet } from './Panel'

/** Metric values count from their previous reading to the new one, so a
 *  parameter nudge shows you the direction it moved rather than a hard swap. */
export function useCountUp(value, dp = 2) {
  const [display, setDisplay] = useState(Number.isFinite(value) ? value : 0)
  const prev = useRef(Number.isFinite(value) ? value : 0)

  useEffect(() => {
    if (!Number.isFinite(value)) {
      setDisplay(value)
      return
    }
    const controls = animate(prev.current, value, {
      duration: 0.35,
      ease: 'easeOut',
      onUpdate: (v) => setDisplay(v),
    })
    prev.current = value
    return () => controls.stop()
  }, [value])

  return Number.isFinite(display) ? display.toFixed(dp) : '—'
}

export function Headline({ label, value, dp = 2, tone, suffix = '', title }) {
  const shown = useCountUp(value, dp)
  return (
    <div className="flex min-w-0 flex-col gap-0.5" title={title}>
      <span className="stat-label">{label}</span>
      <span className={`stat-value ${tone || ''}`}>{shown === '—' ? '—' : `${shown}${suffix}`}</span>
    </div>
  )
}

function Row({ label, value, tone, title }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1" title={title}>
      <span className="text-[12px] font-medium text-muted">{label}</span>
      <span className={`num text-[12px] font-semibold ${tone || 'text-ink'}`}>{value}</span>
    </div>
  )
}

export default function MetricsPanel() {
  const result = useBacktest((s) => s.result)
  const dataset = useBacktest((s) => s.dataset)
  const strategyId = useBacktest((s) => s.strategyId)
  const sweep = useBacktest((s) => s.sweep.data)
  const runCount = useBacktest((s) => s.runCount)
  const setTab = useBacktest((s) => s.setTab)

  if (!result) {
    return (
      <Panel label="Metrics" className="h-full" delay={0.06}>
        <NoRunYet what="Metrics" />
      </Panel>
    )
  }

  const m = result.metrics
  const isOos = strategyId === 'mlSignal' && dataset?.ml
  const bh = result.buyHold
  const bhReturn = bh ? bh[result.windowEnd] / bh[result.windowStart] - 1 : null
  const propStats = result.prop ? result.prop.bootstrap || result.prop.historical : null

  return (
    <Panel
      label="Metrics"
      right={
        result.prop ? (
          <span className="rounded-full bg-accent/15 px-2.5 py-1 text-[11px] font-semibold text-accent">
            Prop · {result.prop.plan.planLabel} {result.prop.plan.sizeLabel}
          </span>
        ) : isOos ? (
          <span className="rounded-full bg-pos/15 px-2.5 py-1 text-[11px] font-semibold text-pos" title="Out-of-sample">
            Out-of-sample
          </span>
        ) : (
          <span className="rounded-full bg-white/8 px-2.5 py-1 text-[11px] font-medium text-muted">In-sample</span>
        )
      }
      className="h-full"
      delay={0.06}
    >
      <div className="flex flex-col gap-4 px-4 pt-1 pb-4">
        <div className="grid grid-cols-2 gap-x-3 gap-y-4">
          <Headline label="Sharpe" value={m.sharpe} tone={signClass(m.sharpe)} title="Annualised, from per-bar returns" />
          <Headline label="Sortino" value={m.sortino} tone={signClass(m.sortino)} />
          <Headline label="Max drawdown" value={m.maxDd * 100} dp={1} suffix="%" tone="text-neg" title={`Longest underwater stretch: ${m.maxDdDuration} bars`} />
          <Headline label="Hit rate" value={m.hitRate * 100} dp={1} suffix="%" />
          <Headline label="Profit factor" value={Number.isFinite(m.profitFactor) ? m.profitFactor : 0} tone={m.profitFactor >= 1 ? 'text-pos' : 'text-neg'} />
          <Headline label="Trades" value={m.nTrades} dp={0} />
        </div>

        {propStats && (
          <button
            type="button"
            onClick={() => setTab('prop')}
            className="tile w-full text-left transition-colors hover:bg-panel-3"
            title="Open the prop tab"
          >
            <span className="stat-label">Expected value per purchase</span>
            <span className="flex items-baseline justify-between gap-2">
              <span className={`text-[20px] leading-tight font-extrabold ${signClass(propStats.ev)}`}>{fmtMoneySigned(propStats.ev)}</span>
              <span className="text-[12px] font-medium text-muted">Pass {fmtPctAbs(propStats.passRate)}</span>
            </span>
          </button>
        )}

        <div className="flex flex-col">
          <Row label="Total return" value={fmtPct(m.totalReturn)} tone={signClass(m.totalReturn)} />
          <Row label="Buy and hold" value={bhReturn === null ? '—' : fmtPct(bhReturn)} tone="text-muted" />
          <Row label="CAGR" value={fmtPct(m.cagr)} tone={signClass(m.cagr)} />
          <Row label="Final equity" value={fmtMoney(m.finalEquity)} />
          <Row label="Annual volatility" value={fmtPctAbs(m.volAnn)} />
          <Row label="Calmar" value={fmtRatio(m.calmar)} />
          <Row label="Expectancy per trade" value={fmtMoney(m.expectancy, 2)} tone={signClass(m.expectancy)} />
          <Row label="Average win / loss" value={`${fmtMoney(m.avgWin, 0)} / ${fmtMoney(m.avgLoss, 0)}`} />
          <Row label="Exposure" value={fmtPctAbs(m.exposure)} title="Share of bars holding a position" />
          <Row label="Turnover per year" value={m.turnover.toFixed(0)} />
          <Row label="Average bars held" value={m.avgBarsHeld.toFixed(1)} />
          <Row label="Drawdown duration" value={`${m.maxDdDuration} bars`} />
        </div>

        <div className="tile gap-2 bg-warn/10">
          <p className="text-[12px] font-bold text-warn">Honesty check</p>
          <div className="flex flex-col gap-2 text-[12px] leading-snug text-muted">
            {sweep ? (
              <p>
                Sweep best Sharpe <span className={`font-semibold ${signClass(sweep.best?.sharpe)}`}>{fmtSigned(sweep.best?.sharpe)}</span> vs
                median <span className={`font-semibold ${signClass(sweep.median)}`}>{fmtSigned(sweep.median)}</span> over{' '}
                <span className="font-semibold text-ink">{sweep.trials}</span> combinations. The median is the honest estimate;
                the best cell is the maximum of {sweep.trials} draws.
              </p>
            ) : (
              <p>Run a sweep to see how much of this number is parameter luck.</p>
            )}
            <p>
              <span className="font-semibold text-ink">{runCount.toLocaleString()}</span> simulation{runCount === 1 ? '' : 's'} this session.
              {runCount > 80 && ' At this count, treat a single good Sharpe as a hypothesis to test elsewhere.'}
            </p>
            {isOos && (
              <p className="text-pos">
                ML positions are taken only on walk-forward out-of-sample bars — the training stretches
                produce no trades.
              </p>
            )}
          </div>
        </div>
      </div>
    </Panel>
  )
}
