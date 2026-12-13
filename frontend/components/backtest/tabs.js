/**
 * The views of the centre stage. `chart` and `blotter` are always there; the
 * rest are research tools and only show with Advanced on.
 */
export const TABS = [
  { id: 'chart', label: 'Chart', title: 'Price and trades over the equity curve' },
  { id: 'blotter', label: 'Trades', title: 'Every trade the run took' },
  { id: 'sweep', label: 'Sweep map', title: 'Two parameters against each other', advanced: true },
  { id: 'wf', label: 'Walk-forward', title: 'Fit on one window, test on the next', advanced: true },
  { id: 'mc', label: 'Monte Carlo', title: 'Resampled equity paths', advanced: true },
  { id: 'costs', label: 'Costs', title: 'How the result holds up as costs rise', advanced: true },
  { id: 'prop', label: 'Prop account', title: 'The run under a prop firm plan', advanced: true },
  { id: 'rules', label: 'Rules', title: 'Build a custom strategy', advanced: true },
  { id: 'compare', label: 'Compare', title: 'Saved runs A, B and C side by side', advanced: true },
]

export const tabsFor = (advanced) => TABS.filter((t) => advanced || !t.advanced)

/** The tab actually on screen: an advanced tab falls back to the chart when Advanced is off. */
export function visibleTab(activeTab, advanced) {
  return tabsFor(advanced).some((t) => t.id === activeTab) ? activeTab : 'chart'
}
