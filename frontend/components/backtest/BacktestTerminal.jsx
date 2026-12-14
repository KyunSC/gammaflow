'use client'

import { useEffect, useState } from 'react'
import { Group, Panel as Pane, Separator, useDefaultLayout } from 'react-resizable-panels'
import { useBacktest } from '../../lib/backtest/store'
import { getStrategy, FAMILIES, strategiesForPlane } from '../../lib/backtest/strategies'
import { decodeConfig } from '../../lib/backtest/share'
import TapeBar from './TapeBar'
import StrategyPanel from './StrategyPanel'
import PricePanel from './PricePanel'
import EquityPanel from './EquityPanel'
import MetricsPanel from './MetricsPanel'
import ComparePanel from './ComparePanel'
import Blotter from './Blotter'
import SweepPanel from './SweepPanel'
import WalkForwardPanel from './WalkForwardPanel'
import MonteCarloPanel from './MonteCarloPanel'
import CostPanel from './CostPanel'
import RuleBuilder from './RuleBuilder'
import PropPanel from './PropPanel'
import CommandPalette from './CommandPalette'
import ShortcutSheet from './ShortcutSheet'
import KpiStrip from './KpiStrip'
import Panel, { PanelError } from './Panel'
import { TABS, visibleTab } from './tabs'

export default function BacktestTerminal() {
  const activeTab = useBacktest((s) => s.activeTab)
  const datasetError = useBacktest((s) => s.datasetError)
  const datasetNotice = useBacktest((s) => s.datasetNotice)
  const setExample = useBacktest((s) => s.setExample)
  const advanced = useBacktest((s) => s.advanced)
  const runError = useBacktest((s) => s.runError)
  const configError = useBacktest((s) => s.configError)
  const loadDataset = useBacktest((s) => s.loadDataset)
  const wide = useWide()
  // Column widths are dragged on the gaps between panels and remembered.
  const cols = useDefaultLayout({ id: 'backtest:cols', onlySaveAfterUserInteractions: true })
  const tab = visibleTab(activeTab, advanced)

  // Boot: restore a shared config, learn what research datasets exist, load.
  useEffect(() => {
    const store = useBacktest.getState()
    // UI preference first, so a shared link that needs advanced can override it.
    store.restoreUi()
    store.hydrate(decodeConfig(window.location.search))
    store.loadDataset()
  }, [])

  useKeyboard()

  const errors = (
    <>
      {datasetNotice && !datasetError && (
        <div className="mx-5 mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-warn/10 px-4 py-2.5 text-[12px] text-warn">
          <span className="flex-1">{datasetNotice}</span>
          <button onClick={() => setExample(false)} className="btn">
            Retry server
          </button>
        </div>
      )}
      {datasetError && (
        <PanelError>
          {datasetError}
          <button onClick={loadDataset} className="btn ml-3">
            Retry
          </button>
        </PanelError>
      )}
      {runError && <PanelError>{runError}</PanelError>}
      {configError && <PanelError>{configError}</PanelError>}
    </>
  )

  // Setup on the left and the headline numbers on the right stay put; the
  // centre stage is whatever the header tab says.
  const numbers = advanced ? <MetricsPanel /> : <KpiStrip />

  return (
    <div className="relative flex h-screen flex-col overflow-hidden">
      <TapeBar />
      {errors}

      {wide ? (
        <Group
          id="backtest:cols"
          orientation="horizontal"
          defaultLayout={cols.defaultLayout}
          onLayoutChanged={cols.onLayoutChanged}
          className="min-h-0 flex-1 px-5 pb-5"
        >
          <Pane id="setup" defaultSize={320} minSize={240} maxSize={560} groupResizeBehavior="preserve-pixel-size">
            <StrategyPanel />
          </Pane>
          <Handle label="Resize setup" />
          <Pane id="stage" minSize="30%" className="flex min-h-0 min-w-0 flex-col gap-3">
            <Stage tab={tab} />
          </Pane>
          <Handle label="Resize numbers" />
          <Pane
            id="numbers"
            defaultSize={300}
            minSize={220}
            maxSize={560}
            groupResizeBehavior="preserve-pixel-size"
            className="flex min-h-0 flex-col gap-3 overflow-y-auto"
          >
            {numbers}
          </Pane>
        </Group>
      ) : (
        // Under 1100px three columns stop being usable — stack instead.
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-3 pb-4">
          <div className="shrink-0">{numbers}</div>
          <div className={`flex shrink-0 flex-col gap-3 ${tab === 'rules' ? '' : 'h-[640px]'}`}>
            <Stage tab={tab} />
          </div>
          <div className="shrink-0">
            <StrategyPanel />
          </div>
        </div>
      )}

      <CommandPalette />
      <ShortcutSheet />
    </div>
  )
}

