'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { createChart, createSeriesMarkers, CandlestickSeries, LineSeries, HistogramSeries, BarSeries, AreaSeries } from 'lightweight-charts'
import { DEFAULT_CHART_COLORS, CHART_CHROME, chartFontFamily } from './chartDefaults'
import { computeIndicator, TREND_COLORS, resolveIndicator } from './indicators'
import { computeVolumeProfile, computeValueArea, profileNodes } from '../lib/volumeProfile'
import { TICK_SOURCE, useTickVolume } from '../lib/tickProfile'
import { deltaBubbles, sessionNodes } from '../lib/orderFlow'

const GEX_COLORS = {
  call_wall: '#00e676',
  put_wall: '#ff1744',
  zero_gamma: '#ffff00',
  significant_pos: '#66bb6a',
  significant_neg: '#ef5350',
}

const GEX_LABELS = {
  call_wall: 'Call Wall',
  put_wall: 'Put Wall',
  zero_gamma: 'Gamma Flip',
  significant_pos: 'GEX+',
  significant_neg: 'GEX-',
}

// ETF charts (SPY/QQQ) plot at strikeEtf directly; futures charts use
// strikeFutures, falling back to strikeEtf * conversionRatio when the
// futures-side strike wasn't persisted. Number(null)===0 passes isFinite, so
// check for null explicitly. Returns NaN when no price can be resolved.
function gexLevelPrice(level, gexLevels, useEtfStrike) {
  let price
  if (useEtfStrike) {
    price = level.strikeEtf != null ? Number(level.strikeEtf) : NaN
  } else {
    price = level.strikeFutures != null
      ? Number(level.strikeFutures)
      : (level.strikeEtf != null && gexLevels.conversionRatio != null)
        ? Number(level.strikeEtf) * Number(gexLevels.conversionRatio)
        : NaN
  }
  return Number.isFinite(price) && price !== 0 ? price : NaN
}

// GEX walls and volume-profile nodes as extra S/R zone candidates.
function chartExtraLevels(bars, gexLevels, useEtfStrike, tickVolume) {
  const out = []
  for (const level of gexLevels?.levels || []) {
    if (!['call_wall', 'put_wall', 'zero_gamma'].includes(level.label)) continue
    out.push({ price: gexLevelPrice(level, gexLevels, useEtfStrike), source: 'gex', label: GEX_LABELS[level.label] })
  }
  const nodes = profileNodes(computeVolumeProfile(bars.filter(d => d.volume > 0), 4, tickVolume))
  if (nodes) {
    out.push({ price: nodes.poc, source: 'vp', label: 'POC' })
    out.push({ price: nodes.vah, source: 'vp', label: 'VAH' })
    out.push({ price: nodes.val, source: 'vp', label: 'VAL' })
  }
  return out
}

const ZONE_SIDE_COLORS = { S: '#26a69a', R: '#ef5350' }

// Tick order flow: buy bubbles and the POC take the indicator's color.
const SELL_BUBBLE_COLOR = '#ef5350'
const NODE_COLORS = { hvn: '#26c6da', lvn: '#ab47bc' }

