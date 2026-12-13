import './backtest.css'
import { Manrope } from 'next/font/google'

// next/font downloads at build time and serves the files from our own origin —
// no runtime request to a font CDN, and no layout shift from a late swap.
const manrope = Manrope({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  variable: '--font-manrope',
  display: 'swap',
})

export const metadata = {
  title: 'Backtester — Market Data',
  description: 'Client-side strategy backtester over live OHLCV and historical gamma exposure.',
}

export default function BacktestLayout({ children }) {
  // Deliberately outside `.app` — the backtester is full-bleed, unlike the
  // max-width dashboard shell.
  return <div className={`${manrope.variable} bt-root`}>{children}</div>
}
