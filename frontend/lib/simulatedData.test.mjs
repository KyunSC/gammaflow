import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)
const { isSimulated, sameSource, SIMULATED_LABEL } = await jiti.import('./simulatedData.js')
const { loadLiveDataset } = await jiti.import('./backtest/datasets.js')

test('only an explicit flag marks a response as simulated', () => {
  assert.equal(isSimulated({ simulated: true, data: [] }), true)
  assert.equal(isSimulated({ simulated: false }), false)
  assert.equal(isSimulated({ data: [] }), false) // every non-crypto response: the field is absent
  assert.equal(isSimulated({ simulated: 'true' }), false)
  assert.equal(isSimulated(null), false)
  assert.equal(isSimulated(undefined), false)
  assert.match(SIMULATED_LABEL, /simulated/i)
})

test('real and simulated values are never merged', () => {
  assert.equal(sameSource(true, true), true)
  assert.equal(sameSource(false, false), true)
  assert.equal(sameSource(undefined, false), true) // absent flag = real
  assert.equal(sameSource(true, false), false) // simulated tick, real bars
  assert.equal(sameSource(undefined, true), false) // real tick, simulated bars
})

test('the backtester carries the flag into the live dataset', async () => {
  const t0 = Math.floor(Date.now() / 1000 / 300) * 300 - 3000
  const data = Array.from({ length: 5 }, (_, i) => ({
    time: String(t0 + i * 300), open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1.5,
  }))
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ symbol: 'BTC-USD', simulated: true, data }) })
    const simulated = await loadLiveDataset({ symbol: 'BTC-USD', period: '5d', interval: '5m' })
    assert.equal(simulated.simulated, true)
    assert.equal(simulated.n, 5)
    assert.match(simulated.note, /simulated/i)

    globalThis.fetch = async () => ({ ok: true, json: async () => ({ symbol: 'NQ=F', data }) })
    const real = await loadLiveDataset({ symbol: 'NQ=F', period: '5d', interval: '5m' })
    assert.equal(real.simulated, false)
    assert.doesNotMatch(real.note, /simulated/i)
  } finally {
    globalThis.fetch = realFetch
  }
})
