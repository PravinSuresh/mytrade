/**
 * Top-level alert evaluator — MA55 × VWAP short-sell strategy.
 *
 * IMPORTANT: This module only SETS STATE. It never places orders automatically.
 * Signals must be reviewed and acted on manually via the UI or Zerodha order screen.
 *
 * Call `evaluateAlerts(marketData, tradingState)` on every new bar/tick.
 *
 * Returns:
 *   { blocked: true,  reason, signals: [] }      — daily rules block trading
 *   { blocked: false, signals: SignalRecord[] }   — zero or more pending signals
 */

import { canTrade, blockReason } from '../core/rules.js'
import {
  checkCondition1,
  checkCondition2,
  checkCondition3,
  checkCondition4And5,
} from './conditions.js'
import { createSignal } from './signalState.js'

/**
 * marketData shape (see conditions.js header for full spec):
 *   { symbol, currentPrice, ma55History, vwapHistory, priceHistory, candles,
 *     prevMA55, prevVWAP, dayHighBefore10AM }
 *
 * tradingState shape:
 *   { marketBullish, dailyProfitPct, slHitsToday }
 */
export function evaluateAlerts(marketData, tradingState) {
  if (!canTrade(tradingState)) {
    return { blocked: true, reason: blockReason(tradingState), signals: [] }
  }

  const conditionResults = [
    checkCondition1(marketData),
    checkCondition2(marketData),
    checkCondition3(marketData),
    checkCondition4And5(marketData),
  ].filter(Boolean)

  // Convert raw condition results → typed, trackable signal records.
  // No order is placed here — signals are written to the backend for display.
  const signals = conditionResults.map(result =>
    createSignal(result, marketData.symbol, marketData.currentPrice),
  )

  return { blocked: false, signals }
}
