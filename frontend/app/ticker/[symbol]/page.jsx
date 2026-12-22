'use client'

import { useState, useEffect, use } from 'react'
import { useRouter } from 'next/navigation'
import CandlestickChart from '../../../components/CandlestickChart'
import TimeframeSelector from '../../../components/TimeframeSelector'
import SettingsPopup from '../../../components/SettingsPopup'
import IndicatorSelector from '../../../components/IndicatorSelector'
import DrawingSelector from '../../../components/DrawingSelector'
import ChartTypeSelector from '../../../components/ChartTypeSelector'
import TrendLogicTable from '../../../components/TrendLogicTable'
import IvWallsPanel from '../../../components/IvWallsPanel'
import { IV_WALL_VOL_INDEX } from '../../../lib/ivWalls'
import DrawingsInspector from '../../../components/DrawingsInspector'
import { DEFAULT_CHART_COLORS, CHART_COLORS_STORAGE_KEY, DEFAULT_TIMEZONE, TIMEZONE_STORAGE_KEY } from '../../../components/chartDefaults'
import { INDICATORS_STORAGE_KEY, INDICATOR_OVERRIDES_STORAGE_KEY } from '../../../components/indicators'
import { SIMULATED_LABEL, SIMULATED_HINT, isSimulated, sameSource } from '../../../lib/simulatedData'
import { CRYPTO_VOLUME_UNIT, cachedVolumeUsable, canPaintLiveTick, isCryptoSymbol, liveBarCount, sinceAnchorIndex, storedBars } from '../../../lib/liveTick'
import { DATA_SOURCE } from '../../../lib/dataSource.mjs'
import { sweepLegacyCaches } from '../../../lib/legacyCacheSweep.mjs'

// Keyed by data source: incremental polls append to the cached bars, so a
// synthetic build must never pick up bars cached by a real-data build.
const HISTORICAL_CACHE_PREFIX = `historicalDataCache:${DATA_SOURCE}:`
// Older than this and we treat the cache as too stale to seed — saves a flash
// of week-old bars if someone returns after a long gap.
const HISTORICAL_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

const readHistoricalCache = (key) => {
  try {
    const raw = localStorage.getItem(HISTORICAL_CACHE_PREFIX + key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) return null
    if (Date.now() - (parsed.savedAt || 0) > HISTORICAL_CACHE_MAX_AGE_MS) return null
    // Keys start with the symbol. Crypto bars cached in the old volume unit are not used.
    if (!cachedVolumeUsable(key.split('|')[0], parsed)) return null
    return parsed
  } catch { return null }
}

const writeHistoricalCache = (key, data, lastFetched, simulated = false) => {
  sweepLegacyCaches()
  try {
    localStorage.setItem(HISTORICAL_CACHE_PREFIX + key, JSON.stringify({
      data,
      lastFetched: lastFetched ?? null,
      simulated: simulated === true,
      ...(isCryptoSymbol(key.split('|')[0]) ? { volumeUnit: CRYPTO_VOLUME_UNIT } : {}),
      savedAt: Date.now(),
    }))
  } catch { /* quota exceeded — ignore */ }
}

