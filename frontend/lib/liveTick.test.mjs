import test from 'node:test'
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)
const { barBucket, tickInBar, canPaintLiveTick, isCryptoSymbol, liveBarCount, sinceAnchorIndex, storedBars, CRYPTO_VOLUME_UNIT, cachedVolumeUsable } = await jiti.import('./liveTick.js')
const M = await jiti.import('./synthetic/market.js')

const at = (iso) => Date.parse(iso) / 1000

test('crypto symbols are the *-USD ones', () => {
  assert.equal(isCryptoSymbol('BTC-USD'), true)
  assert.equal(isCryptoSymbol('eth-usd'), true)
  for (const s of ['NQ=F', 'SPY', '^VIX', 'USD', '', null, undefined]) assert.equal(isCryptoSymbol(s), false)
})

test('intraday buckets are [start, start + interval) on the UTC grid', () => {
  const t = at('2026-12-14T06:52:00Z')
  assert.deepEqual(barBucket(String(t), '1m'), [t, t + 60])
  assert.deepEqual(barBucket(t, '1m'), [t, t + 60])
  assert.deepEqual(barBucket(String(at('2026-12-14T06:50:00Z')), '5m'), [at('2026-12-14T06:50:00Z'), at('2026-12-14T06:55:00Z')])
  assert.deepEqual(barBucket(String(at('2026-12-14T06:45:00Z')), '15m'), [at('2026-12-14T06:45:00Z'), at('2026-12-14T07:00:00Z')])
  assert.deepEqual(barBucket(String(at('2026-12-14T06:30:00Z')), '30m'), [at('2026-12-14T06:30:00Z'), at('2026-12-14T07:00:00Z')])
  assert.deepEqual(barBucket(String(at('2026-12-14T06:00:00Z')), '1h'), [at('2026-12-14T06:00:00Z'), at('2026-12-14T07:00:00Z')])
  assert.deepEqual(barBucket(String(at('2026-12-14T04:00:00Z')), '4h'), [at('2026-12-14T04:00:00Z'), at('2026-12-14T08:00:00Z')])
})

test('daily and weekly buckets are UTC days and Monday weeks', () => {
  assert.deepEqual(barBucket('2026-12-14', '1d'), [at('2026-12-14T00:00:00Z'), at('2026-12-15T00:00:00Z')])
  // 2026-12-14 is a Monday.
  assert.deepEqual(barBucket('2026-12-14', '1wk'), [at('2026-12-14T00:00:00Z'), at('2026-12-21T00:00:00Z')])
  assert.deepEqual(barBucket('2026-12-17', '1wk'), [at('2026-12-14T00:00:00Z'), at('2026-12-21T00:00:00Z')])
  assert.deepEqual(barBucket('2026-12-20', '1wk'), [at('2026-12-14T00:00:00Z'), at('2026-12-21T00:00:00Z')])
})

test('what cannot be placed has no bucket', () => {
  assert.equal(barBucket('2026-12-14', '1m'), null) // a daily stamp on an intraday chart
  assert.equal(barBucket('1797231120', '1d'), null) // and the other way round
  assert.equal(barBucket('1797231120', '2h'), null)
  assert.equal(barBucket('1797231120', null), null)
  assert.equal(barBucket(null, '1m'), null)
  assert.equal(barBucket('abc', '1m'), null)
  assert.equal(barBucket(NaN, '1m'), null)
})

test('a tick belongs to the bar only inside its bucket', () => {
  const start = at('2026-12-14T06:52:00Z')
  assert.equal(tickInBar(String(start), '1m', start), true)
  assert.equal(tickInBar(String(start), '1m', start + 59), true)
  assert.equal(tickInBar(String(start), '1m', start + 60), false) // the next minute's tick
  assert.equal(tickInBar(String(start), '1m', start - 1), false)
  assert.equal(tickInBar(String(start), '1m', null), false)
  assert.equal(tickInBar(String(start), '1m', undefined), false)
  assert.equal(tickInBar(String(start), '1m', NaN), false)
  assert.equal(tickInBar(String(start), '1m', String(start)), false) // asOf must be a number
})

