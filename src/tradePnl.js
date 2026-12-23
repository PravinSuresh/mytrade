// A closed trade uses its own recorded result, including charges when supplied.
export function tradePnl(t, open=false) {
  const qty = (open ? t?.confirmedQty : t?.bought) ?? t?.quantity ?? t?.qty ?? t?.lots * t?.lotSize
  const cost = t?.entryPremium * qty
  const amount = open
    ? t?.currentPremium > 0 && cost > 0 ? (t.currentPremium - t.entryPremium) * qty : null
    : t?.closedPnl ?? t?.pnl
  const pnl = Number.isFinite(amount) ? Math.round(amount * 100) / 100 : null
  return {pnl, percent:pnl != null && cost > 0 ? pnl * 100 / cost : null}
}

export function summary(data) {
  const live = data?.tm?.trade ?? data?.trade
  const paper = !live && !data?.enabled && !!data?.paper && !data?.controls?.length
  const active = paper ? data.paper.trade : live
  const last = !active && data?.controls?.length ? null : paper ? data.paper.tradeHistory?.at(-1) :
    data?.tm?.tradeHistory?.at(-1) ?? data?.tradeHistory?.at(-1)
  const control = data?.controls?.find(p=>p.symbol===active?.symbol && p.at===active?.at)
    ?? (!active && data?.controls?.length===1 ? data.controls[0] : null)
  const label = (paper ? 'Paper · ' : '') + (active || control ? 'Open trade' : last ? 'Last trade' : 'Trade') + ' P&L'
  const result = control && (control.pnl != null || control.held) ? control : tradePnl(active ?? last, !!active)
  return {label,pnl:result.pnl ?? null,percent:result.percent ?? null}
}

export function formatResult({pnl,percent}) {
  if (pnl == null) return '—'
  const amount = (pnl < 0 ? '-' : '+') + '₹' + Math.abs(pnl).toLocaleString('en-IN',{maximumFractionDigits:2})
  return percent == null ? amount : amount+' ('+(percent>0?'+':'')+percent.toFixed(2)+'%)'
}