const rgba = (hex, a) => {
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r},${g},${b},${a})`
}

const formatDelta = (d) => {
  const abs = Math.abs(d)
  const body = abs >= 10_000 ? `${Math.round(abs / 1000)}k` : abs >= 1000 ? `${(abs / 1000).toFixed(1)}k` : String(abs)
  return `${d > 0 ? '+' : '-'}${body}`
}

// Sizes an overlay canvas to the container, reallocating only when the CSS size
// or devicePixelRatio changed, and returns a cleared context in CSS pixels.
function fitCanvas(canvas, container) {
  const dpr = window.devicePixelRatio || 1
  const w = container.clientWidth
  const h = container.clientHeight
  const fit = `${w}x${h}@${dpr}`
  if (canvas.dataset.fit !== fit) {
    canvas.width = w * dpr
    canvas.height = h * dpr
    canvas.style.width = w + 'px'
    canvas.style.height = h + 'px'
    canvas.dataset.fit = fit
  }
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  return ctx
}

// The chart's plotting pane within the container (excludes the price and time axes).
function paneBox(container) {
  const w = container.clientWidth
  const h = container.clientHeight
  const pane = container.querySelector('table td canvas')
  if (!pane) return { left: 0, right: w, top: 0, bottom: h }
  const paneRect = pane.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()
  return {
    left: Math.max(0, paneRect.left - containerRect.left),
    right: Math.min(w, paneRect.right - containerRect.left),
    top: Math.max(0, paneRect.top - containerRect.top),
    bottom: Math.min(h, paneRect.bottom - containerRect.top),
  }
}

function shiftToTimezone(utcEpoch, tz) {
  if (tz === 'UTC') return utcEpoch
  const d = new Date(utcEpoch * 1000)
  const utcStr = d.toLocaleString('en-US', { timeZone: 'UTC' })
  const tzStr = d.toLocaleString('en-US', { timeZone: tz })
  const result = utcEpoch + (new Date(tzStr) - new Date(utcStr)) / 1000
  return Number.isFinite(result) ? result : utcEpoch
}

const DRAWING_PRESET_COLORS = [
  '#4A90A4', '#ff6b6b', '#51cf66', '#ffd43b', '#cc5de8',
  '#ff922b', '#20c997', '#748ffc', '#f06595', '#ffffff',
  '#888888', '#aaaaaa', '#555555',
]

function parseChartData(rawData, timezone) {
  const rawParsed = rawData
    .filter(d => d.open != null && d.high != null && d.low != null && d.close != null)
    .map(d => {
      const raw = /^\d+$/.test(d.time) ? Number(d.time) : d.time
      return {
        time: typeof raw === 'number' ? shiftToTimezone(raw, timezone) : raw,
        // Unshifted epoch: session-anchored levels need real UTC, not display time.
        utc: typeof raw === 'number' ? raw : undefined,
        open: Number(d.open),
        high: Number(d.high),
        low: Number(d.low),
        close: Number(d.close),
        volume: Number(d.volume),
      }
    })
    .filter(d => !isNaN(d.open) && !isNaN(d.high) && !isNaN(d.low) && !isNaN(d.close) && (typeof d.time !== 'number' || Number.isFinite(d.time)))

  rawParsed.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  const result = []
  for (const row of rawParsed) {
    if (result.length && result[result.length - 1].time === row.time) {
      result[result.length - 1] = row
    } else {
      result.push(row)
    }
  }
  return result
}

const HANDLE_RADIUS = 5
const HANDLE_HIT_RADIUS = 10

function getDrawingHandles(d, toPixel, series, containerWidth) {
  const handles = []
  if (d.type === 'horizontal') {
    const y = series.priceToCoordinate(d.start.price)
    if (y !== null) handles.push({ id: 'start', x: 40, y })
  } else if (d.type === 'trendline' || d.type === 'ray') {
    const p1 = toPixel(d.start.time, d.start.price)
    const p2 = toPixel(d.end.time, d.end.price)
    if (p1.x !== null && p1.y !== null) handles.push({ id: 'start', x: p1.x, y: p1.y })
    if (p2.x !== null && p2.y !== null) handles.push({ id: 'end', x: p2.x, y: p2.y })
  } else if (d.type === 'rectangle') {
    const p1 = toPixel(d.start.time, d.start.price)
    const p2 = toPixel(d.end.time, d.end.price)
    if (p1.x !== null && p1.y !== null && p2.x !== null && p2.y !== null) {
      handles.push({ id: 'start', x: p1.x, y: p1.y })
      handles.push({ id: 'end', x: p2.x, y: p2.y })
      handles.push({ id: 'corner1', x: p1.x, y: p2.y })
      handles.push({ id: 'corner2', x: p2.x, y: p1.y })
    }
  } else if (d.type === 'rect-ray') {
    const p1 = toPixel(d.start.time, d.start.price)
    const y1 = series.priceToCoordinate(d.start.price)
    const y2 = series.priceToCoordinate(d.end.price)
    if (p1.x !== null && y1 !== null && y2 !== null) {
      handles.push({ id: 'start', x: p1.x, y: y1 })
      handles.push({ id: 'end', x: p1.x, y: y2 })
    }
  } else if (d.type === 'volume-profile') {
    const p1 = toPixel(d.start.time, d.start.price)
    const p2 = toPixel(d.end.time, d.end.price)
    if (p1.x !== null && p1.y !== null && p2.x !== null && p2.y !== null) {
      handles.push({ id: 'start', x: p1.x, y: p1.y })
      handles.push({ id: 'end', x: p2.x, y: p2.y })
    }
  }
  return handles
}

function hitTestHandle(handles, mx, my) {
  for (const h of handles) {
    if ((mx - h.x) ** 2 + (my - h.y) ** 2 <= HANDLE_HIT_RADIUS ** 2) return h
  }
  return null
}

function hitTestBody(d, mx, my, toPixel, series, containerWidth) {
  const T = 6
  if (d.type === 'horizontal') {
    const y = series.priceToCoordinate(d.start.price)
    return y !== null && Math.abs(my - y) < T
  }
  if (d.type === 'trendline' || d.type === 'ray') {
    const p1 = toPixel(d.start.time, d.start.price)
    const p2 = toPixel(d.end.time, d.end.price)
    if (p1.x === null || p1.y === null || p2.x === null || p2.y === null) return false
    const dx = p2.x - p1.x, dy = p2.y - p1.y
    const len2 = dx * dx + dy * dy
    let t = len2 === 0 ? 0 : ((mx - p1.x) * dx + (my - p1.y) * dy) / len2
    if (d.type === 'ray') t = Math.max(0, t)
    else t = Math.max(0, Math.min(1, t))
    const px = p1.x + t * dx, py = p1.y + t * dy
    return Math.sqrt((mx - px) ** 2 + (my - py) ** 2) < T
  }
  if (d.type === 'rectangle') {
    const p1 = toPixel(d.start.time, d.start.price)
    const p2 = toPixel(d.end.time, d.end.price)
    if (p1.x === null || p1.y === null || p2.x === null || p2.y === null) return false
    return mx >= Math.min(p1.x, p2.x) - T && mx <= Math.max(p1.x, p2.x) + T &&
           my >= Math.min(p1.y, p2.y) - T && my <= Math.max(p1.y, p2.y) + T
  }
  if (d.type === 'rect-ray') {
    const p1 = toPixel(d.start.time, d.start.price)
    const y1 = series.priceToCoordinate(d.start.price)
    const y2 = series.priceToCoordinate(d.end.price)
    if (p1.x === null || y1 === null || y2 === null) return false
    return mx >= p1.x - T && my >= Math.min(y1, y2) - T && my <= Math.max(y1, y2) + T
  }
  if (d.type === 'volume-profile') {
    const x1 = toPixel(d.start.time, d.start.price).x
    const x2 = toPixel(d.end.time, d.end.price).x
    if (x1 === null || x2 === null) return false
    // Hit test on the time-range area (full chart height)
    return mx >= Math.min(x1, x2) - T && mx <= Math.max(x1, x2) + T
  }
  return false
}

export default function CandlestickChart({
  data,
  symbol,
  upColor = DEFAULT_CHART_COLORS.upColor,
  downColor = DEFAULT_CHART_COLORS.downColor,
  bgColor = DEFAULT_CHART_COLORS.bgColor,
  borderUpColor = DEFAULT_CHART_COLORS.borderUpColor,
  borderDownColor = DEFAULT_CHART_COLORS.borderDownColor,
  activeIndicators = [],
  indicatorOverrides = {},
  gexLevels = null,
  gexUseEtfStrike = false,
  chartType = 'candlestick',
  drawingTool = null,
  drawings = [],
  onDrawingComplete = () => {},
  onDrawingUpdate = () => {},
  timezone = 'America/New_York',
  livePrice = null,
  ivWallInputs = null,
  onIvWalls = null,
}) {
  const chartContainerRef = useRef()
  const chartRef = useRef()
  const seriesRef = useRef()
  const indicatorSeriesRef = useRef([])
  const vpCanvasRef = useRef()
  const drawCanvasRef = useRef()
  const [vpData, setVpData] = useState(null)
  const [vaEnabled, setVaEnabled] = useState(true)
  const [vaPct, setVaPct] = useState(0.7)
  const [vpTicksPerRow, setVpTicksPerRow] = useState(4)
  const [vpColors, setVpColors] = useState(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('vpColors')
        if (saved) {
          const parsed = JSON.parse(saved)
          // Only use if hex format; discard old rgba-format data
          // Migrate old format missing nonVa key
          if (parsed.bar?.startsWith('#') && parsed.poc?.startsWith('#')) {
            if (!parsed.nonVa) {
              parsed.nonVa = parsed.bar
              parsed.bar = '#4A90A4'
              localStorage.setItem('vpColors', JSON.stringify(parsed))
            }
            return parsed
          }
          localStorage.removeItem('vpColors')
        }
      } catch { localStorage.removeItem('vpColors') }
    }
    return { bar: '#4A90A4', nonVa: '#888888', poc: '#ff0000' }
  })
  const vpColorsRef = useRef(vpColors)
  vpColorsRef.current = vpColors
  const [vpSide, setVpSide] = useState(() => {
    if (typeof window !== 'undefined') {
      try { return localStorage.getItem('vpSide') || 'right' } catch { /* noop */ }
    }
    return 'right'
  })
  const vpSideRef = useRef(vpSide)
  vpSideRef.current = vpSide
  const [vpColorPopup, setVpColorPopup] = useState(null) // { x, y }
  const vpPopupRef = useRef(null)
  const vpDrawRef = useRef(null)
  const dataRef = useRef([])
  // Futures volume-at-price per bar: real prints locally, simulated elsewhere (lib/tickProfile.js).
  const tickVolume = useTickVolume(symbol, data)
  // Shared by the chart, volume profile and order flow; rebuilt only when data changes.
  const parsedData = useMemo(() => parseChartData(data || [], timezone), [data, timezone])
  // Only sr-zones reads tick volume, so its arrival shouldn't rebuild the chart otherwise.
  const srTickVolume = activeIndicators.includes('sr-zones') ? tickVolume : null
  const savedRangeRef = useRef(null)

  // Load saved chart range from localStorage on first mount
  const rangeLoadedRef = useRef(false)
  if (!rangeLoadedRef.current && typeof window !== 'undefined') {
    rangeLoadedRef.current = true
    try {
      const saved = localStorage.getItem(`chartRange_${symbol}`)
      if (saved) savedRangeRef.current = JSON.parse(saved)
    } catch { /* noop */ }
  }
  const drawingStateRef = useRef({ startPoint: null })
  const [previewPoint, setPreviewPoint] = useState(null)
  const [editingDrawing, setEditingDrawing] = useState(null) // { index, x, y }
  const hoveredIdxRef = useRef(null)
  const dragRef = useRef(null) // { index, handle, startTime, startPrice, original, current }
  const renderFnRef = useRef(null)
  const isFirstDataRef = useRef(true)
  const gexPriceLinesRef = useRef([])
  const srPriceLinesRef = useRef([])
  const ivPriceLinesRef = useRef([])
  const ivMarkersRef = useRef(null) // { series, api } — markers plugin bound to the current main series
  const onIvWallsRef = useRef(onIvWalls)
  const ivSigRef = useRef(undefined)
  onIvWallsRef.current = onIvWalls
  const srCanvasRef = useRef()
  const [srZones, setSrZones] = useState(null)
  const orderFlowCanvasRef = useRef()
  // Latest fast/slow EMA of the trend-logic indicator on the most recent bar.
  // Lets the live-tick handler recolor the developing candle without rerunning
  // the full EMA pass on every 3s tick.
  const trendLatestRef = useRef(null)
  const trendStatesRef = useRef(null)
  const trendColorActiveRef = useRef(false)
  const [trendColorActive, setTrendColorActive] = useState(false)
  const drawingToolRef = useRef(drawingTool)
  drawingToolRef.current = drawingTool

  // Compute volume profile from current chart data
  useEffect(() => {
    if (!activeIndicators.includes('vpro')) {
      setVpData(null)
      return
    }
    const bars = parsedData.filter(d => d.volume > 0)
    setVpData(computeVolumeProfile(bars, vpTicksPerRow, tickVolume))
  }, [activeIndicators, parsedData, vpTicksPerRow, tickVolume])

  // Draw volume profile on canvas overlay
  useEffect(() => {
    const canvas = vpCanvasRef.current
    const chart = chartRef.current
    const series = seriesRef.current
    if (!canvas || !chart || !series || !vpData) {
      if (canvas) {
        const ctx = canvas.getContext('2d')
        ctx.clearRect(0, 0, canvas.width, canvas.height)
      }
      return
    }

    const drawProfile = () => {
      const container = chartContainerRef.current
      if (!container) return
      const ctx = fitCanvas(canvas, container)
      const { left: chartLeft, right: chartRight, top: chartTop, bottom: chartBottom } = paneBox(container)

      const maxBarWidth = (chartRight - chartLeft) * 0.15
      const { buckets, maxVol } = vpData
      const pocBucket = buckets.reduce((max, b) => b.volume > max.volume ? b : max, buckets[0])
      const va = vaEnabled ? computeValueArea(buckets, vaPct) : null

      ctx.save()
      ctx.beginPath()
      ctx.rect(chartLeft, chartTop, chartRight - chartLeft, chartBottom - chartTop)
      ctx.clip()

      for (let i = 0; i < buckets.length; i++) {
        const bucket = buckets[i]
        if (bucket.volume === 0) continue
        const yTop = series.priceToCoordinate(bucket.priceTop)
        const yBottom = series.priceToCoordinate(bucket.priceBottom)
        if (yTop === null || yBottom === null) continue

        const barHeight = Math.abs(yBottom - yTop)
        const barWidth = (bucket.volume / maxVol) * maxBarWidth
        const x = vpSideRef.current === 'left' ? chartLeft : chartRight - barWidth

        const isPOC = bucket === pocBucket
        const inVA = va && i >= va.lo && i <= va.hi
        const hex = isPOC ? vpColorsRef.current.poc : (inVA ? vpColorsRef.current.bar : vpColorsRef.current.nonVa)

        if (isPOC) {
          ctx.fillStyle = rgba(hex, 0.5)
          ctx.strokeStyle = rgba(hex, 0.8)
          ctx.lineWidth = 1
        } else if (inVA) {
          ctx.fillStyle = rgba(hex, 0.5)
          ctx.strokeStyle = rgba(hex, 0.7)
          ctx.lineWidth = 0.5
        } else {
          ctx.fillStyle = rgba(hex, 0.2)
          ctx.strokeStyle = rgba(hex, 0.4)
          ctx.lineWidth = 0.5
        }
        ctx.fillRect(x, Math.min(yTop, yBottom), barWidth, Math.max(barHeight, 1))
        ctx.strokeRect(x, Math.min(yTop, yBottom), barWidth, Math.max(barHeight, 1))
      }

      ctx.restore()
    }

    vpDrawRef.current = drawProfile
    drawProfile()

    chart.timeScale().subscribeVisibleLogicalRangeChange(drawProfile)
    chart.subscribeCrosshairMove(drawProfile)
    const resizeObs = new ResizeObserver(drawProfile)
    resizeObs.observe(chartContainerRef.current)
    chartContainerRef.current.addEventListener('wheel', drawProfile, { passive: true })

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(drawProfile)
      chart.unsubscribeCrosshairMove(drawProfile)
      resizeObs.disconnect()
      chartContainerRef.current?.removeEventListener('wheel', drawProfile)
    }
  }, [vpData, data, activeIndicators, gexLevels, chartType, vaEnabled, vaPct, vpSide])

  // Draw S/R zones as shaded bands behind the volume profile. Each band starts
  // at its earliest pivot (or the pane's left edge for pivot-less zones) and
  // its opacity scales with the zone score.
  useEffect(() => {
    const canvas = srCanvasRef.current
    const chart = chartRef.current
    const series = seriesRef.current
    if (!canvas || !chart || !series || !srZones) {
      if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
      return
    }

    const drawZones = () => {
      const container = chartContainerRef.current
      if (!container) return
      const ctx = fitCanvas(canvas, container)
      const { left: chartLeft, right: chartRight, top: chartTop, bottom: chartBottom } = paneBox(container)

      const maxScore = Math.max(...srZones.zones.map(z => z.score), 1)
      ctx.save()
      ctx.beginPath()
      ctx.rect(chartLeft, chartTop, chartRight - chartLeft, chartBottom - chartTop)
      ctx.clip()
      for (const z of srZones.zones) {
        const yTop = series.priceToCoordinate(z.hi)
        const yBottom = series.priceToCoordinate(z.lo)
        if (yTop === null || yBottom === null) continue
        const xStart = z.firstTime != null ? chart.timeScale().timeToCoordinate(z.firstTime) : null
        const x = xStart == null ? chartLeft : Math.max(chartLeft, xStart)
        const hex = ZONE_SIDE_COLORS[z.side]
        const alpha = 0.08 + 0.22 * Math.min(1, z.score / maxScore)
        const y = Math.min(yTop, yBottom)
        const h = Math.max(Math.abs(yBottom - yTop), 1)
        ctx.fillStyle = rgba(hex, alpha)
        ctx.fillRect(x, y, chartRight - x, h)
        ctx.strokeStyle = rgba(hex, Math.min(1, alpha * 2.5))
        ctx.lineWidth = 0.5
        ctx.strokeRect(x, y, chartRight - x, h)
      }
      ctx.restore()
    }

    drawZones()

    chart.timeScale().subscribeVisibleLogicalRangeChange(drawZones)
    chart.subscribeCrosshairMove(drawZones)
    const resizeObs = new ResizeObserver(drawZones)
    resizeObs.observe(chartContainerRef.current)
    chartContainerRef.current.addEventListener('wheel', drawZones, { passive: true })

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(drawZones)
      chart.unsubscribeCrosshairMove(drawZones)
      resizeObs.disconnect()
      chartContainerRef.current?.removeEventListener('wheel', drawZones)
    }
  }, [srZones, chartType])

  useEffect(() => {
    if (!chartContainerRef.current) return

    const getInnerWidth = () => {
      const el = chartContainerRef.current
      if (!el) return 0
      const cs = window.getComputedStyle(el)
      return el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
    }

    const chart = createChart(chartContainerRef.current, {
      layout: {
        background: { color: bgColor },
        textColor: CHART_CHROME.text,
        fontFamily: chartFontFamily(),
      },
      grid: {
        vertLines: { color: CHART_CHROME.grid },
        horzLines: { color: CHART_CHROME.grid },
      },
      crosshair: {
        mode: 0,
        vertLine: { color: CHART_CHROME.crosshair, labelBackgroundColor: CHART_CHROME.labelBg },
        horzLine: { color: CHART_CHROME.crosshair, labelBackgroundColor: CHART_CHROME.labelBg },
      },
      rightPriceScale: {
        borderColor: CHART_CHROME.border,
      },
      timeScale: {
        borderColor: CHART_CHROME.border,
        timeVisible: true,
        secondsVisible: false,
      },
      // Crosshair / right-edge label is shown as the bar's CLOSE time
      // (next bucket boundary), not its open time. So the developing 1m
      // bar at 13:34:00 reads "13:35", matching how traders refer to a
      // bar by the minute it's about to close on. Bar interval is
      // detected from the data so this works for any intraday timeframe.
      localization: {
        timeFormatter: (time) => {
          if (typeof time !== 'number') return ''
          const bars = dataRef.current
          let intervalSec = 60
          if (bars && bars.length >= 2) {
            const a = Number(bars[0].time)
            const b = Number(bars[1].time)
            if (Number.isFinite(a) && Number.isFinite(b) && b > a) intervalSec = b - a
          }
          const d = new Date((time + intervalSec) * 1000)
          const hh = String(d.getUTCHours()).padStart(2, '0')
          const mm = String(d.getUTCMinutes()).padStart(2, '0')
          return `${hh}:${mm}`
        },
      },
      width: getInnerWidth(),
      height: Math.max(450, window.innerHeight - 360),
    })

    let mainSeries
    switch (chartType) {
      // --- Bar types ---
      case 'ohlc':
        mainSeries = chart.addSeries(BarSeries, {
          upColor, downColor, openVisible: true, thinBars: false,
        })
        break
      case 'hlc':
        mainSeries = chart.addSeries(BarSeries, {
          upColor, downColor, openVisible: false, thinBars: false,
        })
        break
      case 'highlow':
        mainSeries = chart.addSeries(BarSeries, {
          upColor, downColor, openVisible: false, thinBars: true,
        })
        break

      // --- Candlestick types ---
      case 'candlestick':
        mainSeries = chart.addSeries(CandlestickSeries, {
          upColor, downColor,
          borderUpColor: borderUpColor || upColor, borderDownColor: borderDownColor || downColor,
          wickUpColor: upColor, wickDownColor: downColor,
        })
        break
      case 'candlestick-trend':
        mainSeries = chart.addSeries(CandlestickSeries, {
          upColor, downColor,
          borderUpColor: borderUpColor || upColor, borderDownColor: borderDownColor || downColor,
          wickUpColor: upColor, wickDownColor: downColor,
        })
        break
      case '3d-candlestick':
        mainSeries = chart.addSeries(CandlestickSeries, {
          upColor, downColor,
          borderUpColor: '#ffffff40', borderDownColor: '#ffffff40',
          wickUpColor: upColor, wickDownColor: downColor,
        })
        break
      case 'hollow':
        mainSeries = chart.addSeries(CandlestickSeries, {
          upColor: bgColor, downColor: bgColor,
          borderUpColor: borderUpColor || upColor, borderDownColor: borderDownColor || downColor,
          wickUpColor: upColor, wickDownColor: downColor,
        })
        break
      case 'candlestick-flat':
        mainSeries = chart.addSeries(CandlestickSeries, {
          upColor, downColor,
          borderUpColor: borderUpColor || upColor, borderDownColor: borderDownColor || downColor,
          wickUpColor: '#888', wickDownColor: '#888',
        })
        break

      // --- Line types ---
      case 'line':
        mainSeries = chart.addSeries(LineSeries, { color: upColor, lineWidth: 2 })
        break
      case 'line-shaded':
        mainSeries = chart.addSeries(AreaSeries, {
          topColor: upColor + '60', bottomColor: upColor + '05',
          lineColor: upColor, lineWidth: 2,
        })
        break
      case 'line-gradient':
        mainSeries = chart.addSeries(AreaSeries, {
          topColor: upColor + '80', bottomColor: 'transparent',
          lineColor: upColor, lineWidth: 2,
        })
        break
      case 'square-line':
        mainSeries = chart.addSeries(LineSeries, {
          color: upColor, lineWidth: 2, lineType: 1,
        })
        break
      case 'square-line-shaded':
        mainSeries = chart.addSeries(AreaSeries, {
          topColor: upColor + '60', bottomColor: upColor + '05',
          lineColor: upColor, lineWidth: 2, lineType: 1,
        })
        break
      case 'square-line-gradient':
        mainSeries = chart.addSeries(AreaSeries, {
          topColor: upColor + '80', bottomColor: 'transparent',
          lineColor: upColor, lineWidth: 2, lineType: 1,
        })
        break

      default:
        mainSeries = chart.addSeries(CandlestickSeries, {
          upColor, downColor,
          borderUpColor: upColor, borderDownColor: downColor,
          wickUpColor: upColor, wickDownColor: downColor,
        })
    }

    chartRef.current = chart
    seriesRef.current = mainSeries
    indicatorSeriesRef.current = []
    gexPriceLinesRef.current = []
    srPriceLinesRef.current = []
    isFirstDataRef.current = true

    // Show crosshair marker on indicator lines only when cursor is within 2px
    const markerState = new Map()
    chart.subscribeCrosshairMove((param) => {
      for (const entry of indicatorSeriesRef.current) {
        const { series: indSeries } = entry
        let shouldShow = false
        const seriesData = param.seriesData?.get(indSeries)
        if (seriesData && seriesData.value !== undefined && param.point?.y !== undefined) {
          const indY = indSeries.priceToCoordinate(seriesData.value)
          if (indY !== null) {
            shouldShow = Math.abs(param.point.y - indY) < 2
          }
        }
        if (markerState.get(indSeries) !== shouldShow) {
          markerState.set(indSeries, shouldShow)
          indSeries.applyOptions({ crosshairMarkerVisible: shouldShow })
        }
      }
    })

    chart.subscribeClick((param) => {
      if (!param.time || !trendStatesRef.current || drawingToolRef.current) return
      setTrendColorActive(prev => !prev)
    })

    const handleResize = () => {
      if (chartContainerRef.current) {
        chart.applyOptions({
          width: getInnerWidth(),
          height: Math.max(450, window.innerHeight - 360),
        })
      }
    }

    window.addEventListener('resize', handleResize)
    // Track container size too — toggling siblings like the Trend Logic table
    // changes the chart's available width without firing a window resize event.
    const containerResizeObs = new ResizeObserver(handleResize)
    containerResizeObs.observe(chartContainerRef.current)

    return () => {
      window.removeEventListener('resize', handleResize)
      containerResizeObs.disconnect()
      const range = chart.timeScale().getVisibleRange()
      savedRangeRef.current = range
      try {
        if (range) localStorage.setItem(`chartRange_${symbol}`, JSON.stringify(range))
        else localStorage.removeItem(`chartRange_${symbol}`)
      } catch { /* noop */ }
      chart.remove()
    }
  }, [chartType, bgColor, timezone])

  // Update data in-place without recreating the chart
  useEffect(() => {
    const chart = chartRef.current
    const mainSeries = seriesRef.current
    if (!chart || !mainSeries) return

    dataRef.current = parsedData

    const isLineType = ['line', 'square-line', 'line-shaded', 'line-gradient', 'square-line-shaded', 'square-line-gradient'].includes(chartType)
    const isTrend = chartType === 'candlestick-trend'

    // Trend-logic states are computed up-front so the candle setData below can
    // override per-bar colors before the chart paints. The EMA lines and the
    // last-bar EMA snapshot used by the live-tick path are produced as a side
    // effect of the same indicator computation in the loop below.
    const trendIndicator = activeIndicators.includes('trend-logic')
      ? resolveIndicator('trend-logic', indicatorOverrides)
      : null
    const trendResult = trendIndicator ? computeIndicator(trendIndicator, parsedData) : null
    const trendStates = trendResult?.states || null
    trendStatesRef.current = trendStates
    if (trendResult) {
      const fastArr = trendResult.fast.data
      const slowArr = trendResult.slow.data
      const lastFast = fastArr.length ? fastArr[fastArr.length - 1].value : null
      const lastSlow = slowArr.length ? slowArr[slowArr.length - 1].value : null
      trendLatestRef.current = (lastFast != null && lastSlow != null)
        ? { fast: lastFast, slow: lastSlow }
        : null
    } else {
      trendLatestRef.current = null
    }

    const colorForState = (state) => {
      if (state === 'bullish') return TREND_COLORS.bullish
      if (state === 'bearish') return TREND_COLORS.bearish
      if (state === 'neutral') return TREND_COLORS.neutral
      return null
    }

    if (isLineType) {
      mainSeries.setData(parsedData.map(d => ({ time: d.time, value: d.close })))
    } else if (trendStates) {
      // Only color bars if the user has clicked to activate trend coloring.
      if (trendColorActiveRef.current) {
        const colored = parsedData.map((d, i) => {
          const c = colorForState(trendStates[i])
          if (!c) return d
          return { ...d, color: c, borderColor: c, wickColor: c }
        })
        mainSeries.setData(colored)
      } else {
        mainSeries.setData(parsedData)
      }
    } else if (isTrend) {
      const trendData = parsedData.map((d, i) => {
        const prev = i > 0 ? parsedData[i - 1].close : d.open
        const isUp = d.close >= prev
        return {
          ...d,
          color: isUp ? upColor : downColor,
          borderColor: isUp ? (borderUpColor || upColor) : (borderDownColor || downColor),
          wickColor: isUp ? upColor : downColor,
        }
      })
      mainSeries.setData(trendData)
    } else {
      mainSeries.setData(parsedData)
    }

    // Update indicator series data
    // Remove old indicator series and recreate with new data
    for (const entry of indicatorSeriesRef.current) {
      chart.removeSeries(entry.series)
    }
    indicatorSeriesRef.current = []

    for (const pl of srPriceLinesRef.current) mainSeries.removePriceLine(pl)
    srPriceLinesRef.current = []
    for (const pl of ivPriceLinesRef.current) mainSeries.removePriceLine(pl)
    ivPriceLinesRef.current = []
    let zonesResult = null
    let ivResult = null

    for (const indId of activeIndicators) {
      const indicator = resolveIndicator(indId, indicatorOverrides)
      if (!indicator) continue
      const context = indId === 'sr-zones'
        ? { extraLevels: chartExtraLevels(parsedData, gexLevels, gexUseEtfStrike, srTickVolume) }
        : indId === 'iv-walls' ? { ivWalls: ivWallInputs } : undefined
      const result = indId === 'trend-logic' ? trendResult : computeIndicator(indicator, parsedData, context)
      if (!result) continue

      if (result.type === 'volume') {
        const series = chart.addSeries(HistogramSeries, {
          priceFormat: { type: 'volume' },
          priceScaleId: 'volume',
          priceLineVisible: false,
          lastValueVisible: false,
        })
        chart.priceScale('volume').applyOptions({
          scaleMargins: { top: 0.8, bottom: 0 },
        })
        series.setData(result.data)
        indicatorSeriesRef.current.push({ series, data: result.data })
      } else if (result.type === 'line') {
        const series = chart.addSeries(LineSeries, {
          color: result.color,
          lineWidth: 1.5,
          crosshairMarkerVisible: false,
          priceLineVisible: false,
          lastValueVisible: false,
        })
        series.setData(result.data)
        indicatorSeriesRef.current.push({ series, data: result.data })
      } else if (result.type === 'bb') {
        for (const band of [result.upper, result.middle, result.lower]) {
          const series = chart.addSeries(LineSeries, {
            color: band.color,
            lineWidth: band === result.middle ? 1.5 : 1,
            lineStyle: band === result.middle ? 0 : 2,
            crosshairMarkerVisible: false,
            priceLineVisible: false,
            lastValueVisible: false,
          })
          series.setData(band.data)
          indicatorSeriesRef.current.push({ series, data: band.data })
        }
      } else if (result.type === 'levels') {
        for (const line of result.lines) {
          const series = chart.addSeries(LineSeries, {
            color: line.color,
            lineWidth: 1,
            lineStyle: line.style || 0,
            title: line.label,
            crosshairMarkerVisible: false,
            priceLineVisible: false,
            lastValueVisible: true,
          })
          series.setData(line.data)
          indicatorSeriesRef.current.push({ series, data: line.data })
        }
      } else if (result.type === 'iv-walls') {
        ivResult = result
        for (const line of result.lines) {
          const series = chart.addSeries(LineSeries, {
            color: line.color,
            lineWidth: line.width || 1,
            lineStyle: line.style || 0,
            title: line.label,
            crosshairMarkerVisible: false,
            priceLineVisible: false,
            lastValueVisible: true,
          })
          series.setData(line.data)
          indicatorSeriesRef.current.push({ series, data: line.data })
        }
        // A trade still open on the latest session gets its stop and target on the price scale.
        const open = result.signals.filter(sg => sg.exitKind === 'open').at(-1)
        if (open) {
          for (const [price, color, title] of [[open.stop, downColor, 'IV stop'], [open.target, upColor, 'IV target']]) {
            ivPriceLinesRef.current.push(mainSeries.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title }))
          }
        }
      } else if (result.type === 'zones') {
        zonesResult = result
        for (const z of result.zones) {
          const tags = [z.touches ? `${z.touches}×` : null, ...z.labels].filter(Boolean).join('+')
          const pl = mainSeries.createPriceLine({
            price: z.mid,
            color: ZONE_SIDE_COLORS[z.side],
            lineVisible: false,
            axisLabelVisible: true,
            title: `${z.side} ${z.score.toFixed(1)}${tags ? ` ${tags}` : ''}`,
          })
          srPriceLinesRef.current.push(pl)
        }
      } else if (result.type === 'trend-logic') {
        for (const line of [result.fast, result.slow]) {
          const series = chart.addSeries(LineSeries, {
            color: line.color,
            lineWidth: 1.5,
            crosshairMarkerVisible: false,
            priceLineVisible: false,
            lastValueVisible: false,
          })
          series.setData(line.data)
          indicatorSeriesRef.current.push({ series, data: line.data })
        }
      }
    }

    setSrZones(zonesResult)

    // IV-wall entries and exits as series markers (one plugin per main series; the chart rebuilds it on
    // chart-type changes).
    if (ivMarkersRef.current && ivMarkersRef.current.series !== mainSeries) ivMarkersRef.current = null
    const ivMarkers = []
    for (const sg of ivResult?.signals || []) {
      const entryBar = parsedData[sg.entryIndex]
      if (entryBar) {
        ivMarkers.push({
          time: entryBar.time,
          position: sg.side > 0 ? 'belowBar' : 'aboveBar',
          shape: sg.side > 0 ? 'arrowUp' : 'arrowDown',
          color: sg.side > 0 ? upColor : downColor,
          text: sg.side > 0 ? 'IV long' : 'IV short',
        })
      }
      const exitBar = sg.exitKind !== 'open' ? parsedData[sg.exitIndex] : null
      if (exitBar) {
        ivMarkers.push({
          time: exitBar.time,
          position: sg.side > 0 ? 'aboveBar' : 'belowBar',
          shape: 'circle',
          color: sg.r > 0 ? upColor : downColor,
          text: `${sg.r >= 0 ? '+' : ''}${sg.r.toFixed(1)}R ${sg.exitKind}`,
        })
      }
    }
    ivMarkers.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
    if (ivMarkers.length || ivMarkersRef.current) {
      if (!ivMarkersRef.current) ivMarkersRef.current = { series: mainSeries, api: createSeriesMarkers(mainSeries, []) }
      ivMarkersRef.current.api.setMarkers(ivMarkers)
    }
    // Report to the page only on change: in tick-bar mode the data prop is rebuilt every render, and an
    // unconditional callback would re-render the page, rebuild the data and loop.
    const ivSig = ivResult
      ? JSON.stringify([[...ivResult.sessions.values()].at(-1), ivResult.params, ivResult.signalsOk,
          ivResult.liveSymbol, ivResult.since, ivResult.errors,
          ivResult.signals.map(sg => [sg.date, sg.wall, sg.exitKind, +sg.r.toFixed(4)])])
      : null
    if (ivSig !== ivSigRef.current) {
      ivSigRef.current = ivSig
      onIvWallsRef.current?.(ivResult)
    }

    // Remove old GEX price lines before adding new ones
    for (const pl of gexPriceLinesRef.current) {
      mainSeries.removePriceLine(pl)
    }
    gexPriceLinesRef.current = []

    if (gexLevels && gexLevels.levels && activeIndicators.includes('gex')) {
      for (const level of gexLevels.levels) {
        const price = gexLevelPrice(level, gexLevels, gexUseEtfStrike)
        if (!Number.isFinite(price)) continue
        const color = GEX_COLORS[level.label] || '#ffffff'
        const isKey = level.label === 'call_wall' || level.label === 'put_wall'
        const labelName = GEX_LABELS[level.label] || level.label
        const gexVal = level.gex != null ? ` ${(level.gex / 1e6).toFixed(1)}M` : ''
        const pl = mainSeries.createPriceLine({
          price,
          color,
          lineWidth: isKey ? 2 : 1,
          lineStyle: level.label === 'zero_gamma' ? 2 : 0,
          axisLabelVisible: true,
          title: `${labelName}${gexVal}`,
        })
        gexPriceLinesRef.current.push(pl)
      }
    }

    // On first data load, restore saved range or fit content
    if (isFirstDataRef.current) {
      isFirstDataRef.current = false
      if (savedRangeRef.current) {
        chart.timeScale().setVisibleRange(savedRangeRef.current)
      } else {
        chart.timeScale().fitContent()
      }
    }
  }, [parsedData, activeIndicators, indicatorOverrides, gexLevels, gexUseEtfStrike, chartType, upColor, downColor, borderUpColor, borderDownColor, srTickVolume, ivWallInputs])

  // Delta bubbles and per-session POC/HVN/LVN, from trade prints only.
  const showBubbles = activeIndicators.includes('delta-bubbles')
  const showNodes = activeIndicators.includes('tick-nodes')
  const orderFlow = useMemo(() => {
    if (!tickVolume || (!showBubbles && !showNodes)) return null
    const bubbleInd = resolveIndicator('delta-bubbles', indicatorOverrides)
    const nodeInd = resolveIndicator('tick-nodes', indicatorOverrides)
    return {
      bubbles: showBubbles ? deltaBubbles(parsedData, tickVolume, { minPct: bubbleInd.minPct }) : null,
      buyColor: bubbleInd.color,
      maxRadius: bubbleInd.maxRadius,
      sessions: showNodes
        ? sessionNodes(parsedData, tickVolume, { rows: nodeInd.rows, maxHvn: nodeInd.maxHvn, zonePct: nodeInd.zonePct })
        : [],
      showZones: nodeInd.zones !== 'off',
      pocColor: nodeInd.color,
    }
  }, [parsedData, tickVolume, showBubbles, showNodes, indicatorOverrides])

  // Declared after the chart is created so a rebuilt chart is the one subscribed to.
  useEffect(() => {
    const canvas = orderFlowCanvasRef.current
    const chart = chartRef.current
    const series = seriesRef.current
    if (!canvas || !chart || !series || !orderFlow) {
      if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
      return
    }
    // Crosshair point, relative to the pane.
    let pointer = null
    // Pane box, re-measured only on layout changes (resize, scroll, zoom).
    let box = null
    // Bubbles drawn by the last paint ({x, y, r, b}), the one hovered then, and
    // the price range it was drawn at: a crosshair move repaints only when the
    // hovered bubble or the price scale (e.g. dragged) changed since.
    let hits = []
    let hovered = null
    let paintedRange = null
    let frame = 0

    const priceRangeKey = () => {
      const r = series.priceScale().getVisibleRange()
      return r ? `${r.from}:${r.to}` : ''
    }
    const hitAt = (p) => {
      if (!p || !box) return null
      const px = box.left + p.x, py = box.top + p.y
      let hit = null
      for (const h of hits) if ((px - h.x) ** 2 + (py - h.y) ** 2 <= h.r * h.r) hit = h
      return hit
    }

    const drawOrderFlow = () => {
      frame = 0
      const container = chartContainerRef.current
      if (!container) return
      const ctx = fitCanvas(canvas, container)
      if (!box) box = paneBox(container)
      const { left: chartLeft, right: chartRight, top: chartTop, bottom: chartBottom } = box
      paintedRange = priceRangeKey()
      hits = []

      // Chart coordinates are relative to the pane, which sits inside the
      // container's padding; this canvas covers the whole container.
      const timeScale = chart.timeScale()
      const xAt = (time) => {
        const x = timeScale.timeToCoordinate(time)
        return x === null ? null : chartLeft + x
      }
      const yAt = (price) => {
        const y = series.priceToCoordinate(price)
        return y === null ? null : chartTop + y
      }
      ctx.save()
      ctx.beginPath()
      ctx.rect(chartLeft, chartTop, chartRight - chartLeft, chartBottom - chartTop)
      ctx.clip()
      ctx.font = `10px ${chartFontFamily()}`

      // Each session's nodes span its own bars; the latest session's carry on
      // to the right edge, since price tends to come back to them.
      const lastSession = orderFlow.sessions.length - 1
      orderFlow.sessions.forEach((s, si) => {
        const x1 = xAt(s.startTime)
        const x2 = xAt(s.endTime)
        if (x1 === null || x2 === null) return
        // Zones sit behind the lines, translucent.
        if (orderFlow.showZones) {
          ctx.lineWidth = 0.5
          ctx.setLineDash([])
          for (const z of s.zones) {
            const yHi = yAt(z.hi), yLo = yAt(z.lo)
            if (yHi === null || yLo === null) continue
            const c = z.kind === 'poc' ? orderFlow.pocColor : NODE_COLORS[z.kind]
            const top = Math.min(yHi, yLo)
            const h = Math.max(1, Math.abs(yLo - yHi))
            ctx.fillStyle = rgba(c, 0.14)
            ctx.fillRect(x1, top, x2 - x1, h)
            ctx.strokeStyle = rgba(c, 0.4)
            ctx.strokeRect(x1, top, x2 - x1, h)
            if (si === lastSession && x2 < chartRight) {
              ctx.fillStyle = rgba(c, 0.06)
              ctx.fillRect(x2, top, chartRight - x2, h)
            }
          }
        }
        const lines = [
          ...s.lvn.map(price => ({ price, label: 'LVN', color: NODE_COLORS.lvn, width: 1, dash: [4, 3] })),
          ...s.hvn.map(price => ({ price, label: 'HVN', color: NODE_COLORS.hvn, width: 1, dash: [] })),
          { price: s.poc, label: 'POC', color: orderFlow.pocColor, width: 2, dash: [] },
        ]
        for (const l of lines) {
          const y = yAt(l.price)
          if (y === null) continue
          ctx.strokeStyle = l.color
          ctx.lineWidth = l.width
          ctx.setLineDash(l.dash)
          ctx.beginPath()
          ctx.moveTo(x1, y)
          ctx.lineTo(x2, y)
          ctx.stroke()
          if (si === lastSession && x2 < chartRight) {
            ctx.strokeStyle = rgba(l.color, 0.45)
            ctx.setLineDash([2, 4])
            ctx.beginPath()
            ctx.moveTo(x2, y)
            ctx.lineTo(chartRight, y)
            ctx.stroke()
          }
          ctx.fillStyle = l.color
          ctx.fillText(l.label, Math.max(chartLeft, x1) + 2, y - 3)
        }
      })
      ctx.setLineDash([])

      // Bubble area tracks |delta|, so radius goes with its square root.
      if (orderFlow.bubbles) {
        const { bubbles, maxAbs } = orderFlow.bubbles
        const minR = 3
        const maxR = Math.max(minR, orderFlow.maxRadius || 18)
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        for (const b of bubbles) {
          const x = xAt(b.time)
          const y = yAt(b.price)
          if (x === null || y === null) continue
          const r = minR + (maxR - minR) * Math.sqrt(Math.abs(b.delta) / maxAbs)
          const hex = b.delta > 0 ? orderFlow.buyColor : SELL_BUBBLE_COLOR
          ctx.beginPath()
          ctx.arc(x, y, r, 0, Math.PI * 2)
          ctx.fillStyle = rgba(hex, 0.35)
          ctx.fill()
          ctx.strokeStyle = rgba(hex, 0.9)
          ctx.lineWidth = 1
          ctx.stroke()
          if (r >= 12) {
            ctx.fillStyle = '#fff'
            ctx.fillText(formatDelta(b.delta), x, y)
          }
          hits.push({ x, y, r, b })
        }
        ctx.textAlign = 'start'
        ctx.textBaseline = 'alphabetic'
      }
      const hover = hitAt(pointer)
      hovered = hover?.b ?? null
      if (hover) {
        const text = `Δ ${formatDelta(hover.b.delta)}  ·  vol ${hover.b.volume.toLocaleString()}  @ ${hover.b.price.toFixed(2)}${TICK_SOURCE === 'real' ? '' : '  ·  simulated'}`
        ctx.font = `11px ${chartFontFamily()}`
        const w = ctx.measureText(text).width + 12
        const bx = Math.min(hover.x + hover.r + 6, chartRight - w)
        const by = Math.max(chartTop, hover.y - 10)
        ctx.fillStyle = CHART_CHROME.tooltipBg
        ctx.fillRect(bx, by, w, 20)
        ctx.fillStyle = CHART_CHROME.ink
        ctx.fillText(text, bx + 6, by + 14)
      }
      ctx.restore()
    }

    // At most one paint per frame, however many triggers fire.
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(drawOrderFlow)
    }
    const relayout = () => {
      box = null
      schedule()
    }
    const onCrosshairMove = (param) => {
      pointer = param.point ?? null
      if ((hitAt(pointer)?.b ?? null) !== hovered || priceRangeKey() !== paintedRange) schedule()
    }

    drawOrderFlow()

    chart.timeScale().subscribeVisibleLogicalRangeChange(relayout)
    chart.subscribeCrosshairMove(onCrosshairMove)
    const resizeObs = new ResizeObserver(relayout)
    resizeObs.observe(chartContainerRef.current)
    chartContainerRef.current.addEventListener('wheel', relayout, { passive: true })

    return () => {
      cancelAnimationFrame(frame)
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(relayout)
      chart.unsubscribeCrosshairMove(onCrosshairMove)
      resizeObs.disconnect()
      chartContainerRef.current?.removeEventListener('wheel', relayout)
    }
  }, [orderFlow, chartType, bgColor, timezone])

  // Merge the live tick into the developing bar via mainSeries.update().
  // Deliberately depends ONLY on livePrice so a tick doesn't re-run setData
  // or rebuild indicators — that would flicker and burn CPU. When the next
  // confirmed bar arrives through /since, the main setData effect rewrites
  // the last bar authoritatively, and the next livePrice tick updates that
  // new bar. Volume stays untouched because a single tick price can't be
  // turned into a reliable volume estimate.
  useEffect(() => {
    const mainSeries = seriesRef.current
    const bars = dataRef.current
    if (!mainSeries || !bars?.length || livePrice == null) return
    const last = bars[bars.length - 1]
    if (last?.time == null || (typeof last.time === 'number' && !Number.isFinite(last.time))) return

    // Reject obvious bad ticks (stale price, zero, wrong-symbol quote).
    // A single 3s live tick shouldn't move more than ~1% from the bar's
    // own close on a normal market. If it does, assume yfinance fast_info
    // hiccuped and skip this update — the next tick will self-correct.
    if (!(last.close > 0) || Math.abs(livePrice - last.close) / last.close > 0.01) return

    const isLineType = ['line', 'square-line', 'line-shaded', 'line-gradient', 'square-line-shaded', 'square-line-gradient'].includes(chartType)
    try {
      if (isLineType) {
        mainSeries.update({ time: last.time, value: livePrice })
      } else {
        const merged = {
          ...last,
          high: Math.max(last.high, livePrice),
          low: Math.min(last.low, livePrice),
          close: livePrice,
        }
        const trendSnap = trendLatestRef.current
        if (trendSnap && trendColorActiveRef.current) {
          // Use the last bar's EMA snapshot — 1 tick of drift on a 200 EMA is
          // negligible, and recomputing the full pass each tick is wasteful.
          let state
          if (trendSnap.fast > trendSnap.slow && livePrice > trendSnap.fast) state = 'bullish'
          else if (trendSnap.fast < trendSnap.slow && livePrice < trendSnap.fast) state = 'bearish'
          else state = 'neutral'
          const c = state === 'bullish' ? TREND_COLORS.bullish
            : state === 'bearish' ? TREND_COLORS.bearish
            : TREND_COLORS.neutral
          merged.color = c
          merged.borderColor = c
          merged.wickColor = c
        } else if (chartType === 'candlestick-trend') {
          const prev = bars.length > 1 ? bars[bars.length - 2].close : last.open
          const isUp = livePrice >= prev
          merged.color = isUp ? upColor : downColor
          merged.borderColor = isUp ? (borderUpColor || upColor) : (borderDownColor || downColor)
          merged.wickColor = isUp ? upColor : downColor
        }
        mainSeries.update(merged)
      }
    } catch { /* series not ready / stale ref during chartType swap — skip */ }
  }, [livePrice, chartType, upColor, downColor, borderUpColor, borderDownColor])

  // Apply or remove trend colors when the user clicks to toggle them.
  useEffect(() => {
    trendColorActiveRef.current = trendColorActive
    const mainSeries = seriesRef.current
    const parsedData = dataRef.current
    const trendStates = trendStatesRef.current
    if (!mainSeries || !parsedData?.length) return

    if (trendColorActive && trendStates?.length) {
      const colored = parsedData.map((d, i) => {
        const state = trendStates[i]
        if (!state) return d
        const c = state === 'bullish' ? TREND_COLORS.bullish
          : state === 'bearish' ? TREND_COLORS.bearish
          : TREND_COLORS.neutral
        return { ...d, color: c, borderColor: c, wickColor: c }
      })
      mainSeries.setData(colored)
    } else {
      mainSeries.setData(parsedData)
    }
  }, [trendColorActive])

  // Reset trend coloring when the trend-logic indicator is toggled off.
  useEffect(() => {
    if (!activeIndicators.includes('trend-logic')) {
      setTrendColorActive(false)
    }
  }, [activeIndicators])

  useEffect(() => {
    if (!seriesRef.current) return
    const s = seriesRef.current
    const isLine = ['line', 'square-line'].includes(chartType)
    const isArea = ['line-shaded', 'line-gradient', 'square-line-shaded', 'square-line-gradient'].includes(chartType)
    const isBar = ['ohlc', 'hlc', 'highlow'].includes(chartType)
    const isHollow = chartType === 'hollow'

    if (isLine) {
      s.applyOptions({ color: upColor })
    } else if (isArea) {
      const alpha = chartType.includes('gradient') ? '80' : '60'
      const bottom = chartType.includes('gradient') ? 'transparent' : upColor + '05'
      s.applyOptions({ lineColor: upColor, topColor: upColor + alpha, bottomColor: bottom })
    } else if (isBar) {
      s.applyOptions({ upColor, downColor })
    } else if (isHollow) {
      s.applyOptions({
        upColor: bgColor, downColor: bgColor,
        borderUpColor: borderUpColor || upColor, borderDownColor: borderDownColor || downColor,
        wickUpColor: upColor, wickDownColor: downColor,
      })
    } else if (chartType === '3d-candlestick') {
      s.applyOptions({
        upColor, downColor,
        borderUpColor: '#ffffff40', borderDownColor: '#ffffff40',
        wickUpColor: upColor, wickDownColor: downColor,
      })
    } else if (chartType === 'candlestick-flat') {
      s.applyOptions({
        upColor, downColor,
        borderUpColor: borderUpColor || upColor, borderDownColor: borderDownColor || downColor,
        wickUpColor: '#888', wickDownColor: '#888',
      })
    } else if (['candlestick', 'candlestick-trend'].includes(chartType)) {
      s.applyOptions({
        upColor, downColor,
        borderUpColor: borderUpColor || upColor, borderDownColor: borderDownColor || downColor,
        wickUpColor: upColor, wickDownColor: downColor,
      })
    }
  }, [upColor, downColor, bgColor, borderUpColor, borderDownColor, chartType])

  // Draw all completed drawings + preview on canvas
  useEffect(() => {
    const canvas = drawCanvasRef.current
    const chart = chartRef.current
    const series = seriesRef.current
    if (!canvas || !chart || !series) return

    const renderDrawings = () => {
      const container = chartContainerRef.current
      if (!container) return
      const dpr = window.devicePixelRatio || 1
      canvas.width = container.clientWidth * dpr
      canvas.height = container.clientHeight * dpr
      canvas.style.width = container.clientWidth + 'px'
      canvas.style.height = container.clientHeight + 'px'
      const ctx = canvas.getContext('2d')
      ctx.scale(dpr, dpr)
      ctx.clearRect(0, 0, container.clientWidth, container.clientHeight)

      const containerRect = container.getBoundingClientRect()
      const chartPane = container.querySelector('table td canvas')
      let chartTop = 0, chartBottom = container.clientHeight
      if (chartPane) {
        const paneRect = chartPane.getBoundingClientRect()
        chartTop = Math.max(0, paneRect.top - containerRect.top)
        chartBottom = Math.min(container.clientHeight, paneRect.bottom - containerRect.top)
      }

      const toPixel = (time, price) => {
        const x = chart.timeScale().timeToCoordinate(time)
        const y = series.priceToCoordinate(price)
        return { x, y }
      }

      // Use drag preview for the dragged drawing
      const allDrawings = drawings.map((d, i) =>
        dragRef.current && dragRef.current.index === i ? dragRef.current.current : d
      )
      // Add preview drawing if in progress
      const state = drawingStateRef.current
      if (state.startPoint && previewPoint && drawingTool) {
        allDrawings.push({
          type: drawingTool,
          start: state.startPoint,
          end: previewPoint,
          preview: true,
        })
      }

      for (const d of allDrawings) {
        const drawColor = d.color || '#4A90A4'
        ctx.strokeStyle = d.preview ? 'rgba(79, 195, 247, 0.6)' : drawColor
        ctx.lineWidth = d.preview ? 1 : 1.5
        ctx.setLineDash(d.preview ? [4, 4] : [])

        if (d.type === 'horizontal') {
          const y = series.priceToCoordinate(d.start.price)
          if (y === null) continue
          ctx.beginPath()
          ctx.moveTo(0, y)
          ctx.lineTo(container.clientWidth, y)
          ctx.stroke()
          // Label
          ctx.fillStyle = d.preview ? 'rgba(79, 195, 247, 0.6)' : drawColor
          ctx.font = `11px ${chartFontFamily()}`
          ctx.fillText(d.start.price.toFixed(2), 4, y - 4)
        } else if (d.type === 'trendline' || d.type === 'ray') {
          const p1 = toPixel(d.start.time, d.start.price)
          const p2 = toPixel(d.end.time, d.end.price)
          if (p1.x === null || p1.y === null || p2.x === null || p2.y === null) continue
          ctx.beginPath()
          if (d.type === 'ray') {
            // Extend line to the right edge
            const dx = p2.x - p1.x
            const dy = p2.y - p1.y
            if (dx !== 0) {
              const slope = dy / dx
              const endX = container.clientWidth
              const endY = p1.y + slope * (endX - p1.x)
              ctx.moveTo(p1.x, p1.y)
              ctx.lineTo(endX, endY)
            } else {
              ctx.moveTo(p1.x, 0)
              ctx.lineTo(p1.x, container.clientHeight)
            }
          } else {
            ctx.moveTo(p1.x, p1.y)
            ctx.lineTo(p2.x, p2.y)
          }
          ctx.stroke()
        } else if (d.type === 'rectangle') {
          const p1 = toPixel(d.start.time, d.start.price)
          const p2 = toPixel(d.end.time, d.end.price)
          if (p1.x === null || p1.y === null || p2.x === null || p2.y === null) continue
          const x = Math.min(p1.x, p2.x)
          const y = Math.min(p1.y, p2.y)
          const w = Math.abs(p2.x - p1.x)
          const h = Math.abs(p2.y - p1.y)
          ctx.fillStyle = d.preview ? 'rgba(79, 195, 247, 0.08)' : (drawColor + '20')
          ctx.fillRect(x, y, w, h)
          ctx.strokeRect(x, y, w, h)
        } else if (d.type === 'rect-ray') {
          const p1 = toPixel(d.start.time, d.start.price)
          const y1 = series.priceToCoordinate(d.start.price)
          const y2 = series.priceToCoordinate(d.end.price)
          if (p1.x === null || y1 === null || y2 === null) continue
          const x = p1.x
          const y = Math.min(y1, y2)
          const h = Math.abs(y2 - y1)
          const w = container.clientWidth - x
          ctx.fillStyle = d.preview ? 'rgba(79, 195, 247, 0.08)' : (drawColor + '20')
          ctx.fillRect(x, y, w, h)
          ctx.strokeRect(x, y, w, h)
        } else if (d.type === 'volume-profile') {
          const x1 = chart.timeScale().timeToCoordinate(d.start.time)
          const x2 = chart.timeScale().timeToCoordinate(d.end.time)
          if (x1 === null || x2 === null) continue
          const leftX = Math.min(x1, x2)
          const rightX = Math.max(x1, x2)
          const rangeWidth = rightX - leftX

          // Draw time-range boundary lines
          ctx.beginPath()
          ctx.setLineDash([4, 4])
          ctx.strokeStyle = d.preview ? 'rgba(79, 195, 247, 0.4)' : (drawColor + '60')
          ctx.moveTo(leftX, 0); ctx.lineTo(leftX, container.clientHeight)
          ctx.moveTo(rightX, 0); ctx.lineTo(rightX, container.clientHeight)
          ctx.stroke()
          ctx.setLineDash([])

          // Filter chart data to the selected time range
          const tMin = Math.min(d.start.time, d.end.time)
          const tMax = Math.max(d.start.time, d.end.time)
          const rangeBars = dataRef.current.filter(b => b.time >= tMin && b.time <= tMax && b.volume > 0)

          if (rangeBars.length > 0) {
            const vpResult = computeVolumeProfile(rangeBars, 4, tickVolume)
            if (vpResult) {
              const { buckets: vpBuckets, maxVol: vpMaxVol } = vpResult
              const pocBucket = vpBuckets.reduce((max, b) => b.volume > max.volume ? b : max, vpBuckets[0])
              const va = computeValueArea(vpBuckets, 0.7)
              const maxBarWidth = rangeWidth

              ctx.save()
              ctx.beginPath()
              ctx.rect(leftX, chartTop, rangeWidth, chartBottom - chartTop)
              ctx.clip()

              for (let bi = 0; bi < vpBuckets.length; bi++) {
                const bucket = vpBuckets[bi]
                if (bucket.volume === 0) continue
                const yTop = series.priceToCoordinate(bucket.priceTop)
                const yBottom = series.priceToCoordinate(bucket.priceBottom)
                if (yTop === null || yBottom === null) continue

                const barH = Math.abs(yBottom - yTop)
                const barW = (bucket.volume / vpMaxVol) * maxBarWidth
                const bx = leftX

                const isPOC = bucket === pocBucket
                const inVA = va && bi >= va.lo && bi <= va.hi

                if (d.preview) {
                  ctx.fillStyle = isPOC ? 'rgba(79, 195, 247, 0.35)' : 'rgba(79, 195, 247, 0.15)'
                  ctx.strokeStyle = 'rgba(79, 195, 247, 0.5)'
                } else if (isPOC) {
                  ctx.fillStyle = '#ff1744' + '80'
                  ctx.strokeStyle = '#ff1744' + 'cc'
                } else if (inVA) {
                  ctx.fillStyle = drawColor + '50'
                  ctx.strokeStyle = drawColor + '70'
                } else {
                  ctx.fillStyle = 'rgba(136,136,136,0.2)'
                  ctx.strokeStyle = 'rgba(136,136,136,0.35)'
                }
                ctx.lineWidth = isPOC ? 1 : 0.5
                ctx.fillRect(bx, Math.min(yTop, yBottom), barW, Math.max(barH, 1))
                ctx.strokeRect(bx, Math.min(yTop, yBottom), barW, Math.max(barH, 1))
              }

              ctx.restore()
            }
          }
        }
      }

      // Draw handles for hovered or dragged drawing
      const activeIdx = dragRef.current?.index ?? hoveredIdxRef.current
      if (activeIdx !== null && activeIdx >= 0 && activeIdx < allDrawings.length) {
        const activeDraw = allDrawings[activeIdx]
        if (activeDraw && !activeDraw.preview) {
          const handles = getDrawingHandles(activeDraw, toPixel, series, container.clientWidth)
          ctx.setLineDash([])
          for (const h of handles) {
            ctx.beginPath()
            ctx.arc(h.x, h.y, HANDLE_RADIUS, 0, Math.PI * 2)
            ctx.fillStyle = '#ffffff'
            ctx.fill()
            ctx.strokeStyle = activeDraw.color || '#4A90A4'
            ctx.lineWidth = 2
            ctx.stroke()
          }
        }
      }
    }

    renderFnRef.current = renderDrawings
    renderDrawings()

    chart.timeScale().subscribeVisibleLogicalRangeChange(renderDrawings)
    const resizeObs = new ResizeObserver(renderDrawings)
    resizeObs.observe(chartContainerRef.current)
    const container = chartContainerRef.current
    container.addEventListener('wheel', renderDrawings, { passive: true })
    container.addEventListener('mousemove', renderDrawings, { passive: true })

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(renderDrawings)
      resizeObs.disconnect()
      container.removeEventListener('wheel', renderDrawings)
      container.removeEventListener('mousemove', renderDrawings)
    }
  }, [drawings, previewPoint, drawingTool, tickVolume])

  const getPointFromEvent = (e) => {
    const chart = chartRef.current
    const series = seriesRef.current
    if (!chart || !series) return null

    const rect = chartContainerRef.current.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top

    let time = chart.timeScale().coordinateToTime(x)
    const price = series.coordinateToPrice(y)
    if (price === null) return null

    // When clicking past the chart area (e.g. over volume profile),
    // fall back to the last visible bar's time
    if (time === null) {
      const range = chart.timeScale().getVisibleLogicalRange()
      if (range) {
        time = chart.timeScale().coordinateToTime(
          chart.timeScale().logicalToCoordinate(Math.floor(range.to))
        )
      }
    }

    return { time, price, pixelX: x }
  }

  const handleDrawingClick = (e) => {
    if (!drawingTool) return
    const point = getPointFromEvent(e)
    if (!point) return

    if (drawingTool === 'horizontal') {
      onDrawingComplete({ type: 'horizontal', start: point, end: point })
      return
    }

    // For non-horizontal tools, we need a valid time
    if (point.time === null) return

    const state = drawingStateRef.current
    if (!state.startPoint) {
      state.startPoint = point
    } else {
      onDrawingComplete({
        type: drawingTool,
        start: state.startPoint,
        end: point,
      })
      state.startPoint = null
      setPreviewPoint(null)
    }
  }

  const handleDrawingMouseMove = (e) => {
    if (!drawingTool || !drawingStateRef.current.startPoint) return
    const point = getPointFromEvent(e)
    if (!point) return
    if (point.time === null) return

    setPreviewPoint({ time: point.time, price: point.price })
  }

  // Reset drawing state when tool changes
  useEffect(() => {
    drawingStateRef.current.startPoint = null
    setPreviewPoint(null)
  }, [drawingTool])

  // Hover detection, drag, and double-click on drawings
  useEffect(() => {
    const container = chartContainerRef.current
    if (!container || drawingTool) {
      // Clear hover when tool is active
      if (hoveredIdxRef.current !== null) {
        hoveredIdxRef.current = null
        renderFnRef.current?.()
      }
      return
    }
    if (drawings.length === 0) return

    const getChartCoords = (e) => {
      const chart = chartRef.current
      const series = seriesRef.current
      if (!chart || !series) return null
      const rect = container.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      let time = chart.timeScale().coordinateToTime(mx)
      const price = series.coordinateToPrice(my)
      return { mx, my, time, price }
    }

    const toPixel = (time, price) => {
      const chart = chartRef.current
      const series = seriesRef.current
      if (!chart || !series) return { x: null, y: null }
      return {
        x: chart.timeScale().timeToCoordinate(time),
        y: series.priceToCoordinate(price),
      }
    }

    const getSeries = () => seriesRef.current

    const findDrawingAt = (mx, my) => {
      const series = getSeries()
      if (!series) return { index: null, onHandle: null }
      for (let i = drawings.length - 1; i >= 0; i--) {
        const d = drawings[i]
        const handles = getDrawingHandles(d, toPixel, series, container.clientWidth)
        const h = hitTestHandle(handles, mx, my)
        if (h) return { index: i, onHandle: h }
        if (hitTestBody(d, mx, my, toPixel, series, container.clientWidth))
          return { index: i, onHandle: null }
      }
      return { index: null, onHandle: null }
    }

    const onMouseMove = (e) => {
      const coords = getChartCoords(e)
      if (!coords) return

      // --- Active drag ---
      if (dragRef.current) {
        const drag = dragRef.current
        const { time, price } = coords
        if (price === null) return
        const orig = drag.original
        const newD = { ...drag.current, start: { ...drag.current.start }, end: { ...drag.current.end } }

        if (drag.handle === 'body') {
          const dPrice = price - drag.startPrice
          if (orig.type === 'horizontal') {
            newD.start.price = orig.start.price + dPrice
            newD.end.price = orig.end.price + dPrice
          } else {
            // Time delta: compute pixel delta and convert
            const chart = chartRef.current
            if (!chart || time === null || drag.startTime === null) {
              newD.start.price = orig.start.price + dPrice
              newD.end.price = orig.end.price + dPrice
            } else {
              const dTime = time - drag.startTime
              newD.start.time = orig.start.time + dTime
              newD.end.time = orig.end.time + dTime
              newD.start.price = orig.start.price + dPrice
              newD.end.price = orig.end.price + dPrice
            }
          }
        } else if (drag.handle === 'start') {
          if (orig.type === 'horizontal') {
            newD.start.price = price
            newD.end.price = price
          } else {
            newD.start = { time: time || orig.start.time, price }
          }
        } else if (drag.handle === 'end') {
          if (orig.type === 'horizontal') {
            newD.start.price = price
            newD.end.price = price
          } else {
            newD.end = { time: time || orig.end.time, price }
          }
        } else if (drag.handle === 'corner1') {
          // corner1 = (start.time, end.price)
          newD.start = { ...newD.start, time: time || orig.start.time }
          newD.end = { ...newD.end, price }
        } else if (drag.handle === 'corner2') {
          // corner2 = (end.time, start.price)
          newD.end = { ...newD.end, time: time || orig.end.time }
          newD.start = { ...newD.start, price }
        }

        drag.current = newD
        renderFnRef.current?.()
        return
      }

      // --- Hover detection ---
      const { mx, my } = coords
      const { index, onHandle } = findDrawingAt(mx, my)

      if (index !== hoveredIdxRef.current) {
        hoveredIdxRef.current = index
        renderFnRef.current?.()
      }

      if (index !== null) {
        container.style.cursor = onHandle ? 'grab' : 'move'
      } else {
        container.style.cursor = ''
      }
    }

    const onMouseDown = (e) => {
      if (hoveredIdxRef.current === null) return
      const coords = getChartCoords(e)
      if (!coords) return
      const { mx, my, time, price } = coords
      if (price === null) return

      const series = getSeries()
      if (!series) return
      const d = drawings[hoveredIdxRef.current]
      const handles = getDrawingHandles(d, toPixel, series, container.clientWidth)
      const onHandle = hitTestHandle(handles, mx, my)
      const handle = onHandle ? onHandle.id : 'body'

      // For body, confirm we're actually on the drawing
      if (handle === 'body' && !hitTestBody(d, mx, my, toPixel, series, container.clientWidth)) return

      e.preventDefault()
      e.stopPropagation()

      // Disable chart pan/zoom
      const chart = chartRef.current
      if (chart) chart.applyOptions({ handleScroll: false, handleScale: false })

      dragRef.current = {
        index: hoveredIdxRef.current,
        handle,
        startTime: time,
        startPrice: price,
        original: { ...d, start: { ...d.start }, end: { ...d.end } },
        current: { ...d, start: { ...d.start }, end: { ...d.end } },
      }
      container.style.cursor = 'grabbing'
    }

    const onMouseUp = () => {
      if (!dragRef.current) return
      const chart = chartRef.current
      if (chart) chart.applyOptions({ handleScroll: true, handleScale: true })

      onDrawingUpdate(dragRef.current.index, dragRef.current.current)
      dragRef.current = null
      hoveredIdxRef.current = null
      container.style.cursor = ''
      renderFnRef.current?.()
    }

    const onDblClick = (e) => {
      if (drawingTool) return
      const coords = getChartCoords(e)
      if (!coords) return
      const { index } = findDrawingAt(coords.mx, coords.my)
      if (index !== null) {
        setEditingDrawing({ index, x: e.clientX, y: e.clientY })
      }
    }

    container.addEventListener('mousemove', onMouseMove)
    container.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('mouseup', onMouseUp)
    container.addEventListener('dblclick', onDblClick)

    return () => {
      container.removeEventListener('mousemove', onMouseMove)
      container.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('mouseup', onMouseUp)
      container.removeEventListener('dblclick', onDblClick)
      container.style.cursor = ''
    }
  }, [drawings, drawingTool, onDrawingUpdate])

  // Close edit popup on outside click
  const editPopupRef = useRef(null)
  useEffect(() => {
    if (editingDrawing === null) return
    const handleOutside = (e) => {
      if (editPopupRef.current && !editPopupRef.current.contains(e.target)) {
        setEditingDrawing(null)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [editingDrawing])

  // Double-click on volume profile to open color popup
  useEffect(() => {
    const container = chartContainerRef.current
    if (!container || !vpData || !activeIndicators.includes('vpro')) return

    const onDblClick = (e) => {
      const series = seriesRef.current
      if (!series) return
      const rect = container.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const chartPane = container.querySelector('table td canvas')
      let chartLeft = 0
      let chartRight = container.clientWidth
      if (chartPane) {
        const paneRect = chartPane.getBoundingClientRect()
        chartLeft = Math.max(0, paneRect.left - rect.left)
        chartRight = Math.min(container.clientWidth, paneRect.right - rect.left)
      }
      const maxBarWidth = (chartRight - chartLeft) * 0.15
      const { buckets, maxVol } = vpData
      for (const bucket of buckets) {
        if (bucket.volume === 0) continue
        const yTop = series.priceToCoordinate(bucket.priceTop)
        const yBottom = series.priceToCoordinate(bucket.priceBottom)
        if (yTop === null || yBottom === null) continue
        const barWidth = (bucket.volume / maxVol) * maxBarWidth
        const x = vpSideRef.current === 'left' ? chartLeft : chartRight - barWidth
        const yMin = Math.min(yTop, yBottom)
        const yMax = yMin + Math.abs(yBottom - yTop)
        if (mx >= x && mx <= x + barWidth && my >= yMin && my <= yMax) {
          setVpColorPopup({ x: e.clientX, y: e.clientY })
          return
        }
      }
    }

    container.addEventListener('dblclick', onDblClick)
    return () => container.removeEventListener('dblclick', onDblClick)
  }, [vpData, activeIndicators])

  // Close VP color popup on outside click
  useEffect(() => {
    if (vpColorPopup === null) return
    const handleOutside = (e) => {
      if (vpPopupRef.current && !vpPopupRef.current.contains(e.target)) {
        setVpColorPopup(null)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [vpColorPopup])

  const updateVpColor = (key, color) => {
    const next = { ...vpColors, [key]: color }
    setVpColors(next)
    localStorage.setItem('vpColors', JSON.stringify(next))
    // Trigger redraw after ref updates on next tick
    setTimeout(() => vpDrawRef.current?.(), 0)
  }

  return (
    <div ref={chartContainerRef} className="chart-container" style={{ position: 'relative', background: bgColor }}>
      {activeIndicators.includes('sr-zones') && (
        <canvas
          ref={srCanvasRef}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            pointerEvents: 'none',
            zIndex: 1,
          }}
        />
      )}
      {activeIndicators.includes('vpro') && (
        <canvas
          ref={vpCanvasRef}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            pointerEvents: 'none',
            zIndex: 2,
          }}
        />
      )}
      {(showBubbles || showNodes) && (
        <canvas
          ref={orderFlowCanvasRef}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            pointerEvents: 'none',
            zIndex: 2,
          }}
        />
      )}
      <canvas
        ref={drawCanvasRef}
        onClick={handleDrawingClick}
        onMouseMove={handleDrawingMouseMove}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          height: '100%',
          pointerEvents: drawingTool ? 'auto' : 'none',
          cursor: drawingTool ? 'crosshair' : 'default',
          zIndex: 3,
        }}
      />
      {editingDrawing !== null && (
        <div
          ref={editPopupRef}
          className="drawing-edit-popup"
          style={{
            position: 'fixed',
            left: editingDrawing.x + 8,
            top: editingDrawing.y - 20,
          }}
        >
          <div className="drawing-edit-header">
            <span>Color</span>
            <button
              className="drawing-edit-delete"
              onClick={() => {
                onDrawingUpdate(editingDrawing.index, null)
                setEditingDrawing(null)
              }}
            >
              Delete
            </button>
          </div>
          <div className="drawing-color-grid">
            {DRAWING_PRESET_COLORS.map(c => (
              <button
                key={c}
                className={`drawing-color-swatch${drawings[editingDrawing.index]?.color === c ? ' active' : ''}`}
                style={{ background: c }}
                onClick={() => {
                  onDrawingUpdate(editingDrawing.index, { ...drawings[editingDrawing.index], color: c })
                  setEditingDrawing(null)
                }}
              />
            ))}
          </div>
        </div>
      )}
      {vpColorPopup !== null && (
        <div
          ref={vpPopupRef}
          className="drawing-edit-popup"
          style={{
            position: 'fixed',
            left: vpColorPopup.x + 8,
            top: vpColorPopup.y - 20,
          }}
        >
          <div className="drawing-edit-header">
            <span>Value Area</span>
          </div>
          <div className="drawing-color-grid">
            {DRAWING_PRESET_COLORS.map(c => (
              <button
                key={`bar-${c}`}
                className={`drawing-color-swatch${vpColors.bar === c ? ' active' : ''}`}
                style={{ background: c }}
                onClick={() => updateVpColor('bar', c)}
              />
            ))}
          </div>
          <div className="drawing-edit-header" style={{ marginTop: 8 }}>
            <span>Non-Value Area</span>
          </div>
          <div className="drawing-color-grid">
            {DRAWING_PRESET_COLORS.map(c => (
              <button
                key={`nonVa-${c}`}
                className={`drawing-color-swatch${vpColors.nonVa === c ? ' active' : ''}`}
                style={{ background: c }}
                onClick={() => updateVpColor('nonVa', c)}
              />
            ))}
          </div>
          <div className="drawing-edit-header" style={{ marginTop: 8 }}>
            <span>POC Color</span>
          </div>
          <div className="drawing-color-grid">
            {DRAWING_PRESET_COLORS.map(c => (
              <button
                key={`poc-${c}`}
                className={`drawing-color-swatch${vpColors.poc === c ? ' active' : ''}`}
                style={{ background: c }}
                onClick={() => updateVpColor('poc', c)}
              />
            ))}
          </div>
          <div className="drawing-edit-header" style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: '0.85rem', color: 'var(--md-ink)' }}>
              <input
                type="checkbox"
                checked={vaEnabled}
                onChange={(e) => setVaEnabled(e.target.checked)}
                style={{ accentColor: 'var(--md-accent)' }}
              />
              Value Area
            </label>
            <input
              type="range"
              min="0.5"
              max="0.95"
              step="0.05"
              value={vaPct}
              disabled={!vaEnabled}
              onChange={(e) => setVaPct(Number(e.target.value))}
              style={{ width: 60, opacity: vaEnabled ? 1 : 0.4 }}
            />
            <span style={{ fontSize: '0.8rem', color: 'var(--md-muted)', minWidth: 30 }}>{Math.round(vaPct * 100)}%</span>
          </div>
          <div className="drawing-edit-header" style={{ marginTop: 8 }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--md-muted)' }}>
              {vpData?.exactShare > 0
                ? TICK_SOURCE === 'real'
                  ? `Source: ${Math.round(vpData.exactShare * 100)}% tick prints, rest est. from bars`
                  : `Source: ${Math.round(vpData.exactShare * 100)}% simulated prints (demo), rest est. from bars`
                : 'Source: estimated from OHLC bars'}
            </span>
          </div>
          <div className="drawing-edit-header" style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: '0.85rem', color: 'var(--md-ink)' }}>Ticks/Row</span>
            <input
              type="range"
              min="1"
              max="1000"
              step="1"
              value={vpTicksPerRow}
              onChange={(e) => setVpTicksPerRow(Number(e.target.value))}
              style={{ width: 60 }}
            />
            <span style={{ fontSize: '0.8rem', color: 'var(--md-muted)', minWidth: 20 }}>{vpTicksPerRow}</span>
          </div>
          <div className="drawing-edit-header" style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: '0.85rem', color: 'var(--md-ink)' }}>Side</span>
            <button
              onClick={() => {
                const next = vpSide === 'right' ? 'left' : 'right'
                setVpSide(next)
                localStorage.setItem('vpSide', next)
              }}
              style={{
                background: 'var(--md-fill)',
                border: 'none',
                borderRadius: 8,
                color: 'var(--md-ink)',
                fontWeight: 600,
                padding: '4px 10px',
                cursor: 'pointer',
                fontSize: '0.8rem',
              }}
            >
              {vpSide === 'right' ? 'Right' : 'Left'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
