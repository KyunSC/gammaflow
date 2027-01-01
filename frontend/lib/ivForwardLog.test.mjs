import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const L = await jiti.import('./ivForwardLog.js')
const { deskPlan } = await jiti.import('./ivWallDesk.js')

const KEY = '2026-12-15'   // a full Tuesday session, EST
// Walls at 20,900 and 21,100; risk 40 points; 2R targets.
const PLAN = {
  date: KEY, when: 'pre', made_at: '2026-12-15T14:25:30.000Z', symbol: 'NQH27.CME', warnings: '', upper: 21100, lower: 20900,
  buy_stop: 21100, buy_sl: 21060, buy_tp: 21180, sell_stop: 20900, sell_sl: 20940, sell_tp: 20820,
}
/** 1m RTH bars with some minutes replaced: { '10:00': [o, h, l, c] }; the others stay at the last close. They start at
 *  21,001, a point nearer the upper wall. */
function day(moves = {}, key = KEY, last = 960, px = 21001) {
  const cols = { time: [], open: [], high: [], low: [], close: [] }
  for (let m = 570; m < last; m++) {
    const at = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
    const [o, h, l, c] = moves[at] ?? [px, px, px, px]
    px = c
    cols.time.push(L.etEpoch(key, m)); cols.open.push(o); cols.high.push(h); cols.low.push(l); cols.close.push(c)
  }
  return cols
}
/** PLAN is symmetric around 21,000, so a day turned upside down must give the same trades on the other side. */
const flip = x => 42000 - x
const mirrorMoves = moves => Object.fromEntries(Object.entries(moves).map(([at, [o, h, l, c]]) => [at, [flip(o), flip(l), flip(h), flip(c)]]))
const mirrorTrade = t => ({ ...t, side: -t.side, wall: t.wall === 'U' ? 'L' : 'U', ...Object.fromEntries(['entry', 'stop', 'target', 'exit'].map(k => [k, flip(t[k])])) })
/** simulate() on a day of `moves`; every call also checks its mirror image, so each test covers longs and shorts. */
function run(moves, rule = 'live', key = KEY) {
  const sim = (m, px) => L.simulate(L.rthBars(day(m, key, 960, px), key), PLAN, key, L.RULES[rule])
  const out = sim(moves, 21001)
  assert.deepEqual(sim(mirrorMoves(moves), flip(21001)).trades.map(mirrorTrade), out.trades)
  return out
}

test('a target needs a tick traded through it, and a gap past the order fills at the open', () => {
  const up = { '10:00': [21090, 21105, 21090, 21102] }
  const touch = run({ ...up, '11:00': [21170, 21180, 21170, 21175] })
  assert.equal(touch.trades[0].kind, 'flat')
  const through = run({ ...up, '11:00': [21170, 21180.25, 21170, 21175] }).trades[0]
  assert.deepEqual([through.kind, through.entry, through.exit, through.riskPts], ['target', 21100, 21180, 40])
  const gap = run({ '10:00': [21110, 21115, 21108, 21110] }).trades[0]
  assert.deepEqual([gap.entry, gap.riskPts], [21110, 50])
})

test('the stop wins a minute that touches both, and the entry minute can only stop out', () => {
  const both = run({ '10:00': [21090, 21105, 21090, 21102], '10:30': [21102, 21200, 21050, 21100] }).trades[0]
  assert.deepEqual([both.kind, both.exit], ['stop', 21060])
  const entry = run({ '10:00': [21090, 21200, 21090, 21150] }).trades[0]
  assert.equal(entry.kind, 'flat')
  const out = run({ '10:00': [21090, 21105, 21055, 21070] }).trades[0]
  assert.deepEqual([out.kind, out.entryM, out.exitM], ['stop', 600, 600])
  const gapStop = run({ '10:00': [21090, 21105, 21090, 21102], '10:30': [21040, 21045, 21030, 21040] }).trades[0]
  assert.equal(gapStop.exit, 21040)   // through the stop at the open: filled there, not at the stop
})

test('flat at the open of the last 5-minute bar, no entry after 15:35, no trade when it opens outside', () => {
  const t = run({ '15:34': [21090, 21105, 21090, 21102], '15:55': [21120, 21190, 21000, 21100] }).trades[0]
  assert.deepEqual([t.kind, t.exitM, t.exit], ['flat', 955, 21120])
  assert.equal(run({ '15:35': [21090, 21105, 21090, 21102] }).trades.length, 0)
  const outside = run({ '09:30': [21100, 21101, 21000, 21000], '10:00': [21000, 21105, 21000, 21000] })
  assert.deepEqual(outside, { openedOutside: true, trades: [] })
})

