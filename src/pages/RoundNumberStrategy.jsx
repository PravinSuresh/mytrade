import { useState } from 'react'
import './RoundNumberStrategy.css'

const todayIST = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)

const fmtRs = n =>
  `${n >= 0 ? '+' : '-'}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`

const fmtOpt = n =>
  Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function monthLabel(yyyyMM) {
  const [y, m] = yyyyMM.split('-')
  return new Date(Number(y), Number(m) - 1, 1)
    .toLocaleString('en-IN', { month: 'long', year: 'numeric' })
}

function weekday(dateStr) {
  return new Date(dateStr + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short' })
}

function exitCls(reason) {
  if (reason === 'Stop Loss')    return 'rns__reason--sl'
  if (reason === 'NIFTY Exit')   return 'rns__reason--ne'
  if (reason === 'Market Close') return 'rns__reason--mc'
  if (reason === 'Take Profit')  return 'rns__reason--tp'
  return 'rns__reason--ok'
}
function exitIcon(reason) {
  if (reason === 'Stop Loss')    return '✕'
  if (reason === 'NIFTY Exit')   return '↓'
  if (reason === 'Market Close') return '⏹'
  if (reason === 'Take Profit')  return '★'
  return '✓'
}

function slLabel(state, isExpiry, noInitialSl, initialSlPct, sl, entry) {
  const niftyExpiry = noInitialSl && isExpiry
  if (state === 6 && niftyExpiry) {
    const pct = (sl != null && entry) ? Math.round((sl / entry - 1) * 100) : 0
    return `Floor +${pct}%`
  }
  if (state === 5) return 'Floor +50%'
  if (state === 4 && niftyExpiry) return 'Floor +40%'
  if (state === 3) return 'Trail +35%'
  if (state === 2) return 'Trail +15%'
  if (state === 1) return 'BE'
  if (niftyExpiry) return 'Floor −30%'
  if (noInitialSl) return 'No SL'
  if (isExpiry) return '−20%'
  return initialSlPct != null ? `−${Math.round(initialSlPct * 100)}%` : '−10%'
}

// ── Main page ─────────────────────────────────────────────────────────
export default function RoundNumberStrategy() {
  const [endDate,  setEndDate]  = useState(todayIST)
  const [months,   setMonths]   = useState('1')
  const [slPct,    setSlPct]    = useState('0.05')
  const [capital,  setCapital]  = useState('20000')
  const [trailing, setTrailing] = useState(false)
  const [bookAt15,  setBookAt15]  = useState(true)
  const [bookPct,   setBookPct]   = useState('0.15')
  const [niftyExit,   setNiftyExit]   = useState(true)
  const [niftyExitNE,    setNiftyExitNE]    = useState(true)
  const [immediateEntry, setImmediateEntry] = useState(true)
  const [otmStrikes,     setOtmStrikes]     = useState('1')
  const [touchDist,      setTouchDist]      = useState('10')
  const [pnlCaps,        setPnlCaps]        = useState(false)
  const [result,    setResult]   = useState(null)
  const [loading,   setLoading]  = useState(false)
  const [error,     setError]    = useState(null)

  const run = async () => {
    if (!endDate) { setError('Select an end date'); return }
    setLoading(true); setError(null); setResult(null)
    try {
      const params = new URLSearchParams({ endDate, months, trail: trailing ? '1' : '0', sl: slPct, capital, b15: bookAt15 ? '1' : '0', bp: bookPct, ne: niftyExit ? '1' : '0', nene: niftyExitNE ? '1' : '0', ie: immediateEntry ? '1' : '0', otm: otmStrikes, td: touchDist, pnlCaps: pnlCaps ? '1' : '0' })
      const r = await fetch(`/api/backtest/round-numbers?${params}`)
      const d = await r.json()
      if (d.error) setError(d.error)
      else         setResult(d)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="rns">

      {/* ── Left: inputs ──────────────────────────────────────────── */}
      <div className="rns__panel">
        <div className="rns__panel-title">Round Number Strategy</div>

        <div className="rns__field">
          <label className="rns__label">End Date</label>
          <input
            type="date"
            className="rns__input"
            value={endDate}
            max={todayIST()}
            onChange={e => setEndDate(e.target.value)}
          />
        </div>

        <div className="rns__field">
          <label className="rns__label">Look-back Period</label>
          <select className="rns__input" value={months} onChange={e => setMonths(e.target.value)}>
            <option value="1">1 Month</option>
            <option value="2">2 Months</option>
            <option value="3">3 Months</option>
            <option value="6">6 Months</option>
            <option value="12">12 Months</option>
          </select>
        </div>

        <div className="rns__field">
          <label className="rns__label">Stop Loss %</label>
          <select className="rns__input" value={slPct} onChange={e => setSlPct(e.target.value)}>
            <option value="0.05">5%</option>
            <option value="0.08">8%</option>
            <option value="0.10">10%</option>
          </select>
        </div>

        <div className="rns__field">
          <label className="rns__label">Capital per Leg (₹)</label>
          <select className="rns__input" value={capital} onChange={e => setCapital(e.target.value)}>
            <option value="20000">₹20,000</option>
            <option value="30000">₹30,000</option>
            <option value="50000">₹50,000</option>
            <option value="75000">₹75,000</option>
            <option value="100000">₹1,00,000</option>
            <option value="150000">₹1,50,000</option>
            <option value="200000">₹2,00,000</option>
          </select>
        </div>

        <label className="rns__checkbox-row">
          <input
            type="checkbox"
            className="rns__checkbox"
            checked={trailing}
            onChange={e => setTrailing(e.target.checked)}
          />
          <span className="rns__checkbox-label">Trailing Stop Loss</span>
        </label>

        <label className="rns__checkbox-row">
          <input
            type="checkbox"
            className="rns__checkbox"
            checked={bookAt15}
            onChange={e => setBookAt15(e.target.checked)}
          />
          <span className="rns__checkbox-label">Book profit at</span>
        </label>

        <div className="rns__radio-group">
          {[['0.15','15%'],['roundNum','Next round number'],['dayHL','Day high/low']].map(([val, label]) => (
            <label key={val} className={`rns__radio-row ${!bookAt15 ? 'rns__radio-row--disabled' : ''}`}>
              <input
                type="radio"
                className="rns__radio"
                name="bookPct"
                value={val}
                checked={bookPct === val}
                disabled={!bookAt15}
                onChange={() => setBookPct(val)}
              />
              <span className="rns__radio-label">{label}</span>
            </label>
          ))}
        </div>

        <label className="rns__checkbox-row">
          <input
            type="checkbox"
            className="rns__checkbox"
            checked={niftyExit}
            onChange={e => setNiftyExit(e.target.checked)}
          />
          <span className="rns__checkbox-label">NIFTY-based exit on expiry days</span>
        </label>

        <span className="rns__checkbox-label" style={{ display: 'block', marginBottom: 4 }}>Expiry strangle distance</span>
        <div className="rns__radio-group">
          {[['1','1 strike (50 pts)'],['2','2 strikes (100 pts)'],['3','3 strikes (150 pts)']].map(([val, label]) => (
            <label key={val} className="rns__radio-row">
              <input
                type="radio"
                className="rns__radio"
                name="otmStrikes"
                value={val}
                checked={otmStrikes === val}
                onChange={() => setOtmStrikes(val)}
              />
              <span className="rns__radio-label">{label}</span>
            </label>
          ))}
        </div>

        <label className="rns__checkbox-row">
          <input
            type="checkbox"
            className="rns__checkbox"
            checked={niftyExitNE}
            onChange={e => setNiftyExitNE(e.target.checked)}
          />
          <span className="rns__checkbox-label">NIFTY-based exit on non-expiry days</span>
        </label>

        <label className="rns__checkbox-row">
          <input
            type="checkbox"
            className="rns__checkbox"
            checked={immediateEntry}
            onChange={e => setImmediateEntry(e.target.checked)}
          />
          <span className="rns__checkbox-label">Immediate entry and exit</span>
        </label>

        <label className="rns__checkbox-row">
          <input
            type="checkbox"
            className="rns__checkbox"
            checked={pnlCaps}
            onChange={e => setPnlCaps(e.target.checked)}
          />
          <span className="rns__checkbox-label">Daily P&amp;L caps (non-expiry)</span>
        </label>

        <div className="rns__field">
          <label className="rns__label">Touch distance (points)</label>
          <select className="rns__input" value={touchDist} onChange={e => setTouchDist(e.target.value)}>
            {Array.from({ length: 11 }, (_, i) => i).map(v => (
              <option key={v} value={String(v)}>{v} pt{v !== 1 ? 's' : ''}</option>
            ))}
          </select>
        </div>

        <button className="rns__run-btn" onClick={run} disabled={loading}>
          {loading ? <><span className="rns__spinner" /> Analyzing…</> : 'Run Strategy'}
        </button>

        {error && <div className="rns__error">{error}</div>}

        <div className="rns__assumptions">
          <div className="rns__assumptions-title">Strategy Rules</div>
          <div>NIFTY within {touchDist} pt{touchDist !== '1' ? 's' : ''} of any ×100 level → ATM straddle (CE + PE)</div>
          <div>Expiry day (Tue / prior working day) → {otmStrikes} strike{otmStrikes !== '1' ? 's' : ''} OTM strangle ({parseInt(otmStrikes) * 50} pts)</div>
          <div>₹{Number(capital).toLocaleString('en-IN')} per leg · NIFTY lot = 65</div>
          <div>Stop loss: {(parseFloat(slPct) * 100).toFixed(0)}% of entry premium</div>
          <div>Max 3 pairs before 12 PM (6 leg-SL limit) · 1 pair after (2 leg-SL limit)</div>
          <div>No new entries after 2:30 PM</div>
          {pnlCaps && <div>P&amp;L caps: +30% profit before noon → no more trades for the day · −15% loss before noon → no trades before noon</div>}
          {!niftyExit && <div>Expiry day: +10% → BE · +70% → SL locks at +35% · no partial booking</div>}
          {niftyExit && otmStrikes === '1' && <div>Expiry (1 OTM, NIFTY exit): −30% max loss · +15%→NIFTY crosses touch level exits · +70%→floor +40% · +100%→floor +50% · +150%+→progressive</div>}
          {niftyExit && otmStrikes === '2' && <div>Expiry (2 OTM, NIFTY exit): −30% max loss · +25%→NIFTY touches touch level exits · +70%→floor +40% · +100%→floor +50% · +150%+→progressive</div>}
          {niftyExit && otmStrikes === '3' && <div>Expiry (3 OTM, NIFTY exit): −30% max loss · +50%→NIFTY within 15 pts exits · +70%→floor +40% · +100%→floor +50% · +150%+→progressive</div>}
          {niftyExitNE && !bookAt15 && <div>Non-expiry (NIFTY exit): no SL · exit if NIFTY ±15 pts from touch level</div>}
          {bookAt15 && <div>Non-expiry downside: SL at −10% option loss OR NIFTY ±15 pts from touch level, whichever fires first</div>}
          {niftyExitNE && bookAt15 && (bookPct === 'roundNum' || bookPct === 'dayHL') && <div>Non-expiry (smart target): snap option price when NIFTY enters 10 pts of T1 · reverse to T1→exit at snap · T2 zone→immediate exit · 3:15 PM→max(snap, market)</div>}
          <div>+10% gain → SL moves to entry (breakeven)</div>
          {trailing && <div>+25% gain → SL moves to entry ×1.15 (trailing)</div>}
          {bookAt15 && bookPct === '0.15' && <div>Book full profit at 15% gain (non-expiry days only)</div>}
          {bookAt15 && (bookPct === 'roundNum' || bookPct === 'dayHL') && <div>Smart target: T1 = nearer of next round number / day H-L · T2 = farther · exit on T2 zone or reversal floors</div>}
          {!bookAt15 && <div>Book 50 % at next round number</div>}
          <div>All open positions squared off by 3:15 PM</div>
          <div className="rns__assumptions-sub">Black-Scholes · IV 15 % · RF 6.5 %</div>
        </div>
      </div>

      {/* ── Right: backtest results ───────────────────────────────── */}
      <div className="rns__results">
        <div className="rns__tab-bar">
          {result && (() => {
            const net = result.months.reduce((s, m) => s + m.totalPnl, 0)
            return (
              <span className={`rns__tab-net ${net >= 0 ? 'rns__pos' : 'rns__neg'}`}>
                {result.numMonths} month{result.numMonths !== 1 ? 's' : ''} · {fmtRs(net)}
              </span>
            )
          })()}
        </div>

        <div className="rns__tab-pane">
          {!result && !loading && (
            <div className="rns__empty" style={{ paddingTop: 40 }}>
              Select end date and period, then click Run Strategy.
            </div>
          )}
          {result && result.months.map(mon => <MonthSection key={mon.month} mon={mon} slPct={parseFloat(slPct)} />)}
        </div>
      </div>
    </div>
  )
}

// ── Month section ─────────────────────────────────────────────────────
function MonthSection({ mon, slPct }) {
  const pos   = mon.totalPnl >= 0
  const [open, setOpen] = useState(true)

  return (
    <div className="rns__month">
      <button className="rns__month-hd" onClick={() => setOpen(o => !o)}>
        <span className="rns__month-chevron">{open ? '▾' : '▸'}</span>
        <span className="rns__month-name">{monthLabel(mon.month)}</span>
        <div className="rns__month-meta">
          <span className="rns__badge">{mon.totalTrades} straddles</span>
          <span className="rns__badge">{mon.totalSlHits} SL hits</span>
          <span className={`rns__month-pnl ${pos ? 'rns__pos' : 'rns__neg'}`}>
            {fmtRs(mon.totalPnl)}
          </span>
        </div>
      </button>

      {open && (
        <div className="rns__month-body">
          {mon.days.map(day => <DaySection key={day.date} day={day} slPct={slPct} />)}

          <div className="rns__month-total">
            <span>Monthly Total — {monthLabel(mon.month)}</span>
            <span className={pos ? 'rns__pos' : 'rns__neg'}>{fmtRs(mon.totalPnl)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Day section ───────────────────────────────────────────────────────
function DaySection({ day, slPct }) {
  const pos     = day.totalPnl >= 0
  const hasTrades = day.trades.length > 0

  return (
    <div className={`rns__day ${hasTrades ? '' : 'rns__day--quiet'}`}>
      <div className="rns__day-hd">
        <span className="rns__day-date">
          {day.date} <span className="rns__day-wd">{weekday(day.date)}</span>
          {day.isExpiryDay && <span className="rns__badge rns__badge--expiry">Expiry</span>}
        </span>
        <div className="rns__day-meta">
          {!hasTrades && <span className="rns__quiet">No round-number touches</span>}
          {hasTrades && <>
            <span className="rns__badge">{day.trades.length} straddle{day.trades.length !== 1 ? 's' : ''}</span>
            {day.slHits > 0 && (
              <span className="rns__badge rns__badge--sl">
                {day.slHitsBeforeNoon > 0 && day.slHitsAfterNoon > 0
                  ? `${day.slHitsBeforeNoon}+${day.slHitsAfterNoon} SL`
                  : `${day.slHits} SL`}
              </span>
            )}
            <span className={`rns__day-pnl ${pos ? 'rns__pos' : 'rns__neg'}`}>{fmtRs(day.totalPnl)}</span>
          </>}
        </div>
      </div>

      {hasTrades && (
        <div className="rns__table-wrap">
          <table className="rns__table">
            <thead>
              <tr>
                <th className="rns__th-idx">#</th>
                <th>Touch</th>
                <th>Level</th>
                <th>Entry</th>
                <th>Leg</th>
                <th>Strike</th>
                <th className="rns__th-r">Entry ₹</th>
                <th className="rns__th-r">Lots</th>
                <th className="rns__th-r">SL ₹</th>
                <th className="rns__th-r">SL State</th>
                <th>50 % Book</th>
                <th className="rns__th-r">Exit ₹</th>
                <th>Exit Reason</th>
                <th className="rns__th-r">Leg P&L</th>
              </tr>
            </thead>
            <tbody>
              {day.trades.map((t, ti) => <TradeRows key={ti} trade={t} idx={ti} slPct={slPct} />)}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ── Trade rows (CE + PE + total) ──────────────────────────────────────
function TradeRows({ trade, idx, slPct }) {
  const pos = trade.totalPnl >= 0

  return (
    <>
      {/* CE row */}
      <tr className="rns__row rns__row--ce">
        <td rowSpan={2} className="rns__td-idx">#{idx + 1}</td>
        <td rowSpan={2} className="rns__td-time">{trade.touchTime}</td>
        <td rowSpan={2} className="rns__td-level">{trade.touchLevel.toLocaleString('en-IN')}</td>
        <td rowSpan={2} className="rns__td-nifty">{trade.entryNifty.toFixed(0)}</td>
        <LegCells leg={trade.ce} isExpiry={trade.isStrangle} noInitialSl={trade.isNiftyExit || trade.isNiftyExitNE} slPct={trade.isBookAt15NE ? 0.10 : slPct} />
      </tr>

      {/* PE row */}
      <tr className="rns__row rns__row--pe">
        <LegCells leg={trade.pe} isExpiry={trade.isStrangle} noInitialSl={trade.isNiftyExit || trade.isNiftyExitNE} slPct={trade.isBookAt15NE ? 0.10 : slPct} />
      </tr>

      {/* Trade total */}
      <tr className={`rns__row rns__row--total ${pos ? 'rns__row--total-pos' : 'rns__row--total-neg'}`}>
        <td colSpan={13} className="rns__td-total-lbl">Trade #{idx + 1} total</td>
        <td className={`rns__td-r ${pos ? 'rns__pos' : 'rns__neg'}`}>{fmtRs(trade.totalPnl)}</td>
      </tr>
    </>
  )
}

// ── Individual leg cells ──────────────────────────────────────────────
function LegCells({ leg, isExpiry, noInitialSl, slPct }) {
  const pos = leg.totalPnl >= 0
  return (
    <>
      <td className={`rns__td-type rns__td-type--${leg.type.toLowerCase()}`}>{leg.type}</td>
      <td className="rns__td-strike">{leg.strike}</td>
      <td className="rns__td-r">{fmtOpt(leg.entry)}</td>
      <td className="rns__td-r">{leg.initialLots}</td>
      <td className="rns__td-r">{noInitialSl ? <span className="rns__dash">—</span> : fmtOpt(leg.sl)}</td>
      <td className="rns__td-sl-state">{slLabel(leg.slState, isExpiry, noInitialSl, slPct, leg.sl, leg.entry)}</td>
      <td className="rns__td-half">
        {leg.halfBooked
          ? <><span className="rns__hb-time">{leg.halfBookTime}</span> <span className="rns__hb-pnl">{fmtRs(leg.halfBookPnl)}</span></>
          : <span className="rns__dash">—</span>}
      </td>
      <td className="rns__td-r">{fmtOpt(leg.exitPrice)}</td>
      <td className={`rns__td-reason ${exitCls(leg.exitReason)}`}>
        {exitIcon(leg.exitReason)} {leg.exitReason}
        {leg.exitTime && <span className="rns__exit-time"> · {leg.exitTime}</span>}
      </td>
      <td className={`rns__td-r ${pos ? 'rns__pos' : 'rns__neg'}`}>{fmtRs(leg.totalPnl)}</td>
    </>
  )
}
