'use client'

import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import Dashboard from '../components/Dashboard'
import { DATA_SOURCE } from '../lib/dataSource.mjs'
import { sweepLegacyCaches } from '../lib/legacyCacheSweep.mjs'

const EQUITIES_TICKERS = ['ES=F', 'NQ=F', 'SPY', 'QQQ', '^VIX', 'XEQT.TO']
const CRYPTO_TICKERS = ['BTC-USD', 'ETH-USD', 'SOL-USD']
const DEFAULT_TICKERS = [...EQUITIES_TICKERS, ...CRYPTO_TICKERS]
const CRYPTO_SET = new Set(CRYPTO_TICKERS)
const REFRESH_INTERVAL = 15000
// Retry delays on 5xx (covers Render free-tier cold boots ~30-60s)
const RETRY_DELAYS = [5000, 10000, 20000]

// Keyed by data source so a synthetic build never shows (or merges onto) prices
// cached by a real-data build in the same browser, and vice versa.
const MARKET_CACHE_PREFIX = `marketDataCache:${DATA_SOURCE}:`
// Prices older than this are too stale to flash on screen; better to show the
// skeleton and wait for fresh data.
const MARKET_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

const readMarketCache = (key) => {
  try {
    const raw = localStorage.getItem(MARKET_CACHE_PREFIX + key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || !parsed.payload) return null
    if (Date.now() - (parsed.savedAt || 0) > MARKET_CACHE_MAX_AGE_MS) return null
    return parsed
  } catch { return null }
}

const writeMarketCache = (key, payload) => {
  sweepLegacyCaches()
  try {
    localStorage.setItem(MARKET_CACHE_PREFIX + key, JSON.stringify({
      payload,
      savedAt: Date.now(),
    }))
  } catch { /* quota exceeded — ignore */ }
}

function SkeletonCard() {
  return (
    <div className="skeleton-card-shell">
      <div className="skeleton" style={{ width: '35%', height: '17px' }} />
      <div className="skeleton" style={{ width: '70%', height: '30px' }} />
      <div className="skeleton" style={{ width: '55%', height: '17px' }} />
      <div className="skeleton" style={{ width: '60%', height: '16px', marginTop: '2px' }} />
    </div>
  )
}

export default function Home() {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [warmingUp, setWarmingUp] = useState(false)
  const [error, setError] = useState(null)
  const [lastUpdated, setLastUpdated] = useState(null)
  const isInitialRef = useRef(true)
  const inflightRef = useRef(false)

  const fetchData = async ({ skipIfHidden = true } = {}) => {
    if (skipIfHidden && typeof document !== 'undefined' && document.hidden) return
    if (inflightRef.current) return
    inflightRef.current = true

    const isInitial = isInitialRef.current

    try {
      const tickerParam = DEFAULT_TICKERS.join(',')
      let response
      let lastErr

      if (isInitial) {
        for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
          try {
            response = await fetch(`/api/market?tickers=${tickerParam}`)
            if (response.ok || response.status < 500) break
          } catch (e) {
            lastErr = e
            response = undefined
          }
          if (attempt < RETRY_DELAYS.length) {
            setWarmingUp(true)
            await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt]))
          }
        }
        if (!response) throw lastErr || new Error('Network error')
      } else {
        response = await fetch(`/api/market?tickers=${tickerParam}`)
      }

      if (!response.ok) {
        const suffix = response.status >= 500 ? ' (API)' : ''
        throw new Error(`HTTP ${response.status}${suffix}`)
      }

      const result = await response.json()
      setData(result)
      setLastUpdated(new Date())
      setError(null)
      setWarmingUp(false)
      writeMarketCache(tickerParam, result)
    } catch (err) {
      if (isInitial) setError(err.message)
      // subsequent poll failures are silent — keep showing last known data
    } finally {
      if (isInitial) {
        setLoading(false)
        setWarmingUp(false)
        isInitialRef.current = false
      }
      inflightRef.current = false
    }
  }

  useEffect(() => {
    // Seed from localStorage so cards render instantly on a fresh visit while
    // the background fetch refreshes them. Treats the next fetch as a quiet
    // background refresh rather than an initial load.
    const tickerParam = DEFAULT_TICKERS.join(',')
    const cached = readMarketCache(tickerParam)
    if (cached) {
      setData(cached.payload)
      setLastUpdated(new Date(cached.savedAt))
      setLoading(false)
      isInitialRef.current = false
    }

    fetchData({ skipIfHidden: false })
    const interval = setInterval(fetchData, REFRESH_INTERVAL)
    const onVisible = () => { if (!document.hidden) fetchData({ skipIfHidden: false }) }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  const showSkeleton = loading || warmingUp

  return (
    <div className="app">
      <header className="header">
        <h1>Market data</h1>
        <div className="header-meta">
          {warmingUp && <p className="warming-up" role="status">Warming up server…</p>}
          {lastUpdated && !warmingUp && (
            <p className="last-updated">
              Updated {lastUpdated.toLocaleTimeString()}
            </p>
          )}
          <Link href="/backtest" className="backtest-link">Backtester</Link>
        </div>
      </header>

      {showSkeleton && (
        <>
          <section className="dashboard-section">
            <h2 className="dashboard-section-title">Stocks and equities</h2>
            <div className="dashboard">
              {EQUITIES_TICKERS.map(t => <SkeletonCard key={t} />)}
            </div>
          </section>
          <section className="dashboard-section">
            <h2 className="dashboard-section-title">Crypto</h2>
            <div className="dashboard">
              {CRYPTO_TICKERS.map(t => <SkeletonCard key={t} />)}
            </div>
          </section>
        </>
      )}
      {!showSkeleton && error && !data && (
        <p className="status error">
          {error.includes('(API)')
            ? 'Server is warming up — retrying automatically...'
            : `Error: ${error}`}
        </p>
      )}
      {!showSkeleton && data && (
        <Dashboard
          groups={[
            {
              title: 'Stocks and equities',
              tickers: data.tickers.filter(t => !CRYPTO_SET.has(t.symbol)),
            },
            {
              title: 'Crypto',
              tickers: data.tickers.filter(t => CRYPTO_SET.has(t.symbol)),
            },
          ]}
        />
      )}
    </div>
  )
}
