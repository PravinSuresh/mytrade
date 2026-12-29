const OPT_LOT   = 65      // current NIFTY lot size

function normCDF(x) {
  if (x < -8) return 0
  if (x >  8) return 1
  // Abramowitz & Stegun rational approximation (error < 7.5e-8)
  const sign = x >= 0 ? 1 : -1
  const z    = Math.abs(x)
  const k    = 1 / (1 + 0.2316419 * z)
  const poly = k * (0.319381530 + k * (-0.356563782 + k * (1.781477937 + k * (-1.821255978 + k * 1.330274429))))
  const pdf  = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)
  const cdf  = 1 - pdf * poly
  return sign === 1 ? cdf : 1 - cdf
}

function bsPremium(type, S, K, T, r = 0.065, sigma = 0.15) {
  if (T <= 0) return type === 'CE' ? Math.max(0, S - K) : Math.max(0, K - S)
  const d1  = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T))
  const d2  = d1 - sigma * Math.sqrt(T)
  if (type === 'CE') return Math.max(0, S * normCDF(d1)  - K * Math.exp(-r * T) * normCDF(d2))
  return Math.max(0,                  K * Math.exp(-r * T) * normCDF(-d2) - S * normCDF(-d1))
}

function roundToStrike(price) { return Math.round(price / 50) * 50 }

function computeTradeCharges(ep, xp, lots, filledOrders=2) {
  const buy  = ep * lots * OPT_LOT
  const sell = xp * lots * OPT_LOT
  const turn = buy + sell
  const br   = 20 * filledOrders
  const stt  = 0.0015  * sell            // STT 0.15% on sell
  const nse  = 0.0003503 * turn          // NSE 0.03503%
  const sebi = turn / 10_000_000         // SEBI ₹10/crore
  const stmp = 0.00003 * buy             // Stamp 0.003% on buy
  const gst  = 0.18 * (br + nse + sebi) // GST 18%
  return Math.round(br + stt + nse + sebi + stmp + gst)
}

function scenarioCharges(entry,exit,qty,filledOrders) {
  return computeTradeCharges(entry,exit,qty/OPT_LOT,filledOrders)
}

export {OPT_LOT,bsPremium,roundToStrike,computeTradeCharges,scenarioCharges}
