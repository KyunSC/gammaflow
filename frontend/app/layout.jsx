import './globals.css'
import { Manrope } from 'next/font/google'
import { SpeedInsights } from "@vercel/speed-insights/next"
import { Analytics } from "@vercel/analytics/next"
import SyntheticDataNotice from '../components/SyntheticDataNotice'

// Served from our own origin by next/font; same family as /backtest.
const manrope = Manrope({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  variable: '--font-manrope',
  display: 'swap',
})

export const metadata = {
  title: 'Market Data Dashboard',
}

export default function RootLayout({ children }) {
  return (
    <html lang="en" className={manrope.variable} suppressHydrationWarning>
      <body>{children}<SyntheticDataNotice /><SpeedInsights /><Analytics /></body>
    </html>
  )
}
