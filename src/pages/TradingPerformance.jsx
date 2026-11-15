import { useState } from 'react'
import './TradingPerformance.css'

// ─── Period helpers ──────────────────────────────────────────────────────
function getISTNow() {
  return new Date(Date.now() + 330 * 60000)
}

function getPeriodDates(period) {
  const now   = getISTNow()
  const today = now.toISOString().slice(0, 10)

  if (period === 'fy') {
    const yr = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1
    return { start: `${yr}-04-01`, end: today, label: `FY ${yr}–${String(yr + 1).slice(2)}` }
  }

  const d  = new Date(now)
  const mo = { '6m': 6, '3m': 3, '1m': 1 }[period]
  d.setMonth(d.getMonth() - mo)
  return {
    start: d.toISOString().slice(0, 10),
    end:   today,
    label: { '6m': 'Last 6 Months', '3m': 'Last 3 Months', '1m': 'Last 1 Month' }[period],
  }
}

// ─── Metrics computation ─────────────────────────────────────────────────
function computeMetrics(days) {
  const active = days.filter(d => !d.noTrades)
  if (!active.length) return null

  const wins   = active.filter(d => d.pnl > 0)
  const losses = active.filter(d => d.pnl < 0)

  const grossProfit = wins.reduce((s, d) => s + d.pnl, 0)
  const grossLoss   = Math.abs(losses.reduce((s, d) => s + d.pnl, 0))

  let maxWin = 0, maxLoss = 0, cw = 0, cl = 0
  for (const d of active) {
    if (d.pnl > 0)      { cw++; cl = 0; if (cw > maxWin)  maxWin  = cw }
    else if (d.pnl < 0) { cl++; cw = 0; if (cl > maxLoss) maxLoss = cl }
    else                 { cw = 0; cl = 0 }
  }

  let peak = 0, cum = 0, maxDD = 0
  for (const d of active) {
    cum += d.pnl
    if (cum > peak) peak = cum
    const dd = peak - cum
    if (dd > maxDD) maxDD = dd
  }

  return {
    activeDays:    active.length,
    winDays:       wins.length,
    lossDays:      losses.length,
    netPnl:        active.reduce((s, d) => s + d.pnl, 0),
    grossProfit,
    grossLoss,
    winRate:       (wins.length / active.length) * 100,
    profitFactor:  grossLoss > 0 ? grossProfit / grossLoss : null,
    maxWinStreak:  maxWin,
    maxLossStreak: maxLoss,
    maxDrawdown:   maxDD,
    totalPayin:    active.reduce((s, d) => s + d.payin, 0),
  }
}

// ─── Formatters ──────────────────────────────────────────────────────────
function fmtRs(n) {
  const abs  = Math.abs(Math.round(n))
  const sign = n >= 0 ? '+' : '−'
  if (abs >= 1000000) return `${sign}₹${(abs / 100000).toFixed(2)}L`
  return `${sign}₹${abs.toLocaleString('en-IN')}`
}

function fmtRsAbs(n) {
  const abs = Math.abs(Math.round(n))
  if (abs >= 1000000) return `₹${(abs / 100000).toFixed(2)}L`
  if (abs >= 1000)    return `₹${abs.toLocaleString('en-IN')}`
  return `₹${abs}`
}

