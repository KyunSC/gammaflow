'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ivWallSeries, etDateKey } from '../lib/ivWalls'
import { deskPlan, measureGap, targetSession, orderLines, gapLabel, DEFAULT_ACCOUNTS } from '../lib/ivWallDesk'
import { NO_ROLLS } from '../lib/deskContract'
import { sizingAccounts } from '../lib/propAccounts'
import AccountsPanel from './AccountsPanel'

const f2 = x => (Number.isFinite(x) ? x.toFixed(2) : '–')
const clock = t => new Date(t * 1000).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false })

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' })
  const j = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`)
  return j
}

/** Today's session status from the 5m bars, in the chart indicator's words. The bars and closes are one
 *  contract's, so the calendar roll rule stays off. */
function sessionStatus(key, bars5, closes, vols) {
  if (!bars5.time.length) return null
  const res = ivWallSeries(bars5, closes, vols, { rollSessions: NO_ROLLS })
  const w = res.sessions.get(key)
  if (!w || w.skip || w.openedOutside === undefined) return null
  if (w.openedOutside) return { tone: 'warn', text: 'Opened outside the walls: no trade today' }
  const mine = res.signals.filter(s => s.date === key)
  if (!mine.length) return { tone: 'live', text: 'Waiting: buy stop at the upper wall, sell stop at the lower wall' }
  return {
    tone: mine.some(s => s.exitKind === 'open') ? 'live' : 'done',
    text: mine.map(s => {
      const side = s.side > 0 ? 'Long' : 'Short'
      const r = `${s.r >= 0 ? '+' : '−'}${Math.abs(s.r).toFixed(2)}R`
      return s.exitKind === 'open'
        ? `${side} from ${clock(s.entryTime)} @ ${f2(s.entry)}, open (${r} at the last 5m bar)`
        : `${side} ${clock(s.entryTime)}–${clock(s.exitTime)}, ${s.exitKind} ${r}`
    }).join(' · '),
  }
}

function Orders({ title, sub, orders }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(orderLines(orders).join('\n'))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard refused */ }
  }
  const rows = [
    { side: 'Buy stop', cls: 'pos', ...orders.long, sl: orders.long.entry - orders.long.stop, tp: orders.long.target - orders.long.entry },
    { side: 'Sell stop', cls: 'neg', ...orders.short, sl: orders.short.stop - orders.short.entry, tp: orders.short.entry - orders.short.target },
  ]
  return (
    <section className="desk-card">
      <div className="desk-card-head">
        <div><h2>{title}</h2><p>{sub}</p></div>
        <button type="button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
      {rows.map(r => (
        <div key={r.side} className="desk-order">
          <span className={`desk-side ${r.cls}`}>{r.side}</span>
          <b>{f2(r.entry)}</b>
          <span>SL {f2(r.stop)} <em>−{f2(r.sl)} pts</em></span>
          <span>TP {f2(r.target)} <em>+{f2(r.tp)} pts</em></span>
        </div>
      ))}
    </section>
  )
}

export default function DeskPanel() {
  const [registry, setRegistry] = useState(null)   // { accounts, rows } from /api/accounts (ledger.csv + accounts.json)
  const [daily, setDaily] = useState(null)      // { closes, vols, feed }, every 15 min
  const [live, setLive] = useState(null)        // { symbol, nq1m, nas1m, bars5 }, every minute
  const [error, setError] = useState(null)
  const [updated, setUpdated] = useState(null)
  // The live bars must be the closes' symbol (deskPlan drops the NAS100 levels otherwise); a ref keeps the
  // minute timer stable when the daily feed changes.
  const feedSymbol = daily?.feed?.symbol ?? null
  const symbolRef = useRef(null)
  const reloadedFor = useRef(null)

  useEffect(() => {
    fetch('/api/accounts', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null))
      .then(j => setRegistry(j && !j.error ? j : { accounts: [], rows: [], error: j?.error || 'accounts route unavailable' }))
      .catch(e => setRegistry({ accounts: [], rows: [], error: e.message }))
  }, [])

  const loadDaily = useCallback(async () => {
    try {
      setDaily(await getJson('/api/desk?part=daily'))
      setError(null)
    } catch (e) {
      setError(`Closes or VXN from Yahoo: ${e.message}. Is dev.sh running?`)
    }
  }, [])

  const loadLive = useCallback(async () => {
    try {
      const sym = symbolRef.current
      setLive(await getJson(sym ? `/api/desk?part=live&symbol=${encodeURIComponent(sym)}` : '/api/desk?part=live'))
      setUpdated(Math.floor(Date.now() / 1000))
    } catch { /* keep the last bars; the gap label shows their time */ }
  }, [])

  useEffect(() => {
    loadDaily(); loadLive()
    const a = setInterval(loadDaily, 15 * 60_000)
    const b = setInterval(loadLive, 60_000)
    return () => { clearInterval(a); clearInterval(b) }
  }, [loadDaily, loadLive])

  // Once the daily feed names its symbol (or changes it), fetch the live bars of that symbol at once.
  useEffect(() => {
    symbolRef.current = feedSymbol
    if (feedSymbol) loadLive()
  }, [feedSymbol, loadLive])

  const key = targetSession(Math.floor(Date.now() / 1000))

  // Closes loaded for another session (e.g. the panel stayed open past 16:00): reload them, once per pair.
  const feedKey = daily?.feed?.key
  useEffect(() => {
    if (!feedKey || feedKey === key || reloadedFor.current === `${feedKey}>${key}`) return
    reloadedFor.current = `${feedKey}>${key}`
    loadDaily()
  }, [feedKey, key, loadDaily])

  const gap = live ? measureGap(live.nq1m, live.nas1m, key) : null
  const sized = registry ? sizingAccounts(registry.accounts) : []
  const accounts = sized.length ? sized : DEFAULT_ACCOUNTS
  const plan = daily ? deskPlan({ key, closes: daily.closes, vols: daily.vols, accounts, gap, feed: daily.feed, liveSymbol: live?.symbol, liveErrors: live?.errors }) : null
  const sameSymbol = !!live?.symbol && live.symbol === feedSymbol
  const status = plan && !plan.skip && live && sameSymbol ? sessionStatus(key, live.bars5, daily.closes, daily.vols) : null
  const w = plan?.walls
  const notes = plan?.notes?.length ? plan.notes.map((x, i) => <p key={i} className="desk-note">{x}</p>) : null

  return (
    <main className="desk">
      <header className="desk-head">
        <div>
          <h1>IV-wall desk</h1>
          <p>Session {key}{plan?.halfDay ? ' · half day, flat 12:55' : ''} · local only</p>
        </div>
        <div className="desk-head-right">
          {status && <span className={`desk-chip ${status.tone}`}>{status.text}</span>}
          {plan?.skip && <span className="desk-chip warn">No trade: {plan.skip}</span>}
          <button type="button" onClick={() => { loadDaily(); loadLive() }}>Refresh</button>
          {updated && <small>Updated {clock(updated)} ET</small>}
        </div>
      </header>

      {error && <p className="desk-warn">{error}</p>}
      {!plan && !error && <p className="desk-note">Loading closes and VXN…</p>}
      {plan?.skip && notes}

      {plan && !plan.skip && (
        <>
          <div className="desk-walls">
            <div><span>Upper wall</span><b>{f2(w.upper)}</b></div>
            <div><span>Lower wall</span><b>{f2(w.lower)}</b></div>
            <div><span>Prior close</span><b>{f2(w.pc)}</b><small>{w.pcDate}</small></div>
            <div><span>Sigma</span><b>{f2(w.sigma)}</b><small>IV {f2(w.sigmaIv)} · HV {f2(w.sigmaHv)}</small></div>
            <div><span>VXN</span><b>{f2(w.vol)}</b><small>{w.volDate}</small></div>
          </div>
          {notes}

          <div className="desk-cards">
            <Orders title="NQ · Lucid" sub={`${plan.micro}, tick-rounded`} orders={plan.nq} />
            {plan.nas
              ? <Orders title="NAS100 · MFP" sub={gapLabel(plan.gap)} orders={plan.nas} />
              : <section className="desk-card"><h2>NAS100 · MFP</h2><p className="desk-note">Waiting for NQ and NAS100 1m bars to measure the gap.</p></section>}
          </div>

          <section className="desk-sizes">
            <h2>Size at {f2(plan.riskPts)} pts risk</h2>
            {!sized.length && <p className="desk-note">Default accounts: set a desk risk on your accounts below to size them here.</p>}
            <table>
              <thead><tr><th>Account</th><th>Size</th><th>Risks</th><th>Budget</th></tr></thead>
              <tbody>
                {plan.sizes.map((s, i) => (
                  <tr key={i} className={s.qty === 0 ? 'skip' : ''}>
                    <td>{s.name}</td>
                    <td>{s.qty} {s.market === 'NAS100' ? 'units' : 'MNQ'}{s.qty === 0 ? ' (skip: stop too wide)' : ''}{s.over ? ` ($${f2(s.over)} over budget)` : ''}</td>
                    <td>${f2(s.riskUsd)}</td>
                    <td>${s.risk}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <p className="desk-note">
            Orders live 09:30–15:30 ET as an OCO pair, one trade per wall, flat at {plan.halfDay ? '12:55' : '15:55'} ET.
            No trade if NQ opens outside the walls; a wall touched while you are in a trade is dead for the day.
            NAS100 levels are the NQ levels minus the gap, so re-check them if the gap shown is not the 09:29 bar.
          </p>
        </>
      )}

      {plan?.warnings.map((x, i) => <p key={i} className="desk-warn">{x}</p>)}
      {live?.errors?.length > 0 && <p className="desk-warn">Live feed: {live.errors.join('; ')}</p>}

      {registry?.error && <p className="desk-warn">Accounts: {registry.error}</p>}
      {registry && !registry.error && <AccountsPanel data={registry} setData={setRegistry} today={etDateKey(Math.floor(Date.now() / 1000))} />}
    </main>
  )
}
