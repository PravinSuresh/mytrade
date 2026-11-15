import { useState } from 'react'
import './PrevHighLow.css'

// ── Helpers ──────────────────────────────────────────────────────────────
function getISTNow() { return new Date(Date.now() + 330 * 60000) }

function fmtRs(n, forceSign = false) {
  if (n == null) return '—'
  const abs  = Math.abs(Math.round(n))
  const sign = n >= 0 ? (forceSign ? '+' : '') : '−'
  if (abs >= 10000000) return `${sign}₹${(abs / 10000000).toFixed(2)}Cr`
  if (abs >= 100000)   return `${sign}₹${(abs / 100000).toFixed(2)}L`
  if (abs >= 1000)     return `${sign}₹${abs.toLocaleString('en-IN')}`
  return `${sign}₹${abs}`
}

function fmtN(n) { return n?.toLocaleString('en-IN') ?? '—' }

// Default date range: last 30 days
function defaultDates() {
  const now = getISTNow()
  const end = now.toISOString().slice(0, 10)
  const d   = new Date(now)
  d.setDate(d.getDate() - 30)
  return { start: d.toISOString().slice(0, 10), end }
}

// ── Summary cards ─────────────────────────────────────────────────────────
function SCard({ label, value, sub, cls }) {
  return (
    <div className={`phl__scard ${cls ?? ''}`}>
      <div className="phl__scard-label">{label}</div>
      <div className={`phl__scard-value ${cls?.includes('net') ? 'phl__scard-value--lg' : ''} ${value?.props ? '' : (String(value).startsWith('−') || String(value).startsWith('-') ? 'phl__neg' : String(value).startsWith('+') || (!String(value).startsWith('₹') && parseFloat(value) > 0) ? 'phl__pos' : '')}`}>
        {value}
      </div>
      {sub && <div className="phl__scard-sub">{sub}</div>}
    </div>
  )
}

// ── Single trade block in the table ──────────────────────────────────────
function TradeRows({ trade, showDate, date, niftyClose, niftyHigh, niftyLow, prevHigh, prevLow }) {
  const isHigh = trade.trigger === 'HIGH'

  const pnlClass = n => n > 0 ? 'phl__pos' : n < 0 ? 'phl__neg' : ''

  return (
    <>
      {/* Primary trade row */}
      <tr>
        {showDate && (
          <td rowSpan={trade.reversal ? 4 : 2} style={{ verticalAlign: 'middle' }}>
            <div className="phl__fw" style={{ color: '#e2e8f0' }}>{date}</div>
            <div style={{ fontSize: '0.70rem', color: '#4b5563', marginTop: 2 }}>
              H {fmtN(Math.round(niftyHigh))} / L {fmtN(Math.round(niftyLow))} / C {fmtN(Math.round(niftyClose))}
            </div>
          </td>
        )}
        <td>
          <span className={`phl__tag phl__tag--${isHigh ? 'high' : 'low'}`}>
            {isHigh ? 'PREV HIGH' : 'PREV LOW'}
          </span>
          <span style={{ fontSize: '0.70rem', color: '#6b7280', marginLeft: 6 }}>
            {fmtN(Math.round(isHigh ? prevHigh : prevLow))}
          </span>
        </td>
        <td>
          <span className={`phl__tag phl__tag--${trade.type.toLowerCase()}`}>{trade.type}</span>
          <span className="phl__muted" style={{ fontSize: '0.72rem', marginLeft: 5 }}>
            {fmtN(trade.strike)} · exp {trade.expiry}
          </span>
        </td>
        <td className="phl__r phl__mono">₹{trade.entryPremium.toFixed(2)}</td>
        <td className="phl__r phl__mono">₹{trade.exitPremium.toFixed(2)}</td>
        <td className={`phl__r phl__fw ${pnlClass(trade.pnlPct)}`}>{trade.pnlPct > 0 ? '+' : ''}{trade.pnlPct.toFixed(1)}%</td>
        <td className={`phl__r phl__fw ${pnlClass(trade.pnlRs)}`}>{fmtRs(trade.pnlRs, true)}</td>
        <td style={{ fontSize: '0.75rem', color: '#6b7280' }}>{trade.exitReason}</td>
      </tr>

      {/* Reversal label row */}
      {trade.reversal && (
        <>
          <tr className="phl__subrow">
            <td colSpan={7} style={{ paddingTop: 2, paddingBottom: 2 }}>
              <span className="phl__tag phl__tag--sl">↪ Reversal</span>
              <span style={{ fontSize: '0.70rem', color: '#6b7280', marginLeft: 6 }}>
                SL hit on {trade.type} → entered {trade.reversal.type}
              </span>
            </td>
          </tr>
          <tr className="phl__subrow">
            <td style={{ paddingLeft: 28, color: '#6b7280', fontSize: '0.72rem' }}>↪</td>
            <td>
              <span className={`phl__tag phl__tag--${trade.reversal.type.toLowerCase()}`}>{trade.reversal.type}</span>
              <span className="phl__muted" style={{ fontSize: '0.72rem', marginLeft: 5 }}>
                {fmtN(trade.reversal.strike)}
              </span>
              {trade.reversal.slHit && <span className="phl__tag phl__tag--sl" style={{ marginLeft: 4 }}>2nd SL</span>}
            </td>
            <td className="phl__r phl__mono">₹{trade.reversal.entryPremium.toFixed(2)}</td>
            <td className="phl__r phl__mono">₹{trade.reversal.exitPremium.toFixed(2)}</td>
            <td className={`phl__r phl__fw ${pnlClass(trade.reversal.pnlPct)}`}>
              {trade.reversal.pnlPct > 0 ? '+' : ''}{trade.reversal.pnlPct.toFixed(1)}%
            </td>
            <td className={`phl__r phl__fw ${pnlClass(trade.reversal.pnlRs)}`}>{fmtRs(trade.reversal.pnlRs, true)}</td>
            <td style={{ fontSize: '0.75rem', color: '#6b7280' }}>{trade.reversal.exitReason}</td>
          </tr>
        </>
      )}

      {/* Trade total */}
      <tr className="phl__subrow">
        <td colSpan={5} style={{ color: '#4b5563', fontSize: '0.72rem', paddingTop: 3, paddingBottom: 8 }}>
          Trade P&L
        </td>
        <td colSpan={2}
          className={`phl__r phl__fw ${pnlClass(trade.totalPnlRs)}`}
          style={{ paddingBottom: 8 }}
        >
          {fmtRs(trade.totalPnlRs, true)}
        </td>
      </tr>
    </>
  )
}

