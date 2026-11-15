import { useState, useCallback } from 'react'
import './StrategyNiftyView.css'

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

const fmtNifty = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtRs    = n => `₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`

const MONTH_NAMES = [
  'January','February','March','April','May','June',
  'July','August','September','October','November','December',
]

function getYears() {
  const cur = new Date().getFullYear()
  return [cur - 4, cur - 3, cur - 2, cur - 1, cur]
}

export default function StrategyNiftyView() {
  const [activeTab, setActiveTab] = useState('single')

  // ── Single-day state ──────────────────────────────────────────────
  const [date,        setDate]        = useState(lastWeekday)
  const [weekendWarn, setWeekendWarn] = useState(false)
  const [loading,     setLoading]     = useState(false)
  const [result,      setResult]      = useState(null)

  // ── Success-rate state ────────────────────────────────────────────
  const curYear  = new Date().getFullYear()
  const curMonth = new Date().getMonth() + 1
  const [srYear,     setSrYear]     = useState(curMonth === 1 ? curYear - 1 : curYear)
  const [srMonth,    setSrMonth]    = useState(curMonth === 1 ? 12 : curMonth - 1)
  const [srStrategy, setSrStrategy] = useState(1)
  const [srLoading,  setSrLoading]  = useState(false)
  const [srResult,   setSrResult]   = useState(null)
  const [expandedDay, setExpandedDay] = useState(null)

  const handleDateChange = e => {
    const raw = e.target.value
    const d   = new Date(raw + 'T12:00:00')
    const isWeekend = d.getDay() === 0 || d.getDay() === 6
    setWeekendWarn(isWeekend)
    setDate(isWeekend ? nearestPrevWeekday(raw) : raw)
    setResult(null)
  }

  const handleAnalyze = useCallback(async () => {
    setLoading(true)
    setResult(null)
    try {
      const r = await fetch(`/api/strategy-nifty?date=${date}`)
      setResult(await r.json())
    } catch (e) {
      setResult({ error: e.message })
    } finally {
      setLoading(false)
    }
  }, [date])

  const handleSrAnalyze = useCallback(async () => {
    setSrLoading(true)
    setSrResult(null)
    setExpandedDay(null)
    try {
      const r = await fetch(`/api/strategy-nifty-month?year=${srYear}&month=${srMonth}&strategy=${srStrategy}`)
      setSrResult(await r.json())
    } catch (e) {
      setSrResult({ error: e.message })
    } finally {
      setSrLoading(false)
    }
  }, [srYear, srMonth, srStrategy])

  return (
    <div className="snv">
      {/* ── Left panel ────────────────────────────────────── */}
      <div className="snv__left">
        <div className="snv__tab-bar">
          <button
            className={`snv__tab-btn ${activeTab === 'single' ? 'snv__tab-btn--active' : ''}`}
            onClick={() => setActiveTab('single')}
          >Single Day</button>
          <button
            className={`snv__tab-btn ${activeTab === 'rate' ? 'snv__tab-btn--active' : ''}`}
            onClick={() => setActiveTab('rate')}
          >Success Rate</button>
        </div>

        {activeTab === 'single' && (
          <>
            <div className="snv__panel-title">Strategy: NIFTY 20MA Touch</div>

            <div className="snv__field-label">Select date</div>
            <input
              type="date"
              className="snv__date-input"
              value={date}
              max={lastWeekday()}
              min="2020-01-01"
              onChange={handleDateChange}
            />
            {weekendWarn && <div className="snv__weekend-warn">Weekend — moved to nearest Friday</div>}

            <button className="snv__btn" onClick={handleAnalyze} disabled={loading}>
              {loading && <span className="snv__spinner" />}
              {loading ? 'Analyzing…' : 'Analyze NIFTY'}
            </button>

            <div className="snv__rules">
              <div className="snv__rules-title">Strategy Rules</div>
              <ul className="snv__rules-list">
                <li>Find 5-min candles where NIFTY price touches 20MA (high ≥ 20MA ≥ low)</li>
                <li>Wait for next 2 candles — if both close <span className="snv__bull">above 20MA</span> → BUY ATM <strong>Call (CE)</strong></li>
                <li>If both close <span className="snv__bear">below 20MA</span> → BUY ATM <strong>Put (PE)</strong></li>
                <li>ATM strike = nearest ₹50 to NIFTY at entry</li>
                <li>Size: 6 lots × 65 units = <strong>390 units</strong></li>
                <li>SL: NIFTY returns to the 20MA level at the touch candle</li>
                <li>Target: best exit available before 3:00 PM</li>
                <li><span className="snv__rule-tag snv__rule-tag--skip">SKIP</span> if 20MA at touch is inside <strong>CPR</strong> (conflicted zone)</li>
                <li><span className="snv__rule-tag snv__rule-tag--noon">AFTER 12 PM</span> no SL — hold to peak profit before 3 PM</li>
              </ul>
              <div className="snv__rules-note">
                P&amp;L estimated using ATM delta ≈ 0.5 (actual option premium will vary).
              </div>
            </div>
          </>
        )}

        {activeTab === 'rate' && (
          <>
            <div className="snv__panel-title">Strategy Success Rate</div>

            <div className="snv__field-label">Year</div>
            <select className="snv__select" value={srYear} onChange={e => { setSrYear(+e.target.value); setSrResult(null) }}>
              {getYears().map(y => <option key={y} value={y}>{y}</option>)}
            </select>

            <div className="snv__field-label">Month</div>
            <select className="snv__select" value={srMonth} onChange={e => { setSrMonth(+e.target.value); setSrResult(null) }}>
              {MONTH_NAMES.map((m, idx) => (
                <option key={idx + 1} value={idx + 1}>{m}</option>
              ))}
            </select>

            <div className="snv__field-label">Strategy Variant</div>
            <select className="snv__select" value={srStrategy} onChange={e => { setSrStrategy(+e.target.value); setSrResult(null) }}>
              <option value={1}>Strategy 1 — Standard</option>
              <option value={2}>Strategy 2 — Breakeven after 5 min</option>
            </select>

            <button className="snv__btn" onClick={handleSrAnalyze} disabled={srLoading}>
              {srLoading && <span className="snv__spinner" />}
              {srLoading ? 'Analyzing…' : 'Analyze'}
            </button>

            <div className="snv__rules">
              <div className="snv__rules-title">Exit Rules (Backtested)</div>
              <ul className="snv__rules-list">
                <li>Entry same as Single Day strategy</li>
                <li>Buy premium ≈ 2% of NIFTY (ATM weekly estimate, delta 0.5)</li>
                <li><span className="snv__rule-tag snv__rule-tag--skip">SL</span> Hard stop at <strong>−3%</strong> of buy premium</li>
                {srStrategy === 2 && (
                  <li><span className="snv__rule-tag snv__rule-tag--noon">S2</span> After 5 min — if in profit, SL → <strong>breakeven</strong></li>
                )}
                <li>If in profit &gt;8% for 10+ min → SL moves to <strong>+3%</strong></li>
                <li>If profit crosses <strong>10%</strong> → SL moves to <strong>+5%</strong></li>
                <li>If profit crosses <strong>25%</strong> → immediate exit</li>
                <li>Close at <strong>3:00 PM</strong> regardless</li>
                <li><span className="snv__rule-tag snv__rule-tag--noon">LIMIT</span> No further trades after <strong>₹5,000 loss</strong> in a day</li>
              </ul>
            </div>
          </>
        )}
      </div>

      {/* ── Right panel ───────────────────────────────────── */}
      <div className="snv__right">
        {/* ── Single day results ─────────────────────────── */}
        {activeTab === 'single' && (
          <>
            {!result && !loading && (
              <div className="snv__empty">Select a date and click <strong>Analyze NIFTY</strong>.</div>
            )}
            {loading && (
              <div className="snv__loading">
                <span className="snv__spinner snv__spinner--lg" />
                Fetching NIFTY candles for {date}…
              </div>
            )}
            {result?.error && <div className="snv__error">{result.error}</div>}
            {result && !result.error && !loading && (
              <>
                <div className="snv__date-header">
                  <span>NIFTY 50 — {result.date}</span>
                  {result.cpr && (
                    <span className="snv__cpr-badge" title="Central Pivot Range from previous trading day">
                      CPR {fmtNifty(result.cpr.low)} – {fmtNifty(result.cpr.high)}
                    </span>
                  )}
                </div>

                {result.trades.length === 0 ? (
                  <div className="snv__empty">
                    No valid 20MA touch signals found on {result.date}.
                    <br />
                    <span className="snv__empty-sub">NIFTY may have stayed on one side of 20MA the entire session, or signals were too late in the day.</span>
                  </div>
                ) : (() => {
                  const totalProfit = result.trades.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0)
                  const totalLoss   = result.trades.filter(t => t.pnl < 0).reduce((s, t) => s + t.pnl, 0)
                  const netPnl      = result.trades.reduce((s, t) => s + t.pnl, 0)
                  return (
                    <>
                      <div className="snv__summary">
                        <span className="snv__summary-count">{result.trades.length} signal{result.trades.length !== 1 ? 's' : ''} found</span>
                        <span className="snv__summary-meta">
                          {result.trades.filter(t => t.pnl > 0 && !t.slHit).length} profitable ·&nbsp;
                          {result.trades.filter(t => t.slHit).length} SL hit ·&nbsp;
                          {result.trades.filter(t => !t.slHit && t.pnl <= 0).length} flat/loss
                        </span>
                      </div>
                      <div className="snv__pnl-summary">
                        <div className="snv__pnl-sum-cell">
                          <span className="snv__pnl-sum-lbl">Total Profit</span>
                          <span className="snv__pnl-sum-val snv__up">
                            {totalProfit > 0 ? `+${fmtRs(totalProfit)}` : '—'}
                          </span>
                        </div>
                        <div className="snv__pnl-sum-divider" />
                        <div className="snv__pnl-sum-cell">
                          <span className="snv__pnl-sum-lbl">Total Loss</span>
                          <span className="snv__pnl-sum-val snv__dn">
                            {totalLoss < 0 ? `-${fmtRs(totalLoss)}` : '—'}
                          </span>
                        </div>
                        <div className="snv__pnl-sum-divider" />
                        <div className="snv__pnl-sum-cell">
                          <span className="snv__pnl-sum-lbl">Net P&amp;L</span>
                          <span className={`snv__pnl-sum-val snv__pnl-sum-val--net ${netPnl >= 0 ? 'snv__up' : 'snv__dn'}`}>
                            {netPnl >= 0 ? '+' : '-'}{fmtRs(netPnl)}
                          </span>
                        </div>
                      </div>
                    </>
                  )
                })()}
                {result.trades.map((t, idx) => (
                  <TradeCard key={idx} trade={t} idx={idx} />
                ))}
              </>
            )}
          </>
        )}

        {/* ── Success rate results ────────────────────────── */}
        {activeTab === 'rate' && (
          <>
            {!srResult && !srLoading && (
              <div className="snv__empty">Select year &amp; month and click <strong>Analyze</strong>.</div>
            )}
            {srLoading && (
              <div className="snv__loading">
                <span className="snv__spinner snv__spinner--lg" />
                Fetching all {MONTH_NAMES[srMonth - 1]} {srYear} NIFTY candles…
              </div>
            )}
            {srResult?.error && <div className="snv__error">{srResult.error}</div>}
            {srResult && !srResult.error && !srLoading && (
              <SuccessRateResults
                data={srResult}
                expandedDay={expandedDay}
                setExpandedDay={setExpandedDay}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}

/* ── Single-day trade card ──────────────────────────────────────────── */
function TradeCard({ trade: t, idx }) {
  const outcome = t.slHit ? 'loss' : t.pnl > 0 ? 'profit' : 'flat'
  const risk    = Math.abs(t.entryNifty - t.slLevel)

  return (
    <div className={`snv__card snv__card--${outcome}`}>
      <div className="snv__card-hd">
        <span className="snv__card-num">Signal #{idx + 1}</span>
        <span className={`snv__dir snv__dir--${t.direction.toLowerCase()}`}>
          {t.direction === 'CE' ? '▲ CALL (CE)' : '▼ PUT (PE)'}
        </span>
        {t.isAfterNoon && <span className="snv__noon-badge">After 12 PM</span>}
        <span className="snv__card-time">Touch {t.touchTime} · Entry {t.c2Time}</span>
        <span className={`snv__outcome snv__outcome--${outcome}`}>
          {outcome === 'loss' ? '● SL Hit' : outcome === 'profit' ? '● Profit' : '● Flat'}
        </span>
      </div>
      <div className="snv__grid">
        <div className="snv__cell">
          <span className="snv__cell-lbl">20MA at Touch</span>
          <span className="snv__cell-val">₹{fmtNifty(t.touchMa20)}</span>
        </div>
        <div className="snv__cell">
          <span className="snv__cell-lbl">Stop Loss (NIFTY)</span>
          <span className="snv__cell-val snv__sl-val">₹{fmtNifty(t.slLevel)}</span>
        </div>
        <div className="snv__cell">
          <span className="snv__cell-lbl">Entry NIFTY ({t.c2Time})</span>
          <span className="snv__cell-val">₹{fmtNifty(t.entryNifty)}</span>
        </div>
        <div className="snv__cell">
          <span className="snv__cell-lbl">ATM Strike</span>
          <span className={`snv__cell-val snv__strike snv__strike--${t.direction.toLowerCase()}`}>
            {t.atmStrike} {t.direction}
          </span>
        </div>
        <div className="snv__cell">
          <span className="snv__cell-lbl">Risk (pts)</span>
          <span className="snv__cell-val snv__dn">{risk.toFixed(2)} pts → {fmtRs(risk * 0.5 * t.units)}</span>
        </div>
        <div className="snv__cell">
          <span className="snv__cell-lbl">Exit NIFTY</span>
          <span className="snv__cell-val">
            ₹{fmtNifty(t.exitNifty)}&ensp;<span className="snv__exit-meta">@ {t.exitTime}{t.slHit ? ' (SL)' : ''}</span>
          </span>
        </div>
      </div>
      <div className="snv__pnl-section">
        <div className="snv__pnl-block">
          <span className="snv__pnl-lbl">NIFTY move</span>
          <span className={`snv__pnl-pts ${t.niftyMove >= 0 ? 'snv__up' : 'snv__dn'}`}>
            {t.niftyMove >= 0 ? '+' : ''}{t.niftyMove.toFixed(2)} pts
          </span>
          <span className={`snv__pnl-rs ${t.pnl >= 0 ? 'snv__up' : 'snv__dn'}`}>
            {t.pnl >= 0 ? '+' : '-'}{fmtRs(t.pnl)}
          </span>
        </div>
        <div className="snv__pnl-divider" />
        <div className="snv__pnl-block snv__pnl-block--max">
          <span className="snv__pnl-lbl">Max possible (day)</span>
          <span className="snv__pnl-pts snv__up">+{t.maxNiftyPts.toFixed(2)} pts</span>
          <span className="snv__pnl-rs snv__up">+{fmtRs(t.maxPnl)}</span>
        </div>
      </div>
      {t.slHit && (
        <div className="snv__sl-banner">
          SL triggered at {t.slTime} · NIFTY hit ₹{fmtNifty(t.slLevel)} · Loss: {fmtRs(t.pnl)}
        </div>
      )}
      <div className="snv__card-note">
        390 units (6 lots × 65) · ATM delta ≈ 0.5 · confirmation candles: {t.c1Time} &amp; {t.c2Time}
        {t.isAfterNoon && ' · No SL — exited at peak profit'}
      </div>
    </div>
  )
}

/* ── Success rate results panel ─────────────────────────────────────── */
function SuccessRateResults({ data, expandedDay, setExpandedDay }) {
  const successRate = data.totalDays > 0
    ? ((data.successDays / data.totalDays) * 100).toFixed(1)
    : '—'

  const DOW_ORDER = ['Monday','Tuesday','Wednesday','Thursday','Friday']
  const DOW_SHORT  = { Monday: 'Mon', Tuesday: 'Tue', Wednesday: 'Wed', Thursday: 'Thu', Friday: 'Fri' }

  const exitLabel = r => {
    if (r === 'target_25pct') return '25% target'
    if (r === 'sl_3pct')      return '3% SL'
    if (r === 'sl_breakeven') return 'Breakeven SL'
    if (r === 'trailing_sl')  return 'Trailing SL'
    if (r === 'time_exit')    return '3 PM exit'
    return 'EOD'
  }

  return (
    <>
      {/* Month header */}
      <div className="snv__date-header">
        {data.monthName} {data.year} — Strategy Backtest
        <span className={`snv__pnl-badge ${data.totalPnl >= 0 ? 'snv__pnl-badge--up' : 'snv__pnl-badge--dn'}`}>
          {data.totalPnl >= 0 ? '+' : '-'}{fmtRs(data.totalPnl)} net
        </span>
      </div>

      {/* Summary grid */}
      <div className="snv__sr-summary">
        <div className="snv__sr-sum-cell">
          <span className="snv__sr-sum-lbl">Trading Days</span>
          <span className="snv__sr-sum-val">{data.totalDays}</span>
        </div>
        <div className="snv__sr-sum-cell snv__sr-sum-cell--up">
          <span className="snv__sr-sum-lbl">Profitable Days</span>
          <span className="snv__sr-sum-val snv__up">{data.successDays}</span>
        </div>
        <div className="snv__sr-sum-cell snv__sr-sum-cell--dn">
          <span className="snv__sr-sum-lbl">Loss Days</span>
          <span className="snv__sr-sum-val snv__dn">{data.totalDays - data.successDays}</span>
        </div>
        <div className="snv__sr-sum-cell">
          <span className="snv__sr-sum-lbl">Day Success %</span>
          <span className={`snv__sr-sum-val ${parseFloat(successRate) >= 50 ? 'snv__up' : 'snv__dn'}`}>
            {successRate}%
          </span>
        </div>
        <div className="snv__sr-sum-cell">
          <span className="snv__sr-sum-lbl">Total Signals</span>
          <span className="snv__sr-sum-val">{data.totalTrades}</span>
        </div>
        <div className="snv__sr-sum-cell snv__sr-sum-cell--up">
          <span className="snv__sr-sum-lbl">Profit Signals</span>
          <span className="snv__sr-sum-val snv__up">{data.profitTrades}</span>
        </div>
        <div className="snv__sr-sum-cell snv__sr-sum-cell--dn">
          <span className="snv__sr-sum-lbl">Loss Signals</span>
          <span className="snv__sr-sum-val snv__dn">{data.lossTrades}</span>
        </div>
        <div className="snv__sr-sum-cell">
          <span className="snv__sr-sum-lbl">Signal Win %</span>
          <span className={`snv__sr-sum-val ${data.totalTrades > 0 && data.profitTrades / data.totalTrades >= 0.5 ? 'snv__up' : 'snv__dn'}`}>
            {data.totalTrades > 0 ? ((data.profitTrades / data.totalTrades) * 100).toFixed(1) : '—'}%
          </span>
        </div>
      </div>

      {/* Day-of-week breakdown */}
      <div className="snv__sr-section-title">Success Rate by Day of Week</div>
      <div className="snv__sr-dow">
        {DOW_ORDER.map(day => {
          const s = data.dowStats[day]
          if (!s || s.total === 0) return (
            <div key={day} className="snv__sr-dow-cell snv__sr-dow-cell--empty">
              <span className="snv__sr-dow-name">{DOW_SHORT[day]}</span>
              <span className="snv__sr-dow-no-data">No data</span>
            </div>
          )
          const pct    = s.pct ?? 0
          const isGood = pct >= 50
          return (
            <div key={day} className={`snv__sr-dow-cell ${isGood ? 'snv__sr-dow-cell--up' : 'snv__sr-dow-cell--dn'}`}>
              <span className="snv__sr-dow-name">{DOW_SHORT[day]}</span>
              <span className={`snv__sr-dow-pct ${isGood ? 'snv__up' : 'snv__dn'}`}>{pct}%</span>
              <span className="snv__sr-dow-ratio">{s.won}/{s.total} days</span>
              <span className={`snv__sr-dow-pnl ${s.netPnl >= 0 ? 'snv__up' : 'snv__dn'}`}>
                {s.netPnl >= 0 ? '+' : '-'}{fmtRs(s.netPnl)}
              </span>
            </div>
          )
        })}
      </div>

      {/* Day-by-day table */}
      <div className="snv__sr-section-title">Day-by-Day Results</div>
      {data.days.length === 0 ? (
        <div className="snv__empty">No trading days found in this period.</div>
      ) : (
        <div className="snv__sr-days">
          {data.days.map(day => {
            const isExpanded = expandedDay === day.date
            const outcome    = day.netPnl > 0 ? 'profit' : day.netPnl < 0 ? 'loss' : 'flat'
            return (
              <div key={day.date} className={`snv__sr-day snv__sr-day--${outcome}`}>
                <button
                  className="snv__sr-day-hd"
                  onClick={() => setExpandedDay(isExpanded ? null : day.date)}
                >
                  <span className="snv__sr-day-date">{day.date}</span>
                  <span className="snv__sr-day-dow">{day.dayOfWeek}</span>
                  <span className="snv__sr-day-trades">{day.totalTrades} signal{day.totalTrades !== 1 ? 's' : ''}</span>
                  <span className="snv__sr-day-mini">
                    <span className="snv__up">{day.profitable}✓</span>
                    {' '}<span className="snv__dn">{day.lossCount}✗</span>
                  </span>
                  <span className={`snv__sr-day-pnl ${day.netPnl >= 0 ? 'snv__up' : 'snv__dn'}`}>
                    {day.netPnl >= 0 ? '+' : '-'}{fmtRs(day.netPnl)}
                  </span>
                  <span className="snv__sr-day-chevron">{isExpanded ? '▲' : '▼'}</span>
                </button>

                {isExpanded && (
                  <div className="snv__sr-day-trades-list">
                    {day.trades.length === 0 ? (
                      <div className="snv__sr-no-trades">No signals on this day</div>
                    ) : day.trades.map((t, ti) => {
                      const tOut = t.pnl > 0 ? 'profit' : t.pnl < 0 ? 'loss' : 'flat'
                      return (
                        <div key={ti} className={`snv__sr-trade snv__sr-trade--${tOut}`}>
                          <span className={`snv__sr-trade-dir snv__sr-trade-dir--${t.direction.toLowerCase()}`}>
                            {t.direction === 'CE' ? '▲CE' : '▼PE'}
                          </span>
                          <span className="snv__sr-trade-time">{t.touchTime}→{t.exitTime}</span>
                          <span className="snv__sr-trade-entry">₹{fmtNifty(t.entryNifty)}</span>
                          <span className="snv__sr-trade-exit">→ ₹{fmtNifty(t.exitNifty)}</span>
                          <span className="snv__sr-trade-exit-reason">{exitLabel(t.exitReason)}</span>
                          <span className={`snv__sr-trade-pct ${t.pct >= 0 ? 'snv__up' : 'snv__dn'}`}>
                            {t.pct >= 0 ? '+' : ''}{t.pct}%
                          </span>
                          <span className={`snv__sr-trade-pnl ${t.pnl >= 0 ? 'snv__up' : 'snv__dn'}`}>
                            {t.pnl >= 0 ? '+' : '-'}{fmtRs(t.pnl)}
                          </span>
                        </div>
                      )
                    })}
                    {day.cpr && (
                      <div className="snv__sr-cpr">
                        CPR: {fmtNifty(day.cpr.low)} – {fmtNifty(day.cpr.high)}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
