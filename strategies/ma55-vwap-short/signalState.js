/**
 * Signal state management for the MA55 × VWAP Short strategy.
 *
 * No trades are placed automatically. Every signal is a state object
 * that the user reviews before acting. The backend persists these so
 * time, stock, shares and fund can be tracked.
 */

export const SIGNAL_TYPE = {
  SELL       : 'SELL',        // Strong entry — short candidate
  SELL_ALERT : 'SELL_ALERT',  // Pattern forming — watch closely
  BUY_COVER  : 'BUY_COVER',   // Cover (close) existing short
  NONE       : 'NONE',
}

export const SIGNAL_STATUS = {
  PENDING  : 'PENDING',   // Fired, awaiting user decision
  EXECUTED : 'EXECUTED',  // User manually placed the order
  IGNORED  : 'IGNORED',   // User dismissed
  EXPIRED  : 'EXPIRED',   // Signal is stale (> 15 min old without action)
}

/**
 * Default per-trade fund limit (₹). Adjust to match your Zerodha margin.
 * Shares = floor(FUND_LIMIT / currentPrice).
 */
const FUND_LIMIT = 50_000

/**
 * Build a signal record from a raw condition result.
 *
 * @param {object} conditionResult  — output of any checkConditionN()
 * @param {string} symbol           — NSE trading symbol (e.g. 'TATAMOTORS')
 * @param {number} price            — current LTP
 * @param {Date}   [time]           — signal time (defaults to now)
 */
export function createSignal(conditionResult, symbol, price, time = new Date()) {
  const shares      = Math.floor(FUND_LIMIT / price)
  const fundRequired = parseFloat((shares * price).toFixed(2))

  return {
    id           : `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type         : conditionResult.signal,
    condition    : conditionResult.condition,
    reason       : conditionResult.reason,
    symbol,
    price        : parseFloat(price.toFixed(2)),
    shares,
    fundRequired,
    time         : time.toISOString(),
    status       : SIGNAL_STATUS.PENDING,
  }
}

/** Mark a signal as expired if it is older than `maxAgeMs` milliseconds. */
export function expireStale(signals, maxAgeMs = 15 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs
  return signals.map(s =>
    s.status === SIGNAL_STATUS.PENDING && new Date(s.time).getTime() < cutoff
      ? { ...s, status: SIGNAL_STATUS.EXPIRED }
      : s,
  )
}
