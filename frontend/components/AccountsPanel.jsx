'use client'

import { useMemo, useState } from 'react'
import { accountProgress, presets, accountFromPreset, unmatchedRows, sizingAccounts } from '../lib/propAccounts'

const usd = x => (Number.isFinite(x) ? `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '–')
const signed = x => (Number.isFinite(x) ? `${x > 0 ? '+' : ''}${usd(x)}` : '–')
const pct = x => `${Math.round(x * 100)}%`
const PRESETS = presets()

async function post(body) {
  const res = await fetch('/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const j = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`)
  return j
}

/** Balance after each logged day, with the floor as a dashed line. */
function Curve({ start, curve, floor }) {
  if (curve.length < 2) return null
  const w = 240, h = 48
  const ys = [start, floor, ...curve.map(c => c.balance)]
  const lo = Math.min(...ys), hi = Math.max(...ys), span = hi - lo || 1
  const y = v => h - 4 - ((v - lo) / span) * (h - 8)
  const pts = [start, ...curve.map(c => c.balance)].map((v, i, a) => `${(i / (a.length - 1)) * w},${y(v)}`).join(' ')
  return (
    <svg className="acct-curve" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label="Balance by logged day">
      <line x1="0" x2={w} y1={y(floor)} y2={y(floor)} className="floor" />
      <line x1="0" x2={w} y1={y(start)} y2={y(start)} className="start" />
      <polyline points={pts} />
    </svg>
  )
}

function Bar({ label, value, frac, tone }) {
  return (
    <div className="acct-bar">
      <div className="acct-bar-head"><span>{label}</span><b>{value}</b></div>
      <div className="acct-track"><i className={tone} style={{ width: `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%` }} /></div>
    </div>
  )
}

const FIELDS = [
  ['label', 'Ledger name', 'text'], ['firm', 'Firm', 'text'], ['start', 'Start balance', 'number'],
  ['profitTarget', 'Profit target (eval)', 'number'], ['maxLoss', 'Max loss', 'number'], ['lockOffset', 'Trail stops at start +', 'number'],
  ['dailyLossLimit', 'Daily loss limit', 'number'], ['consistency', 'Consistency (0–1, 0 = none)', 'number'],
  ['minProfitDays', 'Profit days per payout', 'number'], ['minDayProfit', 'Min profit day $', 'number'],
  ['inactivityDays', 'Inactivity limit (days)', 'number'], ['risk', 'Desk risk $ per trade', 'number'], ['startDate', 'Count ledger from', 'date'],
]

