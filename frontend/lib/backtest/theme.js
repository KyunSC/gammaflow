/**
 * Colours for anything drawn in JS (visx, lightweight-charts, canvas), where a
 * Tailwind class cannot reach. They mirror the `@theme` block in
 * `app/backtest/backtest.css` — change both together.
 */
export const THEME = {
  canvas: '#0e0f13',
  panel: '#16181f',
  panel2: '#1c1f28',
  panel3: '#252935',
  hair: '#272b36',
  hairBright: '#3a3f4d',
  grid: '#1e212b',
  ink: '#f4f5f7',
  muted: '#a3a8b5',
  dim: '#8e94a3',
  accent: '#b6f36a',
  accentDim: '#6f9440',
  pos: '#b6f36a',
  neg: '#ff7a59',
  cyan: '#8ab4ff',
  violet: '#b79cff',
  warn: '#f2c14e',
  /** Text that sits on an accent or light fill. */
  onAccent: '#10140a',
  font: 'Manrope, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
}

/** `rgba()` of a theme hex, for fills and washes. */
export function alpha(hex, a) {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`
}

/** Series colours for the A/B/C compare slots and other multi-line charts. */
export const SERIES = [THEME.accent, THEME.cyan, THEME.violet]
