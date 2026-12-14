'use client'

import { useRef, useState, useMemo } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useBacktest } from '../../lib/backtest/store'
import { fmtTime, fmtMoneySigned, fmtPct, fmtNum, signClass } from '../../lib/backtest/format'
import { EmptyState, NoRunYet } from './Panel'

// Columns share the row's width by weight (`flex-[n]`), so the table fills the
// Trades view at any width. The header and the scrolling body both reserve the
// scrollbar gutter, which keeps the header lined up with the rows; below
// `min-w` the whole table scrolls sideways instead of squeezing the columns.
const COLS = [
  { key: 'n', label: '#', w: 'flex-[3]', align: 'justify-end text-right' },
  { key: 'side', label: 'Side', w: 'flex-[6]', align: 'justify-start text-left' },
  { key: 'entryTime', label: 'Entry time', w: 'flex-[13]', align: 'justify-start text-left' },
  { key: 'entryPrice', label: 'Entry price', w: 'flex-[10]', align: 'justify-end text-right' },
  { key: 'exitTime', label: 'Exit time', w: 'flex-[13]', align: 'justify-start text-left' },
  { key: 'exitPrice', label: 'Exit price', w: 'flex-[10]', align: 'justify-end text-right' },
  { key: 'bars', label: 'Bars', w: 'flex-[5]', align: 'justify-end text-right' },
  { key: 'pnlPct', label: 'Return', w: 'flex-[8]', align: 'justify-end text-right' },
  { key: 'pnl', label: 'P/L', w: 'flex-[9]', align: 'justify-end text-right' },
  { key: 'mae', label: 'MAE', w: 'flex-[6]', align: 'justify-end text-right' },
  { key: 'reason', label: 'Reason', w: 'flex-[9]', align: 'justify-start text-left' },
]
const W = Object.fromEntries(COLS.map((c) => [c.key, `${c.w} min-w-0`]))
const ROW_HEIGHT = 36

/**
 * Every fill the engine made. Virtualized because a 5m mean-reversion strategy
 * over three months produces thousands of rows, and the whole point of the
 * blotter is that you can scroll it looking for the trade that broke the curve.
 */
export default function Blotter() {
  const result = useBacktest((s) => s.result)
  const selectTrade = useBacktest((s) => s.selectTrade)
  const selected = useBacktest((s) => s.selectedTrade)
  const parentRef = useRef(null)
  const [sort, setSort] = useState({ key: null, dir: 1 })

  const trades = useMemo(() => {
    const list = result?.trades ? result.trades.map((t, i) => ({ ...t, n: i + 1 })) : []
    if (!sort.key) return list
    return [...list].sort((a, b) => {
      const av = a[sort.key]
      const bv = b[sort.key]
      if (typeof av === 'string') return sort.dir * av.localeCompare(bv)
      return sort.dir * (av - bv)
    })
  }, [result, sort])

  const rowVirtualizer = useVirtualizer({
    count: trades.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  })

  if (!result) return <NoRunYet what="Trades" />
  if (!trades.length) {
    return (
      <EmptyState>
        The strategy never entered. Loosen the entry condition, or check that the warm-up period is not
        eating the whole sample.
      </EmptyState>
    )
  }

  const toggleSort = (key) => setSort((s) => (s.key === key ? { key, dir: -s.dir } : { key, dir: 1 }))

  return (
    <div className="flex h-full flex-col px-2 pb-2">
      <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden">
        <div className="flex h-full min-w-[700px] flex-col">
          <div className="flex flex-none gap-3 overflow-hidden px-3 py-1 text-[11px] font-semibold text-muted [scrollbar-gutter:stable]">
            {COLS.map((c) => (
              <button
                key={c.key}
                onClick={() => toggleSort(c.key)}
                title={`Sort by ${c.label === '#' ? 'trade number' : c.label.toLowerCase()}`}
                className={`${W[c.key]} ${c.align} flex min-h-8 items-center gap-1 truncate p-0 hover:text-ink ${
                  sort.key === c.key ? 'text-ink' : ''
                }`}
              >
                {c.label}
                {sort.key === c.key ? <span className="text-accent">{sort.dir > 0 ? '↑' : '↓'}</span> : null}
              </button>
            ))}
          </div>

          <div ref={parentRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]">
            <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
              {rowVirtualizer.getVirtualItems().map((v) => {
                const t = trades[v.index]
                const isSel = selected && selected.entryIdx === t.entryIdx
                return (
                  <div
                    key={v.key}
                    onClick={() => selectTrade(t)}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: v.size, transform: `translateY(${v.start}px)` }}
                    className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 text-[12px] font-medium ${
                      isSel ? 'bg-accent/15' : v.index % 2 ? 'bg-panel-2/50' : ''
                    } hover:bg-panel-3`}
                    title="Click to pan the chart to this trade"
                  >
                    <span className={`${W.n} num text-dim`}>{t.n}</span>
                    <span className={W.side}>
                      <span
                        className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize ${
                          t.side === 'long' ? 'bg-pos/15 text-pos' : 'bg-neg/15 text-neg'
                        }`}
                      >
                        {t.side}
                      </span>
                    </span>
                    <span className={`${W.entryTime} truncate text-muted`}>{fmtTime(t.entryTime)}</span>
                    <span className={`${W.entryPrice} num text-ink`}>{fmtNum(t.entryPrice, 2)}</span>
                    <span className={`${W.exitTime} truncate text-muted`}>{fmtTime(t.exitTime)}</span>
                    <span className={`${W.exitPrice} num text-ink`}>{fmtNum(t.exitPrice, 2)}</span>
                    <span className={`${W.bars} num text-muted`}>{t.bars}</span>
                    <span className={`${W.pnlPct} num font-semibold ${signClass(t.pnlPct)}`}>{fmtPct(t.pnlPct)}</span>
                    <span className={`${W.pnl} num font-bold ${signClass(t.pnl)}`}>{fmtMoneySigned(t.pnl, 0)}</span>
                    <span className={`${W.mae} num text-muted`}>{fmtPct(t.mae, 1)}</span>
                    <span className={`${W.reason} truncate text-muted`}>{t.reason}</span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-none flex-wrap items-center gap-x-4 gap-y-1 px-3 pt-2 text-[11px] font-medium text-muted">
        <span>
          <span className="font-bold text-ink">{trades.length}</span> trades
        </span>
        <span>Exits: {summariseReasons(trades)}</span>
        <span className="ml-auto text-dim">Click a row to pan the chart</span>
      </div>
    </div>
  )
}

function summariseReasons(trades) {
  const counts = {}
  for (const t of trades) counts[t.reason] = (counts[t.reason] || 0) + 1
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(', ')
}
