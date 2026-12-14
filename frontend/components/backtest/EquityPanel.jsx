'use client'

import { useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { scaleLinear } from '@visx/scale'
import { LinePath, AreaClosed } from '@visx/shape'
import { LinearGradient } from '@visx/gradient'
import { AxisBottom, AxisLeft } from '@visx/axis'
import { useBacktest } from '../../lib/backtest/store'
import { fmtMoney, fmtPct, fmtDate, fmtTime } from '../../lib/backtest/format'
import { THEME } from '../../lib/backtest/theme'
import Panel, { NoRunYet } from './Panel'
import useSize from './useSize'

const MARGIN = { top: 8, right: 52, bottom: 24, left: 8 }
const TICK = { fill: THEME.muted, fontSize: 11, fontFamily: THEME.font }
const DD_SHARE = 0.3

/**
 * Equity over the traded window, with the buy-and-hold ghost behind it and the
 * drawdown well underneath. Drawdown gets its own panel rather than a second
 * y-axis because the shape of the underwater periods is the part people skim
 * past when it is squeezed onto the same scale.
 */
export default function EquityPanel() {
  const result = useBacktest((s) => s.result)
  const dataset = useBacktest((s) => s.dataset)
  const wf = useBacktest((s) => s.wf.data)
  const [ref, { width, height }] = useSize()
  const [hover, setHover] = useState(null)

  const geom = useMemo(() => {
    if (!result || !dataset || width < 60 || height < 60) return null
    const start = result.windowStart
    const end = result.windowEnd
    const n = end - start + 1
    if (n < 2) return null

    const innerW = Math.max(10, width - MARGIN.left - MARGIN.right)
    const innerH = Math.max(10, height - MARGIN.top - MARGIN.bottom)
    const eqH = innerH * (1 - DD_SHARE) - 6
    const ddH = innerH * DD_SHARE

    // Downsample to roughly one point per pixel — a 3k-point path at 400px
    // wide is 2.5k wasted DOM coordinates.
    const stride = Math.max(1, Math.floor(n / Math.max(80, innerW)))
    const pts = []
    let lo = Infinity
    let hi = -Infinity
    for (let i = start; i <= end; i += stride) {
      const e = result.equity[i]
      const b = result.buyHold[i]
      lo = Math.min(lo, e, b)
      hi = Math.max(hi, e, b)
      pts.push({ i, e, b, dd: result.metrics.ddCurve[i - start] ?? 0 })
    }
    if (pts[pts.length - 1].i !== end) {
      pts.push({ i: end, e: result.equity[end], b: result.buyHold[end], dd: result.metrics.ddCurve[end - start] ?? 0 })
    }

    const x = scaleLinear({ domain: [start, end], range: [0, innerW] })
    const pad = (hi - lo) * 0.06 || 1
    const y = scaleLinear({ domain: [lo - pad, hi + pad], range: [eqH, 0] })
    const yDd = scaleLinear({ domain: [Math.min(-0.0001, -result.metrics.maxDd * 1.05), 0], range: [ddH, 0] })

    const stitched = wf?.stitched
      ? pts.map((p) => ({ i: p.i, v: wf.stitched[p.i] })).filter((p) => Number.isFinite(p.v))
      : null

    return { pts, x, y, yDd, innerW, innerH, eqH, ddH, start, end, stitched }
  }, [result, dataset, width, height, wf])

  const onMove = (e) => {
    if (!geom) return
    const rect = e.currentTarget.getBoundingClientRect()
    const px = e.clientX - rect.left - MARGIN.left
    const idx = Math.round(geom.x.invert(Math.max(0, Math.min(geom.innerW, px))))
    const p = geom.pts.reduce((a, b) => (Math.abs(b.i - idx) < Math.abs(a.i - idx) ? b : a), geom.pts[0])
    setHover(p)
  }

  return (
    <Panel
      label="Equity and drawdown"
      right={
        result ? (
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] font-medium text-muted">
            <Legend color={THEME.accent} label="Strategy" />
            <Legend color={THEME.muted} label={`${dataset?.symbol} buy and hold`} dashed />
            {geom?.stitched && <Legend color={THEME.violet} label="Walk-forward out-of-sample" />}
            <Legend color={THEME.neg} label="Drawdown" />
          </span>
        ) : null
      }
      className="h-full"
      scroll={false}
      delay={0.08}
    >
      <div ref={ref} className="relative h-full w-full">
        {!result ? (
          <NoRunYet what="Equity curves" />
        ) : !geom ? null : (
          <>
            <svg
              width={width}
              height={height}
              onMouseMove={onMove}
              onMouseLeave={() => setHover(null)}
              className="cursor-crosshair"
            >
              <LinearGradient id="bt-eq-fill" from={THEME.accent} fromOpacity={0.18} to={THEME.accent} toOpacity={0} />
              <LinearGradient id="bt-dd-fill" from={THEME.neg} fromOpacity={0.06} to={THEME.neg} toOpacity={0.28} />

              <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
                {/* equity */}
                <AreaClosed
                  data={geom.pts}
                  x={(d) => geom.x(d.i)}
                  y={(d) => geom.y(d.e)}
                  yScale={geom.y}
                  fill="url(#bt-eq-fill)"
                  stroke="none"
                />
                <LinePath
                  data={geom.pts}
                  x={(d) => geom.x(d.i)}
                  y={(d) => geom.y(d.b)}
                  stroke={THEME.muted}
                  strokeWidth={1.25}
                  strokeDasharray="4,4"
                />
                {geom.stitched && (
                  <LinePath
                    data={geom.stitched}
                    x={(d) => geom.x(d.i)}
                    y={(d) => geom.y(d.v)}
                    stroke={THEME.violet}
                    strokeWidth={1.5}
                    strokeOpacity={0.9}
                  />
                )}
                <LinePath data={geom.pts} x={(d) => geom.x(d.i)} y={(d) => geom.y(d.e)}>
                  {({ path }) => (
                    <motion.path
                      key={`${result.config.strategyId}-${result.metrics.finalEquity.toFixed(2)}`}
                      d={path(geom.pts) || ''}
                      fill="none"
                      stroke={THEME.accent}
                      strokeWidth={2}
                      initial={{ pathLength: 0 }}
                      animate={{ pathLength: 1 }}
                      transition={{ duration: 0.7, ease: 'easeOut' }}
                    />
                  )}
                </LinePath>
                <line x1={0} x2={geom.innerW} y1={geom.y(result.config.costs.initialCapital)} y2={geom.y(result.config.costs.initialCapital)} stroke={THEME.hairBright} strokeWidth={1} />
                <AxisLeft
                  scale={geom.y}
                  left={geom.innerW}
                  numTicks={3}
                  hideAxisLine
                  hideTicks
                  tickLabelProps={() => ({ ...TICK, dx: 6, textAnchor: 'start' })}
                  tickFormat={(v) => `${(v / 1000).toFixed(0)}k`}
                />

                {/* drawdown */}
                <g transform={`translate(0,${geom.eqH + 6})`}>
                  <AreaClosed
                    data={geom.pts}
                    x={(d) => geom.x(d.i)}
                    y={(d) => geom.yDd(d.dd)}
                    yScale={geom.yDd}
                    fill="url(#bt-dd-fill)"
                    stroke={THEME.neg}
                    strokeWidth={1}
                    strokeOpacity={0.7}
                  />
                  <AxisLeft
                    scale={geom.yDd}
                    left={geom.innerW}
                    numTicks={2}
                    hideAxisLine
                    hideTicks
                    tickLabelProps={() => ({ ...TICK, dx: 6, textAnchor: 'start' })}
                    tickFormat={(v) => `${(v * 100).toFixed(0)}%`}
                  />
                </g>

                <AxisBottom
                  top={geom.innerH}
                  scale={geom.x}
                  numTicks={Math.max(2, Math.floor(geom.innerW / 110))}
                  stroke={THEME.grid}
                  hideTicks
                  tickLength={4}
                  tickLabelProps={() => ({ ...TICK, textAnchor: 'middle' })}
                  tickFormat={(v) => fmtDate(dataset.time[Math.round(v)])}
                />

                {hover && (
                  <line
                    x1={geom.x(hover.i)}
                    x2={geom.x(hover.i)}
                    y1={0}
                    y2={geom.innerH}
                    stroke={THEME.dim}
                    strokeWidth={1}
                    strokeDasharray="2,3"
                  />
                )}
              </g>
            </svg>

            {hover && (
              <div className="tile pointer-events-none absolute top-1 left-3 bg-panel-3/95 text-[12px] shadow-lg">
                <div className="stat-label">{fmtTime(dataset.time[hover.i])}</div>
                <div className="text-[15px] font-extrabold text-ink">{fmtMoney(hover.e)}</div>
                <div className="font-medium text-muted">
                  Buy and hold <span className="font-semibold text-ink">{fmtMoney(hover.b)}</span>
                </div>
                <div className="font-medium text-muted">
                  Drawdown <span className="font-semibold text-neg">{fmtPct(hover.dd)}</span>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Panel>
  )
}

/** Heading-row legend entry: a coloured dot, or a short dashed stroke for the dashed benchmark line. */
function Legend({ color, label, dashed }) {
  return (
    <span className="flex items-center gap-1.5">
      {dashed ? (
        <svg width="14" height="8" aria-hidden="true" className="flex-none">
          <line x1="0" y1="4" x2="14" y2="4" stroke={color} strokeWidth="2" strokeDasharray="4,3" />
        </svg>
      ) : (
        <span aria-hidden="true" className="h-2 w-2 flex-none rounded-full" style={{ background: color }} />
      )}
      {label}
    </span>
  )
}
