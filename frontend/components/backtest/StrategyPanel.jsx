'use client'

import { useBacktest } from '../../lib/backtest/store'
import { getStrategy, strategiesForPlane, FAMILIES, STRATEGIES } from '../../lib/backtest/strategies'
import { LIVE_SYMBOLS, LIVE_PERIODS, LIVE_INTERVALS } from '../../lib/backtest/datasets'
import { propSetup, newsRuleFor } from '../../lib/backtest/prop'
import { FIRMS, FIRM_LIST, PROP_ASOF, firmPreset, fundedMinis, priceLabel, resolvePlan, sizesFor } from '../../lib/backtest/prop/firms'
import { FUTURES_LIVE_SYMBOLS, contractsForSymbol } from '../../lib/backtest/prop/contracts'
import { fmtCompact } from '../../lib/backtest/format'
import { IMPACT_OPTIONS, RETRIEVED as NEWS_RETRIEVED } from '../../lib/backtest/news'
import Panel from './Panel'

/**
 * The left column: pick a strategy, tune it, pick data, run.
 *
 * Nothing here is hand-written per strategy. The parameter inputs are rendered
 * from `strategy.params`, which is the same schema the sweep axes and the
 * command palette read, so adding a knob to a strategy makes it appear in all
 * three places at once.
 *
 * Costs and exits start collapsed. The account section is always here;
 * switching it to a prop firm opens the advanced view, where the prop tab lives.
 *
 * Look: one rounded card with no panel title. The strategy name is the heading,
 * sections are plain bold headings separated by spacing, and Run is pinned to
 * the bottom of the card.
 */
export default function StrategyPanel() {
  return (
    <Panel className="h-full" delay={0.02} bodyClassName="flex flex-col">
      <div className="flex flex-1 flex-col gap-6 p-4">
        <StrategySection />
        <DatasetSection />
        <CostSection />
        <RiskSection />
        <PropSection />
      </div>
      <RunBar />
    </Panel>
  )
}

const LABEL = 'text-[12px] font-medium text-muted'
const NOTE = 'text-[11px] leading-relaxed text-muted'

function Section({ title, children, right }) {
  return (
    <section>
      <div className="mb-2.5 flex min-h-[24px] items-center gap-2">
        <h3 className="m-0 flex-1 truncate text-[13px] font-bold text-ink">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  )
}

