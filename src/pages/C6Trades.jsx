const number=v=>v==null?'—':v.toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})
const rupees=v=>v==null?'—':(v<0?'−':'')+'₹'+number(Math.abs(v))
const colour=v=>v>0?'gain':v<0?'loss':''

export function MonthlyEstimate({month,summary:s,current}) {
  return <section className="c6-trades" aria-live="polite">
    <header>
      <h3>{month} · {current?'Month-to-date':'Monthly'} estimated net P&amp;L</h3>
      {s?.days>0 && <strong style={{fontSize:20}} className={colour(s.net)}>{rupees(s.net)}</strong>}
    </header>
    {s?.days>0 ? <>
      <p>C6-R3 + G3 · 5 lots · {s.days} sessions · {s.trades} closed trades · {s.wins} wins · {s.losses} losses
        {' · Gross '}{rupees(s.gross)} · Charges {rupees(s.charges)}</p>
      <small>Black–Scholes replay · Closed trades only
        {s.open>0 && ' · '+s.open+' open excluded'}
        {s.fallback>0 && ' · '+s.fallback+' sessions using 5-minute bars'}
        {s.estimatedContracts>0 && ' · Estimated lot size or expiry for '+s.estimatedContracts+' sessions'}
      </small>
      {!!(s.skipped.length || s.partial.length) && <details>
        <summary>Incomplete coverage · {s.skipped.length} skipped · {s.partial.length} partial</summary>
        {s.skipped.length>0 && <p>Excluded dates {s.skipped.join(', ')}</p>}
        {s.partial.length>0 && <p>Limited history on {s.partial.join(', ')}</p>}
      </details>}
    </> : <p>No monthly estimate available for this period.</p>}
  </section>
}

export default function C6Trades({replay:r}) {
  const completed=r.trades.filter(t=>t.exit)
  return <section className="c6-trades">
    <header>
      <h3>C6-R3 + G3 · Estimated trades</h3>
      {r.lots && <span>{r.lots} lots × {r.lotSize} = {r.qty} units {r.estimatedLot?'(assumed lot size)':''}</span>}
      {!!completed.length && <strong className={colour(r.net)}>Realised net {rupees(r.net)}</strong>}
    </header>
    {r.expiry && <p>ATM at entry · {r.estimatedExpiry?'Estimated expiry':'Expiry'} {r.expiry} · {r.interval}-minute candles
      {r.through?' through '+r.through+' IST':''} · Times are approximate. Inspecting a different zone only changes the chart.</p>}
    {!!r.trades.length && <div style={{overflowX:'auto'}}>
      <table aria-label="Estimated C6-R3 trades">
        <thead><tr>{['#','Option','Entry IST','Exit IST','Net P&L','Entry reason','Exit reason','Spot in','Spot out','Premium in','Premium out','Reference','Initial SL','Last SL','Gross P&L','Charges'].map(h=>
          <th key={h} scope="col" className={h.includes('reason')?'reason':''}>{h}</th>)}</tr></thead>
        <tbody>{r.trades.map((t,i)=><tr key={i}>
          <td>{i+1}</td><td>{t.strike} {t.type}</td><td>{t.entry}</td><td>{t.exit??'Open'}</td>
          <td className={colour(t.net)}><strong>{rupees(t.net)}</strong></td>
          <td className="reason">{t.entryReason}</td><td className="reason">{t.exitReason}</td>
          <td>{number(t.entrySpot)}</td><td>{number(t.exitSpot)}</td>
          <td>{rupees(t.entryPremium)}</td><td>{rupees(t.exitPremium)}</td>
          <td>{number(t.reference)}</td><td>{number(t.initialSL)}</td><td>{number(t.sl)}</td>
          <td className={colour(t.gross)}>{rupees(t.gross)}</td><td>{rupees(t.charges)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {!!completed.length && <p>{completed.length} closed · Gross {rupees(r.gross)} · Estimated charges {rupees(r.charges)} · Net {rupees(r.net)}</p>}
    {r.message && <p role="status">{r.message}</p>}
    {r.iv && <p>Black–Scholes estimates use {r.iv*100}% annual volatility, {r.rate*100}% interest and zero dividends.
      Rising and flat candles follow open → low → high → close, falling candles reverse the extremes.
      Actual fills and stop timing can differ. Fixed size assumes sufficient capital and excludes slippage.</p>}
  </section>
}
