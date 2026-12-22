// Inputs for the local /desk panel and the chart's IV-wall indicator, read straight from Yahoo and Hyperliquid
// (lib/deskData.js), not the Spring backend. ?part=daily → { closes, vols, feed };
// ?part=live[&symbol=NQH27.CME] → { symbol, nq1m, bars5, nas1m, errors };
// ?part=chart&symbol=NQ=F|ES=F → chartInputs (the desk's contract closes, the continuous closes, VXN/VIX).
// The live symbol is the daily feed's; anything but NQ=F or an NQ contract symbol is ignored.
// Local-only like the panel: a synthetic (hosted) build answers 404, so no real data is served from a host.
import { DATA_SOURCE } from '../../../lib/dataSource.mjs'
import { dailyInputs, liveInputs, chartInputs } from '../../../lib/deskData'
import { isDeskSymbol, CHART_ROOT } from '../../../lib/deskContract'

export const dynamic = 'force-dynamic'

export async function GET(request) {
  if (DATA_SOURCE !== 'real') return new Response('Not found', { status: 404 })
  const params = new URL(request.url).searchParams
  const part = params.get('part')
  try {
    if (part === 'daily') return Response.json(await dailyInputs())
    if (part === 'live') {
      const symbol = params.get('symbol')
      return Response.json(await liveInputs(Date.now(), isDeskSymbol(symbol) ? symbol : null))
    }
    if (part === 'chart') {
      const symbol = params.get('symbol')
      if (!Object.hasOwn(CHART_ROOT, symbol ?? '')) {
        return Response.json({ error: `symbol must be one of ${Object.keys(CHART_ROOT).join(', ')}` }, { status: 400 })
      }
      return Response.json(await chartInputs(symbol))
    }
    return Response.json({ error: 'part must be daily, live or chart' }, { status: 400 })
  } catch (e) {
    return Response.json({ error: e.message }, { status: 502 })
  }
}