test('each wall trades once', () => {
  const moves = {
    '10:00': [21090, 21105, 21050, 21050], '11:00': [21090, 21110, 21090, 21090],
    '12:00': [20950, 20950, 20895, 20899],
  }
  for (const rule of ['live', 'frozen']) assert.deepEqual(run(moves, rule).trades.map(t => t.wall), ['U', 'L'], rule)
})

test('a wall touched 09:30-09:35 trades for the live rule and is dead for the backtested one', () => {
  const moves = { '09:32': [21090, 21105, 21090, 21102], '11:00': [21170, 21181, 21170, 21175] }
  assert.equal(run(moves, 'live').trades[0].kind, 'target')
  assert.equal(run(moves, 'frozen').trades.length, 0)
  // Back inside by 09:35 and through the wall again later: still dead for the backtested rule.
  const back = { '09:32': [21090, 21105, 21050, 21050], '11:00': [21090, 21105, 21090, 21102] }
  assert.equal(run(back, 'frozen').trades.length, 0)
  assert.deepEqual(run(back, 'live').trades.map(t => t.entryM), [572])
  const { session, trades } = L.scoreSession({ plan: PLAN, bars: L.rthBars(day(moves), KEY), barSize: '1m', loggedAt: 1 })
  assert.equal(trades[0].rule, 'live')
  assert.deepEqual([session.live_trades, session.frozen_trades], [1, 0])
  const later = L.scoreSession({ plan: PLAN, bars: L.rthBars(day({ '10:00': [21090, 21105, 21090, 21102] }), KEY), barSize: '1m', loggedAt: 1 })
  assert.deepEqual(later.trades.map(t => t.rule), ['both'])
})

test('both walls rest for the live rule, only the one nearer the last 5-minute close for the backtested one', () => {
  // 11:00 closes at 21,005, nearer the upper wall, and the next five minutes reach the lower one.
  const moves = { '10:59': [21000, 21005, 21000, 21005], '11:02': [21005, 21005, 20895, 20895] }
  assert.deepEqual(run(moves, 'live').trades.map(t => t.wall), ['L'])
  assert.deepEqual(run(moves, 'frozen').trades, [])
})

test('costs: base is the backtest\'s, real puts the slippage measured on NQ stops in place of its tick', () => {
  const t = { side: 1, entry: 21100, entryM: 620, exit: 21060, exitM: 700, kind: 'stop', riskPts: 40 }
  const base = L.price(t, 'base')
  assert.deepEqual([base.fillIn, base.fillOut], [21100.25, 21059.75])
  assert.ok(Math.abs(base.usd - (-40.5 * 2 - 1)) < 1e-9)
  const real = L.price(t, 'real')
  assert.ok(Math.abs(real.fillIn - (21100 + 1.189 * 0.25)) < 1e-9)
  assert.ok(Math.abs(real.fillOut - (21060 - 1.189 * 0.25)) < 1e-9)
  for (const costs of ['base', 'real']) {
    assert.equal(L.price({ ...t, kind: 'target', exit: 21180 }, costs).fillOut, 21180)
    assert.equal(L.price({ ...t, kind: 'flat', exit: 21120, exitM: 955 }, costs).fillOut, 21119.75)   // the 15:55 exit: one tick
    for (const x of [t, { ...t, kind: 'target', exit: 21180 }, { ...t, kind: 'flat', exit: 21120 }]) {
      const short = L.price({ ...x, side: -1, entry: flip(x.entry), exit: flip(x.exit) }, costs)
      assert.ok(Math.abs(short.usd - L.price(x, costs).usd) < 1e-9 && Math.abs(short.r - L.price(x, costs).r) < 1e-9)
    }
  }
  const pmf = JSON.parse(readFileSync(new URL('../../functions/ml/research_loop_nq/eval/stop_slip_pmf.json', import.meta.url), 'utf8')).buckets
  const min = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))
  const want = Object.entries(pmf).map(([k, pm]) => {
    const total = Object.values(pm).reduce((a, b) => a + b, 0)
    return [...k.split('-').map(min), Object.entries(pm).reduce((a, [x, p]) => a + Number(x) * p, 0) / total]
  }).sort((a, b) => a[0] - b[0])
  assert.equal(want.length, L.STOP_TICKS.length)
  want.forEach((w, i) => w.forEach((x, j) => assert.ok(Math.abs(x - L.STOP_TICKS[i][j]) < 0.001, `${w} vs ${L.STOP_TICKS[i]}`)))
})

