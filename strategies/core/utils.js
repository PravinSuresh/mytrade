/**
 * Shared technical-analysis helpers used across strategies.
 *
 * All candle objects are expected to have: { open, high, low, close, volume? }
 * All *History arrays are chronological (oldest first, latest last).
 */

// ── Math helpers ─────────────────────────────────────────────────

/** Percentage difference: how many % is `a` relative to `b`. */
export function pctDiff(a, b) {
  return ((a - b) / b) * 100
}

/** Ordinary least-squares slope over [xs, ys]. */
function olsSlope(xs, ys) {
  const n   = xs.length
  const sx  = xs.reduce((a, v) => a + v, 0)
  const sy  = ys.reduce((a, v) => a + v, 0)
  const sxy = xs.reduce((a, x, i) => a + x * ys[i], 0)
  const sxx = xs.reduce((a, x) => a + x * x, 0)
  return (n * sxy - sx * sy) / (n * sxx - sx * sx)
}

/**
 * Returns the angle (in degrees) of a linear trend fitted to the last
 * `window` values. Negative = downtrend, positive = uptrend.
 */
export function trendAngle(values, window = 5) {
  const n     = Math.min(window, values.length)
  const slice = values.slice(-n)
  const xs    = Array.from({ length: n }, (_, i) => i)
  const slope = olsSlope(xs, slice)
  return Math.atan(slope) * (180 / Math.PI)
}

/** True when the tail of `values` slopes downward. */
export function isDowntrend(values, window = 10) {
  return trendAngle(values, window) < 0
}

/**
 * True when series A is falling faster (steeper negative angle) than B.
 * Both must be in downtrend for this to be meaningful.
 */
export function isFallingFaster(valuesA, valuesB, window = 5) {
  return trendAngle(valuesA, window) < trendAngle(valuesB, window)
}

// ── Candle helpers ───────────────────────────────────────────────

export const isRedCandle = (c) => c.close < c.open

/** Body top/bottom, regardless of direction. */
export const bodyTop    = (c) => Math.max(c.open, c.close)
export const bodyBottom = (c) => Math.min(c.open, c.close)

/**
 * Returns which part of the candle touches `ma`:
 *   'body'        — body (open/close range) straddles MA
 *   'upper-wick'  — upper wick reaches MA but body is below
 *   'lower-wick'  — lower wick reaches MA but body is above
 *   'near'        — closest point within `nearPct`% of MA (but doesn't touch)
 *   null          — no contact
 */
export function touchType(candle, ma, nearPct = 0.1) {
  const bt = bodyTop(candle)
  const bb = bodyBottom(candle)

  if (bb <= ma && bt >= ma) return 'body'
  if (candle.high >= ma && bt < ma) return 'upper-wick'
  if (candle.low  <= ma && bb > ma) return 'lower-wick'

  const minDist = Math.min(
    Math.abs(candle.high  - ma),
    Math.abs(candle.low   - ma),
    Math.abs(candle.open  - ma),
    Math.abs(candle.close - ma),
  )
  if (Math.abs(pctDiff(minDist + ma, ma)) < nearPct) return 'near'

  return null
}

/** Convenience: any contact (body, wick, or near). */
export const touchesMA = (c, ma, nearPct = 0.1) => touchType(c, ma, nearPct) !== null

/** True when touch type is 'body' or 'upper-wick' (upper contact). */
export function upperContact(candle, ma) {
  const t = touchType(candle, ma)
  return t === 'body' || t === 'upper-wick'
}
