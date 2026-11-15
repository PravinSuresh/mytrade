/**
 * MA55 × VWAP Short-Sell Strategy
 * ─────────────────────────────────
 * Market: NSE/BSE intraday (Zerodha)
 * Direction: Short only
 *
 * Risk rules (applied before any condition):
 *   • No trade on bullish market days
 *   • Max 1 trade per day (exit if SL hit or profit ≥ 0.75%)
 *
 * Entry conditions (any one fires a signal):
 *   1. MA55 crosses above VWAP (VWAP dips below MA55) while both downtrend;
 *      price below crossover level → SELL
 *   2. Price breaks below MA55 at angle > 20° while MA is below VWAP → SELL
 *   3. MA below VWAP, MA falling faster, red candle crosses MA + red candle
 *      follows, price never touched pre-10 AM high → SELL_ALERT
 *   4a. Red candle body/upper-wick touches MA → next red (lower high, no touch) → SELL_ALERT
 *   4b. Red candle within 0.1% of MA (near-touch) → next red (lower high, no touch) → SELL_ALERT
 *   5.  Second candle touches MA → third red (lower high, no touch) → SELL_ALERT
 *
 * Cover-order trailing:
 *   Initial stop  : +0.25% above entry
 *   At +0.50% gain: trail to −0.25% below entry
 *   At +0.75% gain: trail to −0.50% below entry
 *   At +1.00% gain: close immediately
 *   At 3:15 PM   : close immediately
 */

export { evaluateAlerts }                        from './alerts.js'
export { checkCondition1,
         checkCondition2,
         checkCondition3,
         checkCondition4And5 }                   from './conditions.js'
export { tickCoverOrder,
         initialCoverPrice,
         shortGainPct,
         shouldCloseByTime,
         COVER_RULES }                           from './coverManager.js'
export { createSignal,
         expireStale,
         SIGNAL_TYPE,
         SIGNAL_STATUS }                         from './signalState.js'
