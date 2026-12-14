/**
 * Simulated (demo) market data.
 *
 * The public deployment may not show the licensed crypto feed, so the backend
 * answers crypto symbols there with generated bars and marks every such
 * response (`/api/historical*`) and quote (`/api/market*` tickers) with
 * `simulated: true`. Nothing here is decided at build time: the flag on the
 * response is the only switch, and anything without it is real data.
 *
 * Two rules for every consumer: label simulated data where it is shown, and
 * never put real and simulated values into one series.
 */

export const SIMULATED_LABEL = 'Simulated data (demo)'
export const SIMULATED_SHORT_LABEL = 'Simulated'
export const SIMULATED_HINT =
  'Generated for the public demo. Not market data: prices, volumes and levels are made up.'

/** True only for a response or ticker the backend flagged as simulated. */
export const isSimulated = (body) => body?.simulated === true

/**
 * Whether a value from one response may be merged into a series built from
 * another (a live tick into the chart's bars, a /since delta into the bars
 * already held): only when both are real or both are simulated.
 */
export const sameSource = (a, b) => (a === true) === (b === true)
