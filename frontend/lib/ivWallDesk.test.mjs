import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { targetSession, snap, nqOrders, shiftOrders, measureGap, sizeFor, deskPlan, planText } = await jiti.import('./ivWallDesk.js')
const { wallsFor } = await jiti.import('./ivWalls.js')

// December 2026 is EST: ET = UTC − 5h.
const et = (day, hh, mm, month = 12) => Date.UTC(2026, month - 1, day, hh + 5, mm) / 1000
const key = (day, month = 12) => `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`

function history() {
  const days = []
  for (let d = 1; d <= 30; d++) {
    const dow = new Date(Date.UTC(2026, 10, d)).getUTCDay()
    if (dow !== 0 && dow !== 6 && d !== 26) days.push(d)
  }
  for (let d = 1; d <= 11; d++) {
    const dow = new Date(Date.UTC(2026, 11, d)).getUTCDay()
    if (dow !== 0 && dow !== 6) days.push(100 + d)
  }
  let c = 25000
  return days.map((d, i) => { if (i) c *= i % 2 ? 1.01 : 1 / 1.01; return { d: d > 100 ? key(d - 100) : key(d, 11), c } })
}
const vols = [{ d: key(10), c: 22 }, { d: key(11), c: 22 }]

test('targetSession rolls past the close, weekends and listed holidays', () => {
  assert.equal(targetSession(et(14, 8, 0)), '2026-12-14')     // Monday morning
  assert.equal(targetSession(et(14, 15, 59)), '2026-12-14')
  assert.equal(targetSession(et(14, 16, 0)), '2026-12-15')    // after the close: next day
  assert.equal(targetSession(et(13, 12, 0)), '2026-12-14')    // Sunday
  assert.equal(targetSession(et(24, 17, 0)), '2026-12-28')    // Dec 25 holiday, then the weekend
})

test('snap puts prices on the 0.25 grid in the given direction', () => {
  assert.equal(snap(25001.1, true), 25001.25)
  assert.equal(snap(25001.1, false), 25001)
  assert.equal(snap(25001.25, true), 25001.25)
  assert.equal(snap(25001.25, false), 25001.25)
})

test('nqOrders rounds entries away from the band, stops toward it, targets outward', () => {
  const w = wallsFor('2026-12-14', history(), vols)
  const o = nqOrders(w)
  assert.ok(o.long.entry >= w.upper && o.long.entry - w.upper < 0.25)
  assert.ok(o.short.entry <= w.lower && w.lower - o.short.entry < 0.25)
  assert.ok(o.long.stop < o.long.entry && o.long.target > o.long.entry)
  assert.ok(o.short.stop > o.short.entry && o.short.target < o.short.entry)
  for (const x of [o.long.entry, o.long.stop, o.long.target, o.short.entry, o.short.stop, o.short.target]) {
    assert.equal(x % 0.25, 0)
  }
})

test('shiftOrders moves every level by the gap and keeps the distances', () => {
  const o = { long: { entry: 26000, stop: 25900, target: 26200 }, short: { entry: 25500, stop: 25600, target: 25300 } }
  const s = shiftOrders(o, 280.5)
  assert.deepEqual(s.long, { entry: 25719.5, stop: 25619.5, target: 25919.5 })
  assert.deepEqual(s.short, { entry: 25219.5, stop: 25319.5, target: 25019.5 })
})

const bar = (t, c, h = c + 1, l = c - 1) => ({ time: t, high: h, low: l, close: c })

test('measureGap uses the 09:29 bar on the session, else the latest shared minute', () => {
  const nq = [], nas = []
  for (let m = 0; m < 60; m++) {
    const t = et(14, 9, 0) + m * 60
    nq.push(bar(t, 26000 + m))
    nas.push(bar(t, 25700 + m + (m === 29 ? 5 : 0)))   // the 09:29 gap is 295, every other minute 300
  }
  const g = measureGap(nq, nas, '2026-12-14')
  assert.equal(g.time, et(14, 9, 29))
  assert.equal(g.final, true)
  assert.equal(g.gap, 295)
  // Before the open only bars up to 09:10 exist: the latest one counts, not final.
  const early = measureGap(nq.slice(0, 11), nas.slice(0, 11), '2026-12-14')
  assert.equal(early.time, et(14, 9, 10))
  assert.equal(early.final, false)
  assert.equal(early.gap, 300)
  assert.equal(measureGap(nq, [], '2026-12-14'), null)
})