test('a session is scored on the last orders saved before its open', () => {
  const rows = [
    { date: KEY, when: 'pre', upper: 1 }, { date: KEY, when: 'pre', upper: 2 }, { date: KEY, when: 'late', upper: 3 },
    { date: '2026-12-16', when: 'late', upper: 4 }, { date: '2026-12-16', when: 'late', upper: 5 },
  ]
  assert.equal(L.planFor(rows, KEY).upper, 2)
  assert.equal(L.planFor(rows, '2026-12-16').upper, 4)   // the first one: later reruns can't swap the levels
  assert.equal(L.planFor(rows, '2026-12-17'), null)
})

test('planRow stamps orders made at or after 09:30 ET as late', () => {
  const walls = { pc: 21000, pcDate: '2026-12-14', vol: 20, volDate: '2026-12-14', sigma: 100.1, upper: 21100.1, lower: 20899.9 }
  const plan = { key: KEY, halfDay: false, warnings: [], symbol: 'NQH27.CME', walls }
  const before = L.planRow(plan, L.etEpoch(KEY, 570) - 1)
  assert.equal(before.when, 'pre')
  assert.deepEqual([before.buy_stop, before.sell_stop], [21100.25, 20899.75])   // on the tick grid, outward
  assert.equal(L.planRow(plan, L.etEpoch(KEY, 570)).when, 'late')
  assert.ok(L.samePlan(before, { ...Object.fromEntries(Object.entries(before).map(([k, v]) => [k, String(v)])), made_at: 'x', code: 'y' }))
  assert.throws(() => L.planRow(deskPlan({ key: KEY, closes: [], vols: [], accounts: [] }), 1), /no prior close/)
})

test('bars with a late start, an early end or a hole do not score a session', () => {
  const b = L.rthBars(day(), KEY)
  assert.equal(L.barsProblem(b, KEY, 1), null)
  assert.equal(L.barsProblem(b.slice(1), KEY, 1), 'no 09:30 bar')
  assert.equal(L.barsProblem(b.slice(0, 300), KEY, 1), 'the bars stop early')
  assert.equal(L.barsProblem(b.filter(x => x.m < 660 || x.m > 665), KEY, 1), 'no bars from 11:00 to 11:06')
  assert.equal(L.barsProblem(b.filter(x => x.m !== 660), KEY, 1), null)
  const half = L.rthBars(day({}, '2026-12-24', 780), '2026-12-24')
  assert.equal(L.barsProblem(half, '2026-12-24', 1), null)
})

