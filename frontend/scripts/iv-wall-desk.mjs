// Morning IV-wall levels for the private notification repo (tools/iv-desk-repo, whose workflow checks this repo out
// and runs this script): builds the session's NQ and NAS100 orders with lib/ivWallDesk.js from Yahoo and Hyperliquid
// bars (lib/deskData.js) and writes them to files for the workflow's post step: key.txt (session date), tag.txt
// (pre-market / final / CHECK / NO TRADE / FAILED) and body.md (the GitHub issue or comment text).
// The closes are one NQ contract's own bars (lib/deskContract.js); the minute bars for the NAS100 gap are then read
// for that same symbol, so the daily inputs load first.
//
// It never prints a level to stdout, only a one-line status, so a run log shows no levels wherever it runs.
//
//   node scripts/iv-wall-desk.mjs --print    # local check on any day: the next session's plan to stdout, nothing written
//
// env: IV_DESK_ACCOUNTS (JSON list of { name, market: 'NQ'|'NAS100', risk }; default DEFAULT_ACCOUNTS),
//      TRIGGER_SCHEDULE (the cron that fired, from github.event.schedule; empty = manual run, always posts),
//      OUT_DIR (default ./desk-out).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)
const { etDateKey } = await jiti.import('../lib/ivWalls.js')
const { etMinuteOfDay } = await jiti.import('../lib/backtest/time.js')
const { deskPlan, measureGap, targetSession, planText, DEFAULT_ACCOUNTS } = await jiti.import('../lib/ivWallDesk.js')
const { dailyInputs, liveInputs } = await jiti.import('../lib/deskData.js')

const PRINT = process.argv.includes('--print')
const OUT = process.env.OUT_DIR || 'desk-out'

/** Which run this is, or null to stay quiet. Two crons per run cover EST and EDT; the one an hour off is dropped. */
function runKind(now) {
  const sched = process.env.TRIGGER_SCHEDULE || ''
  const m = etMinuteOfDay(now)
  if (!sched) return m < 9 * 60 + 10 ? 'early' : 'final'
  if (sched.startsWith('20 ')) return m >= 7 * 60 + 50 && m < 9 * 60 + 10 ? 'early' : null
  return m >= 9 * 60 + 10 && m < 10 * 60 + 15 ? 'final' : null
}

function accounts() {
  if (!process.env.IV_DESK_ACCOUNTS) return DEFAULT_ACCOUNTS
  const list = JSON.parse(process.env.IV_DESK_ACCOUNTS)
  if (!Array.isArray(list)) throw new Error('IV_DESK_ACCOUNTS is not a JSON list')
  return list.map(a => ({ name: String(a.name), market: a.market === 'NAS100' ? 'NAS100' : 'NQ', risk: Number(a.risk) }))
}

function write(key, tag, kind, text) {
  const when = kind === 'early' ? 'Pre-market levels' : 'Final levels'
  const head = tag === 'final' || tag === 'pre-market' ? when : `${when}: ${tag}`
  const md = `**${head}**\n\n\`\`\`text\n${text}\n\`\`\`\n`
  if (PRINT) { process.stdout.write(md); return }
  mkdirSync(OUT, { recursive: true })
  writeFileSync(join(OUT, 'key.txt'), key)
  writeFileSync(join(OUT, 'tag.txt'), tag)
  writeFileSync(join(OUT, 'body.md'), md)
}

const nowMs = Date.now()
const now = Math.floor(nowMs / 1000)
const key = targetSession(now)
if (key !== etDateKey(now) && !PRINT) {   // --print previews the next session on any day
  console.log(`not a trading session today (next: ${key}); nothing posted`)
  process.exit(0)
}
const kind = PRINT ? 'final' : runKind(now)
if (!kind) {
  console.log('this cron is the other daylight-saving slot; nothing posted')
  process.exit(0)
}

try {
  const { closes, vols, feed } = await dailyInputs(nowMs)
  // A skipped session needs no minute bars; otherwise they must be the closes' own symbol.
  const live = feed.skip ? { symbol: null, nq1m: [], nas1m: [] } : await liveInputs(nowMs, feed.symbol)
  const gap = measureGap(live.nq1m, live.nas1m, key)
  const plan = deskPlan({ key, closes, vols, accounts: accounts(), gap, feed, liveSymbol: live.symbol, liveErrors: live.errors })
  const tag = plan.skip ? 'NO TRADE' : plan.warnings.length ? 'CHECK' : kind === 'early' ? 'pre-market' : 'final'
  let body = planText(plan)
  if (kind === 'early' && plan.nas) body += '\n\nThe NAS100 levels use the pre-market gap; the 09:25 ET run re-measures it.'
  write(key, tag, kind, body)
  console.log(`${kind} plan for ${key} ready (${tag})`)
} catch (e) {
  // No levels exist at this point, so the reason is safe to log and to send.
  write(key, 'FAILED', kind, `Could not build the levels: ${e.message}.\n\nOpen the local /desk panel or run iv_wall_paper.py --today.`)
  console.log(`failed: ${e.message}`)
}
