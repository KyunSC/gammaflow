// Keeps the forward log of the NQ IV-wall break (lib/ivForwardLog.js has the rules): before the open it saves the
// session's orders, after the close it scores every finished session on the orders saved for it.
//
//   node scripts/iv-forward-log.mjs --dir ../../iv-desk/forward-log    # does whatever the New York clock calls for
//   node scripts/iv-forward-log.mjs --dir DIR --summary                # rewrites DIR/README.md from the CSVs, no fetch
//
// Meant for the PRIVATE iv-desk repo (tools/iv-desk-repo/.github/workflows/iv-forward-log.yml): the files hold real
// levels, which this public repo must not publish. It prints dates and counts only, never a level or a result.
//
// DIR gets plans.csv, sessions.csv, trades.csv (rows are only ever added), README.md (running totals) and start.txt (the
// day of the first run, where the log begins). Running it again at any time is safe: unchanged orders are not saved
// twice and a scored session is never scored again. A missed evening is caught up later, on the 1-minute bars of the
// last 7 days, else on 5-minute bars up to 60 days back (once a contract has expired its bars may be gone). A missed
// morning is not: those orders are worked out afterwards and marked `late`. Orders the feeds can't give are not saved at
// all (exit 1), and orders with a data warning don't replace clean ones, so a failed request never costs that morning's
// earlier orders.
//
// env: LOG_CODE_SHA (commit of this repo, saved with each plan; default `git rev-parse`).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)
const { etDateKey } = await jiti.import('../lib/ivWalls.js')
const { etMinuteOfDay } = await jiti.import('../lib/backtest/time.js')
const { deskPlan, isTradingDay } = await jiti.import('../lib/ivWallDesk.js')
const { dailyInputs, yahooBars } = await jiti.import('../lib/deskData.js')
const { parseCsv, csvLine } = await jiti.import('../lib/propAccounts.js')
const log = await jiti.import('../lib/ivForwardLog.js')

const args = process.argv.slice(2)
const dirAt = args.indexOf('--dir')
const DIR = dirAt >= 0 ? args[dirAt + 1] : null
if (!DIR) {
  console.log('pass --dir DIR, a folder in a private place: the log holds real levels')
  process.exit(2)
}
const GIVE_UP_DAYS = 55          // the 60-day request for 5-minute bars ends about here
const WAIT_FOR_1M_DAYS = 5       // until then a session with a hole in its 1-minute bars waits for a better answer, and a
                                 // failed request fails the run (after that only the README names the session)

const file = name => join(DIR, `${name}.csv`)
function read(name) {
  if (!existsSync(file(name))) return []
  const [head, ...rows] = parseCsv(readFileSync(file(name), 'utf8'))
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])))
}
function add(name, cols, rows) {
  if (!rows.length) return
  const head = existsSync(file(name)) ? '' : `${csvLine(cols)}\n`
  appendFileSync(file(name), head + rows.map(r => `${csvLine(cols.map(c => r[c]))}\n`).join(''))
}
function codeSha() {
  if (process.env.LOG_CODE_SHA) return process.env.LOG_CODE_SHA.slice(0, 12)
  try { return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim() } catch { return '' }
}

/** plans.csv row for session `key` with the inputs as of `asOf` (epoch s), stamped once they are in. Throws without orders. */
async function makePlan(key, asOf) {
  const { closes, vols, feed } = await dailyInputs(asOf * 1000)
  return log.planRow(deskPlan({ key, closes, vols, accounts: [], feed }), Math.floor(Date.now() / 1000), codeSha())
}

const cache = new Map()
/** Yahoo bars, one request per symbol and size; a failure is remembered too. */
function bars(symbol, range, interval) {
  const id = `${symbol}|${interval}`
  if (!cache.has(id)) cache.set(id, yahooBars(symbol, range, interval).catch(e => ({ error: e.message })))
  return cache.get(id)
}