test('the summary counts only orders saved before the open, each rule on its own trades and costs', () => {
  const t = (when, rule, real, base) => ({ date: KEY, when, rule, side: 'long', r_real: real, r_base: base })
  const md = L.summaryMarkdown({
    plans: [{ when: 'pre', date: KEY }, { when: 'pre', date: '2026-12-18' }, { when: 'late', date: '2026-12-21' }],
    sessions: [{ when: 'pre', date: KEY, warned: 'yes' }, { when: 'pre', date: '2026-12-16', warned: '' }, { when: 'late', date: '2026-12-17' }],
    trades: [t('pre', 'both', 1, 1.5), t('pre', 'live', -0.5, -0.25), t('pre', 'frozen', 2, 2.25), t('late', 'both', -5, -5)], updated: 'now',
  })
  assert.match(md, /09:30 \(the desk's orders\) \| 2 \| 50% \| \+0\.250 \| \+0\.625 \| after 20 trades \| \+0\.50 \|/)
  assert.match(md, /09:35 \(the backtested rule\) \| 2 \| 100% \| \+1\.500 \| \+1\.875 \| after 20 trades \| \+3\.00 \|/)
  assert.match(md, /2 sessions scored on orders saved before the open, 1 worked out afterwards/)
  assert.match(md, /data warning .*: 2026-12-15\. Orders saved, session not over yet: 2026-12-18\./)
  assert.equal(L.tradesNeeded(), 487)
})

test('a session row adds up its own trades at the realistic costs', () => {
  const bars = L.rthBars(day({ '10:00': [21090, 21105, 21090, 21102], '11:00': [21170, 21181, 21170, 21175] }), KEY)
  const { session, trades } = L.scoreSession({ plan: PLAN, bars, barSize: '1m', loggedAt: 1 })
  assert.equal(trades.length, 1)
  assert.ok(trades[0].r_base > trades[0].r_real && trades[0].r_gross === 2)
  assert.deepEqual([session.live_r, session.frozen_r, session.result, session.warned], [trades[0].r_real, trades[0].r_real, 'traded', ''])
  const result = moves => L.scoreSession({ plan: PLAN, bars: L.rthBars(day(moves), KEY), barSize: '1m', loggedAt: 1 }).session.result
  assert.equal(result({}), 'no wall touched')
  assert.equal(result({ '15:40': [21090, 21105, 21090, 21102] }), 'wall touched, no fill')   // after the last order
})

// ---------------------------------------------------------------- the script, with Yahoo and the clock replaced

const DEFAULT_RISE = 450
/**
 * { go, csv, rows } around a fresh log folder. go(NOW, env, exit code) runs the script at that time. env: SHIFT moves every
 * price, RISE is how far each session climbs between 11:00 and 12:00, STEP seconds pass with each request, FAIL names
 * requests that answer HTTP 500 ('NQH27.CME 1h'), HOLE is a date without 1-minute bars 12:00-12:30, NO_VXN one without VXN.
 */
function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ivlog-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mock = join(dir, 'mock.mjs')
  writeFileSync(mock, `
    const RealDate = Date, env = process.env, later = globalThis.setTimeout
    let passed = 0
    const now = () => RealDate.parse(env.NOW) + passed * 1000
    globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(now()) } static now() { return now() } }
    globalThis.setTimeout = (f, ms, ...a) => later(f, 0, ...a)      // no waiting between tries
    const SHIFT = Number(env.SHIFT || 0), RISE = Number(env.RISE || ${DEFAULT_RISE})
    const et = (d, m) => RealDate.parse(d + 'T00:00:00-05:00') / 1000 + m * 60
    const HALF = ['2026-11-27', '2026-12-24'], days = []
    for (let t = RealDate.parse('2026-10-26T12:00Z'); t <= RealDate.parse('2026-12-24T12:00Z'); t += 86400000) {
      const d = new RealDate(t).toISOString().slice(0, 10), w = new RealDate(t).getUTCDay()
      if (w && w < 6 && d !== '2026-11-26') days.push(d)
    }
    const answer = (time, rows) => ({ chart: { result: [{ timestamp: time, indicators: { quote: [Object.fromEntries(['open', 'high', 'low', 'close'].map((k, i) => [k, rows.map(r => r[i])]))] } }] } })
    globalThis.fetch = async url => {
      passed += Number(env.STEP || 0)
      const u = new URL(url), sym = decodeURIComponent(u.pathname.split('/').at(-1)), size = u.searchParams.get('interval')
      if (u.hostname !== 'query1.finance.yahoo.com' || (env.FAIL || '').split(',').includes(sym + ' ' + size)) return { ok: false, status: 500 }
      const step = { '1m': 1, '5m': 5, '1h': 60, '1d': 0 }[size], time = [], rows = []
      days.forEach((d, i) => {
        if (!step) { if (et(d, 0) < now() / 1000 && d !== env.NO_VXN) { time.push(et(d, 570)); rows.push([20, 20, 20, 20]) } return }
        if (step === 1 && et(d, 0) < now() / 1000 - 7.5 * 86400) return
        const end = HALF.includes(d) ? 795 : 960               // CME trades to 13:15 on a half day
        const base = 21000 * (i % 2 ? 1.005 : 1) + SHIFT
        for (let m = step === 60 ? 540 : 570; m < end; m += step) {   // Yahoo's hour bars start on the hour
          const t = et(d, m)
          if (t > now() / 1000) break
          if (step === 1 && d === env.HOLE && m >= 720 && m < 750) continue
          // Every session climbs between 11:00 and 12:00 and stays there until the last hour.
          const p = x => base + RISE * Math.min(1, Math.max(0, (x - 660) / 60)) * (x < 900 ? 1 : Math.max(0, 1 - (x - 900) / 54))
          time.push(t); rows.push([p(m), Math.max(p(m), p(m + step)), Math.min(p(m), p(m + step)), p(Math.min(m + step, end - 1))])
        }
      })
      return { ok: true, json: async () => answer(time, rows) }
    }`)
  const script = fileURLToPath(new URL('../scripts/iv-forward-log.mjs', import.meta.url))
  const path = name => join(dir, 'log', name)
  const csv = name => (existsSync(path(name)) ? readFileSync(path(name), 'utf8').trim().split('\n') : [])
  return {
    path, csv,
    rows: name => { const [head, ...rest] = csv(name).map(l => l.split(',')); return rest.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]]))) },
    go: (NOW, extra = {}, status = 0) => {
      const r = spawnSync(process.execPath, ['--import', mock, script, '--dir', join(dir, 'log')], { encoding: 'utf8', env: { ...process.env, NOW, LOG_CODE_SHA: 'abc', ...extra } })
      assert.equal(r.status, status, r.stdout + r.stderr)
      return r.stdout
    },
  }
}

