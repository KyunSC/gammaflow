'use client'

import { useBacktest } from '../../lib/backtest/store'
import { getStrategy } from '../../lib/backtest/strategies'
import { fmtSigned, fmtPct, fmtDate, fmtParam, signClass } from '../../lib/backtest/format'
import { EmptyState } from './Panel'

/**
 * Expanding-window walk-forward, laid out the way `functions/ml/eval.py` folds
 * are structured: fold k trains on everything before its test slice.
 *
 * Each fold optimises the sweep axes in-sample and then trades the winner
 * out-of-sample. The IS-vs-OOS gap per fold is the headline: a strategy whose
 * in-sample Sharpe is 3 and whose out-of-sample Sharpe is 0 has been fitted to
 * noise, and no amount of curve-drawing elsewhere on this page changes that.
 */
export default function WalkForwardPanel() {
  const wf = useBacktest((s) => s.wf)
  const runWalkForward = useBacktest((s) => s.runWalkForward)
  const dataset = useBacktest((s) => s.dataset)
  const strategyId = useBacktest((s) => s.strategyId)
  const sweep = useBacktest((s) => s.sweep)
  const schema = getStrategy(strategyId).params

  const modelFolds = dataset?.ml?.folds

  return (
    <div className="flex h-full flex-col gap-3 px-4 pb-4">
      <div className="flex flex-none flex-wrap items-center gap-3">
        <p className="text-[12px] font-medium text-muted">
          5 expanding folds, optimising{' '}
          <span className="font-semibold text-ink">{labelFor(schema, sweep.xKey)}</span>
          {sweep.yKey && sweep.yKey !== sweep.xKey && (
            <>
              {' '}× <span className="font-semibold text-ink">{labelFor(schema, sweep.yKey)}</span>
            </>
          )}{' '}
          in-sample
        </p>
        <button type="button" onClick={runWalkForward} disabled={wf.running} className="btn btn-primary ml-auto">
          {wf.running ? `Fold ${Math.round(wf.progress * 5)}/5` : 'Run walk-forward'}
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto">
        {wf.error ? (
          <EmptyState>{wf.error}</EmptyState>
        ) : !wf.data ? (
          <EmptyState>
            Fit the parameters on each fold&apos;s history, trade them on the fold that follows, and
            stitch the out-of-sample pieces together. It is the only number here that was not chosen
            with hindsight.
          </EmptyState>
        ) : (
          <FoldTable wf={wf.data} dataset={dataset} schema={schema} />
        )}

        {modelFolds && (
          <div className="tile flex-none gap-2">
            <strong className="text-[13px] font-bold text-ink">Model folds (exported from the ML harness)</strong>
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="text-left text-[11px] font-semibold text-muted">
                  <th className="py-1.5 pr-3 font-semibold">Fold</th>
                  <th className="w-full py-1.5 pr-3 font-semibold">Train / test split</th>
                  <th className="num py-1.5 pr-3 font-semibold whitespace-nowrap">Out-of-sample IC</th>
                  <th className="num py-1.5 pr-3 font-semibold whitespace-nowrap">Sharpe</th>
                  <th className="num py-1.5 font-semibold whitespace-nowrap">Direction hit</th>
                </tr>
              </thead>
              <tbody>
                {modelFolds.map((f) => (
                  <tr key={f.fold}>
                    <td className="py-1.5 pr-3 font-semibold text-ink">{f.fold}</td>
                    <td className="py-1.5 pr-3">
                      <FoldBar trainFrac={f.nTrain / (f.nTrain + f.nTest)} />
                    </td>
                    <td className={`num py-1.5 pr-3 font-bold ${signClass(f.oosIc)}`}>{fmtSigned(f.oosIc, 4)}</td>
                    <td className={`num py-1.5 pr-3 font-bold ${signClass(f.oosSharpe)}`}>{fmtSigned(f.oosSharpe)}</td>
                    <td className="num py-1.5 font-bold text-ink">{(f.oosDirAcc * 100).toFixed(1)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-[11px] leading-snug text-muted">
              These are the random forest&apos;s own folds, computed by{' '}
              <span className="font-semibold text-ink">export_backtest_data.py</span> — the per-fold IC swings sign,
              which is what a three-month sample of a weak signal is supposed to look like.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

function FoldTable({ wf, dataset, schema }) {
  const worst = Math.min(...wf.folds.map((f) => f.oosSharpe))
  const best = Math.max(...wf.folds.map((f) => Math.max(f.isSharpe, f.oosSharpe)))
  const span = Math.max(Math.abs(worst), Math.abs(best), 1)

  return (
    <div className="flex flex-none flex-col gap-3">
      <div className="grid gap-2.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))' }}>
        <Stat label="Average in-sample Sharpe" value={fmtSigned(wf.avgIsSharpe)} tone="text-muted" />
        <Stat label="Average out-of-sample Sharpe" value={fmtSigned(wf.avgOosSharpe)} tone={signClass(wf.avgOosSharpe)} />
        <Stat
          label="Degradation"
          value={fmtSigned(-wf.degradation)}
          tone={wf.degradation > 1 ? 'text-neg' : 'text-ink'}
          title="OOS minus IS. A large negative number is the signature of fitting the training window."
        />
        <Stat label="Folds positive" value={`${wf.positiveFolds}/${wf.folds.length}`} tone={wf.positiveFolds > wf.folds.length / 2 ? 'text-pos' : 'text-neg'} />
        <Stat label="Stitched out-of-sample return" value={fmtPct(wf.totalReturn)} tone={signClass(wf.totalReturn)} />
        <Stat label="Trials per fold" value={wf.trialsPerFold} />
        <Stat
          label="Embargo"
          value={`${wf.embargoBars} bars`}
          title="Bars skipped between each training window and its test slice."
        />
      </div>

      <div className="tile gap-1 overflow-x-auto">
        <table className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="text-left text-[11px] font-semibold text-muted">
              <th className="py-1.5 pr-3 font-semibold">Fold</th>
              <th className="py-1.5 pr-3 font-semibold whitespace-nowrap">Test window</th>
              <th className="py-1.5 pr-3 font-semibold whitespace-nowrap">Train / test split</th>
              <th className="py-1.5 pr-3 font-semibold whitespace-nowrap" title="In-sample Sharpe (muted on purpose)">
                In-sample Sharpe
              </th>
              <th className="py-1.5 pr-3 font-semibold whitespace-nowrap" title="Out-of-sample Sharpe">
                Out-of-sample Sharpe
              </th>
              <th className="num py-1.5 pr-3 font-semibold">Trades</th>
              <th className="num py-1.5 pr-3 font-semibold">Return</th>
              <th className="py-1.5 font-semibold whitespace-nowrap">Parameters chosen</th>
            </tr>
          </thead>
          <tbody>
            {wf.folds.map((f) => (
              <tr key={f.fold} className="hair-t">
                <td className="py-2 pr-3 font-semibold text-ink">{f.fold}</td>
                <td className="py-2 pr-3 whitespace-nowrap text-muted">
                  {fmtDate(dataset.time[f.testStart])} → {fmtDate(dataset.time[f.testEnd])}
                </td>
                <td className="min-w-[110px] py-2 pr-3">
                  <FoldBar trainFrac={f.nTrain / (f.nTrain + f.nTest)} />
                </td>
                <td className="py-2 pr-3" title="In-sample Sharpe (muted on purpose)">
                  <span className="flex items-center gap-2">
                    <span className="num w-12 flex-none font-semibold text-muted">{fmtSigned(f.isSharpe)}</span>
                    <SharpeBar value={f.isSharpe} span={span} dim />
                  </span>
                </td>
                <td className="py-2 pr-3" title="Out-of-sample Sharpe">
                  <span className="flex items-center gap-2">
                    <span className={`num w-12 flex-none font-bold ${signClass(f.oosSharpe)}`}>{fmtSigned(f.oosSharpe)}</span>
                    <SharpeBar value={f.oosSharpe} span={span} />
                  </span>
                </td>
                <td className="num py-2 pr-3 font-semibold text-ink">{f.oosTrades}</td>
                <td className={`num py-2 pr-3 font-semibold ${signClass(f.oosReturn)}`}>{fmtPct(f.oosReturn)}</td>
                <td className="py-2 text-[11px] text-muted">
                  {Object.entries(f.params)
                    .filter(([k, v]) => typeof v === 'number' && labelFor(schema, k) !== k)
                    .map(([k, v]) => `${labelFor(schema, k)} ${fmtParam(v)}`)
                    .join(' · ')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="text-[11px] leading-snug text-muted">
        Faded bars are in-sample, solid bars out-of-sample. The stitched out-of-sample curve is overlaid
        on the equity chart in violet.
      </p>
    </div>
  )
}

function FoldBar({ trainFrac }) {
  return (
    <span className="flex h-2 w-full min-w-[90px] overflow-hidden rounded-full bg-panel-3" title="Train ▸ test split">
      <span className="h-full bg-hair-bright" style={{ width: `${trainFrac * 100}%` }} />
      <span className="h-full bg-accent" style={{ width: `${(1 - trainFrac) * 100}%` }} />
    </span>
  )
}

function SharpeBar({ value, span, dim }) {
  const pct = Math.min(1, Math.abs(value) / span) * 50
  const positive = value >= 0
  return (
    <span className="relative h-2 min-w-[70px] flex-1 overflow-hidden rounded-full bg-panel-3">
      <span className="absolute top-0 bottom-0 left-1/2 w-px bg-hair-bright" />
      <span
        className={`absolute top-0 bottom-0 ${dim ? 'opacity-40' : ''} ${positive ? 'bg-pos' : 'bg-neg'}`}
        style={positive ? { left: '50%', width: `${pct}%` } : { right: '50%', width: `${pct}%` }}
      />
    </span>
  )
}

function Stat({ label, value, tone, title }) {
  return (
    <div className="tile" title={title}>
      <span className="stat-label">{label}</span>
      <span className={`stat-value ${tone && tone !== 'text-dim' ? tone : ''}`}>{value}</span>
    </div>
  )
}

const labelFor = (schema, key) => schema.find((p) => p.key === key)?.label || key
