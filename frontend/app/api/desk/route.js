// Inputs for the local /desk panel, read straight from Yahoo and Hyperliquid (lib/deskData.js), not the Spring
// backend. ?part=daily → { closes, vols }; ?part=live → { nq1m, bars5, nas1m, errors }.
// Local-only like the panel: a synthetic (hosted) build answers 404, so no real data is served from a host.
import { DATA_SOURCE } from '../../../lib/dataSource.mjs'
import { dailyInputs, liveInputs } from '../../../lib/deskData'

export const dynamic = 'force-dynamic'

export async function GET(request) {
  if (DATA_SOURCE !== 'real') return new Response('Not found', { status: 404 })
  const part = new URL(request.url).searchParams.get('part')
  try {
    if (part === 'daily') return Response.json(await dailyInputs())
    if (part === 'live') return Response.json(await liveInputs())
    return Response.json({ error: 'part must be daily or live' }, { status: 400 })
  } catch (e) {
    return Response.json({ error: e.message }, { status: 502 })
  }
}