test('the script saves orders before the open, scores them after the close, and never rewrites a row', t => {
  const { go, csv, rows, path } = harness(t)
  assert.match(go('2026-12-15T13:22:00Z'), /2026-12-15: orders saved \(before the open\)/)
  assert.match(go('2026-12-15T14:27:00Z'), /orders unchanged/)
  assert.equal(csv('plans.csv').length, 2)
  assert.match(readFileSync(path('README.md'), 'utf8'), /0 sessions scored on .* session not over yet: 2026-12-15\./)
  go('2026-12-15T18:00:00Z')                                   // during the session: nothing to do
  assert.equal(csv('sessions.csv').length, 0)
  // By the evening the feed has moved every price by 500 points: the day is still scored on the morning's levels.
  go('2026-12-15T22:37:00Z', { SHIFT: '500' })
  const [first] = rows('sessions.csv')
  assert.deepEqual([first.when, first.result], ['pre', 'opened outside the walls'])
  assert.equal(csv('plans.csv').length, 2)

  const before = csv('sessions.csv')[1]
  const printed = go('2026-12-16T22:37:00Z')                   // the morning run never came
  assert.match(printed, /2026-12-16: scored \(late\)/)
  assert.doesNotMatch(printed, /2[01]\d{3}/)                   // no price in the run's output
  assert.equal(csv('sessions.csv')[1], before)
  assert.equal(rows('plans.csv')[1].warnings, '')              // worked out as of 09:00 that day, not for the next session
  const [trade] = rows('trades.csv')
  assert.deepEqual([trade.side, trade.when, trade.bars], ['long', 'late', '1m'])
  go('2026-12-16T23:59:00Z')
  assert.deepEqual([csv('plans.csv').length, csv('sessions.csv').length, csv('trades.csv').length], [3, 3, 2])
  assert.match(readFileSync(path('README.md'), 'utf8'), /1 session scored on orders saved before the open, 1 worked out afterwards/)

  // A run that stopped after writing the trades and before the session: the next one finishes it without a second trade row.
  writeFileSync(path('sessions.csv'), `${csv('sessions.csv').slice(0, 2).join('\n')}\n`)
  go('2026-12-16T23:59:30Z')
  assert.deepEqual([csv('sessions.csv').length, csv('trades.csv').length], [3, 2])
})

test('the script scores the day on the last orders saved before the open', t => {
  const { go, rows } = harness(t)
  go('2026-12-15T13:22:00Z')
  assert.match(go('2026-12-15T14:27:00Z', { SHIFT: '10' }), /orders saved/)      // the feed corrected its closes
  go('2026-12-15T22:37:00Z', { SHIFT: '10' })
  const plans = rows('plans.csv'), [trade] = rows('trades.csv')
  assert.equal(plans.length, 2)
  assert.notEqual(plans[0].buy_stop, plans[1].buy_stop)
  assert.equal(trade.order_price, plans[1].buy_stop)
})

