export const DEFAULT_CHART_COLORS = {
  upColor: '#4caf50',
  downColor: '#ff6b6b',
  bgColor: '#1a1a2e',
  borderUpColor: '',
  borderDownColor: '',
}

export const COLOR_PRESETS = [
  { name: 'Green / Red', upColor: '#4caf50', downColor: '#ff6b6b', borderUpColor: '', borderDownColor: '' },
  { name: 'Blue / White', upColor: '#2196f3', downColor: '#ffffff', borderUpColor: '', borderDownColor: '' },
  { name: 'White / Black', upColor: '#ffffff', downColor: '#000000', borderUpColor: '#ffffff', borderDownColor: '#ffffff' },
]

export const CHART_COLORS_STORAGE_KEY = 'candlestick-chart-colors'

export const TIMEZONE_OPTIONS = [
  { label: 'Eastern (ET)', value: 'America/New_York' },
  { label: 'Central (CT)', value: 'America/Chicago' },
  { label: 'Mountain (MT)', value: 'America/Denver' },
  { label: 'Pacific (PT)', value: 'America/Los_Angeles' },
  { label: 'UTC', value: 'UTC' },
]

export const DEFAULT_TIMEZONE = 'America/New_York'
export const TIMEZONE_STORAGE_KEY = 'chart-timezone'

// Chart chrome (not user preferences): axis text, grid, scale borders,
// crosshair and canvas tooltips. Mirrors the --md-* tokens in app/globals.css.
// Grid and borders are translucent so they hold up on any chosen background.
export const CHART_CHROME = {
  text: '#a3a8b5',
  ink: '#f4f5f7',
  grid: 'rgba(255, 255, 255, 0.045)',
  border: 'rgba(255, 255, 255, 0.1)',
  crosshair: '#8e94a3',
  labelBg: '#252935',
  tooltipBg: 'rgba(37, 41, 53, 0.95)',
}

// The page font as the browser resolved it (next/font gives Manrope a hashed
// family name), for lightweight-charts and 2D canvas text.
let resolvedFont = null
export const chartFontFamily = () => {
  if (resolvedFont) return resolvedFont
  if (typeof document === 'undefined' || !document.body) return 'sans-serif'
  resolvedFont = getComputedStyle(document.body).fontFamily || 'sans-serif'
  return resolvedFont
}
