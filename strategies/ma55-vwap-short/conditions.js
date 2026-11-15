/**
 * Entry / alert conditions for the MA55 × VWAP short-sell strategy.
 *
 * Every checker receives a `data` object and returns either null (no signal)
 * or a signal object: { signal, reason, condition }.
 *
 * signal values:
 *   'SELL_ALERT'  — alert only, confirm before placing order
 *   'SELL'        — strong entry signal, ready to short
 *   'BUY_COVER'   — cover (exit) the existing short
 *
 * Expected `data` shape:
 * {
 *   ma55History       : number[],   // chronological array of MA55 values
 *   vwapHistory       : number[],   // chronological array of VWAP values
 *   priceHistory      : number[],   // chronological closing prices
 *   candles           : Candle[],   // { open, high, low, close }
 *   currentPrice      : number,
 *   prevMA55          : number,     // MA55 value one bar ago
 *   prevVWAP          : number,     // VWAP value one bar ago
 *   dayHighBefore10AM : number|null,// session high recorded before 10:00 AM
 * }
 */

import {
  isDowntrend,
  isFallingFaster,
  trendAngle,
  isRedCandle,
  touchesMA,
  touchType,
  pctDiff,
  bodyTop,
} from '../core/utils.js'

// ── Condition 1 — MA55 × VWAP crossover in joint downtrend ────────
//
// Setup:  Both MA55 and VWAP are in downtrend.
//         MA55 crosses ABOVE VWAP (VWAP has been falling faster and
//         dips below MA55 — i.e. recent price action is weak relative
//         to the 55-bar average).
// Entry:  Current price is BELOW the crossover level → strong bearish.
// Cover:  Price drops 0.6% from crossover level → start covering short.
export function checkCondition1(data) {
  const { ma55History, vwapHistory, currentPrice, prevMA55, prevVWAP } = data

  const curMA  = ma55History.at(-1)
  const curVWAP = vwapHistory.at(-1)

  if (!isDowntrend(ma55History) || !isDowntrend(vwapHistory)) return null

  // Crossover: VWAP crossed BELOW MA55 this bar (MA55 is now above VWAP)
  const justCrossed = prevVWAP >= prevMA55 && curVWAP < curMA
  // Approximate level where they crossed
  const crossoverLevel = (curMA + curVWAP) / 2

  if (justCrossed && currentPrice < crossoverLevel) {
    return {
      signal    : 'SELL',
      condition : 1,
      reason    : 'MA55 × VWAP bearish crossover (VWAP fell below MA55); both downtrend; price below crossover level',
      crossoverLevel,
    }
  }

  // Cover trigger: price has dropped ≥ 0.6% from crossover level
  if (curMA > curVWAP) {   // crossover already happened
    const drop = pctDiff(crossoverLevel, currentPrice)  // positive = dropped
    if (drop >= 0.6) {
      return {
        signal    : 'BUY_COVER',
        condition : 1,
        reason    : `Price dropped ${drop.toFixed(2)}% from crossover — cover short position`,
        crossoverLevel,
      }
    }
  }

  return null
}

// ── Condition 2 — Price breaks below MA55 at steep angle ──────────
//
// Setup:  MA55 already below VWAP (bearish structure).
// Entry:  Price falls BELOW MA55 within this bar AND the angle of the
//         price descent is steeper than 20°.
export function checkCondition2(data) {
  const { ma55History, vwapHistory, priceHistory } = data

  const curMA   = ma55History.at(-1)
  const curVWAP = vwapHistory.at(-1)
  const curP    = priceHistory.at(-1)
  const prevP   = priceHistory.at(-2)

  if (curMA >= curVWAP) return null  // MA must be below VWAP

  const priceBrokeMA = prevP >= curMA && curP < curMA
  if (!priceBrokeMA) return null

  const angle = trendAngle(priceHistory.slice(-5))
  if (Math.abs(angle) <= 20) return null

  return {
    signal    : 'SELL',
    condition : 2,
    reason    : `Price broke below MA55 at ${Math.abs(angle).toFixed(1)}° (>20°); MA below VWAP — bearish momentum`,
    angle,
  }
}

