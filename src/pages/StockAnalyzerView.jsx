import { useState, useCallback } from 'react'
import './StockAnalyzerView.css'
import RuleToggles, { rulesToQuery } from '../components/RuleToggles'

function toDateStr(d) {
  return d.toLocaleDateString('en-CA')  // YYYY-MM-DD
}

function lastWeekdayStr() {
  const d = new Date()
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1)
  return toDateStr(d)
}

function nearestPrevWeekday(dateStr) {
  const d = new Date(dateStr + 'T12:00:00')
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1)
  return toDateStr(d)
}

const NIFTY50 = [
  'ADANIENT','ADANIPORTS','APOLLOHOSP','ASIANPAINT','AXISBANK',
  'BAJAJ-AUTO','BAJFINANCE','BAJAJFINSV','BEL','BHARTIARTL',
  'CIPLA','COALINDIA','ITC','DRREDDY',
  'EICHERMOT','GRASIM','HCLTECH','HDFCBANK','HDFCLIFE',
  'HEROMOTOCO','HINDALCO','HINDUNILVR','ICICIBANK','INDUSINDBK',
  'INFY','JSWSTEEL','KOTAKBANK','LT','M&M',
  'MARUTI','NESTLEIND','NTPC','ONGC','POWERGRID',
  'RELIANCE','SBILIFE','SBIN','SHRIRAMFIN','SUNPHARMA',
  'TATACONSUM','TMPV','TATASTEEL','TCS','TECHM',
  'TITAN','TRENT','ULTRACEMCO','WIPRO','ZOMATO','ETERNAL','MAXHEALTH','INDIGO','NIFTY'
].sort()

const EVENT_META = {
  watchlist_entry: { icon: '●', label: 'Entered watchlist', className: 'ev--entry' },
  watchlist_exit:  { icon: '○', label: 'Exited watchlist',  className: 'ev--exit'  },
  pullback_start:  { icon: '↓', label: 'Pullback started',  className: 'ev--pb'    },
  pullback_end:    { icon: '↑', label: 'Pullback ended',    className: 'ev--pbe'   },
  buy_signal:      { icon: '★', label: 'BUY signal',        className: 'ev--buy'   },
}

function eventDescription(e) {
  if (e.type === 'watchlist_entry') return `Entered watchlist — ${e.trend}`
  if (e.type === 'watchlist_exit') {
    const base = `Exited watchlist — ${e.trend} conditions lost`
    return e.reasons?.length ? `${base}: ${e.reasons.join('; ')}` : base
  }
  if (e.type === 'pullback_start')  return `${e.trend === 'bullish' ? 'Bullish' : 'Bearish'} pullback started`
  if (e.type === 'pullback_end')    return `Pullback ${e.reason}`
  if (e.type === 'buy_signal')
    return `BUY signal — price broke ${e.trend === 'bullish' ? 'above' : 'below'} ₹${e.level}`
  return e.type
}

export default function StockAnalyzerView({ ruleToggles, onRuleChange }) {
  const [symbol,      setSymbol]      = useState(NIFTY50[0])
  const [date,        setDate]        = useState(lastWeekdayStr)
  const [weekendWarn, setWeekendWarn] = useState(false)
  const [loading,     setLoading]     = useState(false)
  const [result,      setResult]      = useState(null)
  const [analyzed,    setAnalyzed]    = useState(null)

  const handleAnalyze = useCallback(async () => {
    setLoading(true)
    setResult(null)
    setAnalyzed(symbol)
    try {
      const r    = await fetch(`/api/analyze-stock/${encodeURIComponent(symbol)}?date=${date}&${rulesToQuery(ruleToggles)}`)
      const data = await r.json()
      setResult(data)
    } catch (e) {
      setResult({ error: e.message })
    } finally {
      setLoading(false)
    }
  }, [symbol, date, ruleToggles])

  const handleSymbolChange = e => {
    setSymbol(e.target.value)
    setResult(null)
    setAnalyzed(null)
  }

  const handleDateChange = e => {
    const raw = e.target.value
    const d   = new Date(raw + 'T12:00:00')
    const isWeekend = d.getDay() === 0 || d.getDay() === 6
    if (isWeekend) {
      setWeekendWarn(true)
      setDate(nearestPrevWeekday(raw))
    } else {
      setWeekendWarn(false)
      setDate(raw)
    }
    setResult(null)
    setAnalyzed(null)
  }

  return (
    <div className="sav">
      {/* ── Left control panel ────────────────────────────── */}
      <div className="sav__left">
        <div className="sav__label">Select stock</div>
        <select
          className="sav__select"
          value={symbol}
          onChange={handleSymbolChange}
        >
          {NIFTY50.map(s => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>

        <div className="sav__label">Select date</div>
        <input
          type="date"
          className="sav__date-input"
          value={date}
          max={lastWeekdayStr()}
          min="2023-01-01"
          onChange={handleDateChange}
        />
        {weekendWarn && (
          <div className="sav__weekend-warn">Weekend — moved to nearest Friday</div>
        )}

        {ruleToggles && onRuleChange && (
          <RuleToggles rules={ruleToggles} onChange={onRuleChange} />
        )}

        <button
          className="sav__btn"
          onClick={handleAnalyze}
          disabled={loading}
        >
          {loading ? <span className="sav__spinner" /> : 'Analyze'}
        </button>

        {result?.date && (
          <div className="sav__date-badge">
            <span className="sav__date-label">Data date</span>
            <span className="sav__date-val">{result.date}</span>
          </div>
        )}
      </div>

      {/* ── Right results panel ───────────────────────────── */}
      <div className="sav__right">
        {!analyzed && !loading && (
          <div className="sav__empty">
            Select a stock and click <strong>Analyze</strong> to see the day's trading timeline.
          </div>
        )}

        {loading && (
          <div className="sav__loading">
            <span className="sav__spinner sav__spinner--lg" />
            <span>Analyzing {symbol}…</span>
          </div>
        )}

        {result?.error && !loading && (
          <div className="sav__error">{result.error}</div>
        )}

        {result && !result.error && !loading && (
          <>
            <div className="sav__header-row">
              <span className="sav__sym">{result.symbol}</span>
              <span className="sav__sub">— {result.date}</span>
              {result.rvolSpike && (
                <span className="sav__rvol-badge" title="Relative volume ≥2× historical avg occurred at least once today">RVOL &gt;2 ✓</span>
              )}
            </div>

            {/* Event timeline */}
            {result.events?.length > 0 ? (
              <div className="sav__section">
                <div className="sav__section-title">Timeline</div>
                <ul className="sav__timeline">
                  {result.events.map((e, i) => {
                    const meta = EVENT_META[e.type] || { icon: '·', className: '' }
                    return (
                      <li key={i} className={`sav__ev ${meta.className}`}>
                        <span className="sav__ev-time">{e.time}</span>
                        <span className="sav__ev-icon">{meta.icon}</span>
                        <span className="sav__ev-desc">{eventDescription(e)}</span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : (
              <div className="sav__no-events">No qualifying watchlist or pullback events found today.</div>
            )}

            {/* Claude narrative */}
            {result.analysis && (
              <div className="sav__section">
                <div className="sav__section-title">AI Analysis</div>
                <div className="sav__analysis">{result.analysis}</div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
