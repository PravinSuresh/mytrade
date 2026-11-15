import { useState } from 'react'
import './DailyReportView.css'
import RuleToggles, { rulesToQuery } from '../components/RuleToggles'

const TIME_FILTERS = [
  { id: 'before10', label: 'Before 10:00 AM', test: t => t < '10:00' },
  { id: '10to12',   label: '10 AM – 12 PM',   test: t => t >= '10:00' && t < '12:00' },
  { id: 'after12',  label: 'After 12 PM',      test: t => t >= '12:00' },
]

function lastWeekday() {
  const d = new Date()
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1)
  return d.toLocaleDateString('en-CA')
}

function nearestPrevWeekday(dateStr) {
  const d = new Date(dateStr + 'T12:00:00')
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1)
  return d.toLocaleDateString('en-CA')
}

export default function DailyReportView({ ruleToggles, onRuleChange }) {
  const [date,        setDate]        = useState(lastWeekday)
  const [weekendWarn, setWeekendWarn] = useState(false)
  const [loading,     setLoading]     = useState(false)
  const [result,      setResult]      = useState(null)
  const [timeFilters, setTimeFilters] = useState({})

  function handleDateChange(e) {
    const raw = e.target.value
    const d = new Date(raw + 'T12:00:00')
    const isWeekend = d.getDay() === 0 || d.getDay() === 6
    setWeekendWarn(isWeekend)
    setDate(isWeekend ? nearestPrevWeekday(raw) : raw)
    setResult(null)
    setTimeFilters({})
  }

  async function handleScan() {
    setLoading(true)
    setResult(null)
    setTimeFilters({})
    try {
      const r    = await fetch(`/api/daily-report?date=${date}&${rulesToQuery(ruleToggles)}`)
      const data = await r.json()
      setResult(data)
    } catch (e) {
      setResult({ error: e.message })
    } finally {
      setLoading(false)
    }
  }

  const toggleFilter = id => setTimeFilters(prev => ({ ...prev, [id]: !prev[id] }))

  const activeFilters = TIME_FILTERS.filter(f => timeFilters[f.id])
  const allStocks     = result?.stocks ?? []
  const stocks        = (activeFilters.length === 0
    ? allStocks
    : allStocks.filter(s => s.buyEvents.some(e => activeFilters.some(f => f.test(e.time))))
  ).slice().sort((a, b) => {
    const aFirst = a.buyEvents.length ? a.buyEvents[0].time : '99:99'
    const bFirst = b.buyEvents.length ? b.buyEvents[0].time : '99:99'
    return aFirst < bFirst ? -1 : aFirst > bFirst ? 1 : 0
  })

  // For each visible stock, pick the sim15 for the earliest buy event that falls
  // within the active filters (or the first buy event when no filter is set).
  function getFilteredSim15(s) {
    if (!s.sim15Map) return s.sim15
    if (activeFilters.length === 0) return s.sim15
    const match = s.buyEvents.find(e => activeFilters.some(f => f.test(e.time)))
    return match ? (s.sim15Map[match.time] ?? null) : null
  }

  const simStocks = stocks.filter(s => getFilteredSim15(s) !== null)
  const netPnl    = simStocks.reduce((sum, s) => sum + getFilteredSim15(s).pnl, 0)

  return (
    <div className="drv">
      <div className="drv__toolbar">
        <h2 className="drv__title">Daily Signals</h2>
        <p className="drv__sub">
          NIFTY 50 stocks that entered the watchlist and triggered a BUY signal today
        </p>
        {ruleToggles && onRuleChange && (
          <RuleToggles rules={ruleToggles} onChange={onRuleChange} />
        )}
        <div className="drv__date-row">
          <input
            type="date"
            className="drv__date-input"
            value={date}
            max={lastWeekday()}
            min="2023-01-01"
            onChange={handleDateChange}
          />
          {weekendWarn && (
            <span className="drv__weekend-warn">Weekend — moved to nearest Friday</span>
          )}
        </div>
        <button className="drv__btn" onClick={handleScan} disabled={loading}>
          {loading
            ? <><span className="drv__spinner" /> Scanning all NIFTY 50…</>
            : 'Scan'}
        </button>
        {result?.date && !result.error && (
          <span className="drv__date">{result.date}</span>
        )}
      </div>

      {allStocks.length > 0 && !loading && (
        <div className="drv__time-filters">
          <span className="drv__tf-label">BUY time:</span>
          {TIME_FILTERS.map(f => (
            <label key={f.id} className={`drv__tf-check ${timeFilters[f.id] ? 'drv__tf-check--on' : ''}`}>
              <input type="checkbox" checked={!!timeFilters[f.id]} onChange={() => toggleFilter(f.id)} />
              {f.label}
            </label>
          ))}
        </div>
      )}

      {loading && (
        <div className="drv__loading">
          <span className="drv__spinner drv__spinner--lg" />
          <span>Fetching 5-min candles for all 50 stocks — takes about 15–20 seconds</span>
        </div>
      )}

      {result?.error && (
        <div className="drv__error">{result.error}</div>
      )}

      {result && !result.error && !loading && (
        allStocks.length === 0 ? (
          <div className="drv__empty">
            No NIFTY 50 stock entered the watchlist and triggered a BUY signal on {result.date ?? 'today'}.
          </div>
        ) : (
          <>
            <div className="drv__results-header">
              <div className="drv__count">
                <strong>{stocks.length}</strong>
                {activeFilters.length > 0 && <> of {allStocks.length}</>}
                {' '}stock{stocks.length !== 1 ? 's' : ''}
                {activeFilters.length > 0 && ' match filter'}
              </div>

              {simStocks.length > 0 && (
                <div className="drv__net-pnl-box">
                  <span className="drv__net-pnl-label">
                    Net 15-min P&amp;L
                    {activeFilters.length > 0 && (
                      <span className="drv__net-pnl-slot">
                        {' '}· {activeFilters.map(f => f.label).join(', ')}
                      </span>
                    )}
                  </span>
                  <span className={`drv__net-pnl-val ${netPnl >= 0 ? 'drv__net-pnl--up' : 'drv__net-pnl--dn'}`}>
                    {netPnl >= 0 ? '+' : ''}₹{Math.abs(netPnl).toLocaleString('en-IN')}
                  </span>
                  <span className="drv__net-pnl-sub">
                    {simStocks.length} trade{simStocks.length !== 1 ? 's' : ''} · ~₹1L each · est.
                  </span>
                </div>
              )}
            </div>

            {stocks.length === 0 ? (
              <div className="drv__empty">No stocks with BUY signals in the selected time window.</div>
            ) : (
              <table className="drv__table">
                <thead>
                  <tr>
                    <th>Symbol</th>
                    <th>Trend</th>
                    <th>RVOL&gt;2</th>
                    <th>Watchlist Entry</th>
                    <th>BUY Signal(s)</th>
                    <th className="drv__th-sim">15-min ATM P&amp;L <span className="drv__th-sim-note">~₹1L · est.</span></th>
                  </tr>
                </thead>
                <tbody>
                  {stocks.map(s => (
                    <tr key={s.symbol} className="drv__row">
                      <td className="drv__sym">{s.symbol}</td>
                      <td className={`drv__trend drv__trend--${s.trend}`}>
                        {s.trend === 'bullish' ? '▲ Bullish' : '▼ Bearish'}
                      </td>
                      <td className="drv__rvol">
                        {s.rvolSpike ? <span className="drv__rvol-badge" title="Relative volume ≥2× historical avg occurred today">✓</span> : '—'}
                      </td>
                      <td className="drv__times">
                        {s.entryEvents.map(e => e.time).join(', ')}
                      </td>
                      <td>
                        <div className="drv__buys">
                          {s.buyEvents.map(e => {
                            const matches = activeFilters.length === 0 || activeFilters.some(f => f.test(e.time))
                            return (
                              <span key={e.time} className={`drv__buy-badge ${matches ? '' : 'drv__buy-badge--dim'}`}>
                                {e.time} <span className="drv__buy-level">₹{e.level}</span>
                              </span>
                            )
                          })}
                        </div>
                      </td>
                      <td className="drv__sim15">
                        {s.sim15 ? (
                          <>
                            <div className="drv__sim15-top">
                              <span className={`drv__sim15-dir drv__sim15-dir--${s.sim15.direction.toLowerCase()}`}>
                                {s.sim15.direction}
                              </span>
                              <span className={`drv__sim15-pnl ${s.sim15.pnl >= 0 ? 'drv__sim15-pnl--up' : 'drv__sim15-pnl--dn'}`}>
                                {s.sim15.pnl >= 0 ? '+' : ''}₹{Math.abs(s.sim15.pnl).toLocaleString('en-IN')}
                              </span>
                            </div>
                            <div className="drv__sim15-meta">
                              {s.sim15.lots}L × {s.sim15.lotSize.toLocaleString('en-IN')} · stk {s.sim15.stockMove >= 0 ? '+' : ''}₹{s.sim15.stockMove.toFixed(2)}
                            </div>
                          </>
                        ) : <span className="drv__sim15-na">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )
      )}
    </div>
  )
}
