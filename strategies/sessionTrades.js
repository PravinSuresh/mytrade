// Session Trades is a display projection only. Match before attaching server metadata.
export function sessionTrades(orders, history, lotSize) {
  const saved = new Map(history.filter(t => t.orderId).map(t => [String(t.orderId), t]))
  const books = new Map(), rows = []
  const time = o => String(o.exchange_update_timestamp || o.exchange_timestamp || o.order_timestamp || '').replace('T', ' ')
  const clock = ts => {
    const [, hour, minute] = ts.split(/[ :]/)
    return String(+hour % 12 || 12).padStart(2, '0') + ':' + minute + (+hour >= 12 ? ' pm' : ' am')
  }
  const sorted = orders.filter(o => o.exchange === 'NFO' && /^NIFTY.*(CE|PE)$/.test(o.tradingsymbol)
    && ['BUY','SELL'].includes(o.transaction_type) && /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(time(o)))
    .sort((a,b) => time(a).localeCompare(time(b)) || String(a.order_id).localeCompare(String(b.order_id), 'en', {numeric:true}))
  for (const o of sorted) {
    let remaining = Number(o.filled_quantity ?? (o.status === 'COMPLETE' ? o.quantity : 0))
    if (!Number.isSafeInteger(remaining) || remaining <= 0) continue
    const symbol = o.tradingsymbol
    const key = [symbol, o.product, time(o).slice(0,10)].join('|')
    if (!books.has(key)) books.set(key, [])
    const queue = books.get(key)
    // Opposite orders first consume existing exposure, including short covers.
    while (remaining && queue.length && queue[0].order.transaction_type !== o.transaction_type) {
      const first = queue[0], buy = first.order
      const quantity = Math.min(remaining, first.remaining)
      first.remaining -= quantity
      remaining -= quantity
      if (!first.remaining) queue.shift()
      if (o.transaction_type !== 'SELL') continue
      const t = saved.get(String(buy.order_id))
      const entryPremium = Number(buy.average_price), exitPremium = Number(o.average_price)
      const bot = ['gapgobot','pdhlbot','tmbot','chbot'].includes(buy.tag)
      rows.push({
        symbol, type: symbol.slice(-2), quantity, lots: quantity / lotSize, lotSize,
        orderId: buy.order_id, exitOrderId: o.order_id,
        openedAt: clock(time(buy)), closedAt: clock(time(o)),
        entryPremium: entryPremium > 0 ? entryPremium : null,
        exitPremium: exitPremium > 0 ? exitPremium : null,
        closedPnl: entryPremium > 0 && exitPremium > 0
          ? Math.round((exitPremium - entryPremium) * quantity * 100) / 100 : null,
        source: t?.source ?? (bot ? 'auto' : 'manual'), entryOrderTag: buy.tag ?? t?.entryOrderTag,
        entrySpot: t?.entrySpot, exitSpot: t?.exitSpot,
        closeReason: t?.closeReason ?? 'sync', closeReasonLabel: t?.closeReasonLabel ?? 'Closed via Kite',
      })
    }
    if (remaining) queue.push({order:o, remaining})
  }
  return rows
}