test('a failed request never replaces saved orders, and a session it blocks is scored on a later run', t => {
  const { go, csv, rows } = harness(t)
  const FAIL = 'NQH27.CME 1h'                                  // expiry week: without the contract's closes there are no walls
  go('2026-12-15T13:22:00Z')
  assert.match(go('2026-12-15T14:27:00Z', { FAIL }, 1), /orders not saved, the earlier ones stand/)
  assert.equal(csv('plans.csv').length, 2)
  go('2026-12-15T22:37:00Z')
  assert.deepEqual(rows('sessions.csv').map(s => [s.when, s.result]), [['pre', 'traded']])

  assert.match(go('2026-12-16T22:37:00Z', { FAIL }, 1), /2026-12-16: not scored: no usable NQH27.CME bars/)
  assert.deepEqual([csv('plans.csv').length, csv('sessions.csv').length], [2, 2])
  go('2026-12-16T23:59:00Z')
  assert.deepEqual(rows('sessions.csv').map(s => s.when), ['pre', 'late'])
})

test('the log begins on the day of its first run, even when that day saved nothing', t => {
  const failed = harness(t), byHand = harness(t)
  failed.go('2026-12-15T14:27:00Z', { FAIL: 'NQH27.CME 1h' }, 1)
  failed.go('2026-12-15T22:37:00Z', { FAIL: 'NQH27.CME 1h' }, 1)
  byHand.go('2026-12-15T17:00:00Z')                            // started during the session, and the evening run comes after midnight
  for (const { go, rows } of [failed, byHand]) {
    go('2026-12-16T14:27:00Z')
    go('2026-12-16T22:37:00Z')
    assert.deepEqual(rows('sessions.csv').map(s => [s.date, s.when]), [['2026-12-15', 'late'], ['2026-12-16', 'pre']])
  }
})

test('orders with a data warning do not replace clean ones', t => {
  const { go, rows } = harness(t)
  go('2026-12-15T13:22:00Z')
  assert.match(go('2026-12-15T14:27:00Z', { NO_VXN: '2026-12-14' }), /the earlier orders stand, the new ones came with a warning/)
  assert.deepEqual(rows('plans.csv').map(p => p.warnings), [''])
})

test('a run whose bar requests fail is a failed run', t => {
  const { go } = harness(t)
  go('2026-12-15T14:27:00Z')
  const FAIL = 'NQH27.CME 1m,NQH27.CME 5m'
  assert.match(go('2026-12-15T22:37:00Z', { FAIL }, 1), /2026-12-15: not scored: 1-minute bars: query1.finance.yahoo.com answered HTTP 500/)
})

test('orders that only arrive after 09:30 are late, whenever the run began', t => {
  const { go, rows } = harness(t)
  assert.match(go('2026-12-15T14:29:20Z', { STEP: '40' }), /orders saved \(late\)/)
  const [plan] = rows('plans.csv')
  assert.equal(plan.when, 'late')
  assert.ok(plan.made_at > '2026-12-15T14:30:00')
})

test('orders with a data warning are scored and marked', t => {
  const { go, rows, path } = harness(t)
  assert.match(go('2026-12-15T14:27:00Z', { NO_VXN: '2026-12-14' }), /orders saved \(before the open, with a warning\)/)
  go('2026-12-15T22:37:00Z')
  assert.deepEqual(rows('sessions.csv').map(s => [s.when, s.warned, s.result]), [['pre', 'yes', 'traded']])
  assert.match(readFileSync(path('README.md'), 'utf8'), /data warning .*: 2026-12-15\./)
})

test('unusable 1-minute bars are waited for, then the day is scored on 5-minute bars', t => {
  const { go, rows } = harness(t)
  const HOLE = '2026-12-15'
  go('2026-12-15T14:27:00Z')
  assert.match(go('2026-12-15T22:37:00Z', { HOLE }), /2026-12-15: not scored: 1-minute bars: no bars from 12:00 to 12:30/)
  assert.equal(rows('sessions.csv').length, 0)
  go('2026-12-21T22:37:00Z', { HOLE })
  const bars = Object.fromEntries(rows('sessions.csv').map(s => [s.date, s.bars]))
  assert.deepEqual([bars['2026-12-15'], bars['2026-12-16'], bars['2026-12-21']], ['5m', '1m', '1m'])
})

test('a half day goes flat at 12:55', t => {
  const { go, rows } = harness(t)
  go('2026-12-24T14:27:00Z')
  go('2026-12-24T22:37:00Z', { RISE: '350' })                  // through the wall, short of the target
  const [trade] = rows('trades.csv'), [plan] = rows('plans.csv')
  assert.equal(plan.half_day, 'yes')
  assert.deepEqual([trade.exit_kind, trade.exit_et], ['flat', '12:55'])
})