// ─── Equity Curve SVG ────────────────────────────────────────────────────
function EquityCurve({ days }) {
  const active = days.filter(d => !d.noTrades)
  if (active.length < 3) {
    return (
      <div className="tp__chart-empty">
        {active.length === 0
          ? 'No F&O trading days found in this period.'
          : 'At least 3 days of data needed to render the curve.'}
      </div>
    )
  }

  let cum = 0
  const pts = active.map(d => { cum += d.pnl; return { date: d.date, v: cum } })

  const W = 900, H = 210
  const pL = 74, pR = 20, pT = 18, pB = 36
  const cW = W - pL - pR
  const cH = H - pT - pB

  const vals = pts.map(p => p.v)
  const minV = Math.min(0, ...vals)
  const maxV = Math.max(0, ...vals)
  const range = (maxV - minV) || 1
  const adjMin = minV - range * 0.05
  const adjRng = range * 1.10

  const xOf = i => pL + (i / (pts.length - 1)) * cW
  const yOf = v => pT + cH - ((v - adjMin) / adjRng) * cH
  const zY  = yOf(0)
  const isPos = pts[pts.length - 1].v >= 0
  const lc = isPos ? '#22c55e' : '#f87171'

  const pathD = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)} ${yOf(p.v).toFixed(1)}`)
    .join(' ')

  const areaD = pathD +
    ` L${xOf(pts.length - 1).toFixed(1)} ${zY.toFixed(1)}` +
    ` L${pL.toFixed(1)} ${zY.toFixed(1)} Z`

  const yTicks = Array.from({ length: 5 }, (_, i) => minV + (range * i / 4))

  const xLabels = []
  let lastMo = null
  pts.forEach((p, i) => {
    const mo = p.date.slice(0, 7)
    if (mo !== lastMo) {
      const [y, m] = mo.split('-')
      xLabels.push({
        x: xOf(i),
        lbl: new Date(+y, +m - 1, 1).toLocaleString('en-IN', { month: 'short' }) + " '" + y.slice(2),
      })
      lastMo = mo
    }
  })

  const fmtY = v => {
    if (v === 0) return '0'
    const abs = Math.abs(v)
    const s   = v < 0 ? '−' : '+'
    if (abs >= 1000000) return `${s}${(abs / 100000).toFixed(1)}L`
    if (abs >= 1000)    return `${s}${Math.round(abs / 1000)}k`
    return `${s}${Math.round(abs)}`
  }

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="tp__chart">
      <defs>
        <linearGradient id="tpGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%"   stopColor={lc} stopOpacity={isPos ? '0.22' : '0.02'} />
          <stop offset="100%" stopColor={lc} stopOpacity={isPos ? '0.02' : '0.22'} />
        </linearGradient>
        <clipPath id="tpClip">
          <rect x={pL} y={pT} width={cW} height={cH} />
        </clipPath>
      </defs>

      {yTicks.map((v, i) => {
        const y = yOf(v)
        return (
          <g key={i}>
            <line x1={pL} x2={W - pR} y1={y} y2={y}
              stroke={v === 0 ? '#374151' : '#1a1f2e'}
              strokeWidth={v === 0 ? 1 : 0.5}
              strokeDasharray={v === 0 ? '4 3' : undefined}
            />
            <text x={pL - 6} y={y + 4} textAnchor="end"
              fill={v === 0 ? '#6b7280' : '#374151'}
              fontSize="10" fontFamily="system-ui, sans-serif">
              {fmtY(v)}
            </text>
          </g>
        )
      })}

      <g clipPath="url(#tpClip)">
        <path d={areaD} fill="url(#tpGrad)" />
        <path d={pathD} fill="none" stroke={lc} strokeWidth="1.8"
          strokeLinejoin="round" strokeLinecap="round" />
      </g>

      <line x1={pL} x2={pL}     y1={pT}     y2={H - pB} stroke="#1e2433" strokeWidth="1" />
      <line x1={pL} x2={W - pR} y1={H - pB} y2={H - pB} stroke="#1e2433" strokeWidth="1" />

      {xLabels.map((l, i) => (
        <text key={i} x={l.x} y={H - 8} textAnchor="middle"
          fill="#374151" fontSize="9.5" fontFamily="system-ui, sans-serif">
          {l.lbl}
        </text>
      ))}
    </svg>
  )
}

// ─── Today's positions table ──────────────────────────────────────────────
function TodayPositions({ positions, pnl, payin }) {
  if (!positions?.length) {
    return (
      <div className="tp__today-empty">
        No F&O positions traded today.
      </div>
    )
  }
  return (
    <div className="tp__today-wrap">
      <table className="tp__today-table">
        <thead>
          <tr>
            <th>Instrument</th>
            <th>Prod</th>
            <th className="tp__r">Buy Qty</th>
            <th className="tp__r">Sell Qty</th>
            <th className="tp__r">Pay-in (₹)</th>
            <th className="tp__r">Sell Value (₹)</th>
            <th className="tp__r">P&L</th>
          </tr>
        </thead>
        <tbody>
          {positions.map((p, i) => (
            <tr key={i}>
              <td className="tp__sym">{p.symbol}</td>
              <td className="tp__prod">{p.product}</td>
              <td className="tp__r">{p.buyQty > 0 ? p.buyQty.toLocaleString('en-IN') : '—'}</td>
              <td className="tp__r">{p.sellQty > 0 ? p.sellQty.toLocaleString('en-IN') : '—'}</td>
              <td className="tp__r">{p.buyValue > 0 ? `₹${p.buyValue.toLocaleString('en-IN')}` : '—'}</td>
              <td className="tp__r">{p.sellValue > 0 ? `₹${p.sellValue.toLocaleString('en-IN')}` : '—'}</td>
              <td className={`tp__r tp__fw ${p.pnl >= 0 ? 'tp__pos' : 'tp__neg'}`}>{fmtRs(p.pnl)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="tp__today-total">
            <td colSpan={4}>Total</td>
            <td className="tp__r">{payin > 0 ? `₹${payin.toLocaleString('en-IN')}` : '—'}</td>
            <td />
            <td className={`tp__r tp__fw ${pnl >= 0 ? 'tp__pos' : 'tp__neg'}`}>{fmtRs(pnl)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

// ─── Metric card ─────────────────────────────────────────────────────────
function MetricCard({ label, value, sub, sign }) {
  return (
    <div className="tp__card">
      <div className="tp__card-label">{label}</div>
      <div className={`tp__card-value${sign === 'pos' ? ' tp__pos' : sign === 'neg' ? ' tp__neg' : ''}`}>
        {value}
      </div>
      {sub && <div className="tp__card-sub">{sub}</div>}
    </div>
  )
}

// ─── Main page ────────────────────────────────────────────────────────────
export default function TradingPerformance() {
  const [period,  setPeriod]  = useState('fy')
  const [result,  setResult]  = useState(null)
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState(null)

  const generate = async () => {
    setLoading(true)
    setResult(null)
    setError(null)

    const { start, end, label } = getPeriodDates(period)

    try {
      const r = await fetch(`/api/performance/fno-pnl?start=${start}&end=${end}`)
      const d = await r.json()

      if (!d.connected) {
        setError('Zerodha account not connected. Please connect via the status bar first.')
        return
      }

      if (d.error) throw new Error(d.error)

      const metrics = computeMetrics(d.days)
      setResult({
        days:           d.days,
        metrics,
        start,
        end,
        label,
        today:          d.today,
        todayPositions: d.todayPositions,
        consoleError:   d.consoleError,
        hasConsoleData: d.hasConsoleData,
      })
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  const m = result?.metrics

  return (
    <div className="tp">

      {/* ── Header ──────────────────────────────────────────────────── */}
      <div className="tp__header">
        <div className="tp__title">Trading Performance</div>
        <div className="tp__controls">
          <select className="tp__select" value={period} onChange={e => setPeriod(e.target.value)}>
            <option value="fy">Current Financial Year</option>
            <option value="6m">Last 6 Months</option>
            <option value="3m">Last 3 Months</option>
            <option value="1m">Last 1 Month</option>
          </select>
          <button className="tp__btn" onClick={generate} disabled={loading}>
            {loading ? <><span className="tp__spinner" /> Generating…</> : 'Generate'}
          </button>
        </div>
      </div>

      {/* ── Error ────────────────────────────────────────────────────── */}
      {error && <div className="tp__error">{error}</div>}

      {/* ── Empty state ──────────────────────────────────────────────── */}
      {!result && !loading && !error && (
        <div className="tp__empty">
          Select a period and click Generate to fetch your F&O performance from Zerodha.
        </div>
      )}

      {/* ── Results ──────────────────────────────────────────────────── */}
      {result && (
        <>
          {/* Data source status */}
          <div className="tp__status-bar">
            <span className="tp__status-dot tp__status-dot--on" />
            {result.hasConsoleData
              ? `Historical F&O P&L loaded from Zerodha Console · ${result.label}`
              : `Live positions only · historical data not available`}
            {result.consoleError && (
              <span className="tp__status-warn" title={result.consoleError}>
                &nbsp;(Console: {result.consoleError.slice(0, 60)}{result.consoleError.length > 60 ? '…' : ''})
              </span>
            )}
          </div>

          {/* ── Today's live F&O activity ────────────────────────────── */}
          <div className="tp__section">
            <div className="tp__section-hd">
              <div className="tp__section-title">Today's F&O Activity</div>
              <div className="tp__section-date">{result.today} · live from Zerodha</div>
            </div>
            <TodayPositions
              positions={result.todayPositions}
              pnl={result.days.find(d => d.date === result.today)?.pnl ?? 0}
              payin={result.days.find(d => d.date === result.today)?.payin ?? 0}
            />
          </div>

          {/* Period header */}
          <div className="tp__period-info">
            {result.label} &nbsp;·&nbsp; {result.start} to {result.end}
            {m ? <> &nbsp;·&nbsp; {m.activeDays} day{m.activeDays !== 1 ? 's' : ''} with trades</> : null}
          </div>

          {/* ── No trading data ──────────────────────────────────────── */}
          {!m && (
            <div className="tp__no-data">
              <div className="tp__no-data-title">No F&O trades found for this period</div>
              <div className="tp__no-data-body">
                {result.hasConsoleData
                  ? 'Zerodha Console returned data but no F&O (NFO) trades were found in the selected period.'
                  : result.consoleError
                    ? `Could not reach Zerodha Console: ${result.consoleError}`
                    : 'No F&O trades were found. If you traded in this period, try re-connecting your Zerodha account.'}
              </div>
            </div>
          )}

          {/* ── Metrics grid ─────────────────────────────────────────── */}
          {m && (
            <>
              <div className="tp__metrics">

                <div className="tp__card tp__card--featured">
                  <div className="tp__card-label">Net Profit / Loss</div>
                  <div className={`tp__card-value tp__card-value--xl ${m.netPnl >= 0 ? 'tp__pos' : 'tp__neg'}`}>
                    {fmtRs(m.netPnl)}
                  </div>
                  <div className="tp__card-sub">
                    <span className="tp__pos">Gross Profit {fmtRsAbs(m.grossProfit)}</span>
                    <span className="tp__muted"> · </span>
                    <span className="tp__neg">Gross Loss {fmtRsAbs(m.grossLoss)}</span>
                  </div>
                </div>

                <MetricCard
                  label="Win Rate"
                  value={`${m.winRate.toFixed(1)}%`}
                  sub={`${m.winDays}W  /  ${m.lossDays}L  of  ${m.activeDays} days`}
                  sign={m.winRate >= 50 ? 'pos' : 'neg'}
                />

                <MetricCard
                  label="Profit Factor"
                  value={m.profitFactor != null ? m.profitFactor.toFixed(2) : '∞'}
                  sub="Gross profit ÷ gross loss"
                  sign={m.profitFactor != null ? (m.profitFactor >= 1 ? 'pos' : 'neg') : 'pos'}
                />

                <MetricCard
                  label="Total Pay-in"
                  value={fmtRsAbs(m.totalPayin)}
                  sub={m.totalPayin > 0
                    ? `Avg ${fmtRsAbs(Math.round(m.totalPayin / m.activeDays))} / day`
                    : 'Options premium bought'}
                />

                <MetricCard
                  label="Winning Streak"
                  value={`${m.maxWinStreak} days`}
                  sub="Max consecutive profitable days"
                  sign="pos"
                />

                <MetricCard
                  label="Losing Streak"
                  value={`${m.maxLossStreak} days`}
                  sub="Max consecutive losing days"
                  sign="neg"
                />

                <MetricCard
                  label="Max Drawdown"
                  value={fmtRs(-m.maxDrawdown)}
                  sub="Largest peak-to-trough decline"
                  sign={m.maxDrawdown > 0 ? 'neg' : undefined}
                />

                <MetricCard
                  label="Days Recorded"
                  value={String(m.activeDays)}
                  sub={`${result.start} – ${result.end}`}
                />

              </div>

              {/* ── Equity curve ─────────────────────────────────────── */}
              <div className="tp__chart-section">
                <div className="tp__chart-header">
                  <div className="tp__chart-title">Equity Curve</div>
                  <div className="tp__chart-sub">
                    Cumulative F&amp;O P&amp;L · {result.start} → {result.end}
                  </div>
                </div>
                <EquityCurve days={result.days} />
              </div>
            </>
          )}

          <div className="tp__footnote">
            Historical P&L pulled from Zerodha Console · Today's positions fetched live from Kite API
          </div>
        </>
      )}
    </div>
  )
}
