import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
const jiti = createJiti(import.meta.url)
const { parseCsv, csvLine, parseLedger, accountProgress, presets, accountFromPreset, unmatchedRows, sizingAccounts } = await jiti.import('./propAccounts.js')

const HEAD = 'date,firm,account,strategy,pnl_usd,note,logged_at'
const ledger = (rows) => [HEAD, ...rows.map(r => csvLine([r[0], r[1], r[2], 'iv_wall_break', r[3], r[4] || '', 'x']))].join('\n') + '\n'
const P = Object.fromEntries(presets().map(p => [p.id, p]))

test('CSV round-trips quotes, commas and newlines', () => {
  const vals = ['2026-12-04', 'a, b', 'say "hi"', 'two\nlines', '']
  assert.deepEqual(parseCsv(csvLine(vals) + '\n')[0], vals)
})

test('parseLedger numbers rows from 1 and parses PnL', () => {
  const rows = parseLedger(ledger([['2026-12-01', 'Lucid', 'Flex 50K', '100.50', 'note; with semicolon']]))
  assert.equal(rows[0].line, 1)
  assert.equal(rows[0].pnl, 100.5)
  assert.equal(rows[0].note, 'note; with semicolon')
})

test('presets carry firms.js and MFP rules', () => {
  const flex = P['lucid:flex:50k']
  assert.equal(flex.eval.profitTarget, 3000)
  assert.equal(flex.eval.maxLoss, 2000)
  assert.equal(flex.eval.drawdown, 'eod')
  const elite = P['mfp:elite:50k']
  assert.deepEqual([elite.eval.profitTarget, elite.eval.maxLoss, elite.eval.dailyLossLimit, elite.eval.drawdown], [5000, 2500, 1500, 'static'])
  assert.equal(P['mfp:select:10k'].funded.lockOnPayout, true)
  assert.equal(elite.market, 'NAS100')
})

test('EOD trailing floor follows the peak and stops at start + lockOffset', () => {
  const a = accountFromPreset(P['lucid:flex:50k'], 'eval', { label: 'Flex 50K' })
  const rows = parseLedger(ledger([['2026-12-01', 'Lucid', 'Flex 50K', '1500'], ['2026-12-02', 'Lucid', 'Flex 50K', '-500']]))
  const p = accountProgress(a, rows, '2026-12-02')
  assert.equal(p.balance, 51000)
  assert.equal(p.floor, 49500)          // peak 51,500 − 2,000
  assert.equal(p.room, 1500)
  assert.equal(p.toTarget, 2000)
  const big = parseLedger(ledger([['2026-12-01', 'Lucid', 'Flex 50K', '2500']]))
  assert.equal(accountProgress(a, big, '2026-12-01').floor, 50100)   // trail stops at 50,000 + 100
})

test('consistency flags a target reached on one big day', () => {
  const a = accountFromPreset(P['lucid:flex:50k'], 'eval', { label: 'Flex 50K' })
  const rows = parseLedger(ledger([['2026-12-01', 'Lucid', 'Flex 50K', '2000'], ['2026-12-02', 'Lucid', 'Flex 50K', '1000']]))
  const p = accountProgress(a, rows, '2026-12-02')
  assert.equal(p.consistency.ok, false)       // 2,000 > 50% of 3,000
  assert.equal(p.consistency.needProfit, 4000)
  assert.ok(p.flags.some(f => f.text.includes('need $4000')))
})

test('static floor, payout lock and funded payout readiness', () => {
  const a = accountFromPreset(P['mfp:select:10k'], 'funded', { label: 'Select 10K', payouts: [{ date: '2026-12-03', amount: 200 }] })
  const rows = parseLedger(ledger([['2026-12-01', 'MFP', 'Select 10K', '300'], ['2026-12-04', 'MFP', 'Select 10K', '50']]))
  const p = accountProgress(a, rows, '2026-12-04')
  assert.equal(p.balance, 10150)
  assert.equal(p.floor, 10000)                // locked at the start by the payout
  assert.equal(p.cycleProfit, 50)
  const evalA = accountFromPreset(P['mfp:elite:50k'], 'eval', { label: 'Elite 50K' })
  assert.equal(accountProgress(evalA, [], '2026-12-04').floor, 47500)
})

test('a daily loss at the limit is flagged, failing on MFP', () => {
  const a = accountFromPreset(P['mfp:select:10k'], 'eval', { label: 'Select 10K' })
  const rows = parseLedger(ledger([['2026-12-04', 'MFP', 'Select 10K', '-300']]))
  const f = accountProgress(a, rows, '2026-12-04').flags
  assert.ok(f.some(x => x.text.includes('breach fails')))
  assert.ok(f.some(x => x.text.includes('drawdown floor')))
})

test('rows matching no account or two accounts are unmatched; sizing skips inactive and riskless', () => {
  const rows = parseLedger(ledger([['2026-12-04', 'MFP', 'Elite 50K', '7.29'], ['2026-12-04', 'MFP', 'Select 10K', '43.86']]))
  const accts = [
    { firm: 'MFP', label: 'Select 10K', status: 'active', market: 'NAS100', risk: 75 },
    { firm: 'MFP', label: 'Elite 50K ($455)', status: 'blown', market: 'NAS100', risk: 455 },
    { firm: 'Lucid', label: 'Flex 50K', status: 'active', market: 'NQ', risk: 0 },
  ]
  assert.deepEqual(unmatchedRows(rows, accts).map(r => r.account), ['Elite 50K'])
  assert.deepEqual(sizingAccounts(accts), [{ name: 'MFP Select 10K', market: 'NAS100', risk: 75 }])
})