function Caret() {
  return (
    <svg className="bt-caret shrink-0 text-muted" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** A section that starts closed, with its current settings readable in the summary. */
function Collapsible({ title, summary, children }) {
  return (
    <details className="bt-details">
      <summary className="flex min-h-[32px] items-center gap-2 rounded-lg">
        <Caret />
        <span className="shrink-0 text-[13px] font-bold text-ink">{title}</span>
        <span className="min-w-0 flex-1 truncate text-right text-[11px] font-medium text-muted" title={summary}>
          {summary}
        </span>
      </summary>
      <div className="mt-2.5">{children}</div>
    </details>
  )
}

function Segmented({ value, onChange, options }) {
  return (
    <div className="grid grid-cols-2 gap-1.5">
      {options.map((o) => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          aria-pressed={value === o.value}
          className={`btn px-2 ${value === o.value ? 'btn-active' : ''}`}
          title={o.title}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

function Switch({ checked, onChange, title, label }) {
  return (
    <button
      role="switch"
      aria-checked={Boolean(checked)}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className="switch"
      title={title}
    />
  )
}

/** Label on the left, one control (switch, select, value) on the right. */
function Row({ label, labelTitle, title, children, onMouseDown }) {
  return (
    <div className="flex min-h-[32px] items-center justify-between gap-3" title={title} onMouseDown={onMouseDown}>
      <span className={`min-w-0 flex-1 truncate ${LABEL}`} title={labelTitle}>
        {label}
      </span>
      {children}
    </div>
  )
}

function DatasetSection() {
  const plane = useBacktest((s) => s.plane)
  const setPlane = useBacktest((s) => s.setPlane)
  const liveSymbol = useBacktest((s) => s.liveSymbol)
  const livePeriod = useBacktest((s) => s.livePeriod)
  const liveInterval = useBacktest((s) => s.liveInterval)
  const setLive = useBacktest((s) => s.setLive)
  const researchSymbol = useBacktest((s) => s.researchSymbol)
  const setResearchSymbol = useBacktest((s) => s.setResearchSymbol)
  const researchIndex = useBacktest((s) => s.researchIndex)
  const dataset = useBacktest((s) => s.dataset)
  const advanced = useBacktest((s) => s.advanced)

  const researchSets = researchIndex?.datasets || []
  const example = useBacktest((s) => s.example)
  const setExample = useBacktest((s) => s.setExample)
  const refreshDataset = useBacktest((s) => s.refreshDataset)
  const loading = useBacktest((s) => s.datasetLoading)
  const propOn = useBacktest((s) => s.prop.enabled)

  return (
    <Section title="Data">
      <Segmented
        value={plane}
        onChange={setPlane}
        options={[
          { value: 'research', label: 'Historical + GEX', title: 'Published history with bar-aligned gamma levels and model predictions. Needed for Gamma and Model strategies.' },
          { value: 'live', label: 'Live prices', title: 'OHLCV straight from /api/historical, any symbol and interval. No historical GEX: the gamma endpoint only returns the current snapshot.' },
        ]}
      />

      <div className="mt-2">
        {plane === 'live' ? (
          <div className="grid grid-cols-3 gap-1.5">
            <Select value={liveSymbol} onChange={(v) => setLive({ liveSymbol: v })} options={propOn ? FUTURES_LIVE_SYMBOLS : LIVE_SYMBOLS} />
            <Select value={livePeriod} onChange={(v) => setLive({ livePeriod: v })} options={LIVE_PERIODS} />
            <Select value={liveInterval} onChange={(v) => setLive({ liveInterval: v })} options={LIVE_INTERVALS} />
          </div>
        ) : (
          <Select
            value={researchSymbol}
            onChange={setResearchSymbol}
            options={researchSets.length ? researchSets.map((d) => d.symbol) : ['QQQ', 'SPY']}
          />
        )}
      </div>

      <p className={`mt-2 mb-0 ${NOTE}`}>
        {loading
          ? 'Loading…'
          : plane === 'research'
            ? `5-minute bars with gamma levels${example ? ' (bundled sample)' : ''}.`
            : 'Recent prices only — Gamma and Model strategies need historical data.'}
      </p>

      {dataset?.simulated && !loading && (
        <p className="mt-2 mb-0 text-[11px] leading-relaxed font-medium text-warn" role="alert">
          Simulated data (demo): these {dataset.symbol} bars are generated, not market history. Any result on them is meaningless.
        </p>
      )}

      {advanced && (
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex min-h-[32px] items-center gap-2">
            {plane === 'research' && (
              <label className={`flex flex-1 cursor-pointer items-center gap-2 ${LABEL}`}>
                <input type="checkbox" checked={example} onChange={(e) => setExample(e.target.checked)} className="h-4 w-4 accent-accent" />
                Bundled sample
              </label>
            )}
            <button className="btn ml-auto" disabled={loading} onClick={refreshDataset}>
              {loading ? 'Loading…' : 'Refresh'}
            </button>
          </div>
          {dataset && (
            <p className={`m-0 ${NOTE}`}>
              {dataset.generatedAt && <>Generated {dataset.generatedAt.slice(0, 10)} · </>}
              {dataset.version && <>Version {dataset.version.slice(0, 8)} · </>}
              {(dataset.cached || researchIndex?.cached) && <>Offline cache (≤24h old) · </>}
              {dataset.quality?.predictionValidation === 'legacy-unverified' && <>Legacy model predictions; training overlap unverified. · </>}
              {dataset.plane === 'live' && <>Exploratory snapshot; shared links reload current history. · </>}
              {dataset.plane === 'research' && dataset.ml && <>Model: {dataset.ml.model}, {dataset.ml.horizon}</>}
            </p>
          )}
        </div>
      )}
    </Section>
  )
}

function StrategySection() {
  const plane = useBacktest((s) => s.plane)
  const dataset = useBacktest((s) => s.dataset)
  const strategyId = useBacktest((s) => s.strategyId)
  const setStrategy = useBacktest((s) => s.setStrategy)
  const params = useBacktest((s) => s.paramsByStrategy[s.strategyId])
  const setParam = useBacktest((s) => s.setParam)
  const resetParams = useBacktest((s) => s.resetParams)
  const focusedParam = useBacktest((s) => s.focusedParam)
  const setFocusedParam = useBacktest((s) => s.setFocusedParam)
  const setTab = useBacktest((s) => s.setTab)
  const setAdvanced = useBacktest((s) => s.setAdvanced)

  const strategy = getStrategy(strategyId)
  // While a dataset loads, only the plane decides availability — otherwise
  // every research-only strategy would blink out until the bars arrive.
  const available = new Set(strategiesForPlane(plane, dataset ?? undefined).map((s) => s.id))
  const why = (s) => (s.plane === 'research' && plane !== 'research' ? 'needs historical data' : 'not in this dataset')
  // Family buttons do what the 1–4 hotkeys do: jump to the family's first
  // available strategy. The select below then lists that family only.
  const families = FAMILIES.map((f) => {
    const members = STRATEGIES.filter((s) => s.family === f.id)
    return { ...f, members, first: members.find((s) => available.has(s.id)) }
  }).filter((f) => f.members.length)
  const siblings = STRATEGIES.filter((s) => s.family === strategy.family).map((s) => ({
    value: s.id,
    label: available.has(s.id) ? s.label : `${s.label} (${why(s)})`,
    disabled: !available.has(s.id),
  }))

  const schema = strategy.params.filter((p) => !p.hidden)

  return (
    <section>
      <div className="flex items-start gap-2">
        <h2 className="m-0 min-w-0 flex-1 text-[17px] leading-snug font-bold text-ink">{strategy.label}</h2>
        <button onClick={resetParams} className="btn shrink-0" title="Reset parameters to defaults">
          Reset
        </button>
      </div>
      <p className="mt-1 mb-3 text-[12px] leading-relaxed font-medium text-muted">{strategy.blurb}</p>

      <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="Strategy family">
        {families.map((f) => (
          <button
            key={f.id}
            onClick={() => {
              if (f.first && strategy.family !== f.id) setStrategy(f.first.id)
            }}
            disabled={!f.first}
            aria-pressed={strategy.family === f.id}
            className={`btn px-0 ${strategy.family === f.id ? 'btn-active' : ''}`}
            title={f.first ? `${f.label} strategies (${f.hotkey})` : `${f.label}: ${why(f.members[0])}`}
          >
            {f.label}
          </button>
        ))}
      </div>
      {siblings.length > 1 && (
        <div className="mt-1.5">
          <Select value={strategyId} onChange={setStrategy} options={siblings} />
        </div>
      )}

      <div className="mt-3 flex flex-col gap-1">
        {schema.map((p) => (
          <ParamField
            key={p.key}
            schema={p}
            value={params?.[p.key]}
            focused={focusedParam === p.key}
            onFocus={() => setFocusedParam(p.key)}
            onChange={(v) => setParam(p.key, v)}
          />
        ))}
        {strategyId === 'custom' && (
          <button
            onClick={() => {
              setAdvanced(true)
              setTab('rules')
            }}
            className="btn mt-1 w-full"
          >
            Open rule builder
          </button>
        )}
      </div>
    </section>
  )
}

/** Label and number box on one line, the slider underneath. */
function SliderRow({ label, value, min, max, step, onChange, hint, focused, onMouseDown }) {
  return (
    <div
      className={`-mx-2 rounded-lg px-2 py-1 ${focused ? 'bg-accent/10 ring-1 ring-accent/40' : ''}`}
      title={hint}
      onMouseDown={onMouseDown}
    >
      <div className="flex items-center justify-between gap-3">
        <span className={`min-w-0 flex-1 truncate ${LABEL}`} title={hint ? undefined : label}>
          {label}
        </span>
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          aria-label={label}
          className="field num w-[92px] shrink-0 font-bold"
        />
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={`${label} slider`}
        className="m-0 mt-1 block h-5 w-full cursor-pointer scheme-dark"
      />
    </div>
  )
}

/** One row per schema entry. Number params also get `[` / `]` stepping when
 *  focused, which is how the keyboard-first param search works. */
function ParamField({ schema, value, onChange, focused, onFocus }) {
  if (schema.type === 'boolean') {
    return (
      <Row label={schema.label} labelTitle={schema.label} onMouseDown={onFocus}>
        <Switch checked={value} onChange={onChange} label={schema.label} />
      </Row>
    )
  }

  if (schema.type === 'select') {
    return (
      <Row label={schema.label} labelTitle={schema.label} onMouseDown={onFocus}>
        <div className="w-[136px] shrink-0">
          <Select value={value} onChange={onChange} options={schema.options} />
        </div>
      </Row>
    )
  }

  return (
    <SliderRow
      label={schema.label}
      value={value ?? schema.default}
      min={schema.min}
      max={schema.max}
      step={schema.step}
      onChange={onChange}
      focused={focused}
      onMouseDown={onFocus}
    />
  )
}

function CostSection() {
  const costs = useBacktest((s) => s.costs)
  const setCosts = useBacktest((s) => s.setCosts)
  const propOn = useBacktest((s) => s.prop.enabled)

  if (propOn) {
    return (
      <Collapsible title="Costs and sizing" summary="Per contract">
        <p className={`m-0 ${NOTE}`}>
          Prop mode sizes in contracts: commission and slippage are set per contract under{' '}
          <span className="font-semibold text-ink">Account</span>, and capital is the account size.
        </p>
      </Collapsible>
    )
  }

  const summary = `${costs.slippageBps}bp · $${costs.commissionPerTrade} · $${fmtCompact(costs.initialCapital)} · ${costs.sizePct}×`
  return (
    <Collapsible title="Costs and sizing" summary={summary}>
      <div className="flex flex-col gap-1">
        <NumRow
          label="Slippage (bp)"
          value={costs.slippageBps}
          min={0}
          max={20}
          step={0.5}
          onChange={(v) => setCosts({ slippageBps: v })}
          hint="Drag this up and watch the edge die — the single most honest control on the page."
        />
        <NumRow label="Commission ($)" value={costs.commissionPerTrade} min={0} max={10} step={0.1} onChange={(v) => setCosts({ commissionPerTrade: v })} />
        <NumRow label="Capital ($)" value={costs.initialCapital} min={1000} max={1000000} step={1000} onChange={(v) => setCosts({ initialCapital: v })} />
        <NumRow label="Size (× equity)" value={costs.sizePct} min={0.1} max={3} step={0.1} onChange={(v) => setCosts({ sizePct: v })} />
      </div>
    </Collapsible>
  )
}

function RiskSection() {
  const risk = useBacktest((s) => s.risk)
  const setRisk = useBacktest((s) => s.setRisk)
  const propOn = useBacktest((s) => s.prop.enabled)
  const prop = useBacktest((s) => s.prop)

  const flat = propOn || risk.flatAtSessionEnd
  // In prop mode the plan's news rule applies unless the user set or cleared one.
  const plan = propOn ? resolvePlan(prop) : null
  const news = newsRuleFor(risk, plan)
  const firmNews = Boolean(news) && news === plan?.news
  const uncovered = useBacktest((s) => s.result?.newsUncoveredBars || 0)
  const newsSkipped = useBacktest((s) => Boolean(s.result?.newsSkipped))
  const setNews = (patch) => setRisk({ newsBlackout: { impact: news?.impact || 'high', beforeMin: news?.beforeMin ?? 5, afterMin: news?.afterMin ?? 15, ...patch } })
  const parts = [
    risk.stopPct ? `stop ${risk.stopPct}%` : null,
    risk.targetPct ? `target ${risk.targetPct}%` : null,
    risk.maxBars ? `${risk.maxBars} bars` : null,
    flat ? 'flat at close' : null,
    news?.impact ? `flat ${news.impact} news` : null,
    risk.allowShort ? null : 'long only',
  ].filter(Boolean).join(' · ') || 'strategy exits only'
  const summary = parts.charAt(0).toUpperCase() + parts.slice(1)

  return (
    <Collapsible title="Exits" summary={summary}>
      <div className="flex flex-col gap-1">
        <NumRow label="Stop (%)" value={risk.stopPct} min={0} max={10} step={0.05} onChange={(v) => setRisk({ stopPct: v })} hint="0 disables" />
        <NumRow label="Target (%)" value={risk.targetPct} min={0} max={10} step={0.05} onChange={(v) => setRisk({ targetPct: v })} hint="0 disables" />
        <NumRow label="Max bars" value={risk.maxBars} min={0} max={200} step={1} onChange={(v) => setRisk({ maxBars: v })} hint="0 disables" />
        <Row label="Flat at close">
          {propOn ? (
            <span className="text-[12px] font-semibold text-ink" title="Prop firms require no overnight positions">
              Forced · 16:45 ET
            </span>
          ) : (
            <Switch checked={risk.flatAtSessionEnd} onChange={(v) => setRisk({ flatAtSessionEnd: v })} label="Flat at close" />
          )}
        </Row>
        <Row label="Allow shorts">
          <Switch checked={risk.allowShort} onChange={(v) => setRisk({ allowShort: v })} label="Allow shorts" />
        </Row>
        <Row
          label="Flat for news"
          title={`Scheduled US releases (CPI, NFP, FOMC, ISM…), calendar as of ${NEWS_RETRIEVED}. High = ForexFactory's red folder, medium = orange, low = yellow; the tiers are ours.`}
        >
          <div className="w-[136px] shrink-0">
            <Select
              value={news?.impact || 'off'}
              onChange={(v) => (v === 'off' ? setRisk({ newsBlackout: plan?.news ? false : null }) : setNews({ impact: v }))}
              options={[{ value: 'off', label: 'Off' }, ...IMPACT_OPTIONS.map((o) => ({ value: o.id, label: o.label }))]}
            />
          </div>
        </Row>
        {news?.impact ? (
          <>
            {firmNews ? (
              <p className={`m-0 ${NOTE}`}>
                {plan.planLabel} rule{news.maxBarMin ? `, applied on bars up to ${news.maxBarMin}m` : ''}. Editing it makes it yours.
              </p>
            ) : null}
            <NumRow label="Minutes before" value={news.beforeMin} min={0} max={60} step={1} onChange={(v) => setNews({ beforeMin: v })} hint="Flat this long before each release" />
            <NumRow label="Minutes after" value={news.afterMin} min={0} max={120} step={1} onChange={(v) => setNews({ afterMin: v })} hint="No position until this long after it" />
            {newsSkipped && news.maxBarMin ? (
              <p className="m-0 text-[11px] leading-relaxed font-medium text-warn">
                Not applied: bars are longer than {news.maxBarMin}m, too coarse for this window.
              </p>
            ) : null}
            {uncovered > 0 ? (
              <p className="m-0 text-[11px] leading-relaxed font-medium text-warn">
                {uncovered.toLocaleString()} bars are past the news calendar ({NEWS_RETRIEVED}) and were not filtered.
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </Collapsible>
  )
}

/** Sticky footer so Run never scrolls out of reach. */
function RunBar() {
  const run = useBacktest((s) => s.run)
  const running = useBacktest((s) => s.running)
  const dataset = useBacktest((s) => s.dataset)
  const autoRun = useBacktest((s) => s.autoRun)
  const toggleAutoRun = useBacktest((s) => s.toggleAutoRun)

  return (
    <div className="hair-t sticky bottom-0 bg-panel px-4 py-3">
      <button
        onClick={run}
        disabled={running || !dataset}
        className="btn btn-primary btn-lg w-full"
        title="Run backtest (R)"
      >
        {running ? 'Running…' : autoRun ? 'Re-run' : 'Run backtest'}
      </button>
      <label className={`mt-2.5 flex cursor-pointer items-center gap-2.5 ${LABEL}`}>
        <Switch checked={autoRun} onChange={toggleAutoRun} title="Re-run automatically when a setting changes" />
        <span>{autoRun ? 'Results update as you edit' : 'Auto-update off'}</span>
      </label>
    </div>
  )
}

/** Rule fields a user can override, in display order. `pct` values are
 *  stored as fractions and edited as percentages. */
const RULE_FIELDS = [
  { key: 'price', label: 'Price ($)' },
  { key: 'activationFee', label: 'Activation ($)' },
  { key: 'profitTarget', label: 'Eval target ($)', evalOnly: true },
  { key: 'evalConsistency', label: 'Eval consistency %', pct: true, evalOnly: true },
  { key: 'maxLoss', label: 'Max loss ($)' },
  { key: 'dailyLossLimit', label: 'Daily limit ($)' },
  { key: 'maxMinis', label: 'Max minis' },
  { key: 'fundedConsistency', label: 'Funded consistency %', pct: true },
  { key: 'buffer', label: 'Buffer ($)' },
  { key: 'minDayProfit', label: 'Min day ($)' },
  { key: 'payoutCap', label: 'Payout cap ($)', list: true },
  { key: 'split', label: 'Split %', pct: true },
  { key: 'maxPayouts', label: 'Payouts → live' },
]

function Stat({ label, children }) {
  return (
    <div className="tile">
      <span className="stat-label">{label}</span>
      <span className="truncate text-[16px] leading-tight font-extrabold text-ink">{children}</span>
    </div>
  )
}

function PropSection() {
  const prop = useBacktest((s) => s.prop)
  const setProp = useBacktest((s) => s.setProp)
  const setPropOverride = useBacktest((s) => s.setPropOverride)
  const dataset = useBacktest((s) => s.dataset)
  const costs = useBacktest((s) => s.costs)
  const risk = useBacktest((s) => s.risk)
  const plane = useBacktest((s) => s.plane)
  const liveSymbol = useBacktest((s) => s.liveSymbol)
  const researchSymbol = useBacktest((s) => s.researchSymbol)

  const symbol = dataset?.symbol ?? (plane === 'live' ? liveSymbol : researchSymbol)
  const info = prop.enabled ? propSetup({ prop, symbol, costs, risk }) : null
  // What resolvePlan settles on, so a plan or size the firm doesn't sell shows its real fallback.
  const shown = resolvePlan(prop)
  const firm = FIRMS[shown.firm]
  const plans = Object.values(firm.plans)
  const startMinis = fundedMinis(shown, 0)

  return (
    <Section title="Account" right={info?.plan?.overridden?.length ? <span className="text-[11px] font-semibold text-warn">Rules edited</span> : null}>
      <div className="mb-2 grid grid-cols-2 gap-1.5">
        <button onClick={() => setProp({ enabled: false })} aria-pressed={!prop.enabled} className={`btn ${!prop.enabled ? 'btn-active' : ''}`}>
          Cash
        </button>
        <button onClick={() => setProp({ enabled: true })} aria-pressed={Boolean(prop.enabled)} className={`btn ${prop.enabled ? 'btn-active' : ''}`} title="Futures only, under a prop firm's rules">
          Prop firm
        </button>
      </div>

      {!prop.enabled ? (
        <p className={`m-0 ${NOTE}`}>
          Prop mode trades NQ/ES futures in whole contracts under a firm&apos;s evaluation, drawdown and payout rules,
          and prices the account — some strategies only pay when the fee caps the downside.
        </p>
      ) : info.error ? (
        <p className="m-0 text-[12px] leading-relaxed font-medium text-neg">{info.error}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {FIRM_LIST.length > 1 && (
            <Select value={prop.firm} onChange={(v) => setProp(firmPreset(v))} options={FIRM_LIST.map((f) => ({ value: f.id, label: f.label }))} />
          )}
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Plan">
            {plans.map((p) => (
              <button
                key={p.id}
                onClick={() => setProp({ plan: p.id, size: resolvePlan({ ...prop, plan: p.id }).size })}
                aria-pressed={shown.plan === p.id}
                className={`btn flex-auto px-2.5 ${shown.plan === p.id ? 'btn-active' : ''}`}
                title={p.blurb}
              >
                {p.label.replace(/^Lucid/, '')}
              </button>
            ))}
          </div>
          <p className={`m-0 ${NOTE}`}>{firm.plans[shown.plan].blurb}</p>

          <span className={`mt-1 ${LABEL}`}>Account size</span>
          <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="Account size">
            {sizesFor(firm, firm.plans[shown.plan]).map((sz) => {
              const p = resolvePlan({ ...prop, size: sz.id })
              const on = shown.size === sz.id
              return (
                <button
                  key={sz.id}
                  onClick={() => setProp({ size: sz.id })}
                  aria-pressed={on}
                  className={`btn flex-col gap-0 px-1 py-1.5 ${on ? 'btn-active' : ''}`}
                  title={`${p.planLabel} ${sz.label}: max loss $${p.maxLoss.toLocaleString()}, up to ${p.maxMinis} minis / ${p.maxMinis * 10} micros`}
                >
                  <span className="text-[12px] font-bold">{sz.label}</span>
                  <span className={`text-[11px] font-medium ${on ? 'text-canvas/70' : 'text-muted'}`}>{priceLabel(p)}</span>
                </button>
              )
            })}
          </div>

          <div className="mt-1 grid grid-cols-2 gap-1.5">
            {info.plan.hasEval && <Stat label="Eval target">${info.plan.profitTarget.toLocaleString()}</Stat>}
            <Stat label="Max loss">${info.plan.maxLoss.toLocaleString()}</Stat>
            <Stat label="Daily limit">{info.plan.dailyLossLimit ? `$${info.plan.dailyLossLimit.toLocaleString()}` : 'None'}</Stat>
            <Stat label="Max size">{info.plan.maxMinis} minis</Stat>
          </div>
          <p className={`m-0 ${NOTE}`}>
            Up to {info.plan.maxMinis} minis or {info.plan.maxMinis * 10} micros
            {startMinis != null && startMinis < info.plan.maxMinis && <>; funded scales up from {startMinis} minis</>}.
          </p>

          <div className="flex flex-col gap-1">
            <Row label="Enforce daily limit">
              <span className="text-[12px] font-semibold text-ink">
                {prop.dll ? (info.plan.dailyLossLimit ? `$${info.plan.dailyLossLimit.toLocaleString()}` : 'None at this size') : 'Off'}
              </span>
              <Switch checked={prop.dll} onChange={() => setProp({ dll: !prop.dll })} label="Enforce daily limit" />
            </Row>
            <Row label="Account price">
              <span className="num text-[13px] font-bold text-ink">{priceLabel(info.plan, true)}</span>
            </Row>
            <Row label="Contract">
              <div className="w-[136px] shrink-0">
                <Select
                  value={info.contract.id}
                  onChange={(v) => setProp({ contract: v })}
                  options={contractsForSymbol(symbol).map((c) => ({ value: c.id, label: c.label }))}
                />
              </div>
            </Row>
            <NumRow label={`Quantity (max ${info.limit})`} value={info.contracts} min={1} max={info.limit} step={1} onChange={(v) => setProp({ contracts: v })} />
            <NumRow label="Commission ($ per side)" value={prop.commissionPerSide} min={0} max={5} step={0.05} onChange={(v) => setProp({ commissionPerSide: v })} hint="Per contract, per side" />
            <NumRow label="Slippage (ticks)" value={prop.slippageTicks} min={0} max={8} step={0.25} onChange={(v) => setProp({ slippageTicks: v })} hint="Ticks per fill (0.25 pt on NQ/ES)" />
            {info.proxy && (
              <Row
                label={
                  <>
                    {symbol} → {info.contract.family} <span className="font-semibold text-warn">proxy</span>
                  </>
                }
                title="ETF bars are scaled by this ratio to price futures. Seeded from the latest GEX snapshot."
              >
                <input
                  type="number"
                  step={0.01}
                  value={info.priceScale}
                  onChange={(e) => setProp({ ratio: { ...prop.ratio, [symbol]: Number(e.target.value) } })}
                  aria-label={`${symbol} to ${info.contract.family} price ratio`}
                  className="field num w-[92px] shrink-0 font-bold"
                />
              </Row>
            )}
          </div>

          <details className="bt-details mt-1">
            <summary className="flex min-h-[32px] items-center gap-2 rounded-lg">
              <Caret />
              <span className="text-[13px] font-bold text-ink">Rules</span>
              {info.plan.overridden.length > 0 && (
                <span className="flex-1 text-right text-[11px] font-semibold text-warn">{info.plan.overridden.length} edited</span>
              )}
            </summary>
            <div className="mt-2 flex flex-col gap-1.5">
              {RULE_FIELDS.filter((f) => !f.evalOnly || info.plan.hasEval).map((f) => {
                const raw = info.plan[f.key]
                const value = f.list ? raw?.[0] : raw
                const shown = value === null || value === undefined ? '' : f.pct ? Number((value * 100).toFixed(2)) : value
                const edited = info.plan.overridden.includes(f.key)
                return (
                  <label key={f.key} className="flex min-h-[32px] items-center justify-between gap-3">
                    <span className={`min-w-0 flex-1 truncate text-[12px] font-medium ${edited ? 'text-warn' : 'text-muted'}`} title={edited ? `${f.label} (edited)` : f.label}>
                      {f.label}
                    </span>
                    <input
                      type="number"
                      value={shown}
                      placeholder="None"
                      onChange={(e) => {
                        const v = e.target.value === '' ? null : Number(e.target.value)
                        setPropOverride(f.key, v === null ? (f.key === 'dailyLossLimit' ? 0 : null) : f.pct ? v / 100 : f.list ? [v] : v)
                      }}
                      className="field num w-[104px] shrink-0 font-bold"
                    />
                  </label>
                )
              })}
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className={NOTE}>
                  Preset as of {firm.asof || PROP_ASOF}. Verify on{' '}
                  <a href={firm.url} target="_blank" rel="noreferrer" className="text-ink underline">
                    {firm.url.replace('https://', '')}
                  </a>
                </span>
                <button onClick={() => setProp({ overrides: {} })} className="btn shrink-0">
                  Reset
                </button>
              </div>
            </div>
          </details>
        </div>
      )}
    </Section>
  )
}

function NumRow({ label, value, min, max, step, onChange, hint }) {
  return <SliderRow label={label} value={value} min={min} max={max} step={step} onChange={onChange} hint={hint} />
}

/** `options` for a flat list, or `groups: [{ label, options }]` for <optgroup>s.
 *  Options may be strings or `{ value, label, disabled }`. The arrow is drawn
 *  by `select.field` in backtest.css. */
export function Select({ value, onChange, options, groups }) {
  const norm = (list) => list.map((o) => (typeof o === 'string' ? { value: o, label: o } : o))
  const renderOpts = (list) =>
    norm(list).map((o) => (
      <option key={o.value} value={o.value} disabled={o.disabled}>
        {o.label}
      </option>
    ))
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className="field cursor-pointer">
      {groups
        ? groups.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {renderOpts(g.options)}
            </optgroup>
          ))
        : renderOpts(options)}
    </select>
  )
}