function Editor({ account, onSave, onDelete, onClose }) {
  const [a, setA] = useState(account)
  const [busy, setBusy] = useState(false)
  const set = (k, v) => setA({ ...a, [k]: v })
  const save = async () => { setBusy(true); try { await onSave(a) } finally { setBusy(false) } }
  return (
    <div className="acct-editor">
      <div className="acct-form">
        {FIELDS.map(([k, label, type]) => (
          <label key={k}><span>{label}</span>
            <input type={type} value={a[k] ?? ''} step={k === 'consistency' ? '0.05' : undefined}
              onChange={e => set(k, type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)} />
          </label>
        ))}
        <label><span>Phase</span>
          <select value={a.phase} onChange={e => set('phase', e.target.value)}><option value="eval">Evaluation</option><option value="funded">Funded</option></select>
        </label>
        <label><span>Status</span>
          <select value={a.status} onChange={e => set('status', e.target.value)}>
            {['active', 'passed', 'blown', 'closed'].map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label><span>Drawdown</span>
          <select value={a.drawdown} onChange={e => set('drawdown', e.target.value)}>
            <option value="eod">End-of-day trailing</option><option value="intraday">Intraday trailing</option><option value="static">Static</option>
          </select>
        </label>
        <label><span>Desk market</span>
          <select value={a.market} onChange={e => set('market', e.target.value)}><option value="NQ">NQ (MNQ)</option><option value="NAS100">NAS100 (units)</option></select>
        </label>
        <label className="acct-check"><input type="checkbox" checked={!!a.dllFails} onChange={e => set('dllFails', e.target.checked)} /> DLL breach fails the account</label>
        <label className="acct-check"><input type="checkbox" checked={!!a.lockOnPayout} onChange={e => set('lockOnPayout', e.target.checked)} /> Static floor moves to start on first payout</label>
      </div>
      <div className="acct-payouts">
        <span>Payouts (withdrawn, gross)</span>
        {(a.payouts || []).map((p, i) => (
          <div key={i} className="acct-payout-row">
            <input type="date" aria-label="Payout date" value={p.date} onChange={e => set('payouts', a.payouts.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)))} />
            <input type="number" aria-label="Payout amount" value={p.amount} onChange={e => set('payouts', a.payouts.map((x, j) => (j === i ? { ...x, amount: Number(e.target.value) } : x)))} />
            <button type="button" onClick={() => set('payouts', a.payouts.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
        <button type="button" onClick={() => set('payouts', [...(a.payouts || []), { date: '', amount: 0 }])}>Add payout</button>
      </div>
      <div className="acct-actions">
        <button type="button" className="primary" disabled={busy} onClick={save}>Save</button>
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="button" className="danger" onClick={() => onDelete(a.id)}>Remove account</button>
      </div>
      <p className="desk-note">Removing an account leaves its ledger rows in place. Renaming the ledger name detaches the old rows.</p>
    </div>
  )
}

function LogPnl({ account, today, onLog }) {
  const [date, setDate] = useState(today)
  const [pnl, setPnl] = useState('')
  const [note, setNote] = useState('')
  const [strategy, setStrategy] = useState('iv_wall_break')
  const [busy, setBusy] = useState(false)
  const submit = async (e) => {
    e.preventDefault()
    if (pnl === '' || !Number.isFinite(Number(pnl))) return
    setBusy(true)
    try { await onLog({ firm: account.firm, account: account.label, date, pnl: Number(pnl), strategy, note }); setPnl(''); setNote('') } finally { setBusy(false) }
  }
  return (
    <form className="acct-log" onSubmit={submit}>
      <input type="date" aria-label="Date" value={date} onChange={e => setDate(e.target.value)} />
      <input type="number" step="0.01" aria-label="Realized PnL in dollars" placeholder="PnL $" value={pnl} onChange={e => setPnl(e.target.value)} />
      <select aria-label="Strategy" value={strategy} onChange={e => setStrategy(e.target.value)}>
        <option value="iv_wall_break">iv_wall_break</option><option value="unknown">other / discretionary</option>
      </select>
      <input type="text" aria-label="Note" placeholder="Note (optional)" value={note} onChange={e => setNote(e.target.value)} />
      <button type="submit" disabled={busy}>Log</button>
    </form>
  )
}

function AccountCard({ a, rows, today, editing, setEditing, actions }) {
  const p = accountProgress(a, rows, today)
  return (
    <article className={`acct-card ${a.status !== 'active' ? 'inactive' : ''}`}>
      <header>
        <div>
          <h3>{a.firm} · {a.label}</h3>
          <p>{a.phase === 'eval' ? 'Evaluation' : 'Funded'} · {a.drawdown === 'static' ? 'static floor' : a.drawdown === 'eod' ? 'EOD trailing' : 'intraday trailing (EOD approx.)'}{a.status !== 'active' ? ` · ${a.status}` : ''}</p>
        </div>
        <button type="button" onClick={() => setEditing(editing ? null : a.id)}>{editing ? 'Close' : 'Edit'}</button>
      </header>
      <div className="acct-figs">
        <div><span>Balance</span><b>{usd(p.balance)}</b></div>
        <div><span>Profit</span><b className={p.profit >= 0 ? 'pos' : 'neg'}>{signed(p.profit)}</b></div>
        <div><span>Days</span><b>{p.tradingDays}</b></div>
      </div>
      {p.tradingDays > 0 && <p className="acct-days">{p.winDays} green of {p.tradingDays} · best {usd(p.best)} · worst {usd(p.worst)}</p>}
      <Curve start={Number(a.start)} curve={p.curve} floor={p.floor} />
      {p.target > 0 && <Bar label="Profit target" value={`${usd(p.profit)} of ${usd(p.target)} · ${usd(p.toTarget)} to go`} frac={p.targetPct} tone="pos" />}
      <Bar label="Room to the floor" value={`${usd(p.room)} above ${usd(p.floor)}${p.roomPct != null ? ` · ${pct(p.roomPct)} of max loss` : ''}`} frac={p.roomPct ?? 0} tone={p.roomPct != null && p.roomPct < 0.35 ? 'neg' : 'cyan'} />
      <ul className="acct-facts">
        {a.dailyLossLimit ? <li>Daily loss limit {usd(a.dailyLossLimit)}{a.dllFails ? ' (breach fails)' : ' (soft)'}{p.today != null ? ` · today ${signed(p.today)}` : ''}</li> : null}
        {p.consistency && <li>Consistency: best day {usd(p.consistency.best)}{p.consistency.share != null ? ` = ${pct(p.consistency.share)}` : ''} of profit (limit {pct(p.consistency.limit)}){p.consistency.ok ? '' : ` · needs ${usd(p.consistency.needProfit)} total`}</li>}
        {a.phase === 'funded' && <li>Since last payout {signed(p.cycleProfit)}{p.minProfitDays ? ` · ${p.profitDays}/${p.minProfitDays} profit days${a.minDayProfit ? ` of ${usd(Number(a.minDayProfit))}+` : ''}${p.payoutReady ? ' · payout ready' : ''}` : ''}</li>}
        {p.payouts > 0 && <li>Paid out {usd(p.paid)} in {p.payouts} payout{p.payouts > 1 ? 's' : ''}</li>}
        <li>{p.last ? `Last logged ${p.last}${p.idle ? ` (${p.idle} days ago)` : ''}` : 'No ledger rows yet'}{a.risk ? ` · desk risk ${usd(Number(a.risk))} (${a.market})` : ''}</li>
      </ul>
      {p.flags.map((f, i) => <p key={i} className={`acct-flag ${f.tone}`}>{f.text}</p>)}
      {a.status === 'active' && <LogPnl account={a} today={today} onLog={actions.log} />}
      {editing && <Editor account={a} onSave={actions.save} onDelete={actions.remove} onClose={() => setEditing(null)} />}
    </article>
  )
}

/** The label, or the label with #2, #3… when that firm already has an account by that name (rows must match one). */
function uniqueLabel(accounts, firm, label) {
  const taken = new Set(accounts.filter(a => a.firm.toLowerCase() === firm.toLowerCase()).map(a => a.label.toLowerCase()))
  if (!taken.has(label.toLowerCase())) return label
  let n = 2
  while (taken.has(`${label} #${n}`.toLowerCase())) n++
  return `${label} #${n}`
}

function AddAccount({ accounts, onAdd }) {
  const [presetId, setPresetId] = useState('lucid:flex:50k')
  const [phase, setPhase] = useState('eval')
  const [label, setLabel] = useState('')
  const preset = PRESETS.find(p => p.id === presetId)
  const firms = [...new Set(PRESETS.map(p => p.firm))]
  return (
    <details className="acct-add">
      <summary>Add an account</summary>
      <div className="acct-add-row">
        <label><span>Firm and plan</span>
          <select value={presetId} onChange={e => setPresetId(e.target.value)}>
            {firms.map(f => (
              <optgroup key={f} label={f}>
                {PRESETS.filter(p => p.firm === f).map(p => <option key={p.id} value={p.id}>{p.planLabel} {p.size}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <label><span>Phase</span>
          <select value={phase} onChange={e => setPhase(e.target.value)}>
            <option value="eval" disabled={!preset?.eval}>Evaluation</option><option value="funded">Funded</option>
          </select>
        </label>
        <label><span>Ledger name (unique per firm)</span>
          <input value={label} placeholder={preset?.label} onChange={e => setLabel(e.target.value)} />
        </label>
        <button type="button" className="primary" onClick={() => {
          const name = uniqueLabel(accounts, preset.firm, label.trim() || preset.label)
          onAdd(accountFromPreset(preset, phase, { label: name }))
          setLabel('')
        }}>Add</button>
      </div>
      <p className="desk-note">Rules come from the firm presets (firms.js, MFP fixture) and stay editable: check them against your account's dashboard.</p>
    </details>
  )
}

/**
 * Account progress from the real-PnL ledger: one card per registry account, plus ledger rows no account claims.
 * `data` = { accounts, rows } from /api/accounts; `setData` takes the route's answer after a change.
 */
export default function AccountsPanel({ data, setData, today }) {
  const [editing, setEditing] = useState(null)
  const [error, setError] = useState(null)
  const [copied, setCopied] = useState(false)
  const run = async (body) => {
    try { setData(await post(body)); setError(null); return true } catch (e) { setError(e.message); return false }
  }
  const actions = {
    log: (row) => run({ action: 'logPnl', ...row }),
    save: async (account) => { if (await run({ action: 'saveAccount', account })) setEditing(null) },
    remove: async (id) => { if (await run({ action: 'deleteAccount', id })) setEditing(null) },
  }
  const { accounts, rows } = data
  const loose = useMemo(() => unmatchedRows(rows, accounts), [rows, accounts])
  const active = accounts.filter(a => a.status === 'active')
  const totals = active.reduce((t, a) => { const p = accountProgress(a, rows, today); return { profit: t.profit + p.profit, paid: t.paid + p.paid } }, { profit: 0, paid: 0 })
  const copySizing = async () => {
    try {
      await navigator.clipboard.writeText(`${JSON.stringify(sizingAccounts(accounts), null, 2)}\n`)
      setCopied(true); setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard refused */ }
  }

  return (
    <section className="accts">
      <div className="accts-head">
        <div>
          <h2>Accounts</h2>
          <p>{active.length} active · profit {signed(totals.profit)} · paid out {usd(totals.paid)} · from ledger.csv</p>
        </div>
        <button type="button" onClick={copySizing}>{copied ? 'Copied' : 'Copy accounts.json for iv-desk'}</button>
      </div>
      {error && <p className="desk-warn">{error}</p>}
      <div className="accts-grid">
        {accounts.map(a => (
          <AccountCard key={a.id} a={a} rows={rows} today={today} editing={editing === a.id}
            setEditing={setEditing} actions={actions} />
        ))}
      </div>
      {loose.length > 0 && (
        <div className="accts-loose">
          <h3>Ledger rows no account claims</h3>
          <p className="desk-note">Their firm and account columns match no account, or match two. Pick the account each belongs to; the row is relabelled in ledger.csv.</p>
          <table>
            <thead><tr><th>Date</th><th>Firm · account</th><th>PnL</th><th>Note</th><th>Belongs to</th></tr></thead>
            <tbody>
              {loose.map(r => (
                <tr key={r.line}>
                  <td>{r.date}</td><td>{r.firm} · {r.account}</td><td>{signed(r.pnl)}</td><td>{r.note}</td>
                  <td>
                    <select aria-label="Assign to account" value="" onChange={e => {
                      const a = accounts.find(x => x.id === e.target.value)
                      if (a) run({ action: 'assignRow', line: r.line, date: r.date, pnl_usd: r.pnl_usd, firm: a.firm, account: a.label })
                    }}>
                      <option value="">Choose…</option>
                      {accounts.map(a => <option key={a.id} value={a.id}>{a.firm} · {a.label}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <AddAccount accounts={accounts} onAdd={async (a) => { if (await run({ action: 'saveAccount', account: a })) setEditing(a.id) }} />
    </section>
  )
}