test('crypto: a current tick is never painted onto a candle that is hours old', () => {
  // The export ends with yesterday's last minute; the stream's tick is from now.
  const stale = String(at('2026-12-13T23:59:00Z'))
  const now = at('2026-12-14T06:52:43Z')
  const base = { symbol: 'BTC-USD', tickBars: null, asOf: now }
  assert.equal(canPaintLiveTick({ ...base, interval: '1m', lastBarTime: stale }), false)
  assert.equal(canPaintLiveTick({ ...base, interval: '1h', lastBarTime: String(at('2026-12-13T23:00:00Z')) }), false)
  assert.equal(canPaintLiveTick({ ...base, interval: '1d', lastBarTime: '2026-12-13' }), false)
  // Once the last bar is the current one, it is.
  assert.equal(canPaintLiveTick({ ...base, interval: '1m', lastBarTime: String(at('2026-12-14T06:52:00Z')) }), true)
  assert.equal(canPaintLiveTick({ ...base, interval: '1h', lastBarTime: String(at('2026-12-14T06:00:00Z')) }), true)
  assert.equal(canPaintLiveTick({ ...base, interval: '1d', lastBarTime: '2026-12-14' }), true)
  assert.equal(canPaintLiveTick({ ...base, interval: '1wk', lastBarTime: '2026-12-14' }), true)
  assert.equal(canPaintLiveTick({ ...base, interval: '1wk', lastBarTime: '2026-12-07' }), false)
})

test('crypto: no tick time, no bars, bars still loading or tick-bar mode paint nothing', () => {
  const t = at('2026-12-14T06:52:00Z')
  const ok = { symbol: 'BTC-USD', interval: '1m', tickBars: null, lastBarTime: String(t), asOf: t + 5 }
  assert.equal(canPaintLiveTick(ok), true)
  assert.equal(canPaintLiveTick({ ...ok, asOf: null }), false)
  assert.equal(canPaintLiveTick({ ...ok, asOf: undefined }), false)
  assert.equal(canPaintLiveTick({ ...ok, lastBarTime: null }), false)
  assert.equal(canPaintLiveTick({ ...ok, interval: null }), false)
  assert.equal(canPaintLiveTick({ ...ok, tickBars: 5 }), false)
})

test('every other symbol is painted as before, with or without a tick time', () => {
  const stale = String(at('2026-12-11T20:59:00Z'))
  for (const symbol of ['NQ=F', 'ES=F', 'SPY', 'QQQ', '^VIX']) {
    assert.equal(canPaintLiveTick({ symbol, interval: '1m', tickBars: null, lastBarTime: stale, asOf: undefined }), true)
    assert.equal(canPaintLiveTick({ symbol, interval: '1d', tickBars: 5, lastBarTime: null, asOf: null }), true)
    assert.equal(canPaintLiveTick({ symbol, interval: null, tickBars: null, lastBarTime: stale, asOf: 1 }), true)
  }
})

test('synthetic build: the crypto quote time lies in the last bar of every interval', () => {
  for (const now of [at('2026-12-14T06:52:43Z'), at('2026-12-13T00:00:05Z'), at('2026-12-14T23:59:59Z'), at('2026-07-12T03:10:00Z')]) {
    for (const [interval, period] of [['1m', '1d'], ['5m', '5d'], ['15m', '5d'], ['30m', '5d'], ['1h', '5d'], ['4h', '1mo'], ['1d', '1mo'], ['1wk', '6mo']]) {
      const rows = M.historicalRows('BTC-USD', period, interval, now)
      const asOf = Math.floor(now)
      assert.equal(canPaintLiveTick({ symbol: 'BTC-USD', interval, tickBars: null, lastBarTime: rows.at(-1).time, asOf }), true,
        `${interval} at ${new Date(now * 1000).toISOString()}: last bar ${rows.at(-1).time}`)
    }
  }
})

test('synthetic routes: crypto quotes carry asOf and the bars they belong to; other quotes are unchanged', async () => {
  const live = await jiti.import('../app/api/market/live/route.js')
  const market = await jiti.import('../app/api/market/route.js')
  const historical = await jiti.import('../app/api/historical/route.js')
  const get = async (route, path) => (await route.GET(new Request('http://test/api/' + path))).json()

  const before = Math.floor(Date.now() / 1000)
  const btc = (await get(live, 'market/live?symbol=BTC-USD')).tickers[0]
  assert.equal(typeof btc.price, 'number')
  assert.ok(Number.isInteger(btc.asOf) && btc.asOf >= before && btc.asOf <= before + 5)
  const bars = (await get(historical, 'historical?symbol=BTC-USD&period=1d&interval=1m')).data
  assert.equal(canPaintLiveTick({ symbol: 'BTC-USD', interval: '1m', tickBars: null, lastBarTime: bars.at(-1).time, asOf: btc.asOf }), true)

  const nq = (await get(live, 'market/live?symbol=NQ=F')).tickers[0]
  assert.deepEqual(Object.keys(nq).sort(), ['previousClose', 'price', 'symbol', 'volume'])
  const cards = (await get(market, 'market?tickers=SPY,ETH-USD')).tickers
  assert.deepEqual(Object.keys(cards[0]).sort(), ['previousClose', 'price', 'symbol', 'volume'])
  assert.ok(Number.isInteger(cards[1].asOf))
})

