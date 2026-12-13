'use client'

import { useBacktest } from '../../lib/backtest/store'
import { signClass } from '../../lib/backtest/format'
import { Headline } from './MetricsPanel'

/**
 * Simple view's answer to "did it make money?": the six headline numbers,
 * in the right-hand column. The full MetricsPanel (and the honesty notes) live in Advanced.
 */
export default function KpiStrip() {
  const result = useBacktest((s) => s.result)
  const setAdvanced = useBacktest((s) => s.setAdvanced)

  const m = result?.metrics
  const bh = result?.buyHold
  const bhReturn = bh ? bh[result.windowEnd] / bh[result.windowStart] - 1 : NaN
  const vsHold = m ? m.totalReturn - bhReturn : NaN

  return (
    <section className="panel shrink-0" aria-label="Headline numbers">
      <div className="grid grid-cols-2 gap-x-3 gap-y-4 p-4">
        <Headline label="Total return" value={m ? m.totalReturn * 100 : NaN} suffix="%" tone={m && signClass(m.totalReturn)} />
        <Headline
          label="vs buy & hold"
          value={vsHold * 100}
          suffix="%"
          tone={signClass(vsHold)}
          title="Strategy total return minus holding the same symbol over the same window"
        />
        <Headline label="Sharpe" value={m ? m.sharpe : NaN} tone={m && signClass(m.sharpe)} title="Annualised, from per-bar returns" />
        <Headline label="Max drawdown" value={m ? m.maxDd * 100 : NaN} dp={1} suffix="%" tone={m ? 'text-neg' : undefined} />
        <Headline label="Win rate" value={m ? m.hitRate * 100 : NaN} dp={1} suffix="%" />
        <Headline label="Trades" value={m ? m.nTrades : NaN} dp={0} />
      </div>
      <button
        onClick={() => setAdvanced(true)}
        className="btn mx-4 mb-4"
        title="Open the advanced view with every metric, sweeps, walk-forward and Monte Carlo"
      >
        All metrics and research tools
      </button>
    </section>
  )
}
