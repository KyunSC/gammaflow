// IV-wall break on MFP's NAS100 perp through the REST API (lib/mfpIvWall.js has the rules, lib/mfpClient.js the API).
//
//   node scripts/mfp-iv-wall.mjs status                 # accounts the key sees; today's bot orders, fills, open NAS100
//                                                       # position and its resting stop and target. Prints account
//                                                       # numbers and prices: run it locally, never in a public log
//   node scripts/mfp-iv-wall.mjs smoke [--send]         # sandbox only: place a far-away stop entry, read it, cancel it
//   node scripts/mfp-iv-wall.mjs smoke --fill [--send]  # sandbox only: buy 0.01 units at market, check the exits, close
//   node scripts/mfp-iv-wall.mjs run [--send]           # what the clock says: place / cancel entries / flatten
//
// Nothing is written to MFP without --send: the run reads and says what it would do. Flags:
//   --send            really place, cancel and close
//   --live            allow an fp_live_ key (real challenge accounts). Without it only fp_test_ keys work
//   --risk N          dollars at risk per trade when MFP_IV_ACCOUNTS is not set and the key sees one active account
//   --account X       with --risk or smoke: the account id, number or name to use
//   --verbose         also print the levels (keep this off wherever the log is not private)
//   --wait            run: when the next step time (09:30, 15:35, 15:55 ET) is at most 15 minutes away, wait for it
//                     first. For a scheduler that starts the run a few minutes early.
//
// env: MFP_API_KEY (fp_test_… → sandbox host, fp_live_… → live host; never printed),
//      MFP_IV_ACCOUNTS (JSON list of { account: id | number | name, risk }),
//      MFP_LEVERAGE (default and cap: the market's max_leverage),
//      MFP_OUT (run: a file that gets the result as markdown when it is worth a notification; never has levels).
//      These may also sit in frontend/.env or the repo's .env (both gitignored): only their MFP_ lines are taken,
//      and a variable already set in the environment wins.
//
// A run 15 minutes or less before 09:30 ET waits for the open and then places. Exit code 1 when anything failed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createJiti } from 'jiti'

for (const file of [new URL('../.env', import.meta.url), new URL('../../.env', import.meta.url)]) {
  if (!existsSync(file)) continue
  for (const [name, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (name.startsWith('MFP_') && process.env[name] === undefined) process.env[name] = value
  }
}

const jiti = createJiti(import.meta.url)
const { etDateKey } = await jiti.import('../lib/ivWalls.js')
const { createMfp, NAS100_MARKET } = await jiti.import('../lib/mfpClient.js')
const { runIvWall, resolveAccounts, botPhase, secondsToOpen, secondsToNextStep, closeRequest, sessionReport } = await jiti.import('../lib/mfpIvWall.js')
const { dailyInputs, liveInputs } = await jiti.import('../lib/deskData.js')

const args = process.argv.slice(2)
const cmd = args.find(a => !a.startsWith('--')) ?? 'status'
const flag = name => args.includes(`--${name}`)
const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined }
const SEND = flag('send')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const say = line => console.log(line)
const detail = flag('verbose') ? line => console.log(`  ${line}`) : () => {}
const round2 = x => Math.round(x * 100) / 100
const WORKING_STATES = new Set(['pending', 'resting'])

function wantedAccounts(list) {
  if (process.env.MFP_IV_ACCOUNTS && !opt('risk')) {
    const wanted = JSON.parse(process.env.MFP_IV_ACCOUNTS)
    if (!Array.isArray(wanted)) throw new Error('MFP_IV_ACCOUNTS is not a JSON list')
    return resolveAccounts(list, wanted)
  }
  const risk = Number(opt('risk'))
  if (!(risk > 0)) throw new Error('set MFP_IV_ACCOUNTS or pass --risk N')
  return resolveAccounts(list, [{ account: pickAccount(list).id, risk }])
}

function pickAccount(list) {
  const want = opt('account')
  const active = list.filter(a => a.status === 'active')
  const hits = want ? active.filter(a => [a.id, a.account_number, a.name, a.display_name].includes(want)) : active
  if (hits.length !== 1) throw new Error(`${hits.length} active accounts match; pass --account with one of: ${active.map(a => a.account_number).join(', ') || 'none'}`)
  return hits[0]
}

async function leverageFor(mfp) {
  const market = (await mfp.markets()).find(m => m.market_id === NAS100_MARKET)
  if (!market) throw new Error(`${NAS100_MARKET} is not in MFP's market list`)
  const want = Number(process.env.MFP_LEVERAGE)
  return want > 0 ? Math.min(want, market.max_leverage) : market.max_leverage
}