test('measureGap flags NQ pinned at one price (limit lock)', () => {
  const nq = [], nas = []
  for (let m = 0; m < 20; m++) {
    const t = et(14, 9, 10) + m * 60
    nq.push(bar(t, 26878.5, 26878.5, 26878.5))
    nas.push(bar(t, 26500 + m))
  }
  assert.equal(measureGap(nq, nas, '2026-12-14').locked, true)
})

test('sizeFor floors whole MNQ (with 10% slack for one more) and NAS100 units to 0.01', () => {
  assert.deepEqual(sizeFor({ market: 'NQ', risk: 455 }, 150), { qty: 1, riskUsd: 300 })
  assert.deepEqual(sizeFor({ market: 'NQ', risk: 455 }, 236.75), { qty: 1, riskUsd: 473.5, over: 18.5 })   // 2026-12-17
  assert.deepEqual(sizeFor({ market: 'NQ', risk: 455 }, 250.25), { qty: 1, riskUsd: 500.5, over: 45.5 })   // exactly +10%
  assert.deepEqual(sizeFor({ market: 'NQ', risk: 455 }, 250.5), { qty: 0, riskUsd: 0 })
  assert.deepEqual(sizeFor({ market: 'NQ', risk: 1000 }, 230), { qty: 2, riskUsd: 920 })                    // 3 = $1,380: no
  assert.deepEqual(sizeFor({ market: 'NQ', risk: 1000 }, 180), { qty: 3, riskUsd: 1080, over: 80 })
  assert.deepEqual(sizeFor({ market: 'NAS100', risk: 750 }, 150), { qty: 5, riskUsd: 750 })
  assert.deepEqual(sizeFor({ market: 'NAS100', risk: 455 }, 150), { qty: 3.03, riskUsd: 454.5 })
})

test('deskPlan builds both markets, sizes and the email text with point distances', () => {
  const nq = [bar(et(14, 9, 0), 26000)], nas = [bar(et(14, 9, 0), 25720)]
  const gap = measureGap(nq, nas, '2026-12-14')
  const accounts = [{ name: 'A', market: 'NQ', risk: 455 }, { name: 'B', market: 'NAS100', risk: 455 }]
  const p = deskPlan({ key: '2026-12-14', closes: history(), vols, accounts, gap })
  assert.equal(p.skip, undefined)
  assert.equal(p.nas.long.entry, Math.round((p.nq.long.entry - 280) * 100) / 100)
  assert.equal(p.sizes.length, 2)
  assert.deepEqual(p.warnings, [])
  const text = planText(p)
  assert.match(text, /BUY STOP\s+\d+\.\d\d\s+SL \d+\.\d\d \(−\d+\.\d\d pts\)\s+TP \d+\.\d\d \(\+\d+\.\d\d pts\)/)
  assert.match(text, /NAS100 \(MFP\), NQ − NAS100 gap 280\.00 pts/)
})

test('deskPlan warns on a stale VXN close and passes skips through', () => {
  const p = deskPlan({ key: '2026-12-14', closes: history(), vols: [{ d: key(10), c: 22 }], accounts: [], gap: null })
  assert.ok(p.warnings.some(x => x.includes('VXN close is from 2026-12-10')))
  const roll = deskPlan({ key: '2026-12-21', closes: [...history(), { d: key(18), c: 25000 }], vols, accounts: [] })
  assert.equal(roll.skip, 'contract roll')
  assert.match(planText(roll), /NO TRADE: contract roll/)
})