/** The draggable gap between two panels. Double-click puts it back. */
function Handle({ vertical = false, label }) {
  return <Separator aria-label={label} className={`bt-sep ${vertical ? 'bt-sep-y' : 'bt-sep-x'}`} />
}

/** Price over equity, with a draggable split between them. */
function ChartStage() {
  const rows = useDefaultLayout({ id: 'backtest:chart-rows', onlySaveAfterUserInteractions: true })
  return (
    <Group
      id="backtest:chart-rows"
      orientation="vertical"
      defaultLayout={rows.defaultLayout}
      onLayoutChanged={rows.onLayoutChanged}
      className="min-h-0 flex-1"
    >
      <Pane id="price" defaultSize="60%" minSize={160}>
        <PricePanel />
      </Pane>
      <Handle vertical label="Resize price and equity" />
      <Pane id="equity" defaultSize="40%" minSize={140}>
        <EquityPanel />
      </Pane>
    </Group>
  )
}

/** The centre of the page. Each tab is one full-height view. */
function Stage({ tab }) {
  if (tab === 'chart') return <ChartStage />
  if (tab === 'compare') {
    return (
      <div className="min-h-0 flex-1">
        <ComparePanel />
      </div>
    )
  }
  const meta = TABS.find((t) => t.id === tab)
  return (
    <Panel label={meta.label} right={<span className="text-[12px] font-medium text-muted">{meta.title}</span>} className="min-h-0 flex-1" scroll={false} delay={0.04}>
      {tab === 'blotter' && <Blotter />}
      {tab === 'sweep' && <SweepPanel />}
      {tab === 'wf' && <WalkForwardPanel />}
      {tab === 'mc' && <MonteCarloPanel />}
      {tab === 'costs' && <CostPanel />}
      {tab === 'rules' && <RuleBuilder />}
      {tab === 'prop' && <PropPanel />}
    </Panel>
  )
}

function useWide() {
  const [wide, setWide] = useState(true)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1100px)')
    const apply = () => setWide(mq.matches)
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [])
  return wide
}

/** Keyboard-first: run, family switch, param stepping, panel jumps. Typing in a
 *  field always wins — no shortcut fires while an input has focus. */
function useKeyboard() {
  useEffect(() => {
    const onKey = (e) => {
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey) return
      const s = useBacktest.getState()

      switch (e.key) {
        case 'r':
        case 'R':
          e.preventDefault()
          s.run()
          break
        case '[':
          e.preventDefault()
          s.nudgeFocusedParam(-1)
          break
        case ']':
          e.preventDefault()
          s.nudgeFocusedParam(1)
          break
        case 's':
          s.setAdvanced(true)
          s.setTab('sweep')
          s.runSweep()
          break
        case 'w':
          s.setAdvanced(true)
          s.setTab('wf')
          s.runWalkForward()
          break
        case 'm':
          s.setAdvanced(true)
          s.setTab('mc')
          s.runMonteCarlo()
          break
        case 'a':
        case 'b':
        case 'c':
          s.setAdvanced(true)
          s.saveSlot(e.key.toUpperCase())
          break
        case '?':
          s.toggleShortcuts(true)
          break
        case 'Escape':
          s.togglePalette(false)
          s.toggleShortcuts(false)
          break
        default: {
          const fam = FAMILIES.find((f) => f.hotkey === e.key)
          if (fam) {
            const first = strategiesForPlane(s.plane, s.dataset).find((st) => st.family === fam.id)
            if (first && getStrategy(s.strategyId).family !== fam.id) s.setStrategy(first.id)
          }
        }
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
}
