export const MAX_LOTS = 80
export const STEP = 30000
export const BASE_MARGIN = 100000
export const minimumMargin = n => n===1 ? 0 : BASE_MARGIN + (n===2 ? 1 : (n-2)*STEP)
const rupees=n=>'₹'+n.toLocaleString('en-IN')
export const lotRule='1 lot below '+rupees(minimumMargin(2))+', 2 from '+rupees(minimumMargin(2))+' and 3 from '+rupees(minimumMargin(3))+'. Adjust by 1 per '+rupees(STEP)+' thereafter, up to '+MAX_LOTS+' lots. Recalculate before each entry.'

// The second lot starts one rupee above the base. Later tiers use full steps.
export function marginLots(available) {
  if (!Number.isFinite(available)) throw Error('Missing available margin')
  const paise = Math.round(available * 100)
  if (paise<minimumMargin(2)*100) return 1
  return Math.min(MAX_LOTS,2+Math.floor((paise-BASE_MARGIN*100)/(STEP*100)))
}

export function validLots(n) {
  return Number.isInteger(n) && n >= 1 && n <= MAX_LOTS
}

// Prices and margin are in rupees. Compare in paise to include exact limits.
export function sizeATM(requested, price, lotSize, available, expiry, protection = false) {
  if (!validLots(requested) || !Number.isFinite(price) || price <= 0 ||
      !Number.isSafeInteger(lotSize) || lotSize < 1 || !Number.isFinite(available))
    throw Error('Invalid ATM sizing inputs')
  const cost = Math.round(price * 100) * lotSize
  const margin = Math.round(available * 100)
  if (!cost) throw Error('Invalid ATM price')
  let lots = requested
  let reason = null
  if (protection) {
    lots = 1
    reason = 'Weekly protection'
  } else if (expiry) {
    lots = Math.min(requested, Math.max(1, Math.floor(margin / (5 * cost))))
    if (lots < requested || 5 * cost > margin) reason = 'Expiry margin cap (20%, minimum 1 lot)'
  } else if (cost * requested * 10 > margin * 9) {
    lots = 1
    reason = 'Above 90% of available margin'
  }
  const affordable = margin >= cost * lots
  return { lots, qty: lots * lotSize, affordable, reason: affordable ? reason : 'Insufficient margin for one lot' }
}