export default function TickerDetail({ params }) {
  const { symbol: rawSymbol } = use(params)
  const symbol = decodeURIComponent(rawSymbol)
  const router = useRouter()

  const DISPLAY_NAMES = {
    'ES=F': '/ES',
    'NQ=F': '/NQ',
    '^VIX': 'VIX',
  }
  const displayName = DISPLAY_NAMES[symbol] || symbol
  const [ohlcData, setOhlcData] = useState([])
  const [period, setPeriod] = useState('5d')
  const [interval, setInterval] = useState('5m')
  const [tickBars, setTickBars] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [activeIndicators, setActiveIndicators] = useState([])
  const [indicatorOverrides, setIndicatorOverrides] = useState({})
  const [upColor, setUpColor] = useState(DEFAULT_CHART_COLORS.upColor)
  const [downColor, setDownColor] = useState(DEFAULT_CHART_COLORS.downColor)
  const [bgColor, setBgColor] = useState(DEFAULT_CHART_COLORS.bgColor)
  const [borderUpColor, setBorderUpColor] = useState(DEFAULT_CHART_COLORS.borderUpColor)
  const [borderDownColor, setBorderDownColor] = useState(DEFAULT_CHART_COLORS.borderDownColor)
  const [gexLevels, setGexLevels] = useState(null)
  const [chartType, setChartType] = useState('candlestick')
  const [drawingTool, setDrawingTool] = useState(null)
  const [drawings, setDrawings] = useState([])
  const [timezone, setTimezone] = useState(DEFAULT_TIMEZONE)
  const [livePrice, setLivePrice] = useState(null)
  // The tick's own time (UTC epoch seconds), sent for crypto only. A crypto tick is
  // painted onto the last bar only when it falls inside that bar (lib/liveTick.js).
  const [liveAsOf, setLiveAsOf] = useState(null)
  // Interval of the bars in ohlcData; null while another interval's bars are still on screen.
  const [barsInterval, setBarsInterval] = useState(null)
  // Simulated (demo) data: the backend flags the bars and the live tick. The
  // tick is merged into the bars only when both come from the same source.
  const [simulated, setSimulated] = useState(false)
  const [liveSimulated, setLiveSimulated] = useState(false)
  const [warmingUp, setWarmingUp] = useState(false)
  const [ivWallInputs, setIvWallInputs] = useState(null)
  const [ivWalls, setIvWalls] = useState(null)

  // Hydrate from localStorage after mount to avoid SSR/client mismatch
  useEffect(() => {
    try {
      const savedIndicators = JSON.parse(localStorage.getItem(INDICATORS_STORAGE_KEY))
      if (savedIndicators) setActiveIndicators(savedIndicators)
    } catch { /* ignore */ }
    try {
      const savedOverrides = JSON.parse(localStorage.getItem(INDICATOR_OVERRIDES_STORAGE_KEY))
      if (savedOverrides && typeof savedOverrides === 'object') setIndicatorOverrides(savedOverrides)
    } catch { /* ignore */ }
    try {
      const savedTz = localStorage.getItem(TIMEZONE_STORAGE_KEY)
      if (savedTz) setTimezone(savedTz)
    } catch { /* ignore */ }
    try {
      const savedColors = JSON.parse(localStorage.getItem(CHART_COLORS_STORAGE_KEY))
      if (savedColors?.upColor) setUpColor(savedColors.upColor)
      if (savedColors?.downColor) setDownColor(savedColors.downColor)
      if (savedColors?.bgColor) setBgColor(savedColors.bgColor)
      if (savedColors?.borderUpColor !== undefined) setBorderUpColor(savedColors.borderUpColor)
      if (savedColors?.borderDownColor !== undefined) setBorderDownColor(savedColors.borderDownColor)
    } catch { /* ignore */ }
  }, [])

  // Futures charts render GEX at futures-converted strikes; ETF charts render
  // at the ETF strike directly.
  const GEX_SOURCES = {
    'NQ=F': { gexSymbol: 'QQQ', useEtfStrike: false },
    'ES=F': { gexSymbol: 'SPY', useEtfStrike: false },
    'QQQ':  { gexSymbol: 'QQQ', useEtfStrike: true },
    'SPY':  { gexSymbol: 'SPY', useEtfStrike: true },
  }
  const gexSource = GEX_SOURCES[symbol]
  useEffect(() => {
    if (!gexSource) {
      setGexLevels(null)
      return
    }

    const fetchGex = async ({ skipIfHidden = true } = {}) => {
      if (skipIfHidden && document.hidden) return
      try {
        const res = await fetch(`/api/gamma?symbol=${gexSource.gexSymbol}`)
        if (res.ok) {
          const data = await res.json()
          console.log('GEX Levels:', data)
          setGexLevels(data)
        }
      } catch (err) {
        console.error('GEX fetch error:', err)
      }
    }

    fetchGex({ skipIfHidden: false })
    const gexInterval = window.setInterval(fetchGex, 5 * 60 * 1000)
    return () => window.clearInterval(gexInterval)
  }, [symbol])

  // IV walls (NQ/ES): the desk's inputs from /api/desk?part=chart (lib/deskData.js chartInputs, Yahoo read
  // directly): the 16:00 closes of the contract the desk trades, the continuous symbol's closes for sessions of
  // earlier contracts, and daily VXN/VIX. Local only: a synthetic build answers 404 and the indicator stays empty.
  // The walls only change once a day.
  const ivVolSymbol = IV_WALL_VOL_INDEX[symbol]
  const ivActive = activeIndicators.includes('iv-walls') && !!ivVolSymbol
  useEffect(() => {
    if (!ivActive) {
      setIvWallInputs(null)
      setIvWalls(null)
      return
    }
    // Another symbol's closes must not be drawn while this one's load.
    setIvWallInputs(null)
    let cancelled = false
    const load = async () => {
      try {
        const res = await fetch(`/api/desk?part=chart&symbol=${encodeURIComponent(symbol)}`)
        if (!res.ok) return
        const j = await res.json()
        if (cancelled) return
        setIvWallInputs({
          closes: j.continuousCloses, vols: j.vols, volSymbol: j.volSymbol, root: j.root, liveSymbol: j.liveSymbol,
          micro: j.micro, since: j.since, contractCloses: j.contractCloses, errors: j.errors,
        })
      } catch (err) {
        console.error('IV walls fetch error:', err)
      }
    }
    load()
    const timer = window.setInterval(load, 15 * 60 * 1000)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [symbol, ivActive, ivVolSymbol])

  // Aggregate N consecutive bars into one tick bar
  function aggregateToTickBars(data, n) {
    const result = []
    for (let i = 0; i < data.length; i += n) {
      const group = data.slice(i, i + n)
      if (!group.length) continue
      result.push({
        time: group[0].time,
        open: group[0].open,
        high: group.reduce((m, d) => Math.max(m, Number(d.high)), -Infinity),
        low: group.reduce((m, d) => Math.min(m, Number(d.low)), Infinity),
        close: group[group.length - 1].close,
        volume: group.reduce((s, d) => s + Number(d.volume), 0),
      })
    }
    return result
  }

  // When tick bars mode is toggled on, switch to 1m interval
  const handleTickBarsChange = (n) => {
    setTickBars(n)
    if (n !== null) {
      setInterval('1m')
      if (!['1d', '5d'].includes(period)) setPeriod('5d')
    }
  }

  // Live tick poller. Hits /api/market/live, which calls yfinance via the
  // Azure Function and never reads Supabase. Cached ~3s on the backend so
  // many viewers share a single upstream call per TTL. The returned price
  // is merged into the developing bar inside CandlestickChart via
  // mainSeries.update() — no setData, no indicator recompute.
  // Crypto (*-USD) is different: its tick comes from London Strategic Edge's
  // own stream (never Yahoo) with the tick's time in `asOf`, and may be absent
  // (price null) when the stream has nothing; it is painted only onto the bar
  // that time belongs to (canPaintLiveTick).
  useEffect(() => {
    setLivePrice(null)
    setLiveAsOf(null)
    let cancelled = false

    const fetchLive = async () => {
      if (document.hidden) return
      try {
        const res = await fetch(`/api/market/live?symbol=${encodeURIComponent(symbol)}`)
        if (!res.ok) return
        const body = await res.json()
        const price = body?.tickers?.[0]?.price
        if (!cancelled && typeof price === 'number' && Number.isFinite(price)) {
          const asOf = body.tickers[0].asOf
          setLiveSimulated(isSimulated(body.tickers[0]))
          setLiveAsOf(typeof asOf === 'number' && Number.isFinite(asOf) ? asOf : null)
          setLivePrice(price)
        }
      } catch { /* network hiccup — next tick will retry */ }
    }

    fetchLive()
    const timer = window.setInterval(fetchLive, 3000)
    const onVisible = () => { if (!document.hidden) fetchLive() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [symbol])

  const RETRY_DELAYS = [5000, 10000, 20000]

  useEffect(() => {
    let isInitial = true
    let cancelled = false
    let lastBars = []
    // Echoed back to the server on each /since poll so it can short-circuit
    // when ingestion hasn't written anything new — that turns a fast poll
    // loop into a sequence of empty cache-hit responses with zero Supabase
    // egress, while still showing fresh data the moment ingestion runs.
    let lastFetched = null
    let lastSimulated = false
    // Crypto only: how many bars at the end of lastBars were built from the live
    // tick stream (see lib/liveTick.js). They are re-read on every poll and never
    // cached, so stored candles replace them (and fill the hole before them) as
    // soon as the server has them. Always 0 for every other symbol.
    let liveCount = 0
    const saveCache = () => {
      const settled = storedBars(lastBars, liveCount)
      // With a live tail left out, the version no longer describes what is saved.
      if (settled.length) writeHistoricalCache(cacheKey, settled, liveCount ? null : lastFetched, lastSimulated)
    }

    // Intraday bars use epoch-seconds strings; daily/weekly use YYYY-MM-DD.
    // Incremental polling is only worthwhile for intraday — daily series are
    // tiny and the backend's long cache already absorbs repeated full fetches.
    const INCREMENTAL_INTERVALS = new Set(['1m', '5m', '15m', '30m', '1h', '4h'])
    const fetchInterval = tickBars ? '1m' : interval
    const canIncremental = INCREMENTAL_INTERVALS.has(fetchInterval)
    // tickBars is a client-side aggregation of the raw fetchInterval bars, so
    // it doesn't need its own cache key.
    const cacheKey = `${symbol}|${period}|${fetchInterval}`

    // Seed from localStorage so the chart renders instantly on a fresh visit
    // while the background fetch refreshes it. On a cold backend (Render free
    // tier ~30-60s) this is the difference between "blank skeleton for a
    // minute" and "see your last view immediately."
    const cached = readHistoricalCache(cacheKey)
    if (cached) {
      lastBars = cached.data
      lastFetched = cached.lastFetched ?? null
      lastSimulated = cached.simulated === true
      setOhlcData(cached.data)
      setLoading(false)
      setError(null)
      isInitial = false
    }
    setSimulated(lastSimulated)
    setBarsInterval(cached ? fetchInterval : null)

    const parseError = async (response) => {
      const suffix = response.status >= 500 ? ' (API)' : ''
      let errorMessage = `HTTP ${response.status}${suffix}`
      try {
        const errorData = await response.json()
        errorMessage = errorData.error || errorMessage
      } catch { /* not JSON */ }
      return errorMessage
    }

    const fetchFull = async (isInitialLoad = false) => {
      const doFetch = () => fetch(
        `/api/historical?symbol=${encodeURIComponent(symbol)}&period=${period}&interval=${fetchInterval}`
      )

      let response
      let lastErr

      if (isInitialLoad) {
        for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
          try {
            response = await doFetch()
            if (response.ok || response.status < 500) break
          } catch (e) {
            lastErr = e
            response = undefined
          }
          if (attempt < RETRY_DELAYS.length && !cancelled) {
            setWarmingUp(true)
            await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt]))
          }
        }
        if (!response) throw lastErr || new Error('Network error')
      } else {
        response = await doFetch()
      }

      if (!response.ok) throw new Error(await parseError(response))
      const result = await response.json()
      lastBars = result.data
      lastFetched = result.lastFetched ?? lastFetched
      lastSimulated = isSimulated(result)
      setSimulated(lastSimulated)
      setOhlcData(result.data)
      setBarsInterval(fetchInterval)
      liveCount = liveBarCount(result)
      saveCache()
      if (isInitialLoad) setWarmingUp(false)
    }

    const fetchIncremental = async () => {
      if (!lastBars.length) return fetchFull()
      // Ask from the last stored bar: with live-built bars held, that makes the
      // answer cover (and so replace) all of them.
      const anchor = sinceAnchorIndex(lastBars.length, liveCount)
      if (anchor < 0) return fetchFull()
      const lastTime = Number(lastBars[anchor].time)
      if (!Number.isFinite(lastTime)) return fetchFull()

      const url = new URL('/api/historical/since', window.location.origin)
      url.searchParams.set('symbol', symbol)
      url.searchParams.set('interval', fetchInterval)
      url.searchParams.set('since', String(lastTime))
      if (lastFetched != null) url.searchParams.set('lastFetched', String(lastFetched))

      const response = await fetch(url.toString())
      if (!response.ok) throw new Error(await parseError(response))
      const result = await response.json()
      // The source changed under the bars we hold (real <-> simulated, e.g. a
      // cached series from another backend mode): never splice the two, reload.
      if (!sameSource(isSimulated(result), lastSimulated)) return fetchFull()
      // Track the server's view of the latest ingestion timestamp regardless
      // of whether new bars came back — empty responses still advance it as
      // ingestion's MAX(fetched_at) cache refreshes.
      if (result.lastFetched != null) lastFetched = result.lastFetched
      const newBars = result.data || []
      if (!newBars.length) return

      // Replace any existing bars at-or-after the first returned bar (the
      // last known bucket may still be developing), then append the rest.
      const firstNew = Number(newBars[0].time)
      const merged = lastBars.filter(b => Number(b.time) < firstNew).concat(newBars)
      lastBars = merged
      liveCount = liveBarCount(result)
      setOhlcData(merged)
      saveCache()
    }

    const fetchOHLCData = async () => {
      // Skip polls while the tab is hidden — the user can't see them anyway,
      // and each skipped poll avoids a Supabase read.
      if (!isInitial && typeof document !== 'undefined' && document.hidden) return

      if (isInitial) {
        setLoading(true)
        setError(null)
      }
      try {
        if (isInitial || !canIncremental) {
          await fetchFull(isInitial)
        } else {
          await fetchIncremental()
        }
        if (!isInitial) setError(null)
      } catch (err) {
        if (isInitial) {
          setError(err.message)
          setOhlcData([])
          lastBars = []
        }
      } finally {
        if (isInitial) setLoading(false)
        isInitial = false
      }
    }

    // 1m-only side channel: pulls recent bars straight from Yahoo (via
    // /api/historical/recent → LiveHistoricalService), bypassing Supabase
    // and the 5-minute Azure Function timer. Lets the developing candle
    // roll over at every minute boundary without increasing DB egress or
    // function invocations. Merges with the same replace-from-firstNew
    // policy as /since; when ingestion eventually catches up, /since's
    // authoritative bars overwrite anything we filled in here.
    const fetchRecent = async () => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (!lastBars.length) return
      try {
        const url = new URL('/api/historical/recent', window.location.origin)
        url.searchParams.set('symbol', symbol)
        const response = await fetch(url.toString())
        if (!response.ok) return
        const result = await response.json()
        const newBars = result.data || []
        if (!newBars.length || lastSimulated) return // Yahoo bars never go into a simulated series

        const firstNew = Number(newBars[0].time)
        if (!Number.isFinite(firstNew)) return
        // Further behind than a long weekend means /since is still catching up
        // after a long absence; merging now would jump past it and leave a hole.
        if (firstNew - Number(lastBars[lastBars.length - 1].time) > 4 * 86400) return
        const merged = lastBars.filter(b => Number(b.time) < firstNew).concat(newBars)
        lastBars = merged
        setOhlcData(merged)
        writeHistoricalCache(cacheKey, merged, lastFetched)
      } catch { /* network hiccup — next tick will retry */ }
    }

    // The /since endpoint echoes back the server's latest ingestion timestamp
    // as `lastFetched`; subsequent polls send it back, and the server returns
    // an empty body without touching Supabase whenever ingestion hasn't moved
    // on. That makes a tight poll loop essentially free, so we can keep the
    // candle visually responsive without burning egress.
    const POLL_MS = {
      '1m': 5_000,
      '5m': 10_000,
      '15m': 15_000,
      '30m': 15_000,
      '1h': 30_000,
      '4h': 30_000,
    }
    const pollInterval = POLL_MS[fetchInterval] || 60_000

    fetchOHLCData()
    const timer = window.setInterval(fetchOHLCData, pollInterval)

    // Spin up the 1m-bar side poller only when the chart is on 1m. The
    // 30s cadence matches the backend cache TTL, so each poll is at most
    // one Yahoo call shared across all viewers of this symbol. The
    // initial kick is delayed so the main /historical fetch can populate
    // lastBars first — fetchRecent is a no-op while lastBars is empty.
    // Not for crypto (*-USD): its bars come from London Strategic Edge
    // (USDT prices, volume in coins) and Yahoo's would overwrite the last
    // day with a different feed. /since alone keeps that candle moving.
    const useRecent = fetchInterval === '1m' && !/-USD$/i.test(symbol)
    let recentTimer = null
    let recentInitialKick = null
    if (useRecent) {
      recentInitialKick = window.setTimeout(fetchRecent, 3_000)
      recentTimer = window.setInterval(fetchRecent, 30_000)
    }

    // Refresh immediately on tab re-focus so users see fresh data without waiting a full poll cycle.
    const onVisible = () => {
      if (document.hidden) return
      fetchOHLCData()
      if (useRecent) fetchRecent()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      setWarmingUp(false)
      window.clearInterval(timer)
      if (recentTimer) window.clearInterval(recentTimer)
      if (recentInitialKick) window.clearTimeout(recentInitialKick)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [symbol, period, interval, tickBars])

  useEffect(() => {
    localStorage.setItem(CHART_COLORS_STORAGE_KEY, JSON.stringify({ upColor, downColor, bgColor, borderUpColor, borderDownColor }))
  }, [upColor, downColor, bgColor, borderUpColor, borderDownColor])

  const handleTimezoneChange = (tz) => {
    setTimezone(tz)
    localStorage.setItem(TIMEZONE_STORAGE_KEY, tz)
  }

  const handleResetColors = () => {
    setUpColor(DEFAULT_CHART_COLORS.upColor)
    setDownColor(DEFAULT_CHART_COLORS.downColor)
    setBgColor(DEFAULT_CHART_COLORS.bgColor)
    setBorderUpColor(DEFAULT_CHART_COLORS.borderUpColor)
    setBorderDownColor(DEFAULT_CHART_COLORS.borderDownColor)
  }

  const handleToggleIndicator = (id) => {
    setActiveIndicators(prev => {
      const next = prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]
      localStorage.setItem(INDICATORS_STORAGE_KEY, JSON.stringify(next))
      return next
    })
  }

  const handleUpdateIndicator = (id, patch) => {
    setIndicatorOverrides(prev => {
      const next = { ...prev, [id]: { ...(prev[id] || {}), ...patch } }
      try { localStorage.setItem(INDICATOR_OVERRIDES_STORAGE_KEY, JSON.stringify(next)) } catch { /* ignore */ }
      return next
    })
  }

  return (
    <div className="app">
      <div className="ticker-detail">
        <div className="ticker-nav">
          <button className="back-button" onClick={() => router.push('/')}>
            ← Back to Dashboard
          </button>
          <button className="back-button" onClick={() => router.push('/backtest')}>
            Backtester →
          </button>
        </div>

        <div className="ticker-header">
          <h1 className="symbol">{displayName}</h1>
          {simulated && !loading && ohlcData.length > 0 && (
            <span className="simulated-badge" title={SIMULATED_HINT}>{SIMULATED_LABEL}</span>
          )}
          <IndicatorSelector
            activeIndicators={activeIndicators}
            onToggle={handleToggleIndicator}
          />
          <DrawingSelector
            activeTool={drawingTool}
            onSelectTool={setDrawingTool}
            onClearAll={() => setDrawings([])}
            drawingCount={drawings.length}
          />
          <DrawingsInspector
            drawings={drawings}
            onDelete={(idx) => setDrawings(prev => prev.filter((_, i) => i !== idx))}
            onClearAll={() => setDrawings([])}
            activeIndicators={activeIndicators}
            onToggleIndicator={handleToggleIndicator}
            indicatorOverrides={indicatorOverrides}
            onUpdateIndicator={handleUpdateIndicator}
          />
          <ChartTypeSelector chartType={chartType} onSelect={setChartType} />
          <button className="settings-button" onClick={() => setSettingsOpen(prev => !prev)}>
            ⚙
          </button>
        </div>

        {settingsOpen && (
          <SettingsPopup
            upColor={upColor}
            downColor={downColor}
            bgColor={bgColor}
            borderUpColor={borderUpColor}
            borderDownColor={borderDownColor}
            onUpColorChange={setUpColor}
            onDownColorChange={setDownColor}
            onBgColorChange={setBgColor}
            onBorderUpColorChange={setBorderUpColor}
            onBorderDownColorChange={setBorderDownColor}
            onClose={() => setSettingsOpen(false)}
            onReset={handleResetColors}
            timezone={timezone}
            onTimezoneChange={handleTimezoneChange}
          />
        )}

        <TimeframeSelector
          period={period}
          interval={interval}
          onPeriodChange={setPeriod}
          onIntervalChange={setInterval}
          tickBars={tickBars}
          onTickBarsChange={handleTickBarsChange}
        />

        {gexLevels && !gexLevels.marketOpen && (
          <p className="status" style={{ color: 'var(--md-warn)', fontSize: '0.85rem' }}>GEX data from last close</p>
        )}

        {(loading || warmingUp) && (
          <>
            {warmingUp && <p className="warming-up">Warming up server...</p>}
            <div className="skeleton skeleton-chart-shell" />
          </>
        )}
        {!loading && !warmingUp && error && (
          <p className="status error">
            {error.includes('(API)')
              ? 'Server is warming up — retrying automatically...'
              : `Error: ${error}`}
          </p>
        )}
        {!loading && !warmingUp && !error && ohlcData.length > 0 && (
          <div className="chart-with-trend">
            <CandlestickChart data={tickBars ? aggregateToTickBars(ohlcData, tickBars) : ohlcData} symbol={symbol} upColor={upColor} downColor={downColor} bgColor={bgColor} borderUpColor={borderUpColor} borderDownColor={borderDownColor} activeIndicators={activeIndicators} indicatorOverrides={indicatorOverrides} gexLevels={gexLevels} gexUseEtfStrike={!!gexSource?.useEtfStrike} chartType={chartType} drawingTool={drawingTool} drawings={drawings} onDrawingComplete={(d) => { setDrawings(prev => [...prev, d]); setDrawingTool(null) }} onDrawingUpdate={(idx, updated) => { setDrawings(prev => updated === null ? prev.filter((_, i) => i !== idx) : prev.map((d, i) => i === idx ? updated : d)) }} timezone={timezone} livePrice={sameSource(liveSimulated, simulated) && canPaintLiveTick({ symbol, interval: barsInterval, tickBars, lastBarTime: ohlcData.length ? ohlcData[ohlcData.length - 1].time : null, asOf: liveAsOf }) ? livePrice : null} ivWallInputs={ivActive ? ivWallInputs : null} onIvWalls={setIvWalls} />
            {activeIndicators.includes('trend-logic') && (
              <TrendLogicTable symbol={symbol} />
            )}
          </div>
        )}
        {!loading && !warmingUp && !error && ohlcData.length > 0 && ivActive && (
          <IvWallsPanel result={ivWalls} symbol={symbol} />
        )}
        {!loading && !warmingUp && !error && ohlcData.length === 0 && (
          <p className="status">No data available for this timeframe</p>
        )}
      </div>
    </div>
  )
}