/** { bars, barSize, mismatch } for scoring `plan`'s session, or { wait: why }, with `down` when a request failed. */
async function sessionBars(plan, ageDays) {
  const get = async (range, interval) => {
    const b = await bars(plan.symbol, range, interval)
    if (b.error) return { why: b.error, rows: [], down: true }
    const rows = log.rthBars(b, plan.date)
    return { rows, why: log.barsProblem(rows, plan.date, interval === '1m' ? 1 : 5) }
  }
  const m5 = await get('60d', '5m')
  const m1 = await get('7d', '1m')
  if (!m1.why) return { bars: m1.rows, barSize: '1m', mismatch: m5.why ? '' : log.barMismatch(m1.rows, m5.rows) }
  if (ageDays < WAIT_FOR_1M_DAYS) return { wait: `1-minute bars: ${m1.why}`, down: m1.down }
  if (!m5.why) return { bars: m5.rows, barSize: '5m', mismatch: '' }
  return { wait: `5-minute bars: ${m5.why}` }
}

const now = Math.floor(Date.now() / 1000)
const today = etDateKey(now)
mkdirSync(DIR, { recursive: true })
const plans = read('plans'), sessions = read('sessions'), trades = read('trades')
const waiting = []
let failed = false

if (!args.includes('--summary')) {
  // 1. Before the open: save today's orders.
  if (isTradingDay(today) && etMinuteOfDay(now) < 9 * 60 + 30) {
    try {
      const row = await makePlan(today, now)
      const have = log.planFor(plans, today)
      if (log.samePlan(row, have)) console.log(`${today}: orders unchanged`)
      else if (have?.when === 'pre' && !have.warnings && row.warnings) console.log(`${today}: the earlier orders stand, the new ones came with a warning: ${row.warnings}`)
      else {
        add('plans', log.PLAN_COLS, [row])
        plans.push(row)
        console.log(`${today}: orders saved (${row.when === 'pre' ? 'before the open' : 'late'}${row.warnings ? ', with a warning' : ''})`)
      }
    } catch (e) {
      failed = true
      console.log(`${today}: orders not saved${log.planFor(plans, today) ? ', the earlier ones stand' : ''}: ${e.message}`)
    }
  }

  // 2. After the close: score every finished session since the log began.
  const startFile = join(DIR, 'start.txt')
  if (!existsSync(startFile)) writeFileSync(startFile, `${plans[0]?.date ?? today}\n`)
  const first = readFileSync(startFile, 'utf8').trim()
  const done = new Set(sessions.map(s => s.date))
  for (const key of log.tradingDays(first, today)) {
    if (done.has(key) || !log.finished(key, now)) continue
    const age = (Date.parse(today) - Date.parse(key)) / 86400000
    if (age > GIVE_UP_DAYS) { waiting.push({ date: key, why: 'too old for Yahoo\'s bars' }); continue }
    try {
      let plan = log.planFor(plans, key)
      if (!plan) {   // nobody saved this morning's orders: work them out as of 09:00 that day, marked late
        plan = await makePlan(key, log.etEpoch(key, 9 * 60))
        add('plans', log.PLAN_COLS, [plan])
        plans.push(plan)
      }
      const got = await sessionBars(plan, age)
      if (got.wait) {
        if (got.down) failed = true
        waiting.push({ date: key, why: got.wait })
        continue
      }
      const out = log.scoreSession({ plan, ...got, loggedAt: now })
      // Trades first, so a run stopped in between is finished by the next one (which then finds the trades there).
      if (!trades.some(t => t.date === key)) {
        add('trades', log.TRADE_COLS, out.trades)
        trades.push(...out.trades)
      }
      add('sessions', log.SESSION_COLS, [out.session])
      sessions.push(out.session)
      console.log(`${key}: scored (${plan.when})`)
    } catch (e) {
      if (age < WAIT_FOR_1M_DAYS) failed = true
      waiting.push({ date: key, why: e.message })
    }
  }
  for (const w of waiting) console.log(`${w.date}: not scored: ${w.why}`)
}

const updated = `${today} ${new Date(now * 1000).toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' })} ET`
writeFileSync(join(DIR, 'README.md'), log.summaryMarkdown({ plans, sessions, trades, waiting, updated }))
console.log(`log: ${sessions.length} session(s), ${waiting.length} waiting`)
if (failed) process.exitCode = 1
