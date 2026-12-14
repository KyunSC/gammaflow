// Prop accounts for the local /desk panel: the real-PnL ledger (functions/ml/data/live_pnl/ledger.csv) and the
// account registry beside it (accounts.json). Both are local files (functions/ml/data is gitignored), so the route is
// local-only like the panel: a synthetic (hosted) build answers 404 and never touches them.
//
// GET  → { accounts, rows }
// POST { action: 'saveAccount', account }            add or replace (by id) a registry account
//      { action: 'deleteAccount', id }               remove it from the registry (ledger rows stay)
//      { action: 'logPnl', firm, account, date, pnl, strategy?, note? }   append one ledger row
//      { action: 'assignRow', line, date, pnl_usd, firm, account }       relabel one ledger row (checked first)
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DATA_SOURCE } from '../../../lib/dataSource.mjs'
import { parseCsv, parseLedger, csvLine, LEDGER_COLUMNS } from '../../../lib/propAccounts'

export const dynamic = 'force-dynamic'

const DIR = process.env.LIVE_PNL_DIR || path.resolve(process.cwd(), '..', 'functions', 'ml', 'data', 'live_pnl')
const LEDGER = path.join(DIR, 'ledger.csv')
const ACCOUNTS = path.join(DIR, 'accounts.json')

const notFound = () => new Response('Not found', { status: 404 })
const bad = (msg) => Response.json({ error: msg }, { status: 400 })

async function readText(file, fallback) {
  try { return await fs.readFile(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return fallback; throw e }
}
async function writeAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await fs.writeFile(tmp, text, 'utf8')
  await fs.rename(tmp, file)
}
const readAccounts = async () => JSON.parse(await readText(ACCOUNTS, '[]'))
const readLedger = async () => readText(LEDGER, `${LEDGER_COLUMNS.join(',')}\r\n`)
// The ledger is written by Python's csv module (CRLF); keep whatever ending the file already uses.
const eolOf = text => (text.includes('\r\n') ? '\r\n' : '\n')

/** 2026-12-04T23:56:45-0500, the ledger's logged_at format, in New York time. */
function etStamp(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(d).map(x => [x.type, x.value]))
  const off = (p.timeZoneName.replace('GMT', '') || '+00:00').replace(':', '')
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${off}`
}

const NUM_FIELDS = ['start', 'maxLoss', 'lockOffset', 'dailyLossLimit', 'profitTarget', 'consistency', 'minProfitDays', 'minDayProfit', 'inactivityDays', 'risk']
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))

function cleanAccount(a) {
  if (!a || typeof a !== 'object') throw new Error('account missing')
  const out = { ...a }
  for (const k of ['id', 'firm', 'label']) {
    out[k] = String(a[k] ?? '').trim()
    if (!out[k]) throw new Error(`account ${k} is required`)
  }
  for (const k of NUM_FIELDS) {
    if (a[k] === null || a[k] === '' || a[k] === undefined) { out[k] = null; continue }
    const v = Number(a[k])
    if (!Number.isFinite(v)) throw new Error(`${k} must be a number`)
    out[k] = v
  }
  if (!['eval', 'funded'].includes(out.phase)) throw new Error('phase must be eval or funded')
  if (!['eod', 'intraday', 'static'].includes(out.drawdown)) throw new Error('drawdown must be eod, intraday or static')
  if (!['active', 'passed', 'blown', 'closed'].includes(out.status)) out.status = 'active'
  out.market = out.market === 'NAS100' ? 'NAS100' : 'NQ'
  out.startDate = isDate(a.startDate) ? a.startDate : ''
  out.payouts = (Array.isArray(a.payouts) ? a.payouts : [])
    .filter(p => isDate(p.date) && Number(p.amount) > 0).map(p => ({ date: p.date, amount: Number(p.amount) }))
  return out
}

export async function GET() {
  if (DATA_SOURCE !== 'real') return notFound()
  try {
    return Response.json({ accounts: await readAccounts(), rows: parseLedger(await readLedger()), dir: DIR })
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 })
  }
}

export async function POST(request) {
  if (DATA_SOURCE !== 'real') return notFound()
  let body
  try { body = await request.json() } catch { return bad('body must be JSON') }
  try {
    if (body.action === 'saveAccount') {
      const acct = cleanAccount(body.account)
      const list = await readAccounts()
      const i = list.findIndex(x => x.id === acct.id)
      if (i >= 0) list[i] = acct; else list.push(acct)
      await writeAtomic(ACCOUNTS, `${JSON.stringify(list, null, 2)}\n`)
    } else if (body.action === 'deleteAccount') {
      const list = await readAccounts()
      await writeAtomic(ACCOUNTS, `${JSON.stringify(list.filter(x => x.id !== body.id), null, 2)}\n`)
    } else if (body.action === 'logPnl') {
      const pnl = Number(body.pnl)
      if (!isDate(body.date)) return bad('date must be YYYY-MM-DD')
      if (!Number.isFinite(pnl)) return bad('pnl must be a number')
      if (!String(body.firm || '').trim() || !String(body.account || '').trim()) return bad('firm and account are required')
      let text = await readLedger()
      const eol = eolOf(text)
      if (!text.endsWith('\n')) text += eol
      text += `${csvLine([body.date, body.firm.trim(), body.account.trim(), (body.strategy || 'iv_wall_break').trim(), pnl.toFixed(2), body.note || '', etStamp()])}${eol}`
      await writeAtomic(LEDGER, text)
    } else if (body.action === 'assignRow') {
      const text = await readLedger()
      const rows = parseCsv(text)
      const head = rows[0]
      const r = rows[Number(body.line)]
      const col = k => head.indexOf(k)
      if (!r || r[col('date')] !== body.date || r[col('pnl_usd')] !== body.pnl_usd) return bad('that ledger row changed; reload and try again')
      if (!String(body.firm || '').trim() || !String(body.account || '').trim()) return bad('firm and account are required')
      r[col('firm')] = body.firm.trim()
      r[col('account')] = body.account.trim()
      const eol = eolOf(text)
      await writeAtomic(LEDGER, `${rows.map(csvLine).join(eol)}${eol}`)
    } else {
      return bad('unknown action')
    }
    return Response.json({ ok: true, accounts: await readAccounts(), rows: parseLedger(await readLedger()) })
  } catch (e) {
    return bad(e.message)
  }
}
