/**
 * Which NQ contract the IV-wall desk reads, and the choice between its own bars and Yahoo's continuous NQ=F.
 *
 * Yahoo's intraday NQ=F switches to the next quarterly contract at an unpredictable moment early in expiry week
 * (2026-12-14 at 11:30 ET, inside the session), so a calendar roll rule cannot say which contract its closes are on.
 * One contract's own bars (NQH27.CME etc., same Yahoo call) have no roll at all: the desk moves to the next contract
 * on the Monday of the week of the third Friday and trades every session, the switch session included.
 *
 * The chart's IV-wall indicator uses the same contract (chartSessionInput).
 *
 * Pure: no fetches here (lib/deskData.js fetches, then calls chooseFeed).
 */

const MONTH_CODE = { 3: 'H', 6: 'M', 9: 'U', 12: 'Z' }

/** Rolls are off: pass as wallsFor's rollSessions when the closes are one contract's. A frozen plain object, not a
 *  frozen Set (freezing a Set does not stop .add()); wallsFor only calls .has() and tests it for truthiness. */
export const NO_ROLLS = Object.freeze({ has: () => false })

const pad = n => String(n).padStart(2, '0')

function addDays(key, n) {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

/** Third Friday of `month` (1-12) of `year`, as 'YYYY-MM-DD'. */
export function thirdFriday(year, month) {
  const dow1 = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  return `${year}-${pad(month)}-${pad(1 + ((5 - dow1 + 7) % 7) + 14)}`
}

// A contract is dropped on the Monday of its expiry week: third Friday minus 4 days. A Monday holiday changes
// nothing, since keys are compared as strings.
const switchOf = (y, m) => addDays(thirdFriday(y, m), -4)
const prevQuarter = (y, m) => (m === 3 ? [y - 1, 12] : [y, m - 3])
const nextQuarter = (y, m) => (m === 12 ? [y + 1, 3] : [y, m + 3])

/**
 * The quarterly contract the desk uses for ET session `key`: the earliest one whose switch date is after `key`.
 * { root, code: 'H27', symbol: 'NQH27.CME', micro: 'MNQH27', expiry, switchDate (dropped from), since (used from) }.
 */
export function deskContract(key, root = 'NQ') {
  let [y, m] = [Number(key.slice(0, 4)), 3]
  while (!(key < switchOf(y, m))) [y, m] = nextQuarter(y, m)
  const code = `${MONTH_CODE[m]}${pad(y % 100)}`
  return {
    root, code, symbol: `${root}${code}.CME`, micro: `M${root}${code}`,
    expiry: thirdFriday(y, m), switchDate: switchOf(y, m), since: switchOf(...prevQuarter(y, m)),
  }
}

/** True from 7 days before a quarterly third Friday through 4 days after it (the Friday before expiry week to
 *  the Tuesday after): the days NQ=F may be on either contract. */
export function inRollWindow(key) {
  const y = Number(key.slice(0, 4))
  for (const [yy, mm] of [[y - 1, 12], [y, 3], [y, 6], [y, 9], [y, 12], [y + 1, 3]]) {
    const f = thirdFriday(yy, mm)
    if (key >= addDays(f, -7) && key <= addDays(f, 4)) return true
  }
  return false
}

/** Chart symbols that get IV walls, and the contract root each one reads. */
export const CHART_ROOT = Object.freeze({ 'NQ=F': 'NQ', 'ES=F': 'ES' })

/**
 * Closes for the chart's IV walls on session `key`: { closes } or { skip }; the two series are never mixed. The chart
 * draws past sessions on the continuous symbol's bars, but Yahoo keeps only the live contract's own bars (`liveSymbol`,
 * `contractCloses`; an expired one is a 404). A live-contract session uses the contract's closes, as the desk does,
 * but only when the continuous series shows the chart on that contract: same prior session, prior close within
 * 2 pts, and no step apart on the session's own close. Any other session uses the continuous closes after the roll
 * window that began its contract (predecessor's third Friday + 4 days): only from there on is the continuous symbol
 * surely on that contract, whichever day Yahoo switched. It is skipped when the continuous series already sits on
 * the live contract there (Yahoo switched before our Monday). No walls is the answer whenever this cannot be checked:
 * walls on one contract's scale over candles of another are worse than none.
 */
export function chartSessionInput(key, { root = 'NQ', liveSymbol = null, contractCloses = null, continuousCloses = [] } = {}) {
  const c = deskContract(key, root)
  const continuous = continuousCloses ?? []
  const live = Array.isArray(contractCloses) && contractCloses.length ? contractCloses : null
  const before = continuous.filter(x => x.d < key)
  // Are the two series on one contract at date `d`? null when either has no close there. A finished session's
  // closes are equal to the cent on one contract; the session's own close may still be developing and the two
  // fetches a moment apart, so it gets 0.1% (a calendar spread is about 1%).
  const sameAt = (d, tol) => {
    const a = live?.find(x => x.d === d), b = continuous.find(x => x.d === d)
    return a && b ? Math.abs(a.c - b.c) <= tol(a.c) : null
  }
  const exact = () => 2, loose = px => px * 0.001
  const OTHER = 'the chart\'s bars are on another contract'
  if (live && c.symbol === liveSymbol) {
    const prior = live.filter(x => x.d < key).at(-1)
    if (!prior) return { closes: live }
    if (before.some(x => x.d > prior.d)) return { skip: 'the contract\'s bars miss a session' }
    const entered = sameAt(prior.d, exact)
    if (entered === null) return { skip: 'no continuous close to check the chart\'s contract' }
    if (!entered || sameAt(key, loose) === false) return { skip: OTHER }
    return { closes: live }
  }
  const prior = before.at(-1)
  if (live && (sameAt(key, loose) || (prior && sameAt(prior.d, exact)))) return { skip: OTHER }
  const from = addDays(c.since, 8)
  return { closes: continuous.filter(x => x.d > from) }
}

/** Symbols the desk's live route may fetch. */
export const isDeskSymbol = s => s === 'NQ=F' || /^NQ[HMUZ]\d{2}\.CME$/.test(String(s ?? ''))

const f2 = x => x.toFixed(2)

/** The last `n` dates before `key` for which `isTradingDay(date)` is true, oldest first. */
export function expectedSessions(key, n, isTradingDay) {
  const out = []
  for (let d = addDays(key, -1); out.length < n; d = addDays(d, -1)) if (isTradingDay(d)) out.push(d)
  return out.reverse()
}

/** Why one series can't give the walls (null: usable). `before` its closes before the key, `expected` the dates it
 *  must have, `other` the other series' closes before the key, `incomplete` its dates whose close is not final. */
function seriesWhy(closes, error, before, need, expected, other, incomplete) {
  if (!closes) return error || 'no bars'
  if (before.length < need) return `only ${before.length} sessions`
  // A thin back month can miss an hour bar; a session missing from it would corrupt the prior close and a return.
  const have = new Set(before.map(x => x.d))
  const missing = [...new Set([...expected, ...other.slice(-need).map(x => x.d)])].filter(d => !have.has(d)).sort()
  if (missing.length) return `missing sessions ${missing.join(', ')}`
  // A feed that stopped inside RTH keeps its last bar as that day's "close" (rthCloses treats it as live).
  const bad = new Set(incomplete)
  const early = before.slice(-need).map(x => x.d).filter(d => bad.has(d))
  if (early.length) return `bars stop early on ${early.join(', ')}`
  return null
}

/**
 * The closes the desk computes walls from. `contractCloses` / `nqfCloses` are rthCloses() arrays ([{ d, c }]
 * sorted by d) or null when that fetch failed with `contractError` / `nqfError` (strings). Optional:
 * `isTradingDay` (key -> boolean), so each series must hold the last hvDays + 1 trading days before `key`
 * even when the other series is down; `contractIncomplete` / `nqfIncomplete`, dates whose last RTH bar starts too
 * early for a final close (lib/deskData.js).
 * Returns { key, symbol, micro, source: 'contract' | 'continuous', closes, skip, warnings, notes }; throws when
 * neither series is usable.
 */
export function chooseFeed({
  key, contract, contractCloses, contractError, nqfCloses, nqfError, hvDays = 20,
  isTradingDay = null, contractIncomplete = [], nqfIncomplete = [],
}) {
  const need = hvDays + 1
  const cBefore = contractCloses ? contractCloses.filter(x => x.d < key) : []
  const nBefore = nqfCloses ? nqfCloses.filter(x => x.d < key) : []
  const expected = isTradingDay ? expectedSessions(key, need, isTradingDay) : []

  const contractWhy = seriesWhy(contractCloses, contractError, cBefore, need, expected, nBefore, contractIncomplete)

  const base = { key, warnings: [], notes: [], skip: null }
  if (!contractWhy) {
    const feed = { ...base, symbol: contract.symbol, micro: contract.micro, source: 'contract', closes: contractCloses }
    feed.notes.push(`Bars: ${contract.symbol}, one contract (no roll skip).`)
    const byDate = new Map(cBefore.map(x => [x.d, x.c]))
    const both = nBefore.filter(x => byDate.has(x.d)).at(-1)
    if (!both) {
      feed.notes.push('NQ=F not available for the cross-check.')
    } else {
      const diff = both.c - byDate.get(both.d)
      if (Math.abs(diff) <= 2) {
        feed.notes.push(`NQ=F is on the same contract (${both.d} close).`)
      } else {
        feed.notes.push(`NQ=F is on another contract: ${diff > 0 ? '+' : ''}${f2(diff)} pts against ${contract.code} at the ${both.d} close.`)
        if (!inRollWindow(key)) {
          feed.warnings.push(`${contract.symbol} and NQ=F disagree by ${f2(Math.abs(diff))} pts outside roll week: check which contract month you trade before using these levels.`)
        }
      }
    }
    return feed
  }

  if (inRollWindow(key)) {
    return {
      ...base, symbol: contract.symbol, micro: contract.micro, source: 'contract', closes: [],
      skip: `no usable ${contract.symbol} bars from Yahoo (${contractWhy}), and NQ=F cannot be trusted in roll week`,
    }
  }

  // The same checks on NQ=F before it stands in (a contract session NQ=F lacks is a hole in NQ=F).
  const nqfWhy = seriesWhy(nqfCloses, nqfError, nBefore, need, expected, cBefore, nqfIncomplete)
  if (!nqfWhy) {
    return {
      ...base, symbol: 'NQ=F', micro: 'MNQ', source: 'continuous', closes: nqfCloses,
      warnings: [`Using NQ=F: ${contract.symbol} gave no usable bars (${contractWhy}). For 20 sessions after a roll its 20-day volatility holds one cross-contract return, so the walls can be a few points off.`],
      notes: ['Bars: NQ=F (continuous).'],
    }
  }

  throw new Error(`no NQ bars from Yahoo: ${contractWhy}; NQ=F ${nqfWhy}`)
}
