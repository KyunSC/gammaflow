'use client'

import { useMemo } from 'react'
import { scaleLinear } from '@visx/scale'
import { LinePath } from '@visx/shape'
import { useBacktest } from '../../lib/backtest/store'
import { fmtSigned, fmtPct, fmtPctAbs, signClass } from '../../lib/backtest/format'
import { THEME, SERIES } from '../../lib/backtest/theme'
import Panel from './Panel'
import useSize from './useSize'
import BenchmarkComparison from './BenchmarkComparison'

const SLOTS = ['A', 'B', 'C']
const SLOT_COLORS = { A: SERIES[0], B: SERIES[1], C: SERIES[2] }
/** Room on the left of the plot for the "% from start" axis labels. */
const AXIS_W = 48

function SlotStat({ label, value, tone }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="stat-label">{label}</span>
      <span className={`text-[16px] leading-tight font-extrabold ${tone}`}>{value}</span>
    </div>
  )
}

/**
 * Three pinned runs, side by side: one card per slot, then their equity curves
 * overlaid on a full-height chart, then the buy-and-hold benchmark.
 *
 * Comparison is the only way to read a Sharpe: 1.4 means nothing alone, and
 * means quite a lot next to the same strategy without the GEX regime gate.
 */
export default function ComparePanel() {
  const slots = useBacktest((s) => s.slots)
  const saveSlot = useBacktest((s) => s.saveSlot)
  const clearSlot = useBacktest((s) => s.clearSlot)
  const loadSlot = useBacktest((s) => s.loadSlot)
  const result = useBacktest((s) => s.result)
  const [ref, { width, height }] = useSize()

  const filled = SLOTS.filter((k) => slots[k])

  const geom = useMemo(() => {
    if (!filled.length || width < 60 || height < 40) return null
    let lo = Infinity
    let hi = -Infinity
    let maxLen = 0
    const series = filled.map((k) => {
      const s = slots[k]
      const start = s.windowStart
      const n = s.equity.length
      const stride = Math.max(1, Math.floor((n - start) / Math.max(60, width)))
      const pts = []
      for (let i = start; i < n; i += stride) {
        const v = s.equity[i] / s.equity[start]
        lo = Math.min(lo, v)
        hi = Math.max(hi, v)
        pts.push({ t: (i - start) / (n - start), v })
      }
      maxLen = Math.max(maxLen, pts.length)
      return { key: k, pts }
    })
    const pad = (hi - lo) * 0.06 || 0.01
    const y = scaleLinear({ domain: [lo - pad, hi + pad], range: [height - 8, 8] })
    const ticks = y.ticks(5)
    // Enough decimals that neighbouring axis labels never read the same.
    const step = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) * 100 : 1
    const dp = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3
    return {
      series,
      x: scaleLinear({ domain: [0, 1], range: [AXIS_W, width - 4] }),
      y,
      ticks,
      dp,
    }
  }, [filled.join(''), slots, width, height])

  return (
    <Panel label="Compare" className="h-full" bodyClassName="flex flex-col gap-3 px-4 pt-1 pb-4" delay={0.1}>
      <div className="grid flex-none grid-cols-1 gap-3 md:grid-cols-3">
        {SLOTS.map((k) => {
          const s = slots[k]
          return (
            <div key={k} className="tile gap-3">
              <div className="flex items-center gap-2">
                <span
                  className="flex h-7 w-7 flex-none items-center justify-center rounded-lg text-[13px] font-extrabold"
                  style={{ background: SLOT_COLORS[k], color: THEME.onAccent }}
                >
                  {k}
                </span>
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[13px] font-bold text-ink">{s ? s.label : `Slot ${k}`}</span>
                  <span className="truncate text-[11px] font-medium text-muted">{s ? s.symbol : 'Empty'}</span>
                </div>
              </div>

              {s ? (
                <div className="grid grid-cols-3 gap-2">
                  <SlotStat label="Sharpe" value={fmtSigned(s.metrics.sharpe)} tone={signClass(s.metrics.sharpe)} />
                  <SlotStat label="Return" value={fmtPct(s.metrics.totalReturn, 1)} tone={signClass(s.metrics.totalReturn)} />
                  <SlotStat label="Drawdown" value={fmtPctAbs(s.metrics.maxDd)} tone="text-neg" />
                </div>
              ) : (
                <p className="text-[12px] leading-snug text-muted">Pin the current run here to hold it while you change parameters.</p>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => saveSlot(k)}
                  disabled={!result}
                  className="btn"
                  title={`Pin the current run to slot ${k}`}
                >
                  {s ? 'Replace' : 'Pin current run'}
                </button>
                {s && (
                  <>
                    <button type="button" onClick={() => loadSlot(k)} className="btn" title="Load these parameters">
                      Load
                    </button>
                    <button type="button" onClick={() => clearSlot(k)} className="btn" title="Clear slot" aria-label={`Clear slot ${k}`}>
                      Clear
                    </button>
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {/* The measured box is always mounted so the size hook has something to
          observe before the first run is pinned. */}
      <div className="relative min-h-[200px] flex-1">
        <div ref={ref} className="absolute inset-0">
          {geom && (
            <svg width={width} height={height} role="img" aria-label="Pinned runs, each as percent change from its own start">
              {geom.ticks.map((t) => (
                <g key={t}>
                  <line
                    x1={AXIS_W}
                    x2={width - 4}
                    y1={geom.y(t)}
                    y2={geom.y(t)}
                    stroke={t === 1 ? THEME.hairBright : THEME.grid}
                    strokeDasharray={t === 1 ? '3,3' : undefined}
                  />
                  <text
                    x={AXIS_W - 8}
                    y={geom.y(t)}
                    dy="0.32em"
                    textAnchor="end"
                    fill={THEME.muted}
                    fontSize={11}
                    fontFamily={THEME.font}
                  >
                    {`${t > 1 ? '+' : ''}${((t - 1) * 100).toFixed(geom.dp).replace(/^-(0(\.0+)?)$/, '$1')}%`}
                  </text>
                </g>
              ))}
              {/* Start line, in case 1 is not one of the round ticks. */}
              {!geom.ticks.includes(1) && (
                <line x1={AXIS_W} x2={width - 4} y1={geom.y(1)} y2={geom.y(1)} stroke={THEME.hairBright} strokeDasharray="3,3" />
              )}
              {geom.series.map((s) => (
                <LinePath
                  key={s.key}
                  data={s.pts}
                  x={(d) => geom.x(d.t)}
                  y={(d) => geom.y(d.v)}
                  stroke={SLOT_COLORS[s.key]}
                  strokeWidth={2}
                  strokeLinejoin="round"
                />
              ))}
            </svg>
          )}
        </div>
        {!filled.length && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center">
            <p className="max-w-[46ch] text-[13px] leading-relaxed text-muted">
              Pin a run to A, B or C to hold it while you change parameters. Curves are normalised to their
              own start, so different capital settings still compare.
            </p>
          </div>
        )}
      </div>

      <div className="flex-none">
        <BenchmarkComparison />
      </div>
    </Panel>
  )
}