// ── Main component ────────────────────────────────────────────────────────
export default function PrevHighLow() {
  const def = defaultDates()
  const [start,   setStart]   = useState(def.start)
  const [end,     setEnd]     = useState(def.end)
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState(null)
  const [data,    setData]    = useState(null)

  const run = async () => {
    if (!start || !end || start > end) { setError('Please select a valid date range.'); return }
    setLoading(true); setError(null); setData(null)
    try {
      const r = await fetch(`/api/prevhl/backtest?start=${start}&end=${end}`)
      const d = await r.json()
      if (!d.connected)  throw new Error('Zerodha not connected. Please connect via the status bar.')
      if (d.error)       throw new Error(d.error)
      setData(d)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const results   = data?.results ?? []
  const tradeDays = results.filter(r => !r.noTrade)
  const noDays    = results.filter(r =>  r.noTrade)

  // Win/loss breakdown including no-trade days
  const winDays  = data?.winDays  ?? 0
  const lossDays = data?.lossDays ?? 0
  const netPnl   = data?.netPnl   ?? 0

  return (
    <div className="phl">

      {/* ── Header ──────────────────────────────────────────────────── */}
      <div className="phl__header">
        <div className="phl__title">Prev High / Low Strategy — Backtest</div>
        <div className="phl__controls">
          <span className="phl__label">From</span>
          <input type="date" className="phl__dateinput" value={start}
            max={end} onChange={e => setStart(e.target.value)} />
          <span className="phl__label">To</span>
          <input type="date" className="phl__dateinput" value={end}
            min={start} max={getISTNow().toISOString().slice(0,10)}
            onChange={e => setEnd(e.target.value)} />
          <button className="phl__btn" onClick={run} disabled={loading}>
            {loading ? <><span className="phl__spinner" /> Running…</> : 'Run Backtest'}
          </button>
        </div>
      </div>

      {/* ── Error ────────────────────────────────────────────────────── */}
      {error && <div className="phl__error">{error}</div>}

      {/* ── Empty ────────────────────────────────────────────────────── */}
      {!data && !loading && !error && (
        <div className="phl__empty">
          Pick a date range and click Run Backtest to simulate the strategy on NIFTY.
        </div>
      )}

      {/* ── Results ──────────────────────────────────────────────────── */}
      {data && (
        <>
          {/* Summary cards */}
          <div className="phl__summary">
            <div className={`phl__scard phl__scard--net`}>
              <div className="phl__scard-label">Net P&L</div>
              <div className={`phl__scard-value phl__scard-value--lg ${netPnl >= 0 ? 'phl__pos' : 'phl__neg'}`}>
                {fmtRs(netPnl, true)}
              </div>
              <div className="phl__scard-sub">{start} → {end} · 1 lot (75 qty) per trade</div>
            </div>

            <div className="phl__scard">
              <div className="phl__scard-label">Trading Days</div>
              <div className="phl__scard-value">{tradeDays.length}</div>
              <div className="phl__scard-sub">of {results.length} total days</div>
            </div>

            <div className="phl__scard">
              <div className="phl__scard-label">Win Days</div>
              <div className="phl__scard-value phl__pos">{winDays}</div>
              <div className="phl__scard-sub">days net positive</div>
            </div>

            <div className="phl__scard">
              <div className="phl__scard-label">Loss Days</div>
              <div className="phl__scard-value phl__neg">{lossDays}</div>
              <div className="phl__scard-sub">days net negative</div>
            </div>

            <div className="phl__scard">
              <div className="phl__scard-label">No-Trade Days</div>
              <div className="phl__scard-value phl__muted">{noDays.length}</div>
              <div className="phl__scard-sub">prev H/L not touched</div>
            </div>
          </div>

          {/* Day-by-day results table */}
          <div className="phl__table-wrap">
            <div className="phl__table-hd">
              <div className="phl__table-title">Day-by-Day Results</div>
              <span className="phl__muted" style={{ fontSize: '0.70rem' }}>
                Black-Scholes approx · 15% IV · 1 lot · 3 OTM strike · weekly expiry
              </span>
            </div>
            <div className="phl__table-scroll">
              <table className="phl__table">
                <thead>
                  <tr>
                    <th style={{ width: 120 }}>Date / NIFTY</th>
                    <th>Trigger</th>
                    <th>Instrument</th>
                    <th className="phl__r">Entry ₹</th>
                    <th className="phl__r">Exit ₹</th>
                    <th className="phl__r">Return %</th>
                    <th className="phl__r">P&L (₹)</th>
                    <th>Exit Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((row, ri) => {
                    if (row.noTrade) {
                      return (
                        <tr key={ri} className="phl__notraderow">
                          <td className="phl__fw" style={{ color: '#374151' }}>{row.date}</td>
                          <td colSpan={6} style={{ color: '#2d3748' }}>
                            No trade — NIFTY range [{fmtN(Math.round(row.niftyLow))} – {fmtN(Math.round(row.niftyHigh))}]
                            did not touch prev H {fmtN(Math.round(row.prevHigh))} / prev L {fmtN(Math.round(row.prevLow))}
                          </td>
                          <td className="phl__r phl__muted">—</td>
                        </tr>
                      )
                    }

                    const rows = []
                    row.trades.forEach((trade, ti) => {
                      rows.push(
                        <TradeRows
                          key={`${ri}-${ti}`}
                          trade={trade}
                          showDate={ti === 0}
                          date={row.date}
                          niftyClose={row.niftyClose}
                          niftyHigh={row.niftyHigh}
                          niftyLow={row.niftyLow}
                          prevHigh={row.prevHigh}
                          prevLow={row.prevLow}
                        />
                      )
                    })

                    // Day total row (only if > 1 trade on the day)
                    if (row.trades.length > 1) {
                      rows.push(
                        <tr key={`${ri}-tot`} className="phl__totalrow">
                          <td colSpan={6} style={{ color: '#6b7280', fontSize: '0.74rem' }}>
                            Day total ({row.trades.length} trades)
                          </td>
                          <td className={`phl__r phl__fw ${row.dayTotalPnlRs >= 0 ? 'phl__pos' : 'phl__neg'}`}>
                            {fmtRs(row.dayTotalPnlRs, true)}
                          </td>
                          <td />
                        </tr>
                      )
                    }

                    return rows
                  })}

                  {/* Grand total */}
                  {results.length > 0 && (
                    <tr className="phl__totalrow">
                      <td colSpan={6} style={{ color: '#9ca3af' }}>
                        NET TOTAL — {tradeDays.length} trading day{tradeDays.length !== 1 ? 's' : ''}
                        &nbsp;({winDays}W / {lossDays}L)
                      </td>
                      <td className={`phl__r phl__fw ${netPnl >= 0 ? 'phl__pos' : 'phl__neg'}`}
                        style={{ fontSize: '1rem' }}>
                        {fmtRs(netPnl, true)}
                      </td>
                      <td />
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="phl__footnote">
            Approximate backtest using daily OHLC · Black-Scholes (σ=15%, r=6.5%) · 1 lot 75 qty · 3 OTM strike
            · Intraday sequence approximated from day's H/L/C
          </div>
        </>
      )}
    </div>
  )
}
