'use client'

import { useState } from 'react'
import { useBacktest } from '../../lib/backtest/store'
import { COMPARATORS, OPERAND_GROUPS, newCompare, describeRule, isEmpty, operandLabel } from '../../lib/backtest/ruleAst'
import { EmptyState } from './Panel'

const TABS = [
  { slot: 'entryLong', label: 'Entry long' },
  { slot: 'exitLong', label: 'Exit long' },
  { slot: 'entryShort', label: 'Entry short' },
  { slot: 'exitShort', label: 'Exit short' },
]

const JOINS = [
  { t: 'and', label: 'And' },
  { t: 'or', label: 'Or' },
]

/**
 * Row-based rule builder.
 *
 * Rows rather than drag-and-drop nodes: a condition is `[operand] [op]
 * [operand]`, rows join with AND/OR, and the whole thing stays easy to read at
 * a glance. Dragging boxes around would need three times the space to express
 * the same rule. The plain-language reading of all four legs sits underneath.
 */
export default function RuleBuilder() {
  const rule = useBacktest((s) => s.rule)
  const setRule = useBacktest((s) => s.setRule)
  const plane = useBacktest((s) => s.plane)
  const strategyId = useBacktest((s) => s.strategyId)
  const setStrategy = useBacktest((s) => s.setStrategy)
  const [tab, setTab] = useState('entryLong')

  const node = rule[tab] || { t: 'and', items: [] }
  const items = node.items || []

  const update = (patch) => setRule(tab, { ...node, ...patch })
  const setItem = (i, next) => update({ items: items.map((it, idx) => (idx === i ? next : it)) })
  const addItem = () => update({ items: [...items, newCompare()] })
  const removeItem = (i) => update({ items: items.filter((_, idx) => idx !== i) })

  return (
    <div className="flex h-full flex-col gap-4 px-4 pb-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Rule leg">
          {TABS.map((t) => (
            <button
              key={t.slot}
              type="button"
              onClick={() => setTab(t.slot)}
              aria-pressed={tab === t.slot}
              className={`btn ${tab === t.slot ? 'btn-active' : ''}`}
            >
              {t.label}
              {!isEmpty(rule[t.slot]) && (
                <span
                  className={`h-1.5 w-1.5 rounded-full ${tab === t.slot ? 'bg-canvas' : 'bg-accent'}`}
                  title="Has conditions"
                />
              )}
            </button>
          ))}
        </div>
        <div
          className="flex items-center gap-1.5"
          role="group"
          aria-label="Join the rows with AND or OR"
          title="Join the rows with AND or OR"
        >
          <span className="text-[12px] font-medium text-muted">Join rows with</span>
          {JOINS.map((j) => (
            <button
              key={j.t}
              type="button"
              onClick={() => node.t !== j.t && update({ t: j.t })}
              aria-pressed={node.t === j.t}
              className={`btn ${node.t === j.t ? 'btn-active' : ''}`}
            >
              {j.label}
            </button>
          ))}
        </div>
        {strategyId !== 'custom' && (
          <button type="button" onClick={() => setStrategy('custom')} className="btn btn-primary ml-auto">
            Use these rules
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {!items.length ? (
          <EmptyState action={<button type="button" onClick={addItem} className="btn">Add condition</button>}>
            No conditions on this leg. An empty exit leg means the position is held until the entry
            condition stops being true.
          </EmptyState>
        ) : (
          <div className="flex flex-col gap-2">
            {items.map((item, i) => (
              <div key={i} className="flex items-center gap-3 rounded-xl bg-panel-2 px-3 py-2">
                <span className="w-7 shrink-0 text-[12px] font-semibold text-muted">
                  {i === 0 ? 'If' : node.t === 'and' ? 'And' : 'Or'}
                </span>
                <ConditionRow value={item} plane={plane} onChange={(next) => setItem(i, next)} />
                <button
                  type="button"
                  onClick={() => removeItem(i)}
                  className="btn w-8 px-0 text-[15px] text-muted hover:text-neg"
                  title="Remove"
                  aria-label="Remove condition"
                >
                  ×
                </button>
              </div>
            ))}
            <button type="button" onClick={addItem} className="btn mt-1 self-start">
              + Condition
            </button>
          </div>
        )}
      </div>

      <div className="flex max-h-[45%] flex-none flex-col gap-2 overflow-auto">
        <p className="stat-label">Reads as</p>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          <CompiledLeg side="Long" target="+1" entry={rule.entryLong} exit={rule.exitLong} />
          <CompiledLeg side="Short" target="-1" entry={rule.entryShort} exit={rule.exitShort} />
        </div>
        {plane !== 'research' && usesResearchOperands(rule) && (
          <p role="alert" className="rounded-xl bg-neg/10 px-3 py-2 text-[12px] font-medium text-neg">
            These rules reference GEX or model columns, which only exist on the research plane.
          </p>
        )}
      </div>
    </div>
  )
}

/** One side of the compiled rule: when it enters (and the position it takes) and when it exits. */
function CompiledLeg({ side, target, entry, exit }) {
  return (
    <div className="tile">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[13px] font-bold text-ink">{side}</span>
        <span className="text-[11px] font-medium text-muted">Position {target}</span>
      </div>
      <p className="text-[12px] leading-relaxed break-words text-ink">
        <span className="font-medium text-muted">Enter if </span>
        {describeRule(entry)}
      </p>
      <p className="text-[12px] leading-relaxed break-words text-ink">
        <span className="font-medium text-muted">Exit when </span>
        {describeRule(exit)}
      </p>
    </div>
  )
}

function ConditionRow({ value, onChange, plane }) {
  const isConst = value.b?.t === 'const'

  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      <OperandPicker value={value.a} plane={plane} onChange={(a) => onChange({ ...value, a })} />
      <select
        value={value.op}
        onChange={(e) => onChange({ ...value, op: e.target.value })}
        aria-label="Comparison"
        className="field h-8 w-auto cursor-pointer font-bold text-accent"
      >
        {COMPARATORS.map((c) => (
          <option key={c.op} value={c.op}>
            {c.label}
          </option>
        ))}
      </select>
      <OperandPicker value={value.b} plane={plane} onChange={(b) => onChange({ ...value, b })} allowConst />
      {!isConst ? (
        <button
          type="button"
          onClick={() => onChange({ ...value, b: { t: 'const', v: 0 } })}
          className="btn text-muted"
          title="Compare against a number instead"
        >
          Use a number
        </button>
      ) : (
        <button
          type="button"
          onClick={() => onChange({ ...value, b: { t: 'ref', k: 'sma:20' } })}
          className="btn text-muted"
          title="Compare against a series instead"
        >
          Use a series
        </button>
      )}
    </div>
  )
}

function OperandPicker({ value, onChange, plane, allowConst }) {
  const dataset = useBacktest((s) => s.dataset)
  if (value?.t === 'const') {
    return (
      <input
        type="number"
        step="any"
        value={value.v}
        onChange={(e) => onChange({ t: 'const', v: Number(e.target.value) })}
        aria-label="Value"
        className="field num h-8 w-[96px]"
      />
    )
  }

  const groups = OPERAND_GROUPS.filter((g) => g.plane !== 'research' || plane === 'research')
    .map(g => ({ ...g, items: g.items.filter(item =>
      item.k.startsWith('f:') ? dataset?.features?.[item.k.slice(2)]?.some(Number.isFinite)
        : item.k === 'ml:pred' ? dataset?.ml?.pred?.some(Number.isFinite) : true) }))
    .filter(g => g.items.length)

  return (
    <select
      value={value?.k || 'close'}
      onChange={(e) =>
        onChange(e.target.value === '__const' ? { t: 'const', v: 0 } : { t: 'ref', k: e.target.value })
      }
      className="field h-8 w-auto max-w-[240px] cursor-pointer"
      title={operandLabel(value?.k)}
    >
      {groups.map((g) => (
        <optgroup key={g.group} label={g.group}>
          {g.items.map((it) => (
            <option key={it.k} value={it.k}>
              {it.label}
            </option>
          ))}
        </optgroup>
      ))}
      {allowConst && <option value="__const">Number…</option>}
    </select>
  )
}

function usesResearchOperands(rule) {
  const researchKeys = new Set(
    OPERAND_GROUPS.filter((g) => g.plane === 'research').flatMap((g) => g.items.map((i) => i.k)),
  )
  const walk = (n) => {
    if (!n) return false
    if (n.t === 'ref') return researchKeys.has(n.k)
    if (n.t === 'cmp') return walk(n.a) || walk(n.b)
    if (n.items) return n.items.some(walk)
    if (n.item) return walk(n.item)
    return false
  }
  return Object.values(rule).some(walk)
}
