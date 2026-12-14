'use client'

import { motion, AnimatePresence } from 'framer-motion'
import { useBacktest } from '../../lib/backtest/store'

const KEYS = [
  ['⌘K', 'Command palette'],
  ['R', 'Run backtest'],
  ['1 – 4', 'Strategy family: technical, gamma, model, custom'],
  ['[  ]', 'Step the focused parameter down / up'],
  ['S', 'Run parameter sweep'],
  ['W', 'Run walk-forward'],
  ['M', 'Run Monte Carlo'],
  ['A B C', 'Pin the current run to a compare slot'],
  ['?', 'This sheet'],
  ['Esc', 'Close'],
]

export default function ShortcutSheet() {
  const open = useBacktest((s) => s.shortcutsOpen)
  const toggle = useBacktest((s) => s.toggleShortcuts)
  const runCount = useBacktest((s) => s.runCount)

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/70 backdrop-blur-sm"
          onClick={() => toggle(false)}
        >
          <motion.div
            initial={{ y: 8, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 8, opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={(e) => e.stopPropagation()}
            className="w-[min(480px,92vw)] rounded-2xl border border-white/10 bg-panel-3/95 p-6 shadow-[0_24px_70px_rgba(0,0,0,0.55)] backdrop-blur-xl"
          >
            <p className="mb-4 text-[15px] font-bold text-ink">Keyboard shortcuts</p>
            <div className="flex flex-col gap-2.5">
              {KEYS.map(([k, label]) => (
                <div key={k} className="flex items-center gap-3">
                  <span className="kbd w-[68px] flex-none text-center">{k}</span>
                  <span className="text-[13px] font-medium text-ink">{label}</span>
                </div>
              ))}
            </div>
            <div className="mt-5 rounded-xl bg-white/5 px-4 py-3 text-[12px] leading-relaxed text-muted">
              <p>
                <span className="font-bold text-ink">Runs: {runCount.toLocaleString()}</span> counts every
                simulation this session — single runs, sweep cells and walk-forward trials alike.
              </p>
              <p className="mt-1">
                It is a data-snooping tally. The more of these you burn on one dataset, the more a
                good-looking Sharpe is the maximum of many draws rather than an estimate of an edge.
              </p>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