async function status(mfp) {
  const list = await mfp.accounts()
  say(`${mfp.env === 'test' ? 'sandbox' : 'LIVE'} key, ${list.length} account(s)`)
  const key = etDateKey(Math.floor(Date.now() / 1000))   // the ET day: after midnight yesterday's orders are not shown
  for (const a of list) {
    say(`${a.account_number}  ${a.display_name || a.name}  ${a.stage}  ${a.status}  balance $${a.balance}`)
    if (a.status !== 'active') continue
    const tag = String(a.account_number).replace(/[^A-Za-z0-9]/g, '')
    for (const line of await sessionReport(mfp, { id: a.id, tag }, key)) say(`   ${line}`)
  }
}

/** First contact with the API: a tiny buy stop 3% above the market with a stop and target, read back, cancelled. */
async function smoke(mfp) {
  if (mfp.env !== 'test') throw new Error('smoke only runs with a sandbox key (fp_test_)')
  const account = pickAccount(await mfp.accounts())
  say(`sandbox account ${account.account_number}, balance $${account.balance}`)
  const quote = await mfp.quote(NAS100_MARKET)
  if (!(quote?.mid > 0)) throw new Error('no NAS100 quote')
  const id = `ivw-smoke-${Date.now()}`
  const req = {
    client_order_id: id, type: 'stop_market', account_id: account.id, market_id: NAS100_MARKET, side: 'buy', size: 0.01,
    trigger_price: round2(quote.mid * 1.03), leverage: await leverageFor(mfp), margin_mode: 'cross',
    take_profit_price: round2(quote.mid * 1.05), stop_loss_price: round2(quote.mid * 1.02),
  }
  say(`NAS100 mid ${quote.mid}; test order: buy stop 0.01 units at ${req.trigger_price}, SL ${req.stop_loss_price}, TP ${req.take_profit_price}`)
  if (!SEND) { say('dry run: pass --send to place and cancel it'); return }
  const placed = await mfp.placeOrder(req, id)
  say(`placed: ${placed.status}, type ${placed.type}, trigger ${placed.trigger_price}, attached SL ${placed.attached_stop_loss_price}, TP ${placed.attached_take_profit_price}`)
  const found = await mfp.orderByClientId(id)
  say(`found by caller id: ${found ? found.status : 'NOT FOUND'}`)
  say(`cancel: ${(await mfp.cancelOrder(placed.id)) ? 'accepted' : 'order was already final'}`)
  await sleep(1500)
  const after = await mfp.orderByClientId(id)
  say(`after cancel: ${after?.status}${after?.cancel_reason ? ` (${after.cancel_reason})` : ''}`)
  if (found?.status !== 'resting' || after?.status !== 'canceled') throw new Error('the order did not rest and cancel as expected')
  say('smoke test passed')
}

/** Poll `read` (a GET) up to `tries` times, a second apart, until `ok(value)`. Returns the last value. */
async function until(read, ok, tries = 6) {
  let value
  for (let i = 0; i < tries; i++) {
    value = await read()
    if (ok(value)) break
    await sleep(1000)
  }
  return value
}

/**
 * The after-fill path on the sandbox: buy 0.01 units at market with a stop and target 2% away, check the position
 * and both exits exist, close it the way the 15:55 run does, check the exits are gone. Costs a few cents of paper money.
 */
async function smokeFill(mfp) {
  if (mfp.env !== 'test') throw new Error('smoke only runs with a sandbox key (fp_test_)')
  const account = pickAccount(await mfp.accounts())
  const nas = list => list.filter(x => x.market_id === NAS100_MARKET)
  const quote = await mfp.quote(NAS100_MARKET)
  if (!(quote?.mid > 0)) throw new Error('no NAS100 quote')
  const id = `ivw-smokefill-${Date.now()}`
  const leftover = nas(await mfp.positions(account.id))[0]
  if (leftover) {   // an earlier test stopped before its close: finish it
    say(`found a NAS100 position from an earlier test (${leftover.side} ${leftover.size} units): closing it`)
    if (!SEND) return
    return closeAndCheck(mfp, account, leftover, id, quote.mid, nas)
  }
  const req = {
    client_order_id: id, type: 'market', account_id: account.id, market_id: NAS100_MARKET, side: 'buy', size: 0.01,
    expected_price: quote.mid, leverage: await leverageFor(mfp), margin_mode: 'cross',
    take_profit_price: round2(quote.mid * 1.02), stop_loss_price: round2(quote.mid * 0.98),
  }
  say(`NAS100 mid ${quote.mid}; test trade: buy 0.01 units at market, SL ${req.stop_loss_price}, TP ${req.take_profit_price}`)
  if (!SEND) { say('dry run: pass --send to open and close it'); return }
  const placed = await mfp.placeOrder(req, id)
  const entry = WORKING_STATES.has(placed.status) ? await until(() => mfp.orderByClientId(id), o => !WORKING_STATES.has(o?.status)) : placed
  say(`entry: ${entry?.status}${entry?.reject_reason ? ` (${entry.reject_reason})` : ''}, fill ${entry?.fill_price}, fee $${entry?.fee}`)
  if (entry?.status !== 'filled') throw new Error('the market entry did not fill')
  say(`exit orders named on the entry: SL ${entry.stop_loss_order_id ? 'yes' : 'NO'}, TP ${entry.take_profit_order_id ? 'yes' : 'NO'}`)
  const pos = nas(await mfp.positions(account.id))[0]
  say(`position: ${pos ? `${pos.side} ${pos.size} units at ${pos.entry_price}` : 'NONE'}`)
  const exits = nas(await mfp.workingOrders(account.id))
  for (const o of exits) say(`   working: ${o.bracket_role ?? o.type} ${o.side} ${o.size} at ${o.trigger_price ?? o.limit_price}, ${o.status}, reduce-only ${o.reduce_only}`)
  if (!pos) throw new Error('no position after the fill')
  if (exits.length !== 2) throw new Error('expected a stop and a target after the fill')
  await closeAndCheck(mfp, account, pos, id, quote.mid, nas)
}