// ── Condition 3 — Multi-factor bearish confluence ─────────────────
//
// Setup:
//   • MA55 below VWAP
//   • Both MA55 and VWAP are declining
//   • MA55 is falling FASTER than VWAP
//   • Price never reached the pre-10 AM session high during the day
// Trigger:
//   A red candle whose close crosses BELOW MA55,
//   immediately followed by another red candle.
export function checkCondition3(data) {
  const { ma55History, vwapHistory, candles, dayHighBefore10AM } = data

  const curMA   = ma55History.at(-1)
  const curVWAP = vwapHistory.at(-1)

  if (curMA >= curVWAP)                               return null
  if (!isDowntrend(ma55History))                      return null
  if (!isDowntrend(vwapHistory))                      return null
  if (!isFallingFaster(ma55History, vwapHistory))     return null

  const len  = candles.length
  if (len < 2) return null

  const prev = candles[len - 2]
  const curr = candles[len - 1]

  const prevCrossedMA = prev.open >= curMA && prev.close < curMA
  const priceNeverHitPreOpen = !dayHighBefore10AM || curr.high < dayHighBefore10AM

  if (isRedCandle(prev) && prevCrossedMA && isRedCandle(curr) && priceNeverHitPreOpen) {
    return {
      signal    : 'SELL_ALERT',
      condition : 3,
      reason    : 'MA below VWAP, MA falling faster; red candle crossed MA, followed by red candle; price never touched pre-10 AM high',
    }
  }

  return null
}

// ── Conditions 4 & 5 — Wick / near-touch candle sequences ─────────
//
// Condition 4a — Body or upper-wick touches MA:
//   Red candle whose body or upper wick touches MA,
//   followed by a red candle with a LOWER HIGH that does NOT touch MA.
//
// Condition 4b — Near-touch (within 0.1%):
//   Red candle whose closest point is within 0.1% of MA (but doesn't touch),
//   followed by a red candle with a LOWER HIGH that does NOT touch MA.
//
// Condition 5 — Extended sequence when 2nd candle touches MA:
//   If the second candle DOES touch MA, look at a THIRD candle:
//   the third must be red, have a LOWER HIGH than the second, and NOT touch MA.
export function checkCondition4And5(data) {
  const { ma55History, candles } = data
  const ma  = ma55History.at(-1)
  const len = candles.length
  if (len < 2) return null

  // Find the most recent red candle that has upper contact (body, upper-wick, or near-touch)
  let trigIdx = -1
  for (let i = len - 2; i >= Math.max(0, len - 8); i--) {
    const c = candles[i]
    if (!isRedCandle(c)) continue
    const tt = touchType(c, ma)
    if (tt === 'body' || tt === 'upper-wick' || tt === 'near') {
      trigIdx = i
      break
    }
  }

  if (trigIdx === -1) return null

  const trigger = candles[trigIdx]

  // Walk forward from trigIdx looking for the first valid continuation candle
  for (let j = trigIdx + 1; j < len; j++) {
    const second = candles[j]

    if (!isRedCandle(second))         return null   // chain broken
    if (second.high >= bodyTop(trigger)) continue   // must have lower high

    const secondTouches = touchesMA(second, ma)

    if (!secondTouches) {
      // ── Condition 4: valid two-candle pattern ──
      const tt = touchType(trigger, ma)
      return {
        signal    : 'SELL_ALERT',
        condition : tt === 'near' ? '4b' : '4a',
        reason    : tt === 'near'
          ? 'Red candle within 0.1% of MA (near-touch), followed by red candle with lower high not touching MA'
          : `Red candle ${tt} on MA, followed by red candle with lower high not touching MA`,
      }
    }

    // ── Condition 5: second candle touches MA — check third ──
    if (j + 1 < len) {
      const third = candles[j + 1]
      if (
        isRedCandle(third) &&
        third.high < second.high &&         // lower high than second
        !touchesMA(third, ma)               // does not touch MA
      ) {
        return {
          signal    : 'SELL_ALERT',
          condition : 5,
          reason    : 'Second candle touched MA — third red candle confirmed (lower high, no MA contact)',
        }
      }
    }

    return null  // second touched MA but no valid third candle yet
  }

  return null
}
