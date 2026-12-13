'use client'

import { useMemo, useState } from 'react'
import { scaleLinear } from '@visx/scale'
import { useBacktest } from '../../lib/backtest/store'
import { getStrategy, sweepableParams } from '../../lib/backtest/strategies'
import { fmtSigned, fmtPct, fmtParam, fmtMoneySigned, fmtPctAbs, signClass } from '../../lib/backtest/format'
import { Select } from './StrategyPanel'
import { EmptyState } from './Panel'
import useSize from './useSize'
import { THEME } from '../../lib/backtest/theme'

// Room the axis labels take out of the measured stage: the y title and y tick
// column on the left, the x ticks, x title and legend underneath.
const GUTTER = { left: 72, bottom: 66 }
const GAP = 3

/**
 * Two-parameter Sharpe surface.
 *
 * The number that matters here is not the best cell — it is the distance
 * between the best cell and the median one. A surface with one bright cell in
 * a field of noise is a lottery ticket; a broad plateau is a parameter the
 * strategy is genuinely insensitive to. Both readings sit in the tiles under
 * the grid so the shape cannot be admired without the caveat.
 */
export default function SweepPanel() {
  const strategyId = useBacktest((s) => s.strategyId)
  const sweep = useBacktest((s) => s.sweep)
  const setSweepAxis = useBacktest((s) => s.setSweepAxis)
  const setSweepSteps = useBacktest((s) => s.setSweepSteps)
  const runSweep = useBacktest((s) => s.runSweep)
  const applySweepCell = useBacktest((s) => s.applySweepCell)
  const params = useBacktest((s) => s.paramsByStrategy[s.strategyId])
  const [ref, { width, height }] = useSize()
  const [hover, setHover] = useState(null)
  // Colour by prop EV when the sweep ran in prop mode — the axis a
  // "profitable only as a prop account" strategy is found on.
  const [metricPick, setMetric] = useState('sharpe')
  const metric = metricPick === 'propEv' && sweep.data?.prop ? 'propEv' : 'sharpe'

  const numeric = sweepableParams(strategyId)
  const schema = getStrategy(strategyId).params

  const grid = useMemo(() => {
    const data = sweep.data
    if (!data || width < 80 || height < 80) return null
    const innerW = Math.max(20, width - GUTTER.left)
    const innerH = Math.max(20, height - GUTTER.bottom)
    const cw = innerW / data.xValues.length
    const ch = innerH / data.yValues.length
    // Diverging around zero, anchored on the larger tail so a single outlier
    // cannot make everything else look flat. Neutral is the raised panel
    // colour; positive ramps to the accent, negative to coral.
    const span = metric === 'propEv' ? data.prop : data
    const bound = Math.max(Math.abs(span.min), Math.abs(span.max), metric === 'propEv' ? 1 : 0.5)
    const color = scaleLinear({ domain: [-bound, 0, bound], range: [THEME.neg, THEME.panel3, THEME.accent], clamp: true })
    const best = metric === 'propEv' ? data.prop.best : data.best
    return { data, innerW, innerH, cw, ch, color, bound, best }
  }, [sweep.data, width, height, metric])

  const current = { x: params?.[sweep.xKey], y: params?.[sweep.yKey] }
  const xLabel = labelFor(schema, sweep.data?.xKey ?? sweep.xKey)
  const yLabel = labelFor(schema, sweep.data?.yKey ?? sweep.yKey)

  // The readout follows the pointer (or keyboard focus) and falls back to the
  // best cell of the metric on show, so the tiles never collapse.
  const shown = hover || grid?.best || null
  const nx = grid?.data.xValues.length || 1
  const ny = grid?.data.yValues.length || 1
  const showValues = grid ? grid.cw >= 36 && grid.ch >= 22 : false
  const xEvery = grid ? Math.max(1, Math.ceil(38 / grid.cw)) : 1
  const yEvery = grid ? Math.max(1, Math.ceil(16 / grid.ch)) : 1

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto px-4 pb-4">
      <div className="flex flex-none flex-wrap items-end gap-3">
        <Axis label="Across (x)" value={sweep.xKey} options={numeric} onChange={(v) => setSweepAxis('xKey', v)} />
        <Axis label="Up (y)" value={sweep.yKey} options={numeric} onChange={(v) => setSweepAxis('yKey', v)} />
        <label className="flex flex-col gap-1 text-[11px] font-medium text-muted">
          Steps per axis
          <span className="flex items-center gap-2">
            <input
              type="number"
              min={3}
              max={24}
              value={sweep.steps}
              onChange={(e) => setSweepSteps(Math.max(3, Math.min(24, Number(e.target.value))))}
              className="field num min-h-8 !w-[64px]"
            />
            <span className="text-[12px] text-muted">= {sweep.steps * sweep.steps} runs</span>
          </span>
        </label>
        {sweep.data?.prop && (
          <div className="flex flex-col gap-1 text-[11px] font-medium text-muted">
            Colour by
            <div className="flex gap-1" role="group" aria-label="Colour cells by">
              {[['sharpe', 'Sharpe'], ['propEv', 'Prop EV']].map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setMetric(id)}
                  aria-pressed={metric === id}
                  className={`btn ${metric === id ? 'btn-active' : ''}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={runSweep}
          disabled={sweep.running || numeric.length < 1}
          className="btn btn-primary ml-auto"
        >
          {sweep.running ? `Sweeping ${(sweep.progress * 100).toFixed(0)}%` : 'Run sweep'}
        </button>
      </div>

      {sweep.running && (
        <div className="h-1 w-full flex-none overflow-hidden rounded-full bg-panel-3">
          <div className="h-full rounded-full bg-accent transition-[width] duration-150" style={{ width: `${sweep.progress * 100}%` }} />
        </div>
      )}

      <div ref={ref} className="relative min-h-[260px] flex-1">
        {sweep.error ? (
          <EmptyState>{sweep.error}</EmptyState>
        ) : !sweep.data ? (
          <EmptyState>
            Pick two parameters and sweep them. Each cell is one full backtest; the run counter in the
            header will jump by {sweep.steps * sweep.steps}.
          </EmptyState>
        ) : !grid ? null : (
          <div className="absolute inset-0 flex gap-2" onMouseLeave={() => setHover(null)}>
            {/* y title, then y ticks, both outside the map */}
            <div
              className="flex-none self-stretch overflow-hidden text-center text-[11px] font-medium whitespace-nowrap text-muted"
              style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)', marginBottom: GUTTER.bottom }}
            >
              {yLabel}
            </div>
            <div
              className="grid w-10 flex-none text-right text-[11px] text-muted"
              style={{ gridTemplateRows: `repeat(${ny}, minmax(0, 1fr))`, gap: GAP, marginBottom: GUTTER.bottom }}
              aria-hidden="true"
            >
              {grid.data.yValues.map((v, i) => (
                <span key={`y${i}`} className="flex items-center justify-end overflow-hidden" style={{ gridRow: ny - i }}>
                  {i % yEvery === 0 ? fmtParam(v) : ''}
                </span>
              ))}
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div
                className="grid min-h-0 flex-1"
                style={{
                  gridTemplateColumns: `repeat(${nx}, minmax(0, 1fr))`,
                  gridTemplateRows: `repeat(${ny}, minmax(0, 1fr))`,
                  gap: GAP,
                }}
              >
                {grid.data.cells.map((c) => {
                  const isBest = grid.best && c.xi === grid.best.xi && c.yi === grid.best.yi
                  const v = c[metric]
                  const finite = Number.isFinite(v)
                  const isCurrent = c.x === current.x && c.y === current.y
                  const isHover = hover === c
                  const bg = finite ? grid.color(v) : THEME.panel2
                  return (
                    <button
                      key={`${c.xi}-${c.yi}`}
                      type="button"
                      aria-label={`${xLabel} ${fmtParam(c.x)}, ${yLabel} ${fmtParam(c.y)}: ${
                        metric === 'propEv' ? `prop EV ${fmtMoneySigned(v)}` : `Sharpe ${fmtSigned(v)}`
                      }${isBest ? ', best cell' : ''}${isCurrent ? ', current setup' : ''}. Click to load.`}
                      className="num flex min-h-0 min-w-0 items-center justify-center overflow-hidden text-[11px] font-semibold"
                      style={{
                        gridColumn: c.xi + 1,
                        gridRow: ny - c.yi,
                        background: bg,
                        // Black or white, whichever keeps 4.5:1 on this cell.
                        color: luminance(bg) > 0.179 ? '#000000' : '#ffffff',
                        borderRadius: Math.max(2, Math.min(8, Math.min(grid.cw, grid.ch) / 4)),
                        // Marks are drawn with border and inset shadow, never
                        // `outline`, so the page's keyboard focus ring survives.
                        border: isCurrent ? `2px dashed ${THEME.ink}` : 'none',
                        boxShadow: isBest
                          ? `inset 0 0 0 2px ${THEME.ink}`
                          : isHover
                            ? `inset 0 0 0 1px ${THEME.muted}`
                            : 'none',
                      }}
                      onMouseEnter={() => setHover(c)}
                      onFocus={() => setHover(c)}
                      onBlur={() => setHover(null)}
                      onClick={() => applySweepCell(c)}
                    >
                      {showValues ? cellLabel(v, metric) : ''}
                    </button>
                  )
                })}
              </div>

              {/* Fixed height (three 18px lines) so the y ticks, which leave
                  GUTTER.bottom free, stay level with the map rows. */}
              <div className="flex flex-none flex-col overflow-hidden text-center text-[11px] leading-[18px]" style={{ height: GUTTER.bottom - 6 }}>
                <div
                  className="grid h-[18px] flex-none text-muted"
                  style={{ gridTemplateColumns: `repeat(${nx}, minmax(0, 1fr))`, gap: GAP }}
                  aria-hidden="true"
                >
                  {grid.data.xValues.map((v, i) => (
                    <span key={`x${i}`} className="flex justify-center whitespace-nowrap">
                      {i % xEvery === 0 ? fmtParam(v) : ''}
                    </span>
                  ))}
                </div>
                <div className="h-[18px] flex-none truncate font-medium text-muted">{xLabel}</div>
                <div className="mt-1.5 h-[18px] flex-none truncate text-dim">
                  Solid outline = best cell · dashed = current setup · click a cell to load it
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {sweep.data && (
        <div className="flex flex-none flex-wrap items-stretch gap-2.5">
          {shown && (
            <div className="tile gap-2.5" style={{ flex: '2 1 320px' }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong className="text-[13px] font-bold text-ink">
                  {xLabel} {fmtParam(shown.x)} · {yLabel} {fmtParam(shown.y)}
                </strong>
                <span className="text-[11px] font-medium text-muted">
                  {hover ? 'Under the pointer · click to load' : `Best cell by ${metric === 'propEv' ? 'prop EV' : 'Sharpe'}`}
                </span>
              </div>
              <div className="grid gap-2.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))' }}>
                <Readout label="Sharpe" value={fmtSigned(shown.sharpe)} tone={signClass(shown.sharpe)} />
                {Number.isFinite(shown.propEv) && (
                  <>
                    <Readout label="Prop EV" value={fmtMoneySigned(shown.propEv)} tone={signClass(shown.propEv)} />
                    <Readout label="Pass rate" value={fmtPctAbs(shown.passRate)} />
                  </>
                )}
                <Readout label="Total return" value={fmtPct(shown.totalReturn)} tone={signClass(shown.totalReturn)} />
                <Readout label="Max drawdown" value={`${(shown.maxDd * 100).toFixed(1)}%`} />
                <Readout label="Trades" value={shown.nTrades} />
              </div>
            </div>
          )}

          <div className="tile gap-2.5" style={{ flex: '2 1 320px' }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-[13px] font-bold text-ink">Whole surface</strong>
              <span className="text-[11px] font-medium text-muted">{sweep.data.trials} trials</span>
            </div>
            <div className="grid gap-2.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))' }}>
              <Readout label="Best Sharpe" value={fmtSigned(sweep.data.best?.sharpe)} tone={signClass(sweep.data.best?.sharpe)} />
              <Readout label="Median Sharpe" value={fmtSigned(sweep.data.median)} tone={signClass(sweep.data.median)} />
              <Readout
                label="Middle half (IQR)"
                value={`${fmtSigned(sweep.data.p25)} → ${fmtSigned(sweep.data.p75)}`}
                small
              />
              {metric === 'propEv' && (
                <>
                  <Readout
                    label="Best prop EV"
                    value={fmtMoneySigned(sweep.data.prop.best?.propEv)}
                    tone={signClass(sweep.data.prop.best?.propEv)}
                  />
                  <Readout
                    label="Median prop EV"
                    value={fmtMoneySigned(sweep.data.prop.median)}
                    tone={signClass(sweep.data.prop.median)}
                  />
                </>
              )}
            </div>
            <p className="text-[11px] leading-snug text-muted">
              Best-of-{sweep.data.trials} is a maximum, not an estimate. Quote the median unless the whole
              neighbourhood is green.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

function Axis({ label, value, options, onChange }) {
  return (
    <label className="flex flex-col gap-1 text-[11px] font-medium text-muted">
      {label}
      <div className="w-[168px]">
        <Select value={value || ''} onChange={onChange} options={options.map((p) => ({ value: p.key, label: p.label }))} />
      </div>
    </label>
  )
}

function Readout({ label, value, tone, small }) {
  return (
    <div className="min-w-0">
      <div className="stat-label">{label}</div>
      <div className={`${small ? 'text-[15px] leading-7' : 'text-[20px] leading-7'} font-extrabold whitespace-nowrap ${tone && tone !== 'text-dim' ? tone : 'text-ink'}`}>
        {value}
      </div>
    </div>
  )
}

/** Short in-cell value: one decimal of Sharpe, whole dollars (k above 1,000) of prop EV. */
function cellLabel(v, metric) {
  if (!Number.isFinite(v)) return '–'
  const sign = v < 0 ? '−' : ''
  const a = Math.abs(v)
  if (metric !== 'propEv') return `${sign}${a.toFixed(1)}`
  return a >= 1000 ? `${sign}${(a / 1000).toFixed(1)}k` : `${sign}${Math.round(a)}`
}

/** WCAG relative luminance of a `#rrggbb` or `rgb(r, g, b)` colour. */
function luminance(css) {
  let rgb
  if (css.startsWith('#')) {
    const n = parseInt(css.slice(1), 16)
    rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  } else {
    rgb = (css.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number)
  }
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const labelFor = (schema, key) => schema.find((p) => p.key === key)?.label || key