async function closeAndCheck(mfp, account, pos, id, mid, nas) {
  const cid = `${id}-flat`
  const close = await mfp.closePosition(pos.id, closeRequest(cid, mid), cid)
  say(`close sent: ${close.status}`)
  const left = await until(async () => nas(await mfp.positions(account.id)), list => !list.length)
  const closed = await mfp.orderByClientId(cid)
  say(`close order: ${closed?.status}, fill ${closed?.fill_price}, realized $${closed?.realized_pnl}, fee $${closed?.fee}`)
  const still = nas(await mfp.workingOrders(account.id))
  say(`after the close: ${left.length} NAS100 position(s), ${still.length} working NAS100 order(s)`)
  if (left.length || still.length) throw new Error('the close did not leave the account flat and clean')
  say(`fill test passed, ${mfp.getCount} GETs used`)
}

async function run(mfp) {
  const now = Math.floor(Date.now() / 1000)
  const wait = flag('wait') ? secondsToNextStep(now) : botPhase(now) === 'wait' ? secondsToOpen(now) : 0
  if (wait > 0) {
    say(`waiting ${wait + 5} s for the next step time`)
    await sleep((wait + 5) * 1000)
  }
  const accounts = wantedAccounts(await mfp.accounts())
  const leverage = await leverageFor(mfp)
  say(`${mfp.env === 'test' ? 'sandbox' : 'LIVE'}, ${SEND ? 'sending orders' : 'dry run (no --send)'}, ${accounts.length} account(s), leverage ${leverage}x`)
  // Daily first: the minute bars for the gap must be the closes' own symbol (one NQ contract, lib/deskContract.js).
  const loadInputs = async nowMs => {
    const { closes, vols, feed } = await dailyInputs(nowMs)
    const live = await liveInputs(Date.now(), feed.symbol)   // not nowMs: the daily inputs may have waited on a slow source
    return { closes, vols, feed, nq1m: live.nq1m, nas1m: live.nas1m, liveSymbol: live.symbol, liveErrors: live.errors }
  }
  const out = await runIvWall({ mfp, nowMs: Date.now(), accounts, loadInputs, send: SEND, leverage, say, detail })
  say(`${out.phase} run for ${out.key} done, ${out.failures} failure(s), ${mfp.getCount} GETs used`)
  if (out.failures) process.exitCode = 1
  if (process.env.MFP_OUT && !out.quiet) {
    const head = `**MFP bot: ${out.phase}${SEND ? '' : ' (dry run, nothing sent)'}${out.failures ? ': FAILED' : ''}**`
    const lines = [out.note, ...out.results.map(r => `${r.account} ${r.wall}: ${r.action}${r.note ? ` (${r.note})` : ''}`)].filter(Boolean)
    writeFileSync(process.env.MFP_OUT, `${head}\n\n\`\`\`text\n${lines.join('\n')}\n\`\`\`\n`)
  }
}

try {
  const mfp = createMfp({ apiKey: process.env.MFP_API_KEY, allowLive: flag('live') })
  if (cmd === 'status') await status(mfp)
  else if (cmd === 'smoke') await (flag('fill') ? smokeFill(mfp) : smoke(mfp))
  else if (cmd === 'run') await run(mfp)
  else throw new Error(`unknown command "${cmd}" (status, smoke, run)`)
} catch (e) {
  console.log(`failed: ${e.message}`)
  process.exitCode = 1
  if (cmd === 'run' && process.env.MFP_OUT) writeFileSync(process.env.MFP_OUT, `**MFP bot: FAILED**\n\n\`\`\`text\n${e.message}\n\`\`\`\n`)
}
