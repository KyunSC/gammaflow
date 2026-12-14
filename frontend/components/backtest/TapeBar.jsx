'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useBacktest } from '../../lib/backtest/store'
import { fmtDateRange } from '../../lib/backtest/format'
import { shareUrl } from '../../lib/backtest/share'
import { tabsFor, visibleTab } from './tabs'

/**
 * The page header: the view tabs, what is loaded, how long the last run took, and how many runs this
 * session has burned.
 *
 * `runs:N` is not a vanity counter. Every run, every sweep cell and every
 * walk-forward trial increments it, so the number in front of you is the size
 * of the multiple-testing problem you have created since the page loaded. A
 * Sharpe of 2 found on run 3 and one found on run 900 are not the same claim.
 */
export default function TapeBar() {
  const dataset = useBacktest((s) => s.dataset)
  const runCount = useBacktest((s) => s.runCount)
  const lastRunMs = useBacktest((s) => s.lastRunMs)
  const running = useBacktest((s) => s.running)
  const autoRun = useBacktest((s) => s.autoRun)
  const toggleAutoRun = useBacktest((s) => s.toggleAutoRun)
  const togglePalette = useBacktest((s) => s.togglePalette)
  const toggleShortcuts = useBacktest((s) => s.toggleShortcuts)
  const advanced = useBacktest((s) => s.advanced)
  const setAdvanced = useBacktest((s) => s.setAdvanced)
  const activeTab = useBacktest((s) => s.activeTab)
  const setTab = useBacktest((s) => s.setTab)
  const [copied, setCopied] = useState(false)

  // The Clipboard API rejects on insecure origins and when permission is
  // denied, so the URL always lands in the address bar too — that copy path
  // needs no permission at all.
  const copyShare = async () => {
    const url = shareUrl(useBacktest.getState())
    if (!url) return
    try {
      window.history.replaceState(null, '', url)
    } catch { /* ignore */ }
    try {
      await navigator.clipboard.writeText(url)
      setCopied('copied')
    } catch {
      setCopied('in url bar')
    }
    setTimeout(() => setCopied(false), 1800)
  }

  const snooping = runCount > 300 ? 'text-neg' : runCount > 80 ? 'text-warn' : 'text-muted'

  const tab = visibleTab(activeTab, advanced)

  return (
    <header className="flex flex-wrap items-center gap-x-2 gap-y-2 px-5 py-4 text-[12px]">
      <Link href="/" className="mr-2 text-[20px] font-extrabold text-ink no-underline hover:text-accent" title="Back to dashboard">
        Backtester
      </Link>

      <nav className="flex flex-wrap items-center gap-2" aria-label="Views">
        {tabsFor(advanced).map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            aria-pressed={tab === t.id}
            title={t.title}
            className={`btn btn-lg ${tab === t.id ? 'btn-active' : ''}`}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <span className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-2 font-medium text-muted">
        {dataset ? (
          <span className="flex flex-wrap items-center gap-x-1.5">
            <span className="font-bold text-ink">{dataset.symbol}</span>
            <Sep />
            <span>{dataset.interval}</span>
            <Sep />
            <span>{fmtDateRange(dataset.start, dataset.end)}</span>
            <Sep />
            <span>{dataset.n.toLocaleString()} bars</span>
            <Sep />
            <span className={dataset.simulated ? 'font-semibold text-warn' : dataset.plane === 'research' ? 'text-violet' : 'text-cyan'}>
              {dataset.simulated ? 'simulated data (demo)' : dataset.plane === 'research' ? (dataset.example ? 'sample data' : 'historical + gex') : 'live prices'}
            </span>
          </span>
        ) : (
          <span>No dataset</span>
        )}

        {running && <span className="font-bold text-accent">Running…</span>}
        {advanced && (
          <>
            {!running && <span>{lastRunMs.toFixed(0)} ms</span>}
            <button
              onClick={() => useBacktest.getState().toggleShortcuts(true)}
              className={`${snooping} font-bold hover:text-ink`}
              title="Runs this session — every sweep cell counts. Data-snooping tally."
            >
              {runCount.toLocaleString()} runs
            </button>
            <button
              role="switch"
              aria-checked={autoRun}
              onClick={toggleAutoRun}
              className="flex items-center gap-2 hover:text-ink"
              title="Re-run automatically when a parameter changes"
            >
              <span className="switch pointer-events-none" aria-checked={autoRun} />
              Auto-run
            </button>
          </>
        )}
        <button
          role="switch"
          aria-checked={advanced}
          onClick={() => setAdvanced(!advanced)}
          className={`flex items-center gap-2 ${advanced ? 'text-ink' : ''} hover:text-ink`}
          title="Show research tools: parameter sweeps, walk-forward, Monte Carlo, cost ladder, prop-firm accounts, custom rules, A/B/C compare"
        >
          <span className="switch pointer-events-none" aria-checked={advanced} />
          Advanced
        </button>
        <button onClick={copyShare} className="btn btn-lg" title="Copy a link that reproduces this run">
          {copied ? <span className="text-pos">{copied === 'copied' ? 'Copied' : 'In URL bar'}</span> : 'Share'}
        </button>
        {advanced && (
          <>
            <button onClick={() => toggleShortcuts(true)} className="btn btn-lg !px-3" title="Keyboard shortcuts" aria-label="Keyboard shortcuts">
              ?
            </button>
            <button onClick={() => togglePalette(true)} className="btn btn-lg" title="Command palette">
              ⌘K
            </button>
          </>
        )}
      </span>
    </header>
  )
}

const Sep = () => <span className="text-dim" aria-hidden="true">·</span>
