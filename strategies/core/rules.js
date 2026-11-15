/**
 * Core daily risk management rules.
 * Applied before any strategy condition is checked.
 *
 * Rules:
 *  1. No trading when the broad market is bullish.
 *  2. Stop trading for the day once daily profit >= 0.75%.
 *  3. Stop trading for the day after one stop-loss hit.
 *  4. Only enter when a strategy condition explicitly fires.
 */

export const DAILY_RULES = {
  maxProfitPct: 0.75,   // Stop all trades once daily P&L reaches this
  maxSLHits:    1,      // Stop all trades after this many SL hits in a day
  noTradeOnBullish: true,
}

/**
 * tradingState shape:
 *   { marketBullish: bool, dailyProfitPct: number, slHitsToday: number }
 */
export function canTrade(tradingState) {
  const { marketBullish, dailyProfitPct, slHitsToday } = tradingState

  if (DAILY_RULES.noTradeOnBullish && marketBullish) return false
  if (dailyProfitPct >= DAILY_RULES.maxProfitPct)    return false
  if (slHitsToday   >= DAILY_RULES.maxSLHits)        return false

  return true
}

export function blockReason(tradingState) {
  const { marketBullish, dailyProfitPct, slHitsToday } = tradingState
  if (DAILY_RULES.noTradeOnBullish && marketBullish)
    return 'No trade — market is bullish today'
  if (dailyProfitPct >= DAILY_RULES.maxProfitPct)
    return `No trade — daily profit target reached (${dailyProfitPct.toFixed(2)}%)`
  if (slHitsToday >= DAILY_RULES.maxSLHits)
    return 'No trade — stop-loss already hit once today'
  return null
}
