/**
 * Cover-order manager for the MA55/VWAP short-sell strategy.
 *
 * Cover-order mechanics (short sell, so profit = entry price falling):
 *
 *   Entry (short at entryPrice)
 *   ├── Initial cover  : entryPrice × 1.0025   (+0.25% above entry) — initial stop
 *   ├── Gain ≥ 0.50%   : update cover to entryPrice × 0.9975  (−0.25% below entry)
 *   ├── Gain ≥ 0.75%   : update cover to entryPrice × 0.9950  (−0.50% below entry)
 *   ├── Gain = 1.00%   : close immediately
 *   └── Time = 3:15 PM : close immediately
 */

export const COVER_RULES = {
  initialStopAbovePct : 0.25,   // cover placed 0.25% above entry price
  trail_50_belowPct   : 0.25,   // at 0.50% gain, trail to 0.25% below entry
  trail_75_belowPct   : 0.50,   // at 0.75% gain, trail to 0.50% below entry
  targetPct           : 1.00,   // take-profit (close order)
  closeHour           : 15,
  closeMinute         : 15,
}

/** Initial cover price when the short is first placed. */
export function initialCoverPrice(entryPrice) {
  return entryPrice * (1 + COVER_RULES.initialStopAbovePct / 100)
}

/**
 * Gain % for a short position (positive = profitable).
 * gain = (entry − current) / entry × 100
 */
export function shortGainPct(entryPrice, currentPrice) {
  return ((entryPrice - currentPrice) / entryPrice) * 100
}

/**
 * Call on every price tick while holding a short position.
 *
 * Returns one of:
 *   { action: 'CLOSE',           reason }
 *   { action: 'STOP_TRIGGERED',  reason, triggerPrice }
 *   { action: 'UPDATE_COVER',    newCover, reason }
 *   { action: 'HOLD',            currentCover, gainPct, reason }
 */
export function tickCoverOrder({ entryPrice, currentPrice, currentCover, now = new Date() }) {
  // 1. Time-based exit
  if (shouldCloseByTime(now)) {
    return { action: 'CLOSE', reason: '3:15 PM reached — closing position' }
  }

  // 2. Stop triggered (price moved against the short)
  if (currentPrice >= currentCover) {
    return {
      action: 'STOP_TRIGGERED',
      reason: `Cover hit at ₹${currentCover.toFixed(2)}`,
      triggerPrice: currentCover,
    }
  }

  const gain = shortGainPct(entryPrice, currentPrice)

  // 3. Take-profit
  if (gain >= COVER_RULES.targetPct) {
    return { action: 'CLOSE', reason: `Target hit — gain ${gain.toFixed(2)}%` }
  }

  // 4. Trail at 0.75%
  if (gain >= 0.75) {
    const newCover = entryPrice * (1 - COVER_RULES.trail_75_belowPct / 100)
    if (newCover < currentCover) {
      return {
        action : 'UPDATE_COVER',
        newCover,
        reason : `Gain ≥ 0.75% — cover tightened to ₹${newCover.toFixed(2)} (−0.50% from entry)`,
      }
    }
  }

  // 5. Trail at 0.50%
  if (gain >= 0.50) {
    const newCover = entryPrice * (1 - COVER_RULES.trail_50_belowPct / 100)
    if (newCover < currentCover) {
      return {
        action : 'UPDATE_COVER',
        newCover,
        reason : `Gain ≥ 0.50% — cover tightened to ₹${newCover.toFixed(2)} (−0.25% from entry)`,
      }
    }
  }

  return {
    action      : 'HOLD',
    currentCover,
    gainPct     : gain,
    reason      : `Gain ${gain.toFixed(2)}% — cover unchanged at ₹${currentCover.toFixed(2)}`,
  }
}

export function shouldCloseByTime(now) {
  const h = now.getHours()
  const m = now.getMinutes()
  return h > COVER_RULES.closeHour ||
    (h === COVER_RULES.closeHour && m >= COVER_RULES.closeMinute)
}
