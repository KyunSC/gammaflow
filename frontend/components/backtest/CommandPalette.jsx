'use client'

import { useEffect } from 'react'
import { Command } from 'cmdk'
import { useBacktest } from '../../lib/backtest/store'
import { strategiesForPlane, getStrategy } from '../../lib/backtest/strategies'
import { LIVE_SYMBOLS, LIVE_INTERVALS, LIVE_PERIODS } from '../../lib/backtest/datasets'
import { TABS } from './tabs'

/**
 * ⌘K. Everything reachable by mouse is reachable here, including the parameter
 * list — which is generated from the strategy schema, so it never falls behind
 * the panel it mirrors. The Views group is generated from the tab list the same
 * way; picking an advanced view switches Advanced on so the view is visible.
 */
export default function CommandPalette() {
  const open = useBacktest((s) => s.paletteOpen)
  const togglePalette = useBacktest((s) => s.togglePalette)
  const plane = useBacktest((s) => s.plane)
  const strategyId = useBacktest((s) => s.strategyId)
  const dataset = useBacktest((s) => s.dataset)

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        togglePalette()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [togglePalette])

  if (!open) return null

  const s = useBacktest.getState()
  const strategy = getStrategy(strategyId)
  const close = () => togglePalette(false)
  const act = (fn) => () => {
    fn()
    close()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-canvas/70 pt-[12vh] backdrop-blur-sm" onClick={close}>
      <Command
        label="Command palette"
        onClick={(e) => e.stopPropagation()}
        // The global shortcut handler ignores keys typed into inputs, and the
        // palette's search box is one — so Escape has to be handled here or the
        // overlay stays up and swallows every click behind it.
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            close()
          }
        }}
        className="w-[min(600px,92vw)] overflow-hidden rounded-2xl border border-white/10 bg-panel-3/95 shadow-[0_24px_70px_rgba(0,0,0,0.55)] backdrop-blur-xl"
        loop
      >
        <Command.Input
          autoFocus
          placeholder="Run, switch strategy, jump to a parameter…"
          className="hair-b w-full px-5 py-4 text-[14px] font-medium text-ink outline-none placeholder:text-dim"
        />
        <Command.List className="max-h-[56vh] overflow-auto p-2">
          <Command.Empty className="p-6 text-center text-[13px] text-muted">Nothing matches</Command.Empty>

          <Group heading="Run">
            <Item onSelect={act(s.run)} shortcut="R">Run backtest</Item>
            <Item onSelect={act(s.runSweep)}>Run parameter sweep</Item>
            <Item onSelect={act(s.runWalkForward)}>Run walk-forward</Item>
            <Item onSelect={act(s.runMonteCarlo)}>Run Monte Carlo</Item>
            <Item onSelect={act(s.runCostCurve)}>Run cost ladder</Item>
            <Item onSelect={act(s.toggleAutoRun)}>Toggle auto-run on parameter change</Item>
          </Group>

          <Group heading="Strategy">
            {strategiesForPlane(plane, dataset).map((st) => (
              <Item key={st.id} onSelect={act(() => s.setStrategy(st.id))} active={st.id === strategyId}>
                {st.label} <span className="text-dim">— {st.blurb}</span>
              </Item>
            ))}
          </Group>

          <Group heading="Parameters">
            {strategy.params
              .filter((p) => !p.hidden && p.type === 'number')
              .map((p) => (
                <Item
                  key={p.key}
                  onSelect={act(() => s.setFocusedParam(p.key))}
                  shortcut="[ ]"
                >
                  Focus {p.label} <span className="text-dim">= {s.currentParams()[p.key]}</span>
                </Item>
              ))}
          </Group>

          <Group heading="Dataset">
            <Item onSelect={act(() => s.setPlane('research'))} active={plane === 'research'}>
              Research plane — historical GEX + model predictions
            </Item>
            <Item onSelect={act(() => s.setPlane('live'))} active={plane === 'live'}>
              Live plane — /api/historical
            </Item>
            {plane === 'research'
              ? ['QQQ', 'SPY'].map((sym) => (
                  <Item key={sym} onSelect={act(() => s.setResearchSymbol(sym))}>
                    Load {sym} research dataset
                  </Item>
                ))
              : LIVE_SYMBOLS.map((sym) => (
                  <Item key={sym} onSelect={act(() => s.setLive({ liveSymbol: sym }))}>
                    Load {sym}
                  </Item>
                ))}
            {plane === 'live' &&
              LIVE_INTERVALS.map((iv) => (
                <Item key={iv} onSelect={act(() => s.setLive({ liveInterval: iv }))}>
                  Interval {iv}
                </Item>
              ))}
            {plane === 'live' &&
              LIVE_PERIODS.map((p) => (
                <Item key={p} onSelect={act(() => s.setLive({ livePeriod: p }))}>
                  Period {p}
                </Item>
              ))}
          </Group>

          <Group heading="Views">
            {TABS.map((t) => (
              <Item
                key={t.id}
                onSelect={act(() => {
                  // Advanced views are hidden until Advanced is on.
                  if (t.advanced) s.setAdvanced(true)
                  s.setTab(t.id)
                })}
              >
                Show {t.label} <span className="text-dim">— {t.title}</span>
              </Item>
            ))}
          </Group>

          <Group heading="Compare">
            {['A', 'B', 'C'].map((slot) => (
              <Item key={slot} onSelect={act(() => s.saveSlot(slot))}>
                Pin current run to slot {slot}
              </Item>
            ))}
          </Group>

          <Group heading="Sweep cells">
            {(s.sweep.data?.cells || [])
              .slice()
              .sort((a, b) => b.sharpe - a.sharpe)
              .slice(0, 8)
              .map((c, i) => (
                <Item key={i} onSelect={act(() => s.applySweepCell(c))}>
                  Load {s.sweep.xKey}={c.x}, {s.sweep.yKey}={c.y}{' '}
                  <span className="text-dim">— Sharpe {c.sharpe.toFixed(2)}</span>
                </Item>
              ))}
          </Group>
        </Command.List>
      </Command>
    </div>
  )
}

function Group({ heading, children }) {
  return (
    <Command.Group
      heading={heading}
      className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted"
    >
      {children}
    </Command.Group>
  )
}

function Item({ children, onSelect, shortcut, active }) {
  return (
    <Command.Item
      onSelect={onSelect}
      className={`flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-[13px] font-medium ${
        active ? 'text-accent' : 'text-ink'
      } data-[selected=true]:bg-white/10`}
    >
      <span className="flex-1 truncate">{children}</span>
      {active && <span className="text-[11px] font-semibold text-accent">Current</span>}
      {shortcut && <span className="kbd">{shortcut}</span>}
    </Command.Item>
  )
}
