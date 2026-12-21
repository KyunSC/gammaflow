// Runs lib/ivWalls.js unchanged on bars from a JSON file and prints the sessions and break signals as JSON, so
// functions/ml/iv_wall_paper.py can keep a paper journal that follows exactly what the chart shows.
//
//   node scripts/iv-walls-replay.mjs input.json > output.json
//
// input:  { time: [utc s], open: [], high: [], low: [], close: [], vols: [{ d: 'YYYY-MM-DD', c }],
//           rollSessions: ['YYYY-MM-DD', ...] | null,   (null → the Yahoo calendar roll rule; [] → no roll rule,
//                                                        for one contract's bars: an empty array is still truthy)
//           targets: ['YYYY-MM-DD', ...] }               (optional: walls + orders for sessions not in the bars yet)
// output: { sessions: [{ date, skip?, pc, vol, sigma, upper, lower, openedOutside, ... }], signals: [...],
//           targets: { 'YYYY-MM-DD': { walls, orders } } }
//
//   node scripts/iv-walls-replay.mjs --contract 2026-12-21 [KEY ...]
//
// prints the desk's contract per ET session (lib/deskContract.js), so the journal picks the same one as the desk:
//   { 'YYYY-MM-DD': { symbol, code, micro, expiry, switchDate, since, inRollWindow } }
//
//   node scripts/iv-walls-replay.mjs --feed input.json
//
// runs the desk's feed choice (lib/deskContract.js chooseFeed, with the same missing-session and stopped-early checks
// as lib/deskData.js) on intraday bars, so iv_wall_paper.py --today takes the same bars as the desk:
// input:  { key, contract: { time: [utc s], close: [] } | null, contractError: string | null,
//           nqf: { time, close } | null, nqfError: string | null, barMinutes: 5 }
// output: chooseFeed's result without its closes { key, symbol, micro, source, skip, warnings, notes },
//         or { error } when neither series is usable (exit code 0 either way).
import { readFileSync } from 'node:fs'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)

if (process.argv[2] === '--feed') {
  const { rthCloses, rthLastBarMinutes, rthCloseMinute } = await jiti.import('../lib/ivWalls.js')
  const { deskContract, chooseFeed } = await jiti.import('../lib/deskContract.js')
  const { isTradingDay } = await jiti.import('../lib/ivWallDesk.js')
  const inp = JSON.parse(readFileSync(process.argv[3], 'utf8'))
  const key = inp.key
  // A finished session's last RTH bar starts one bar before its close; 15 minutes of slack for coarse bars.
  const slack = Math.max(inp.barMinutes ?? 5, 15)
  const incomplete = s => (s ? [...rthLastBarMinutes(s.time)]
    .filter(([d, m]) => d < key && m < rthCloseMinute(d) - slack).map(([d]) => d) : [])
  let out
  try {
    const { closes, ...feed } = chooseFeed({
      key, contract: deskContract(key), isTradingDay,
      contractCloses: inp.contract ? rthCloses(inp.contract.time, inp.contract.close) : null,
      contractError: inp.contractError ?? undefined, contractIncomplete: incomplete(inp.contract),
      nqfCloses: inp.nqf ? rthCloses(inp.nqf.time, inp.nqf.close) : null,
      nqfError: inp.nqfError ?? undefined, nqfIncomplete: incomplete(inp.nqf),
    })
    out = feed
  } catch (e) {
    out = { error: e.message }
  }
  process.stdout.write(JSON.stringify(out))
} else if (process.argv[2] === '--contract') {
  const { deskContract, inRollWindow } = await jiti.import('../lib/deskContract.js')
  const out = {}
  for (const key of process.argv.slice(3)) {
    const { symbol, code, micro, expiry, switchDate, since } = deskContract(key)
    out[key] = { symbol, code, micro, expiry, switchDate, since, inRollWindow: inRollWindow(key) }
  }
  // No process.exit: it can cut off stdout written to a pipe.
  process.stdout.write(JSON.stringify(out))
} else {
  const { ivWallSeries, rthCloses, wallsFor, breakOrders, isHalfDay } = await jiti.import('../lib/ivWalls.js')

  const inp = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const cols = { time: inp.time, open: inp.open, high: inp.high, low: inp.low, close: inp.close }
  const opts = inp.rollSessions ? { rollSessions: new Set(inp.rollSessions) } : {}
  const closes = rthCloses(cols.time, cols.close)
  const res = ivWallSeries(cols, closes, inp.vols, opts)
  const sessions = [...res.sessions.values()]
  const signals = res.signals.map(({ entryIndex, exitIndex, ...s }) => s)
  const targets = {}
  for (const key of inp.targets || []) {
    const walls = wallsFor(key, closes, inp.vols, opts)
    targets[key] = { walls, halfDay: isHalfDay(key), orders: walls.skip ? null : breakOrders(walls) }
  }
  process.stdout.write(JSON.stringify({ sessions, signals, targets }))
}
