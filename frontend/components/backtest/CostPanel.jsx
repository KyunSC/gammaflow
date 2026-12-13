'use client'

import { useMemo } from 'react'
import { scaleLinear } from '@visx/scale'
import { LinePath } from '@visx/shape'
import { useBacktest } from '../../lib/backtest/store'
import { fmtSigned, fmtPct, signClass } from '../../lib/backtest/format'
import { EmptyState } from './Panel'
import useSize from './useSize'
import { THEME } from '../../lib/backtest/theme'

const MARGIN = { top: 14, right: 18, bottom: 30, left: 46 }
const AXIS = { fill: THEME.muted, fontSize: 11, fontFamily: THEME.font }

/**
 * Sharpe against a slippage ladder.
 *
 * Intraday strategies die here more often than anywhere else in the backtester: a
 * 5m mean-reversion rule that trades 800 times can look excellent at 0 bp and be
 * worthless at 3. The break-even slippage — where the curve crosses zero — is
 * the number worth quoting next to any Sharpe on this page.
 */
export default function CostPanel() {
  const data = useBacktest((s) => s.costCurve)
  const runCostCurve = useBacktest((s) => s.runCostCurve)
  const costs = useBacktest((s) => s.costs)
  const setCosts = useBacktest((s) => s.setCosts)
  const result = useBacktest((s) => s.result)
  const prop = useBacktest((s) => s.prop)
  const setProp = useBacktest((s) => s.setProp)
  // Prop mode trades futures, where slippage is quoted in ticks.
  const unit = prop.enabled ? 'ticks' : 'bp'
  const slipValue = prop.enabled ? prop.slippageTicks : costs.slippageBps
  const setSlip = (v) => (prop.enabled ? setProp({ slippageTicks: v }) : setCosts({ slippageBps: v }))
  const [ref, { width, height }] = useSize()

  const geom = useMemo(() => {
    if (!data?.length || width < 60 || height < 60) return null
    const innerW = Math.max(20, width - MARGIN.left - MARGIN.right)
    const innerH = Math.max(20, height - MARGIN.top - MARGIN.bottom)
    const sharpes = data.map((d) => d.sharpe)
    const lo = Math.min(0, ...sharpes)
    const hi = Math.max(0, ...sharpes)
    const pad = (hi - lo) * 0.1 || 0.5
    return {
      innerW,
      innerH,
      x: scaleLinear({ domain: [data[0].slippageBps, data[data.length - 1].slippageBps], range: [0, innerW] }),
      y: scaleLinear({ domain: [lo - pad, hi + pad], range: [innerH, 0] }),
    }
  }, [data, width, height])

  // Slippage at which Sharpe crosses zero. `null` means the strategy never
  // cleared zero even at no cost — reporting "0.00 bp" there would read as a
  // knife-edge result rather than what it is: no edge to erode.
  const breakEven = useMemo(() => {
    if (!data?.length) return null
    if (data[0].sharpe <= 0) return null
    for (let i = 1; i < data.length; i++) {
      if (data[i - 1].sharpe > 0 && data[i].sharpe <= 0) {
        const a = data[i - 1]
        const b = data[i]
        const t = a.sharpe / (a.sharpe - b.sharpe)
        return a.slippageBps + t * (b.slippageBps - a.slippageBps)
      }
    }
    return Infinity
  }, [data])

  const last = data?.length ? data[data.length - 1] : null

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto px-4 pb-4">
      <div className="flex flex-none flex-wrap items-stretch gap-3">
        <label className="tile min-w-[260px] flex-1">
          <span className="stat-label">Slippage per fill</span>
          <span className="flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={12}
              step={0.25}
              value={slipValue}
              onChange={(e) => setSlip(Number(e.target.value))}
              className="h-8 min-w-0 flex-1 cursor-pointer"
            />
            <span className="num w-24 whitespace-nowrap text-[15px] font-extrabold text-ink">
              {slipValue.toFixed(2)} <span className="text-[11px] font-medium text-muted">{unit}</span>
            </span>
          </span>
        </label>
        {result && (
          <div className="tile">
            <span className="stat-label">Live Sharpe</span>
            <span className={`stat-value ${signClass(result.metrics.sharpe)}`}>{fmtSigned(result.metrics.sharpe)}</span>
          </div>
        )}
        <div className="flex items-center">
          <button onClick={runCostCurve} className="btn">
            {data ? 'Recompute ladder' : 'Run cost ladder'}
          </button>
        </div>
      </div>

      {data && (
        <div className="grid flex-none grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3">
          <div className="tile">
            <span className="stat-label">Break-even slippage</span>
            <span
              className={`stat-value ${
                breakEven === null || breakEven < 2 ? 'text-neg' : breakEven === Infinity ? 'text-pos' : 'text-ink'
              }`}
            >
              {breakEven === null ? 'None' : breakEven === Infinity ? 'Above ladder' : `${breakEven.toFixed(2)} ${unit}`}
            </span>
            {breakEven === null && <span className="text-[11px] font-medium text-muted">Negative at 0 {unit}</span>}
          </div>
          <div className="tile">
            <span className="stat-label">Sharpe at 0 {unit}</span>
            <span className={`stat-value ${signClass(data[0].sharpe)}`}>{fmtSigned(data[0].sharpe)}</span>
          </div>
          <div className="tile">
            <span className="stat-label">
              Sharpe at {last.slippageBps} {unit}
            </span>
            <span className={`stat-value ${signClass(last.sharpe)}`}>{fmtSigned(last.sharpe)}</span>
          </div>
          <div className="tile">
            <span className="stat-label">Trades</span>
            <span className="stat-value">{data[0].nTrades}</span>
          </div>
          <div className="tile" title="Total return at the first rung of the ladder, before slippage is added">
            <span className="stat-label">Return before slippage</span>
            <span className={`stat-value ${signClass(data[0].totalReturn)}`}>{fmtPct(data[0].totalReturn)}</span>
          </div>
        </div>
      )}

      <div ref={ref} className="relative min-h-[200px] flex-1">
        {!data ? (
          <EmptyState>
            Re-run the same strategy across a slippage ladder. An edge that only exists at zero cost is
            not an edge.
          </EmptyState>
        ) : !geom ? null : (
          <svg width={width} height={height} role="img" aria-label={`Sharpe ratio against slippage in ${unit}`}>
            <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
              <line x1={0} x2={geom.innerW} y1={0} y2={0} stroke={THEME.grid} />
              <line x1={0} x2={geom.innerW} y1={geom.innerH} y2={geom.innerH} stroke={THEME.grid} />
              <line x1={0} x2={geom.innerW} y1={geom.y(0)} y2={geom.y(0)} stroke={THEME.hairBright} />
              <LinePath data={data} x={(d) => geom.x(d.slippageBps)} y={(d) => geom.y(d.sharpe)} stroke={THEME.accent} strokeWidth={2} />
              {data.map((d) => (
                <circle
                  key={d.slippageBps}
                  cx={geom.x(d.slippageBps)}
                  cy={geom.y(d.sharpe)}
                  r={3.5}
                  fill={d.sharpe >= 0 ? THEME.pos : THEME.neg}
                  stroke={THEME.panel}
                  strokeWidth={1.5}
                />
              ))}
              <line
                x1={geom.x(Math.min(slipValue, last.slippageBps))}
                x2={geom.x(Math.min(slipValue, last.slippageBps))}
                y1={0}
                y2={geom.innerH}
                stroke={THEME.cyan}
                strokeDasharray="3,4"
              />
              {[0, geom.innerH].map((yy, i) => (
                <text key={i} x={-8} y={i === 0 ? 9 : geom.innerH} textAnchor="end" {...AXIS}>
                  {i === 0 ? fmtSigned(geom.y.invert(0), 1) : fmtSigned(geom.y.invert(geom.innerH), 1)}
                </text>
              ))}
              {/* The last rung's label carries the unit, so the two never overlap. */}
              {data.map((d, i) =>
                i % 2 === 0 && i !== data.length - 1 ? (
                  <text key={d.slippageBps} x={geom.x(d.slippageBps)} y={geom.innerH + 18} textAnchor="middle" {...AXIS}>
                    {d.slippageBps}
                  </text>
                ) : null,
              )}
              <text x={geom.innerW} y={geom.innerH + 18} textAnchor="end" {...AXIS}>
                {data.length % 2 === 1 ? `${last.slippageBps} ${unit}` : unit}
              </text>
            </g>
          </svg>
        )}
      </div>
    </div>
  )
}
