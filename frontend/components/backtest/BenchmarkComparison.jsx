'use client'

import { useEffect, useMemo, useState } from 'react'
import { useBacktest } from '../../lib/backtest/store'
import { BENCHMARKS, dailyStrategy, compareBenchmark } from '../../lib/backtest/benchmark'
import { fmtPct, fmtPctAbs, fmtSigned, signClass } from '../../lib/backtest/format'
import { THEME } from '../../lib/backtest/theme'

/** The current run against buying and holding a benchmark: a small rebased
 *  chart (strategy solid lime, benchmark dashed grey) beside the numbers. */
export default function BenchmarkComparison() {
  const dataset = useBacktest(s => s.dataset)
  const result = useBacktest(s => s.result)
  const symbol = useBacktest(s => s.benchmarkSymbol)
  const setSymbol = useBacktest(s => s.setBenchmarkSymbol)
  const [request, setRequest] = useState(null)
  const [retry, setRetry] = useState(0)
  const selected = BENCHMARKS.find(item => item.symbol === symbol) || BENCHMARKS[0]

  useEffect(() => {
    if (!dataset || !result) return
    const controller = new AbortController()
    setRequest({ result, symbol, loading: true })
    async function load() {
      try {
        const observations = dailyStrategy(dataset, result)
        const dates = [...observations.keys()].sort()
        if (dates.length < 2) throw new Error('Need at least two trading days with daily or near-close strategy marks.')
        const params = new URLSearchParams({ symbol, start: dates[0], end: dates.at(-1) })
        const response = await fetch(`/api/backtest/benchmark?${params}`, { signal: controller.signal })
        if (!response.ok) throw new Error(`Benchmark history unavailable (${response.status}).`)
        const payload = await response.json()
        if (payload.symbol !== symbol) throw new Error('Benchmark symbol mismatch')
        const data = compareBenchmark(observations, payload)
        if (!controller.signal.aborted) setRequest({ result, symbol, data })
      } catch (error) {
        if (!controller.signal.aborted) setRequest({ result, symbol, error: error.message })
      }
    }
    load()
    return () => controller.abort()
  }, [dataset, result, symbol, retry])

  const current = request?.result === result && request?.symbol === symbol ? request : null
  const data = current?.data
  const chart = useMemo(() => {
    if (!data) return null
    const values = data.points.flatMap(point => [point.strategy, point.benchmark])
    const min = Math.min(...values, 1)
    const max = Math.max(...values, 1)
    const span = max - min || 0.01
    const start = Date.parse(data.dates[0])
    const duration = Date.parse(data.dates.at(-1)) - start
    const path = key => data.points.map((point, i) => `${i ? 'L' : 'M'}${4 + (Date.parse(point.date) - start) / duration * 292},${66 - (point[key] - min) / span * 60}`).join(' ')
    return { strategy: path('strategy'), benchmark: path('benchmark'), base: 66 - (1 - min) / span * 60 }
  }, [data])

  const gap = data ? data.strategy.totalReturn - data.benchmark.totalReturn : null

  return <div className="tile gap-3 text-[12px]">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <label htmlFor="buy-hold-benchmark" className="text-[13px] font-bold text-ink">Buy and hold benchmark</label>
      <select id="buy-hold-benchmark" value={symbol} onChange={e => setSymbol(e.target.value)} className="field min-h-8 w-auto max-w-full min-w-0">
        {BENCHMARKS.map(item => <option key={item.symbol} value={item.symbol}>{item.label}</option>)}
      </select>
    </div>
    {!result ? <p className="text-muted">Run a strategy to compare it with holding {selected.label}.</p>
      : current?.error ? <p role="status" className="flex flex-wrap items-center gap-3 text-muted">{current.error} <button type="button" className="btn" onClick={() => setRetry(value => value + 1)}>Retry</button></p>
      : !data ? <p role="status" className="text-muted">Loading benchmark…</p>
      : <>
        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:items-center">
          <svg viewBox="0 0 300 72" preserveAspectRatio="none" className="h-[120px] w-full" role="img" aria-label={`Strategy versus holding ${selected.label}, both starting at 1`}>
            <line x1="4" x2="296" y1={chart.base} y2={chart.base} stroke={THEME.grid} strokeWidth="1" vectorEffect="non-scaling-stroke" />
            <path d={chart.benchmark} fill="none" stroke={THEME.muted} strokeWidth="1.5" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
            <path d={chart.strategy} fill="none" stroke={THEME.accent} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>
          <div className="flex min-w-0 flex-col gap-2">
            <table className="w-full text-[12px]">
              <thead>
                <tr className="text-[11px] font-semibold text-muted">
                  <th className="py-1.5 text-left font-semibold">Holding</th>
                  <th className="py-1.5 text-right font-semibold">Return</th>
                  <th className="py-1.5 text-right font-semibold">Drawdown</th>
                  <th className="py-1.5 text-right font-semibold">Sharpe</th>
                </tr>
              </thead>
              <tbody>{[['Strategy', data.strategy, false], [selected.label, data.benchmark, true]].map(([label, metrics, dashed]) =>
                <tr key={label}>
                  <td className="py-1.5 font-semibold text-ink">
                    <span className="flex items-center gap-2">
                      <svg width="18" height="4" aria-hidden="true" className="flex-none">
                        <line x1="0" x2="18" y1="2" y2="2" stroke={dashed ? THEME.muted : THEME.accent} strokeWidth="2" strokeDasharray={dashed ? '4 3' : undefined} />
                      </svg>
                      <span className="truncate">{label}</span>
                    </span>
                  </td>
                  <td className={`num py-1.5 font-semibold ${signClass(metrics.totalReturn)}`}>{fmtPct(metrics.totalReturn, 1)}</td>
                  <td className="num py-1.5 font-semibold text-neg">{fmtPctAbs(metrics.maxDd)}</td>
                  <td className="num py-1.5 font-semibold text-ink">{metrics.sharpe === null ? '—' : fmtSigned(metrics.sharpe)}</td>
                </tr>
              )}</tbody>
            </table>
            <p className="font-medium text-muted">Strategy minus benchmark: <span className={`font-bold ${signClass(gap)}`}>{fmtSigned(gap * 100)} pp</span></p>
          </div>
        </div>
        <p className="text-[11px] leading-snug text-dim">{data.dates[0]} → {data.dates.at(-1)} · {data.dates.length} common dates. Both rebased to 1 at the first observation.</p>
        {dataset.interval !== '1d' && <p className="text-[11px] leading-snug text-dim">Strategy uses its last available mark near 16:00 ET, which may precede the benchmark’s daily close.</p>}
      </>}
    <p className="text-[11px] leading-snug text-dim">Benchmark: adjusted closes, fully invested, no trading costs. {selected.currency} returns; no FX conversion. Strategy retains its configured costs.</p>
  </div>
}
