'use client'

import { useMemo } from 'react'
import { scaleLinear } from '@visx/scale'
import { LinePath, AreaClosed } from '@visx/shape'
import { useBacktest } from '../../lib/backtest/store'
import { fmtPct, fmtPctAbs } from '../../lib/backtest/format'
import { EmptyState } from './Panel'
import useSize from './useSize'
import { THEME, alpha } from '../../lib/backtest/theme'

const MARGIN = { top: 10, right: 50, bottom: 22, left: 6 }
const AXIS = { fill: THEME.muted, fontSize: 11, fontFamily: THEME.font }

/**
 * Block bootstrap of the realised trade sequence.
 *
 * Blocks, not individual trades: consecutive trades in a trend strategy are
 * correlated, and resampling them independently produces a confidence band that
 * is far too tight. The block size is exposed because it is an assumption, not
 * a constant — the ML README's IC intervals make the same choice at ~1 trading
 * day of bars.
 */
export default function MonteCarloPanel() {
  const mc = useBacktest((s) => s.mc)
  const result = useBacktest((s) => s.result)
  const runMonteCarlo = useBacktest((s) => s.runMonteCarlo)
  const setMcOption = useBacktest((s) => s.setMcOption)
  const [ref, { width, height }] = useSize()

  const geom = useMemo(() => {
    const d = mc.data
    if (!d || width < 80 || height < 60) return null
    const innerW = Math.max(20, width - MARGIN.left - MARGIN.right)
    const innerH = Math.max(20, height - MARGIN.top - MARGIN.bottom)
    const steps = d.fan.steps
    const lo = Math.min(...d.fan.bands[0])
    const hi = Math.max(...d.fan.bands[d.fan.bands.length - 1], d.observedFinal)
    const x = scaleLinear({ domain: [0, steps - 1], range: [0, innerW] })
    const y = scaleLinear({ domain: [lo * 0.98, hi * 1.02], range: [innerH, 0] })

    const stride = Math.max(1, Math.floor(steps / Math.max(60, innerW)))
    const idx = []
    for (let i = 0; i < steps; i += stride) idx.push(i)
    if (idx[idx.length - 1] !== steps - 1) idx.push(steps - 1)

    const band = (loI, hiI) => idx.map((i) => ({ i, lo: d.fan.bands[loI][i], hi: d.fan.bands[hiI][i] }))
    return {
      x, y, innerW, innerH, idx,
      outer: band(0, 4),
      inner: band(1, 3),
      median: idx.map((i) => ({ i, v: d.fan.bands[2][i] })),
      observed: d.observedFinal,
      steps,
    }
  }, [mc.data, width, height])

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto px-4 pb-4">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <label className="flex items-center gap-2 text-[12px] font-medium text-muted">
          Block size
          <input
            type="number"
            min={1}
            max={50}
            value={mc.blockSize}
            onChange={(e) => setMcOption({ blockSize: Math.max(1, Math.min(50, Number(e.target.value))) })}
            className="field h-8 w-16 text-right"
          />
          trades
        </label>
        <label className="flex items-center gap-2 text-[12px] font-medium text-muted">
          Paths
          <input
            type="number"
            min={100}
            max={5000}
            step={100}
            value={mc.paths}
            onChange={(e) => setMcOption({ paths: Math.max(100, Math.min(5000, Number(e.target.value))) })}
            className="field h-8 w-20 text-right"
          />
        </label>
        <button onClick={runMonteCarlo} disabled={mc.running || !result?.trades?.length} className="btn btn-primary ml-auto">
          {mc.running ? 'Resampling…' : 'Run Monte Carlo'}
        </button>
      </div>

      {mc.data && !mc.error && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-medium text-muted">
          <Key swatch={<span className="h-0.5 w-4 rounded-full" style={{ background: THEME.ink }} />}>Median path</Key>
          <Key swatch={<span className="h-2.5 w-4 rounded-sm" style={{ background: alpha(THEME.accent, 0.32) }} />}>25th to 75th percentile</Key>
          <Key swatch={<span className="h-2.5 w-4 rounded-sm" style={{ background: alpha(THEME.accent, 0.12) }} />}>5th to 95th percentile</Key>
          <Key swatch={<span className="w-4 border-t-2 border-dashed" style={{ borderColor: THEME.neg }} />}>Actual final equity</Key>
        </div>
      )}

      <div ref={ref} className="relative min-h-[160px] flex-1">
        {mc.error ? (
          <EmptyState>{mc.error}</EmptyState>
        ) : !mc.data ? (
          <EmptyState>
            Resample the realised trade sequence in blocks to see how much of the equity curve was
            ordering luck. 5/25/50/75/95 percentile fan.
          </EmptyState>
        ) : !geom ? null : (
          <svg width={width} height={height} className="absolute inset-0">
            <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
              <AreaClosed
                data={geom.outer}
                x={(d) => geom.x(d.i)}
                y0={(d) => geom.y(d.lo)}
                y1={(d) => geom.y(d.hi)}
                yScale={geom.y}
                fill={alpha(THEME.accent, 0.12)}
                stroke="none"
              />
              <AreaClosed
                data={geom.inner}
                x={(d) => geom.x(d.i)}
                y0={(d) => geom.y(d.lo)}
                y1={(d) => geom.y(d.hi)}
                yScale={geom.y}
                fill={alpha(THEME.accent, 0.2)}
                stroke="none"
              />
              <line x1={0} x2={geom.innerW} y1={geom.y(1)} y2={geom.y(1)} stroke={THEME.hairBright} strokeDasharray="3,3" />
              <LinePath data={geom.median} x={(d) => geom.x(d.i)} y={(d) => geom.y(d.v)} stroke={THEME.ink} strokeWidth={2} />
              <line
                x1={0}
                x2={geom.innerW}
                y1={geom.y(geom.observed)}
                y2={geom.y(geom.observed)}
                stroke={THEME.neg}
                strokeWidth={1.5}
                strokeDasharray="5,4"
              />
              <text x={geom.innerW + 6} y={geom.y(geom.observed)} dominantBaseline="middle" {...AXIS} fill={THEME.neg} fontWeight={600}>
                Actual
              </text>
              <text x={0} y={geom.innerH + 16} {...AXIS}>
                Trade 0
              </text>
              <text x={geom.innerW} y={geom.innerH + 16} textAnchor="end" {...AXIS}>
                Trade {geom.steps - 1}
              </text>
            </g>
          </svg>
        )}
      </div>

      {mc.data && (
        <div className="flex flex-none flex-col gap-2">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
            <Stat label="Median final" value={fmtPct(mc.data.finalP50 - 1)} />
            <Stat label="5th → 95th percentile" value={`${fmtPct(mc.data.finalP05 - 1)} → ${fmtPct(mc.data.finalP95 - 1)}`} />
            <Stat label="Actual" value={fmtPct(mc.data.observedFinal - 1)} />
            <Stat label="P(loss)" value={fmtPctAbs(mc.data.probLoss)} tone={mc.data.probLoss > 0.3 ? 'text-neg' : 'text-ink'} />
            <Stat label="Median max drawdown" value={fmtPctAbs(mc.data.ddP50)} />
            <Stat label="95th percentile max drawdown" value={fmtPctAbs(mc.data.ddP95)} tone="text-neg" />
          </div>
          <p className="max-w-[90ch] text-[12px] leading-relaxed text-muted">
            {mc.data.paths.toLocaleString()} paths, blocks of {mc.data.blockSize} trades over{' '}
            {mc.data.nTrades} realised trades. If the actual line sits near the top of the fan, the
            observed run was a good draw rather than a typical one.
          </p>
        </div>
      )}
    </div>
  )
}

function Key({ swatch, children }) {
  return (
    <span className="flex items-center gap-1.5">
      {swatch}
      {children}
    </span>
  )
}

function Stat({ label, value, tone }) {
  return (
    <div className="tile">
      <span className="stat-label">{label}</span>
      <span className={`stat-value ${tone || ''}`}>{value}</span>
    </div>
  )
}