test('liveBars counts the live tail of a response, 0 when absent or malformed', () => {
  const data = [{ time: '1' }, { time: '2' }, { time: '3' }]
  assert.equal(liveBarCount({ data, liveBars: 2 }), 2)
  assert.equal(liveBarCount({ data, liveBars: 9 }), 3)
  for (const liveBars of [undefined, null, 0, -1, 1.5, '2']) assert.equal(liveBarCount({ data, liveBars }), 0)
  assert.equal(liveBarCount({ liveBars: 2 }), 0)
  assert.equal(liveBarCount(null), 0)
})

test('an incremental poll asks from the last bar, or from the last stored bar when live bars are held', () => {
  assert.equal(sinceAnchorIndex(5, 0), 4) // every non-crypto symbol: as before
  assert.equal(sinceAnchorIndex(5, undefined), 4)
  assert.equal(sinceAnchorIndex(5, 2), 2)
  assert.equal(sinceAnchorIndex(2, 2), -1) // nothing stored to splice onto: full fetch
  assert.equal(sinceAnchorIndex(0, 0), -1)
})

test('live bars are left out of what is cached', () => {
  const bars = [{ time: '1' }, { time: '2' }, { time: '3' }]
  assert.equal(storedBars(bars, 0), bars)
  assert.deepEqual(storedBars(bars, 2), [{ time: '1' }])
  assert.deepEqual(storedBars(bars, 5), [])
})

test('when the stored candles catch up, the hole is filled and the live-built bars are replaced', () => {
  // The page's merge: keep held bars before the first returned one, append the answer.
  const poll = (held, liveCount, serve) => {
    const anchor = sinceAnchorIndex(held.length, liveCount)
    const result = serve(Number(held[anchor].time))
    const first = Number(result.data[0].time)
    return { bars: held.filter(b => Number(b.time) < first).concat(result.data), liveCount: liveBarCount(result) }
  }
  const rest = (t) => ({ time: String(t), close: 1, volume: 7 })
  const live = (t) => ({ time: String(t), close: 2, volume: 0 })
  // Stored candles end at 120; the stream began later, so 180 and 240 are a hole.
  let state = { bars: [rest(60), rest(120), live(300), live(360)], liveCount: 2 }

  // Still behind: the answer starts at the last stored bar and carries the live tail again,
  // without the 360 bar, which the server dropped (cut by a disconnect) once 420 existed.
  state = poll(state.bars, state.liveCount, (since) => {
    assert.equal(since, 120)
    return { data: [rest(120), live(300), live(420)], liveBars: 2 }
  })
  assert.deepEqual(state.bars.map(b => b.time), ['60', '120', '300', '420'])
  assert.equal(state.liveCount, 2)

  // Caught up to 360: the hole and the live bars up to there are stored candles now.
  state = poll(state.bars, state.liveCount, (since) => {
    assert.equal(since, 120)
    return { data: [rest(120), rest(180), rest(240), rest(300), rest(360), live(420)], liveBars: 1 }
  })
  assert.deepEqual(state.bars.map(b => b.time), ['60', '120', '180', '240', '300', '360', '420'])
  assert.deepEqual(state.bars.map(b => b.volume), [7, 7, 7, 7, 7, 7, 0])
  assert.deepEqual(storedBars(state.bars, state.liveCount).map(b => b.time), ['60', '120', '180', '240', '300', '360'])

  // A restarted server has no live bars: the tail goes, nothing stale is kept.
  state = poll(state.bars, state.liveCount, (since) => {
    assert.equal(since, 360)
    return { data: [rest(360)] }
  })
  assert.deepEqual(state.bars.map(b => b.time), ['60', '120', '180', '240', '300', '360'])
  assert.equal(state.liveCount, 0)
})

test('crypto bars cached before volume was in coins are not reused', () => {
  // Written before the change: no unit mark, volume in 1e-8 coins.
  const old = { data: [{ time: '60', volume: 456606000 }], savedAt: 1 }
  assert.equal(cachedVolumeUsable('BTC-USD', old), false)
  assert.equal(cachedVolumeUsable('eth-usd', old), false)
  assert.equal(cachedVolumeUsable('BTC-USD', { ...old, volumeUnit: 'satoshi' }), false)
  assert.equal(cachedVolumeUsable('BTC-USD', null), false)
  assert.equal(cachedVolumeUsable('BTC-USD', { data: [{ time: '60', volume: 4.56606 }], volumeUnit: CRYPTO_VOLUME_UNIT }), true)
  // Every other symbol's entries are used as before, mark or no mark.
  assert.equal(cachedVolumeUsable('NQ=F', old), true)
  assert.equal(cachedVolumeUsable('QQQ', { data: [], volumeUnit: 'anything' }), true)
})
