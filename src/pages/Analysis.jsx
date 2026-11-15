import { useState, useRef, useEffect } from 'react'
import { createChart, ColorType, LineStyle } from 'lightweight-charts'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import './Analysis.css'

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function getISTNow() { return new Date(Date.now() + 330 * 60000) }

function getDefaultDates() {
  const now = getISTNow()
  const end = now.toISOString().slice(0, 10)
  const s   = new Date(now)
  s.setDate(s.getDate() - 30)
  return { start: s.toISOString().slice(0, 10), end }
}

function toChartTime(iso) {
  return Math.floor((new Date(iso).getTime() + 5.5 * 3600000) / 1000)
}

function fmt(n) {
  return n?.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) ?? '—'
}

function fmtLevel(n) {
  return n != null ? Math.round(n).toLocaleString('en-IN') : '—'
}

const SHORT_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
function fmtShortDate(d) {
  if (!d) return ''
  const [, m, dy] = d.split('-')
  return `${parseInt(dy)} ${SHORT_MONTHS[parseInt(m) - 1]}`
}

function pct(num, total) {
  return total > 0 ? `${Math.round(num / total * 100)}%` : '—'
}

function catClass(cat) {
  if (cat === '<50')     return 'an__cat--low'
  if (cat === '50-100')  return 'an__cat--mid'
  if (cat === '100-150') return 'an__cat--high'
  return 'an__cat--vhigh'
}

function fmtTouches(touches) {
  if (!touches?.length) return '-'
  return touches.map(t => `${t.time} ${t.direction === 'UP' ? 'up' : 'down'} ${t.points}pts (${t.category})`).join('\n')
}

function fmtBreak(rb) {
  if (!rb) return '-'
  return `${rb.time} ${rb.direction === 'UP' ? 'up' : 'down'} ${rb.points}pts (${rb.category})`
}

function TouchCell({ touches }) {
  if (!touches?.length) return <span className="an__none">—</span>
  return (
    <div className="an__touches">
      {touches.map((t, i) => (
        <div key={i} className="an__touch">
          <span className="an__time">{t.time}</span>
          <span className={`an__dir an__dir--${t.direction === 'UP' ? 'up' : 'down'}`}>
            {t.direction === 'UP' ? '↑' : '↓'}
          </span>
          <span className="an__pts">{t.points}pts</span>
          <span className={`an__cat ${catClass(t.category)}`}>{t.category}</span>
        </div>
      ))}
    </div>
  )
}

function BreakCell({ rb }) {
  if (!rb) return <span className="an__none">—</span>
  return (
    <div className="an__touch">
      <span className="an__time">{rb.time}</span>
      <span className={`an__dir an__dir--${rb.direction === 'UP' ? 'up' : 'down'}`}>
        {rb.direction === 'UP' ? '↑' : '↓'}
      </span>
      <span className="an__pts">{rb.points}pts</span>
      <span className={`an__cat ${catClass(rb.category)}`}>{rb.category}</span>
    </div>
  )
}

// ── Sub-tab 1: PDH/PDL Analysis ───────────────────────────────────────
function PDHLAnalysis() {
  const { start: ds, end: de } = getDefaultDates()
  const [start,   setStart]   = useState(ds)
  const [end,     setEnd]     = useState(de)
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState(null)
  const [data,    setData]    = useState(null)

  const run = async () => {
    if (!start || !end || start > end) { setError('Please select a valid date range.'); return }
    setLoading(true); setError(null); setData(null)
    try {
      const r = await fetch(`/api/analysis/pdhl?start=${start}&end=${end}`)
      const d = await r.json()
      if (!d.connected) throw new Error('Zerodha not connected. Please log in first.')
      if (d.error)      throw new Error(d.error)
      setData(d)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const results = data?.results ?? []

  const stats = (() => {
    if (!results.length) return null
    const pdhDays    = results.filter(r => r.pdhTouches.length > 0).length
    const pdlDays    = results.filter(r => r.pdlTouches.length > 0).length
    const bothDays   = results.filter(r => r.pdhTouches.length > 0 && r.pdlTouches.length > 0).length
    const eitherDays = results.filter(r => r.pdhTouches.length > 0 || r.pdlTouches.length > 0).length
    const expiryDays = results.filter(r => r.isExpiryDay).length
    const lastPts = results.flatMap(r => {
      const p = []
      if (r.pdhTouches.length > 0) p.push(r.pdhTouches[r.pdhTouches.length - 1].points)
      if (r.pdlTouches.length > 0) p.push(r.pdlTouches[r.pdlTouches.length - 1].points)
      return p
    })
    const avg   = lastPts.length ? Math.round(lastPts.reduce((a, b) => a + b, 0) / lastPts.length) : null
    const lt50  = lastPts.filter(p => p < 50).length
    const b50   = lastPts.filter(p => p >= 50  && p < 100).length
    const b100  = lastPts.filter(p => p >= 100 && p < 150).length
    const gt150 = lastPts.filter(p => p >= 150).length
    const oppVals = results.filter(r => r.avgOppBefore != null).map(r => r.avgOppBefore)
    const avgOppBefore = oppVals.length ? Math.round(oppVals.reduce((a, b) => a + b, 0) / oppVals.length) : null
    return { total: results.length, pdhDays, pdlDays, bothDays, eitherDays, expiryDays, avg, lt50, b50, b100, gt150, nPts: lastPts.length, avgOppBefore, daysWithOpp: oppVals.length }
  })()

  const downloadPDF = () => {
    if (!results.length) return
    const doc   = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' })
    const pageW = doc.internal.pageSize.getWidth()

    // Title
    doc.setFontSize(18)
    doc.setFont('helvetica', 'bold')
    doc.setTextColor(20, 20, 20)
    doc.text('NIFTY  PDH / PDL  Analysis', 40, 46)

    doc.setFontSize(10)
    doc.setFont('helvetica', 'normal')
    doc.setTextColor(100, 100, 100)
    doc.text(`Period: ${start}  to  ${end}     Generated: ${new Date().toLocaleDateString('en-IN')}`, 40, 62)

    // Divider
    doc.setDrawColor(200, 205, 215)
    doc.setLineWidth(0.5)
    doc.line(40, 70, pageW - 40, 70)

    // Summary stats
    if (stats) {
      doc.setFontSize(7.5)
      doc.setFont('helvetica', 'bold')
      doc.setTextColor(100, 110, 130)
      doc.text('SUMMARY STATISTICS', 40, 84)

      const colW = (pageW - 80) / 5
      const statRows = [
        [
          ['Trading Days Analyzed', String(stats.total)],
          ['PDH Touched Days',      `${stats.pdhDays} (${pct(stats.pdhDays, stats.total)})`],
          ['PDL Touched Days',      `${stats.pdlDays} (${pct(stats.pdlDays, stats.total)})`],
          ['PDH & PDL Both Touched',`${stats.bothDays} (${pct(stats.bothDays, stats.total)})`],
          ['Either PDH or PDL',     `${stats.eitherDays} (${pct(stats.eitherDays, stats.total)})`],
        ],
        [
          ['Avg Move after Last Touch',        stats.avg != null ? `${stats.avg} pts` : '—'],
          ['Avg Opposite Before Largest Touch', stats.avgOppBefore != null ? `${stats.avgOppBefore} pts  (${stats.daysWithOpp} days)` : '—'],
          ['Move  < 50 pts',  `${stats.lt50}${stats.nPts ? `  (${Math.round(stats.lt50 / stats.nPts * 100)}%)` : ''}`],
          ['Move  50–100 pts',`${stats.b50}${stats.nPts  ? `  (${Math.round(stats.b50  / stats.nPts * 100)}%)` : ''}`],
          ['Move 100–150 pts',`${stats.b100}${stats.nPts ? `  (${Math.round(stats.b100 / stats.nPts * 100)}%)` : ''}`],
        ],
        [
          ['Move  > 150 pts', `${stats.gt150}${stats.nPts? `  (${Math.round(stats.gt150/ stats.nPts * 100)}%)` : ''}`],
        ],
      ]

      statRows.forEach((row, ri) => {
        const baseY = 92 + ri * 34
        row.forEach(([label, val], ci) => {
          const x = 40 + ci * colW
          doc.setFont('helvetica', 'normal')
          doc.setFontSize(7.5)
          doc.setTextColor(120, 130, 150)
          doc.text(label, x, baseY)
          doc.setFont('helvetica', 'bold')
          doc.setFontSize(12)
          doc.setTextColor(30, 35, 50)
          doc.text(val, x, baseY + 14)
        })
      })

      // second divider
      doc.setDrawColor(200, 205, 215)
      doc.line(40, 190, pageW - 40, 190)
    }

    // Main data table
    autoTable(doc, {
      startY: stats ? 197 : 82,
      head: [[
        'Date', 'Day', 'PDH', 'PDL',
        'PDH Touches\n(time · dir · pts · range)',
        'PDL Touches\n(time · dir · pts · range)',
        '15M High', '15M Low', 'Range Break',
        'Avg Opp.\nBefore Largest',
      ]],
      body: results.map(row => [
        row.date,
        DAY_NAMES[new Date(row.date + 'T00:00:00').getDay()] + (row.isExpiryDay ? ' *' : ''),
        fmtLevel(row.pdh),
        fmtLevel(row.pdl),
        fmtTouches(row.pdhTouches),
        fmtTouches(row.pdlTouches),
        fmtLevel(row.first15High),
        fmtLevel(row.first15Low),
        fmtBreak(row.rangeBreak),
        row.avgOppBefore != null ? `${row.avgOppBefore} pts` : '-',
      ]),
      styles: {
        fontSize: 8,
        cellPadding: { top: 4, bottom: 4, left: 5, right: 5 },
        lineColor: [215, 220, 230],
        lineWidth: 0.3,
        textColor: [25, 30, 45],
        font: 'helvetica',
        overflow: 'linebreak',
        valign: 'top',
      },
      headStyles: {
        fillColor: [28, 36, 58],
        textColor: [180, 195, 220],
        fontSize: 7.5,
        fontStyle: 'bold',
        halign: 'left',
        cellPadding: { top: 5, bottom: 5, left: 5, right: 5 },
      },
      alternateRowStyles: { fillColor: [246, 248, 252] },
      columnStyles: {
        0: { cellWidth: 62, fontStyle: 'bold', textColor: [25, 30, 45] },
        1: { cellWidth: 30, halign: 'center' },
        2: { cellWidth: 52, halign: 'right' },
        3: { cellWidth: 52, halign: 'right' },
        4: { cellWidth: 'auto' },
        5: { cellWidth: 'auto' },
        6: { cellWidth: 52, halign: 'right' },
        7: { cellWidth: 52, halign: 'right' },
        8: { cellWidth: 90 },
        9: { cellWidth: 58, halign: 'right', fontStyle: 'bold' },
      },
      didParseCell: (hookData) => {
        if (hookData.section === 'body' && hookData.column.index === 1) {
          if (String(hookData.cell.text[0]).includes('*'))
            hookData.cell.styles.textColor = [200, 130, 20]
        }
        if (hookData.section === 'body' && [4, 5, 8].includes(hookData.column.index)) {
          const txt = hookData.cell.text.join('\n')
          if (txt !== '-') hookData.cell.styles.textColor = [60, 70, 90]
        }
        if (hookData.section === 'body' && hookData.column.index === 9) {
          const txt = String(hookData.cell.text[0])
          if (txt !== '-') hookData.cell.styles.textColor = [180, 100, 20]
        }
      },
      margin: { left: 40, right: 40 },
    })

    const finalY = doc.lastAutoTable.finalY + 12
    if (finalY < doc.internal.pageSize.getHeight() - 20) {
      doc.setFontSize(7)
      doc.setFont('helvetica', 'normal')
      doc.setTextColor(160, 165, 175)
      doc.text('* Expiry Day   |   PDH = Previous Day High   |   PDL = Previous Day Low   |   Touches within ±3 pts   |   Data source: Zerodha Kite', 40, finalY)
    }

    doc.save(`NIFTY_PDH_PDL_${start}_to_${end}.pdf`)
  }

  return (
    <div className="an__pdhl">
      <div className="an__controls">
        <span className="an__label">From</span>
        <input type="date" className="an__dateinput" value={start}
          max={end} onChange={e => setStart(e.target.value)} />
        <span className="an__label">To</span>
        <input type="date" className="an__dateinput" value={end}
          min={start} max={getISTNow().toISOString().slice(0, 10)}
          onChange={e => setEnd(e.target.value)} />
        <button className="an__btn" onClick={run} disabled={loading || !start || !end}>
          {loading ? <><span className="an__spinner" /> Running…</> : 'RUN'}
        </button>
        {data && results.length > 0 && (
          <button className="an__btn an__btn--pdf" onClick={downloadPDF}>
            ↓ Download PDF
          </button>
        )}
      </div>

      {error && <div className="an__error">{error}</div>}

      {!data && !loading && !error && (
        <div className="an__empty">
          Select a date range and click RUN to analyse PDH/PDL touches for each trading day.
        </div>
      )}

      {loading && <div className="an__empty">Fetching NIFTY 5-min data…</div>}

      {data && results.length === 0 && (
        <div className="an__empty">No trading days found in the selected range.</div>
      )}

      {data && results.length > 0 && (
        <>
          {stats && (
            <div className="an__stats">
              <div className="an__stats-row">
                <div className="an__stat-card">
                  <div className="an__stat-val">{stats.total}</div>
                  <div className="an__stat-lbl">Trading Days Analyzed</div>
                </div>
                <div className="an__stat-card an__stat-card--pdh">
                  <div className="an__stat-val">{stats.pdhDays}</div>
                  <div className="an__stat-pct">{pct(stats.pdhDays, stats.total)}</div>
                  <div className="an__stat-lbl">PDH Touched</div>
                </div>
                <div className="an__stat-card an__stat-card--pdl">
                  <div className="an__stat-val">{stats.pdlDays}</div>
                  <div className="an__stat-pct">{pct(stats.pdlDays, stats.total)}</div>
                  <div className="an__stat-lbl">PDL Touched</div>
                </div>
                <div className="an__stat-card an__stat-card--both">
                  <div className="an__stat-val">{stats.bothDays}</div>
                  <div className="an__stat-pct">{pct(stats.bothDays, stats.total)}</div>
                  <div className="an__stat-lbl">PDH &amp; PDL Both</div>
                </div>
                <div className="an__stat-card an__stat-card--either">
                  <div className="an__stat-val">{stats.eitherDays}</div>
                  <div className="an__stat-pct">{pct(stats.eitherDays, stats.total)}</div>
                  <div className="an__stat-lbl">Either PDH or PDL</div>
                </div>
                <div className="an__stat-card an__stat-card--avg">
                  <div className="an__stat-val">
                    {stats.avg != null ? stats.avg : '—'}
                    {stats.avg != null && <span className="an__stat-unit"> pts</span>}
                  </div>
                  <div className="an__stat-lbl">Avg Move after Last Touch</div>
                </div>
                <div className="an__stat-card an__stat-card--opp">
                  <div className="an__stat-val">
                    {stats.avgOppBefore != null ? stats.avgOppBefore : '—'}
                    {stats.avgOppBefore != null && <span className="an__stat-unit"> pts</span>}
                  </div>
                  <div className="an__stat-pct">{stats.daysWithOpp} days</div>
                  <div className="an__stat-lbl">Avg Opposite Before Largest</div>
                </div>
                <div className="an__stat-card an__stat-card--expiry">
                  <div className="an__stat-val">{stats.expiryDays}</div>
                  <div className="an__stat-lbl">Expiry Days</div>
                </div>
              </div>

              <div className="an__stats-dist">
                <div className="an__dist-label">Movement after last touch</div>
                <div className="an__dist-grid">
                  <div className="an__dist-item an__dist--lt50">
                    <div className="an__dist-num">{stats.lt50}</div>
                    <div className="an__dist-meta">
                      <div className="an__dist-pct">{stats.nPts ? Math.round(stats.lt50 / stats.nPts * 100) + '%' : '—'}</div>
                      <div className="an__dist-range">&lt; 50 pts</div>
                    </div>
                  </div>
                  <div className="an__dist-item an__dist--50">
                    <div className="an__dist-num">{stats.b50}</div>
                    <div className="an__dist-meta">
                      <div className="an__dist-pct">{stats.nPts ? Math.round(stats.b50 / stats.nPts * 100) + '%' : '—'}</div>
                      <div className="an__dist-range">50–100 pts</div>
                    </div>
                  </div>
                  <div className="an__dist-item an__dist--100">
                    <div className="an__dist-num">{stats.b100}</div>
                    <div className="an__dist-meta">
                      <div className="an__dist-pct">{stats.nPts ? Math.round(stats.b100 / stats.nPts * 100) + '%' : '—'}</div>
                      <div className="an__dist-range">100–150 pts</div>
                    </div>
                  </div>
                  <div className="an__dist-item an__dist--gt150">
                    <div className="an__dist-num">{stats.gt150}</div>
                    <div className="an__dist-meta">
                      <div className="an__dist-pct">{stats.nPts ? Math.round(stats.gt150 / stats.nPts * 100) + '%' : '—'}</div>
                      <div className="an__dist-range">&gt; 150 pts</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="an__table-wrap">
            <table className="an__table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th className="an__r">PDH</th>
                  <th className="an__r">PDL</th>
                  <th>
                    PDH Touches
                    <span className="an__th-sub"> (time · dir · pts · range)</span>
                  </th>
                  <th>
                    PDL Touches
                    <span className="an__th-sub"> (time · dir · pts · range)</span>
                  </th>
                  <th>1st 15-min Range</th>
                  <th>Range Break</th>
                  <th>
                    Avg Opp. Before Largest
                    <span className="an__th-sub"> (multi-touch days)</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {results.map((row, i) => (
                  <tr key={i} className={`an__row${row.isExpiryDay ? ' an__row--expiry' : ''}`}>
                    <td className="an__date-cell">
                      <div className="an__date">{row.date}</div>
                      <div className="an__dayname">
                        {DAY_NAMES[new Date(row.date + 'T00:00:00').getDay()]}
                      </div>
                      {row.isExpiryDay && <span className="an__expiry-badge">EXPIRY</span>}
                    </td>
                    <td className="an__r an__level">{fmtLevel(row.pdh)}</td>
                    <td className="an__r an__level">{fmtLevel(row.pdl)}</td>
                    <td><TouchCell touches={row.pdhTouches} /></td>
                    <td><TouchCell touches={row.pdlTouches} /></td>
                    <td className="an__range-cell">
                      <div className="an__rl an__rl--h">H {fmtLevel(row.first15High)}</div>
                      <div className="an__rl an__rl--l">L {fmtLevel(row.first15Low)}</div>
                    </td>
                    <td><BreakCell rb={row.rangeBreak} /></td>
                    <td className="an__opp-cell">
                      {row.avgOppBefore != null
                        ? <><span className="an__opp-val">{row.avgOppBefore}</span><span className="an__opp-unit">pts</span></>
                        : <span className="an__none">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}

// ── Sub-tab 2: Options P&L ────────────────────────────────────────────
function fmtRs(v) {
  if (v == null) return '—'
  const s = v >= 0 ? '+' : '-'
  return `${s}₹${Math.abs(v).toLocaleString('en-IN')}`
}

function fmtRsAbs(v) {
  return v == null ? '—' : `₹${Math.abs(v).toLocaleString('en-IN')}`
}

function PnlCell({ sc, onClickTrades }) {
  if (!sc) return <td className="an__pnl-cell"><span className="an__none">—</span></td>
  const pos      = sc.pnl >= 0
  const slTrades = (sc.trades ?? []).filter(t => t.why === 'sl' || t.why === 'trail')
  const slHits   = slTrades.length
  const slLossAmt = slTrades.filter(t => t.pnl < 0).reduce((s, t) => s + Math.abs(t.pnl), 0)
  return (
    <td className="an__pnl-cell an__pnl-clickable" onClick={() => onClickTrades?.(sc.trades)}>
      <div className={`an__pnl-amt ${pos ? 'an__pnl--up' : 'an__pnl--dn'}`}>{fmtRs(sc.pnl)}</div>
      <div className="an__pnl-n">
        {sc.n} trade{sc.n !== 1 ? 's' : ''}
        {slHits > 0 && <span className="an__pnl-sl"> · {slHits} SL</span>}
      </div>
      {slLossAmt > 0 && (
        <div className="an__pnl-slloss">SL loss −₹{slLossAmt.toLocaleString('en-IN')}</div>
      )}
    </td>
  )
}

function ScenarioCard({ label, sub, avg, total, color, avgSl, totalSl, maxSl, maxSlLoss, avgSlLoss,
                        noSlDays, tradeDayCount,
                        winDays, lossDays, ratio, bestDay, worstDay }) {
  const avgPos = avg == null || avg >= 0
  const totPos = total == null || total >= 0
  return (
    <div className={`an__sc-card an__sc-card--${color}`}>
      <div className="an__sc-lbl">{label}</div>
      <div className="an__sc-sub">{sub}</div>
      <div className={`an__sc-avg ${avgPos ? 'an__sc--up' : 'an__sc--dn'}`}>
        {fmtRs(avg)} <span className="an__sc-unit">avg / day</span>
      </div>
      <div className={`an__sc-total ${totPos ? 'an__sc--up' : 'an__sc--dn'}`}>
        {fmtRs(total)} <span className="an__sc-unit">total</span>
      </div>
      {winDays != null && (
        <div className="an__sc-wl">
          <span className="an__sc--up">{winDays}W</span>
          <span className="an__sc-wl-sep"> / </span>
          <span className="an__sc--dn">{lossDays}L</span>
          {ratio != null && (
            <span className="an__sc-ratio"> · {ratio}× W:L</span>
          )}
        </div>
      )}
      {bestDay && (
        <div className="an__sc-bestday">
          <span className="an__sc-daytype">Best</span>
          <span className="an__sc--up"> {fmtRs(bestDay.pnl)}</span>
          <span className="an__sc-daydt"> {fmtShortDate(bestDay.date)}{bestDay.isExpiry ? ' E' : ''}</span>
        </div>
      )}
      {worstDay && (
        <div className="an__sc-worstday">
          <span className="an__sc-daytype">Worst</span>
          <span className="an__sc--dn"> {fmtRs(worstDay.pnl)}</span>
          <span className="an__sc-daydt"> {fmtShortDate(worstDay.date)}{worstDay.isExpiry ? ' E' : ''}</span>
        </div>
      )}
      {avgSl != null && (
        <div className="an__sc-sl">
          {avgSl} <span className="an__sc-unit">SL/day avg</span>
          <span className="an__sc-sl-total"> · {totalSl} total · max {maxSl}/day</span>
        </div>
      )}
      {maxSlLoss != null && maxSlLoss > 0 && (
        <div className="an__sc-slmax">
          max SL loss/day <span className="an__sc-slmax-val">−₹{maxSlLoss.toLocaleString('en-IN')}</span>
        </div>
      )}
      {avgSlLoss != null && avgSlLoss > 0 && (
        <div className="an__sc-avgsl">
          avg SL loss/day <span className="an__sc-slmax-val">−₹{avgSlLoss.toLocaleString('en-IN')}</span>
        </div>
      )}
      {noSlDays != null && tradeDayCount > 0 && (
        <div className="an__sc-nosldays">
          <span className="an__sc-nosldays-val">{noSlDays}</span> / {tradeDayCount} days no SL hit
        </div>
      )}
    </div>
  )
}

function TradePopup({ trades, onClose }) {
  if (!trades?.length) return null
  return (
    <div className="an__popup-overlay" onClick={onClose}>
      <div className="an__popup" onClick={e => e.stopPropagation()}>
        <div className="an__popup-header">
          Trade Details
          <button className="an__popup-close" onClick={onClose}>✕</button>
        </div>
        <table className="an__popup-tbl">
          <thead>
            <tr>
              <th>#</th><th>Type</th><th>Entry</th><th>Strike</th>
              <th>Lots</th><th>Entry ₹</th><th>Exit ₹</th>
              <th>Exit Spot</th><th>P&L</th><th>Reason</th>
              <th>In</th><th>Out</th>
            </tr>
          </thead>
          <tbody>
            {trades.map(t => (
              <tr key={t.seq} className={t.pnl >= 0 ? 'an__tr--win' : 'an__tr--loss'}>
                <td>{t.seq}</td>
                <td className={`an__td-type an__td-type--${t.type.toLowerCase()}`}>{t.type}</td>
                <td className="an__mono">{t.spot?.toLocaleString('en-IN')}</td>
                <td className="an__mono">{t.K?.toLocaleString('en-IN')}</td>
                <td>{t.lots}</td>
                <td className="an__mono">{t.ep?.toFixed(2)}</td>
                <td className="an__mono">{t.xprem?.toFixed(2)}</td>
                <td className="an__mono">{t.xspot?.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</td>
                <td className={t.pnl >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}>{fmtRs(t.pnl)}</td>
                <td className={`an__td-why an__td-why--${t.why}`}>{t.why}</td>
                <td className="an__mono">{t.tin}</td>
                <td className="an__mono">{t.tout}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const LOT_OPTIONS = [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15]
const OTM_OPTIONS = [
  { value: 0, label: 'ATM' },
  { value: 1, label: '1 OTM away' },
  { value: 2, label: '2 OTM away' },
  { value: 3, label: '3 OTM away' },
]
const SL_OPTIONS  = [
  { value: 'index', label: 'SL: 20 pts from PDH/PDL' },
  { value: 'idx25', label: 'SL: 25 pts from PDH/PDL' },
  { value: 'idx30', label: 'SL: 30 pts from PDH/PDL' },
  { value: 'idx35', label: 'SL: 35 pts from PDH/PDL' },
  { value: 'pct15', label: 'SL: 15% of buy premium'  },
  { value: 'pct20', label: 'SL: 20% of buy premium'  },
  { value: 'pct25', label: 'SL: 25% of buy premium'  },
  { value: 'pct30', label: 'SL: 30% of buy premium'  },
  { value: 'pct35', label: 'SL: 35% of buy premium'  },
  { value: 'pct40', label: 'SL: 40% of buy premium'  },
]

function fmtCap(v) {
  if (v >= 100000) return '₹1,00,000'
  if (v >= 50000)  return '₹50,000'
  if (v >= 20000)  return '₹20,000'
  if (v >= 10000)  return '₹10,000'
  return '₹5,000'
}

function OptionsPnL() {
  const { start: ds, end: de } = getDefaultDates()
  const [start,       setStart]       = useState(ds)
  const [end,         setEnd]         = useState(de)
  const [lots,         setLots]        = useState(1)
  const [slType,      setSlType]      = useState('index')
  const [otm,         setOtm]         = useState(0)
  const [capitalMode, setCapitalMode] = useState('default')
  const [capMode,    setCapMode]    = useState('amount')  // 'lots' | 'amount' — shared with live panel
  const [capAmount,  setCapAmount]  = useState(10000)
  const [liveMode,       setLiveMode]       = useState(false)
  const [simTargetMode,  setSimTargetMode]  = useState(false)
  const [fce,            setFce]            = useState(false)
  const [lockProfit,     setLockProfit]     = useState(false)
  const [loading,  setLoading] = useState(false)
  const [error,    setError]   = useState(null)
  const [data,     setData]    = useState(null)
  const [popup,    setPopup]   = useState(null)

  const run = async () => {
    if (!start || !end || start > end) { setError('Please select a valid date range.'); return }
    setLoading(true); setError(null); setData(null)
    try {
      const _simCapP  = capMode === 'amount' ? `capital=${capAmount}` : `lots=${lots}`
      const r = await fetch(`/api/analysis/pdhl-options?start=${start}&end=${end}&${_simCapP}&sltype=${slType}&livemode=${liveMode && !simTargetMode ? 1 : 0}&otm=${otm}&reducingcapital=${capitalMode === 'reducing' ? 1 : 0}&firstcandleexception=${fce && liveMode && !simTargetMode ? 1 : 0}&lockprofit=${lockProfit ? 1 : 0}&targetmode=${simTargetMode ? 1 : 0}`)
      const d = await r.json()
      if (!d.connected) throw new Error('Zerodha not connected. Please log in first.')
      if (d.error)      throw new Error(d.error)
      setData(d)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const toggleLiveMode = () => {
    setLiveMode(m => {
      if (!m) setInstantMode(false)  // instant only applies to default mode
      return !m
    })
    setData(null)
    setError(null)
  }

  const toggleFCE = async () => {
    const next = !fce
    setFce(next)
    setData(null); setError(null)
    try {
      await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstCandleException: next }),
      })
    } catch {}
  }

  const toggleSimTargetMode = () => {
    setSimTargetMode(m => !m)
    setData(null); setError(null)
  }

  const toggleLockProfit = async () => {
    const next = !lockProfit
    setLockProfit(next)
    setData(null); setError(null)
    try {
      await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lockProfit: next }),
      })
    } catch {}
  }

  const slLabel = SL_OPTIONS.find(o => o.value === slType)?.label ?? ''

  const downloadOptPDF = () => {
    if (!data) return
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
    const W = doc.internal.pageSize.getWidth()

    doc.setFontSize(14)
    doc.setTextColor(30, 30, 30)
    doc.text('Options P&L Analysis', W / 2, 14, { align: 'center' })

    doc.setFontSize(9)
    doc.setTextColor(80, 80, 80)
    doc.text('by Pravin Suresh', W - 14, 14, { align: 'right', baseline: 'middle' })

    doc.setFontSize(8)
    doc.text(
      `Period: ${start} to ${end}  |  Lots: ${lots}  |  ${slLabel}  |  Strike: ${otm === 0 ? 'ATM' : `${otm} OTM`}  |  IV 15%  |  Lot 65`,
      14, 20, { align: 'left' }
    )

    const fmtRsP     = v => v == null ? '-' : (v < 0 ? '-Rs.' : 'Rs.') + Math.abs(v).toLocaleString('en-IN')
    const pdfCntSl   = trades => (trades ?? []).filter(t => t.why === 'sl' || t.why === 'trail').length
    const pdfSlLoss  = trades =>
      (trades ?? []).filter(t => (t.why === 'sl' || t.why === 'trail') && t.pnl < 0)
                    .reduce((s, t) => s + Math.abs(t.pnl), 0)
    const pdfSlStats = key => {
      const vals = (data.results ?? []).filter(r => !r.noTrade && r[key]).map(r => pdfCntSl(r[key]?.trades))
      if (!vals.length) return { avg: '-', total: '-', max: '-' }
      const tot = vals.reduce((a, b) => a + b, 0)
      return {
        avg:   (tot / vals.length).toFixed(2) + ' avg',
        total: String(tot) + ' total',
        max:   String(Math.max(...vals)) + ' max',
      }
    }
    const pdfSlLossStats = key => {
      const tradeDays = (data.results ?? []).filter(r => !r.noTrade && r[key])
      const vals = tradeDays.map(r => pdfSlLoss(r[key]?.trades))
      const pdfPureSLLoss = trades =>
        (trades ?? []).filter(t => t.why === 'sl' && t.pnl < 0).reduce((s, t) => s + Math.abs(t.pnl), 0)
      const totalPureSL = tradeDays.reduce((a, r) => a + pdfPureSLLoss(r[key]?.trades), 0)
      const avgSL = tradeDays.length > 0 && totalPureSL > 0
        ? Math.round(totalPureSL / tradeDays.length) : null
      const noSlDays = tradeDays.filter(r =>
        !(r[key]?.trades ?? []).some(t => t.why === 'sl')
      ).length
      if (!vals.length || vals.every(v => v === 0)) return { max: '-', avg: '-', noSl: tradeDays.length > 0 ? `${noSlDays} / ${tradeDays.length}` : '-' }
      return {
        max: '-Rs.' + Math.max(...vals).toLocaleString('en-IN'),
        avg: avgSL != null ? '-Rs.' + avgSL.toLocaleString('en-IN') : '-',
        noSl: `${noSlDays} / ${tradeDays.length} days`,
      }
    }
    const pdfDayStr = (d) => d ? `${fmtShortDate(d.date)}${d.isExpiry ? ' E' : ''} (${fmtRsP(d.pnl)})` : '-'
    const pdfPeriodStats = key => {
      const days     = (data.results ?? []).filter(r => !r.noTrade && r[key])
      const winItems = days.filter(r => r[key].pnl > 0)
      const lossItems= days.filter(r => r[key].pnl < 0)
      const winDays  = winItems.length
      const lossDays = lossItems.length
      const avgW = winDays  ? winItems.reduce((a, r) => a + r[key].pnl, 0) / winDays  : null
      const avgL = lossDays ? lossItems.reduce((a, r) => a + Math.abs(r[key].pnl), 0) / lossDays : null
      const ratio = avgW != null && avgL != null && avgL > 0
        ? (avgW / avgL).toFixed(2) + '×' : '-'
      const best  = days.reduce((b, r) => !b || r[key].pnl > b.pnl ? { date: r.date, pnl: r[key].pnl, isExpiry: r.isExpiryDay } : b, null)
      const worst = days.reduce((b, r) => !b || r[key].pnl < b.pnl ? { date: r.date, pnl: r[key].pnl, isExpiry: r.isExpiryDay } : b, null)
      return { winDays, lossDays, ratio, best: pdfDayStr(best), worst: pdfDayStr(worst) }
    }

    // Summary table — P&L rows
    const _pdfLive = liveMode || simTargetMode
    const summaryHead = _pdfLive
      ? [['Days Traded', _pdfLive && simTargetMode ? 'Target Mode Avg' : 'Live Mode Avg', simTargetMode ? 'Target Mode Total' : 'Live Mode Total', 'Avg SL/Day', 'Total SLs', 'Max SL/Day']]
      : [['Days Traded', 'EOD Avg', 'EOD Total', '50pt Avg', '50pt Total', '100pt Avg', '100pt Total', 'Trail Avg', 'Trail Total']]
    const summaryBody = _pdfLive
      ? [[ data.tradeDays + ' / ' + data.totalDays, fmtRsP(data.avgLive), fmtRsP(data.sumLive),
           pdfSlStats('live').avg, pdfSlStats('live').total, pdfSlStats('live').max ]]
      : [[
          data.tradeDays + ' / ' + data.totalDays,
          fmtRsP(data.avgEod),   fmtRsP(data.sumEod),
          fmtRsP(data.avgT50),   fmtRsP(data.sumT50),
          fmtRsP(data.avgT100),  fmtRsP(data.sumT100),
          fmtRsP(data.avgTrail), fmtRsP(data.sumTrail),
        ]]
    autoTable(doc, {
      startY: 24,
      head: summaryHead,
      body: summaryBody,
      theme: 'grid',
      headStyles: { fillColor: [40, 60, 100], fontSize: 7 },
      bodyStyles: { fontSize: 7 },
      columnStyles: { 0: { halign: 'center' } },
    })

    // SL summary table (non-live only — SL hit counts + max SL loss per day per scenario)
    if (!_pdfLive) {
      const slHead = [['', 'EOD Avg', 'EOD Total', 'EOD Max', '50pt Avg', '50pt Total', '50pt Max', 'Trail Avg', 'Trail Total', 'Trail Max']]
      const slBody = [
        [
          'SL Hits / Day',
          pdfSlStats('eod').avg,   pdfSlStats('eod').total,   pdfSlStats('eod').max,
          pdfSlStats('t50').avg,   pdfSlStats('t50').total,   pdfSlStats('t50').max,
          pdfSlStats('trail').avg, pdfSlStats('trail').total, pdfSlStats('trail').max,
        ],
        [
          'Max SL Loss / Day',
          pdfSlLossStats('eod').max, '', '',
          pdfSlLossStats('t50').max, '', '',
          pdfSlLossStats('trail').max, '', '',
        ],
        [
          'Avg SL Loss / Day',
          pdfSlLossStats('eod').avg, '', '',
          pdfSlLossStats('t50').avg, '', '',
          pdfSlLossStats('trail').avg, '', '',
        ],
        [
          'Days No SL Hit',
          pdfSlLossStats('eod').noSl, '', '',
          pdfSlLossStats('t50').noSl, '', '',
          pdfSlLossStats('trail').noSl, '', '',
        ],
      ]
      autoTable(doc, {
        startY: doc.lastAutoTable.finalY + 2,
        head: slHead,
        body: slBody,
        theme: 'grid',
        headStyles: { fillColor: [60, 80, 50], fontSize: 7 },
        bodyStyles: { fontSize: 7 },
        columnStyles: { 0: { fontStyle: 'bold' } },
      })
    }
    if (_pdfLive) {
      const slHead = [['', simTargetMode ? 'Target Mode SL Loss Stats' : 'Live Mode SL Loss Stats']]
      const slBody = [
        [ 'Max SL Loss / Day', pdfSlLossStats('live').max ],
        [ 'Avg SL Loss / Day', pdfSlLossStats('live').avg ],
        [ 'Days No SL Hit',    pdfSlLossStats('live').noSl ],
      ]
      autoTable(doc, {
        startY: doc.lastAutoTable.finalY + 2,
        head: slHead,
        body: slBody,
        theme: 'grid',
        headStyles: { fillColor: [60, 80, 50], fontSize: 7 },
        bodyStyles: { fontSize: 7 },
        columnStyles: { 0: { fontStyle: 'bold' } },
      })
    }

    // Period stats table (win/loss days, ratio, best/worst day per scenario)
    if (!_pdfLive) {
      const ps = ['eod', 't50', 'trail'].map(pdfPeriodStats)
      const psHead = [['', 'EOD', '50 pts', 'Trail']]
      const psBody = [
        ['Win / Loss Days',   `${ps[0].winDays}W / ${ps[0].lossDays}L`, `${ps[1].winDays}W / ${ps[1].lossDays}L`, `${ps[2].winDays}W / ${ps[2].lossDays}L`],
        ['Avg Win : Avg Loss', ps[0].ratio, ps[1].ratio, ps[2].ratio],
        ['Best Day',          ps[0].best,   ps[1].best,   ps[2].best],
        ['Worst Day',         ps[0].worst,  ps[1].worst,  ps[2].worst],
      ]
      autoTable(doc, {
        startY: doc.lastAutoTable.finalY + 2,
        head: psHead,
        body: psBody,
        theme: 'grid',
        headStyles: { fillColor: [50, 40, 80], fontSize: 7 },
        bodyStyles: { fontSize: 7 },
        columnStyles: { 0: { fontStyle: 'bold' } },
      })
    } else {
      const ps = pdfPeriodStats('live')
      const psHead = [['Win / Loss Days', 'Avg Win : Avg Loss', 'Best Day', 'Worst Day']]
      const psBody = [[`${ps.winDays}W / ${ps.lossDays}L`, ps.ratio, ps.best, ps.worst]]
      autoTable(doc, {
        startY: doc.lastAutoTable.finalY + 2,
        head: psHead,
        body: psBody,
        theme: 'grid',
        headStyles: { fillColor: [50, 40, 80], fontSize: 7 },
        bodyStyles: { fontSize: 7 },
      })
    }

    // Per-day table — adapts to mode
    const sc = s => {
      if (!s) return '-'
      const sl     = pdfCntSl(s.trades)
      const slLoss = pdfSlLoss(s.trades)
      const t1     = s.trades?.[0]
      const epStr  = t1 ? ` ep:${t1.ep?.toFixed(1)} x${t1.lots}L` : ''
      return `${fmtRsP(s.pnl)} (${s.n}t${epStr}${sl > 0 ? `, ${sl}sl` : ''}${slLoss > 0 ? `, -Rs.${slLoss.toLocaleString('en-IN')} SL` : ''})`
    }
    const rows = (data.results ?? []).map(row => {
      const isE   = row.isExpiryDay ? ' E' : ''
      const t1key = (liveMode || simTargetMode) ? 'live' : 'eod'
      const t1    = row[t1key]?.trades?.[0]
      const K     = t1?.K != null ? ` K${t1.K}` : ''
      const ft    = row.noTrade
        ? 'No touch'
        : `${row.ft} ${row.ftype} @${row.fspot}${K}${isE}`
      return (liveMode || simTargetMode)
        ? [row.date, ft, sc(row.live)]
        : [row.date, ft, sc(row.eod), sc(row.t50), sc(row.t100), sc(row.trail)]
    })
    autoTable(doc, {
      startY: doc.lastAutoTable.finalY + 4,
      head: (liveMode || simTargetMode)
        ? [['Date', 'Touch / Strike', simTargetMode ? 'Target Mode P&L (ep, lots, SLs)' : 'Live Mode P&L (ep, lots, SLs)']]
        : [['Date', 'Touch / Strike', 'Hold to EOD', 'Book 50 pts', 'Book 100 pts', 'Trail 150/160']],
      body: rows,
      theme: 'striped',
      headStyles: { fillColor: [40, 60, 100], fontSize: 7 },
      bodyStyles: { fontSize: 7 },
      alternateRowStyles: { fillColor: [245, 247, 250] },
    })

    // ── Glossary ────────────────────────────────────────────────────────
    const glossaryEntries = [
      ['CE',               'Call Option — bought when PDH is touched; profits if NIFTY rises above the strike price'],
      ['PE',               'Put Option — bought when PDL is touched; profits if NIFTY falls below the strike price'],
      ['EOD',              'End of Day — hold position open until 3:30 PM with no intraday profit target'],
      ['PDH',              'Previous Day High — NIFTY high of the prior trading session'],
      ['PDL',              'Previous Day Low — NIFTY low of the prior trading session'],
      ['K',                'Strike Price — the NIFTY index level at which the option contract is exercised'],
      ['ep',               'Entry Premium — Black-Scholes option price (Rs. per share) paid at trade entry'],
      ['t  (e.g. 3t)',     'Trades — number of option trades executed that day; an SL hit triggers a reversal into a new trade'],
      ['L  (e.g. x2L)',   'Lots — number of NIFTY option lots bought (1 lot = 65 shares); = floor(capital / (ep x 65))'],
      ['sl  (e.g. 2sl)',  'Stop-Loss hits — SL exits that day; each SL loss triggers a reversal trade in the opposite direction'],
      ['SL loss',          'Total Rs. lost to stop-loss and trailing stop-loss exits on that day'],
      ['Trail 150/160',    'Trailing Stop-Loss scenario: once the move reaches 160 pts from entry, a minimum 150 pts profit is locked in'],
      ['E  (in date)',     'Expiry Day — weekly NIFTY options expiry; Thursday before Sep 2025, Tuesday from Sep 2025 (or prior trading day if Tuesday is a holiday)'],
      ['Hold to EOD',      'Scenario: no profit target; exit at 3:30 PM market close'],
      ['Book 50 pts',      'Scenario: take profit when NIFTY moves 50 index points in favour of the trade'],
      ['Book 100 pts',     'Scenario: take profit when NIFTY moves 100 index points in favour of the trade'],
      ['avg  (SL stats)',  'Average SL hits per trading day across the selected period'],
      ['total  (SL stats)','Total SL hits across all trading days in the selected period'],
      ['max  (SL stats)',  'Maximum SL hits recorded in any single trading day'],
      ['Max SL Loss/Day',  'Largest total Rs. lost to SL + trailing-SL exits in any single trading day'],
      ['Avg SL Loss/Day',  'Average daily pure stop-loss loss (trailing SL excluded) across all trading days'],
      ['Days No SL Hit',   'Count of trading days with zero pure stop-loss exits (trailing SL not counted)'],
      ['W / L',            'Win Days / Loss Days — days where total P&L was positive / negative'],
      ['W:L Ratio',        'Average winning day P&L / average losing day P&L (e.g. 2.5x means wins average 2.5 times the losses)'],
      ['Best / Worst Day', 'Day with highest / lowest total P&L in the period; suffix E = happened on expiry day'],
      ['Rs.',              'Indian Rupees (INR) — all monetary values are in Rs.'],
    ]
    const glossY = doc.lastAutoTable.finalY + 10
    const pageH  = doc.internal.pageSize.getHeight()
    if (glossY + 18 > pageH - 20) doc.addPage()
    const gStartY = glossY + 18 > pageH - 20 ? 20 : glossY
    doc.setFontSize(8)
    doc.setFont('helvetica', 'bold')
    doc.text('Glossary / Reference', 14, gStartY)
    autoTable(doc, {
      startY: gStartY + 3,
      head: [['Term', 'Meaning']],
      body: glossaryEntries,
      theme: 'grid',
      headStyles: { fillColor: [55, 55, 75], fontSize: 7 },
      bodyStyles: { fontSize: 6.5 },
      columnStyles: {
        0: { cellWidth: 38, fontStyle: 'bold' },
        1: { cellWidth: 'auto' },
      },
    })

    doc.save(`options-pnl-${start}-${end}.pdf`)
  }

  const results = data?.results ?? []
  const effectiveLiveMode = liveMode || simTargetMode
  const scenarios = effectiveLiveMode
    ? [{ key: 'live', label: simTargetMode ? 'Target Mode' : 'Live Mode', sub: simTargetMode ? '30% cap · FCE · 2 SL · 10%/20% target' : 'Candle close · Trail milestones', color: simTargetMode ? 'target' : 'live' }]
    : [
        { key: 'eod',   label: 'Hold to EOD',       sub: 'Close 3:30 PM',          color: 'eod'   },
        { key: 't50',   label: 'Book at 50 pts',     sub: 'Exit at +50 pts',        color: 't50'   },
        { key: 't100',  label: 'Book at 100 pts',    sub: 'Exit at +100 pts',       color: 't100'  },
        { key: 'trail', label: 'Trail SL (150/160)', sub: 'Lock 150 after 160 pts', color: 'trail' },
      ]

  const cntSl  = trades => (trades ?? []).filter(t => t.why === 'sl' || t.why === 'trail').length
  const sumSlLoss = trades =>
    (trades ?? []).filter(t => (t.why === 'sl' || t.why === 'trail') && t.pnl < 0)
                  .reduce((s, t) => s + Math.abs(t.pnl), 0)
  const sumPureSlLoss = trades =>
    (trades ?? []).filter(t => t.why === 'sl' && t.pnl < 0)
                  .reduce((s, t) => s + Math.abs(t.pnl), 0)

  const slStats = Object.fromEntries(scenarios.map(s => {
    const vals = results.filter(r => !r.noTrade && r[s.key]).map(r => cntSl(r[s.key]?.trades))
    const avg  = vals.length ? parseFloat((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2)) : null
    const tot  = vals.length ? vals.reduce((a, b) => a + b, 0) : null
    const max  = vals.length ? Math.max(...vals) : null
    return [s.key, { avg, total: tot, max }]
  }))

  const slLossStats = Object.fromEntries(scenarios.map(s => {
    const tradeDays = results.filter(r => !r.noTrade && r[s.key])
    const vals = tradeDays.map(r => sumSlLoss(r[s.key]?.trades))
    const maxLoss = vals.length && vals.some(v => v > 0) ? Math.max(...vals) : null
    const totalPureSL = tradeDays.reduce((a, r) => a + sumPureSlLoss(r[s.key]?.trades), 0)
    const avgSlLoss = tradeDays.length > 0 && totalPureSL > 0
      ? Math.round(totalPureSL / tradeDays.length) : null
    const noSlDays = tradeDays.filter(r =>
      !(r[s.key]?.trades ?? []).some(t => t.why === 'sl')
    ).length
    return [s.key, { maxLoss, avgSlLoss, noSlDays, tradeDayCount: tradeDays.length }]
  }))

  const periodStats = Object.fromEntries(scenarios.map(s => {
    const tradeDays = results.filter(r => !r.noTrade && r[s.key])
    const winItems  = tradeDays.filter(r => r[s.key].pnl > 0)
    const lossItems = tradeDays.filter(r => r[s.key].pnl < 0)
    const winDays   = winItems.length
    const lossDays  = lossItems.length
    const avgWin    = winDays  ? winItems.reduce((a, r) => a + r[s.key].pnl, 0) / winDays  : null
    const avgLoss   = lossDays ? lossItems.reduce((a, r) => a + Math.abs(r[s.key].pnl), 0) / lossDays : null
    const ratio     = avgWin != null && avgLoss != null && avgLoss > 0
      ? parseFloat((avgWin / avgLoss).toFixed(2)) : null
    const bestDay   = tradeDays.reduce((b, r) =>
      !b || r[s.key].pnl > b.pnl
        ? { date: r.date, pnl: r[s.key].pnl, isExpiry: r.isExpiryDay } : b, null)
    const worstDay  = tradeDays.reduce((b, r) =>
      !b || r[s.key].pnl < b.pnl
        ? { date: r.date, pnl: r[s.key].pnl, isExpiry: r.isExpiryDay } : b, null)
    return [s.key, { winDays, lossDays, ratio, bestDay, worstDay }]
  }))

  return (
    <div className="an__optpnl">
      <div className="an__controls">
        <span className="an__label">From</span>
        <input type="date" className="an__dateinput" value={start}
          max={end} onChange={e => setStart(e.target.value)} />
        <span className="an__label">To</span>
        <input type="date" className="an__dateinput" value={end}
          min={start} max={getISTNow().toISOString().slice(0, 10)}
          onChange={e => setEnd(e.target.value)} />
        {capMode === 'lots' && (<>
          <span className="an__label">Lots</span>
          <select className="an__select" value={lots} onChange={e => { setLots(Number(e.target.value)); setData(null); setError(null) }}>
            {LOT_OPTIONS.map(v => (
              <option key={v} value={v}>{v} lot{v > 1 ? 's' : ''}</option>
            ))}
          </select>
        </>)}
        <select className="an__select" value={slType} onChange={e => setSlType(e.target.value)}>
          {SL_OPTIONS.map(o => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <select className="an__select" value={otm} onChange={e => setOtm(Number(e.target.value))}>
          {OTM_OPTIONS.map(o => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <div className="an__capmode-group">
          {[
            { val: 'default',  label: 'Default' },
            { val: 'reducing', label: 'Reducing Capital' },
          ].map(opt => (
            <label
              key={opt.val}
              className={`an__capmode-opt${capitalMode === opt.val ? ' an__capmode-opt--on' : ''}`}
              title={opt.val === 'reducing'
                ? 'SL 1–2: 100% capital · SL 3–4: 80% · SL 5+: 50%'
                : 'Same capital for every trade'}
            >
              <input
                type="radio" name="capitalMode" value={opt.val}
                checked={capitalMode === opt.val}
                onChange={() => { setCapitalMode(opt.val); setData(null); setError(null) }}
              />
              <span>{opt.label}</span>
            </label>
          ))}
        </div>
        <button
          className={`an__btn an__mode-btn ${liveMode ? 'an__mode-btn--live' : ''}`}
          onClick={toggleLiveMode}
          title={liveMode ? 'Switch back to default simulation (4 scenarios)' : 'Switch to live mode criteria (candle close trigger, trail milestones)'}
        >
          {liveMode ? 'LIVE MODE' : 'DEFAULT MODE'}
        </button>
        {liveMode && (
          <button
            className={`an__btn an__mode-btn ${fce ? 'an__mode-btn--fce' : ''}`}
            onClick={toggleFCE}
            title={fce
              ? 'FCE ON — 9:15–9:20: level touch + 10pt move → instant entry. SL 20 pts. Max 2 trades. 20% gain→ floor at 5%; 60% gain→ trail to 50%. After 9:20: holds open with standard lock-profit + 5% carried floor.'
              : 'FCE OFF — live criteria applies from start of day'}
          >
            {fce ? 'FCE ON' : 'FCE OFF'}
          </button>
        )}
        <button
          className={`an__btn an__mode-btn ${lockProfit ? 'an__mode-btn--lock' : ''}`}
          onClick={toggleLockProfit}
          title={lockProfit
            ? 'Lock Profit ON — milestones: 15%→0% (breakeven), 30%→20%, 45%→30%, 60%→45%…'
            : 'Lock Profit OFF — no premium floor protection on milestone gains'}
        >
          {lockProfit ? 'LOCK ON' : 'LOCK OFF'}
        </button>
        <button
          className={`an__btn an__mode-btn ${simTargetMode ? 'an__mode-btn--target-sim' : ''}`}
          onClick={toggleSimTargetMode}
          title={simTargetMode
            ? 'Target Sim ON — 30% capital · FCE always on · 2 SL max · exit at 10% (20% expiry) cumulative P&L. Click to disable.'
            : 'Target Sim OFF — click to simulate target mode: 30% of capital input, FCE on, 10%/20% profit exit'}
        >
          {simTargetMode ? 'TARGET SIM ON' : 'TARGET SIM'}
        </button>
        <button className="an__btn" onClick={run} disabled={loading || !start || !end}>
          {loading ? <><span className="an__spinner" /> Running…</> : 'RUN'}
        </button>
        {data && results.length > 0 && (
          <button className="an__btn an__btn--pdf" onClick={downloadOptPDF}>PDF</button>
        )}
      </div>

      {error && <div className="an__error">{error}</div>}

      {!data && !loading && !error && (
        <div className="an__empty">
          Select a date range and click RUN to simulate options P&amp;L using Black-Scholes (IV 15%, lot 65).
        </div>
      )}
      {loading && <div className="an__empty">Simulating options trades…</div>}
      {data && results.length === 0 && <div className="an__empty">No trading days found in range.</div>}

      {data && results.length > 0 && (
        <>
          {/* ── Summary cards ── */}
          <div className="an__sc-strip">
            <div className="an__sc-meta">
              <span className="an__sc-days">{data.tradeDays}</span>
              <span className="an__sc-days-lbl">days with trades</span>
              <span className="an__sc-of">of {data.totalDays} analysed</span>
            </div>
            {scenarios.map(s => {
              const cap = s.key.charAt(0).toUpperCase() + s.key.slice(1)
              return (
                <ScenarioCard key={s.key}
                  label={s.label} sub={s.sub} color={s.color}
                  avg={data[`avg${cap}`]}
                  total={data[`sum${cap}`]}
                  winDays={periodStats[s.key]?.winDays}
                  lossDays={periodStats[s.key]?.lossDays}
                  ratio={periodStats[s.key]?.ratio}
                  bestDay={periodStats[s.key]?.bestDay}
                  worstDay={periodStats[s.key]?.worstDay}
                  avgSl={slStats[s.key]?.avg}
                  totalSl={slStats[s.key]?.total}
                  maxSl={slStats[s.key]?.max}
                  maxSlLoss={slLossStats[s.key]?.maxLoss}
                  avgSlLoss={slLossStats[s.key]?.avgSlLoss}
                  noSlDays={slLossStats[s.key]?.noSlDays}
                  tradeDayCount={slLossStats[s.key]?.tradeDayCount}
                />
              )
            })}
          </div>

          {/* ── FCE Summary (live mode + FCE ON only) ── */}
          {fce && liveMode && (() => {
            const fceDays  = results.filter(r => !r.noTrade && r.live?.trades?.[0]?.isFce)
            if (!fceDays.length) return (
              <div className="an__fce-section an__fce-section--empty">
                <span className="an__fce-badge">FCE</span>
                <span>No first-candle PDH/PDL crosses found in this period.</span>
              </div>
            )
            const fceTrades   = fceDays.map(r => r.live.trades[0])
            const wins        = fceTrades.filter(t => t.pnl > 0)
            const losses      = fceTrades.filter(t => t.pnl < 0)
            const totalPnl    = fceTrades.reduce((s, t) => s + t.pnl, 0)
            const avgPnl      = Math.round(totalPnl / fceTrades.length)
            const bestDay     = fceDays.reduce((b, r) => !b || r.live.trades[0].pnl > b.pnl ? { date: r.date, pnl: r.live.trades[0].pnl, why: r.live.trades[0].why } : b, null)
            const worstDay    = fceDays.reduce((b, r) => !b || r.live.trades[0].pnl < b.pnl ? { date: r.date, pnl: r.live.trades[0].pnl, why: r.live.trades[0].why } : b, null)
            const protectHits = fceTrades.filter(t => t.why === 'fce_protect').length
            const slHits      = fceTrades.filter(t => t.why === 'sl').length
            return (
              <div className="an__fce-section">
                <div className="an__fce-header">
                  <span className="an__fce-badge">FCE</span>
                  <span className="an__fce-title">First Candle Exception Results</span>
                  <span className="an__fce-count">{fceDays.length} triggered of {results.filter(r => !r.noTrade).length} trading days</span>
                </div>
                <div className="an__fce-stats">
                  <div className="an__fce-stat">
                    <span className="an__fce-stat-lbl">Wins</span>
                    <strong className="an__pnl--up">{wins.length}</strong>
                  </div>
                  <div className="an__fce-stat">
                    <span className="an__fce-stat-lbl">Losses</span>
                    <strong className="an__pnl--dn">{losses.length}</strong>
                  </div>
                  <div className="an__fce-stat">
                    <span className="an__fce-stat-lbl">Total P&amp;L</span>
                    <strong className={totalPnl >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}>{fmtRs(totalPnl)}</strong>
                  </div>
                  <div className="an__fce-stat">
                    <span className="an__fce-stat-lbl">Avg P&amp;L</span>
                    <strong className={avgPnl >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}>{fmtRs(avgPnl)}</strong>
                  </div>
                  <div className="an__fce-stat">
                    <span className="an__fce-stat-lbl">Best day</span>
                    <strong className="an__pnl--up">{bestDay?.date} ({fmtRs(bestDay?.pnl)})</strong>
                  </div>
                  <div className="an__fce-stat">
                    <span className="an__fce-stat-lbl">Worst day</span>
                    <strong className="an__pnl--dn">{worstDay?.date} ({fmtRs(worstDay?.pnl)})</strong>
                  </div>
                  {slHits > 0 && (
                    <div className="an__fce-stat">
                      <span className="an__fce-stat-lbl">SL hits</span>
                      <strong>{slHits}</strong>
                    </div>
                  )}
                  {protectHits > 0 && (
                    <div className="an__fce-stat">
                      <span className="an__fce-stat-lbl">30% protect exits</span>
                      <strong className="an__pnl--up">{protectHits}</strong>
                    </div>
                  )}
                </div>
                <div className="an__fce-rows">
                  {fceDays.map((r, i) => {
                    const t = r.live.trades[0]
                    return (
                      <div key={i} className={`an__fce-row ${t.pnl > 0 ? 'an__fce-row--win' : t.pnl < 0 ? 'an__fce-row--loss' : ''}`}>
                        <span className="an__fce-row-date">{r.date}</span>
                        <span className={`an__ft-type an__ft-type--${t.type?.toLowerCase()}`}>{t.type}</span>
                        <span className="an__fce-row-spot">@ {fmtLevel(t.spot)}</span>
                        <span className="an__fce-row-ep">₹{t.ep?.toFixed(2)} ep</span>
                        <span className="an__fce-row-exit">→ ₹{t.xprem?.toFixed(2)} ({t.why})</span>
                        <span className={`an__fce-row-pnl ${t.pnl > 0 ? 'an__pnl--up' : t.pnl < 0 ? 'an__pnl--dn' : ''}`}>{fmtRs(t.pnl)}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })()}

          {/* ── Target Mode Summary ── */}
          {simTargetMode && (() => {
            const tradeDays  = results.filter(r => !r.noTrade && r.live)
            if (!tradeDays.length) return null
            const allTrades  = tradeDays.flatMap(r => r.live.trades ?? [])
            const tmTargets  = tradeDays.filter(r => (r.live.trades ?? []).some(t => t.why === 'tm_target'))
            const slHits     = allTrades.filter(t => t.why === 'sl').length
            const fceCount   = tradeDays.filter(r => r.live.trades?.[0]?.isFce).length
            const expiryTgt  = tradeDays.filter(r => r.isExpiryDay && (r.live.trades ?? []).some(t => t.why === 'tm_target'))
            const avgInitCap = (() => {
              const vals = tradeDays.map(r => r.targetMeta?.initialCapital).filter(v => v != null)
              return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null
            })()
            return (
              <div className="an__tm-sim-section">
                <div className="an__tm-sim-hdr">
                  <span className="an__tm-sim-badge">TARGET SIM</span>
                  <span className="an__tm-sim-title">Target Mode Results</span>
                  <span className="an__tm-sim-count">30% capital · FCE on · 2 SL max</span>
                </div>
                <div className="an__tm-sim-stats">
                  {[
                    ['Trade days',      <strong>{tradeDays.length}</strong>],
                    ['Target exits',    <strong className="an__pnl--up">{tmTargets.length}</strong>],
                    ['Non-expiry 10%',  <strong className="an__pnl--up">{tmTargets.filter(r => !r.isExpiryDay).length}</strong>],
                    ['Expiry 20%',      <strong className="an__pnl--up">{expiryTgt.length}</strong>],
                    ['FCE days',        <strong>{fceCount}</strong>],
                    ['Total SL hits',   <strong className={slHits > 0 ? 'an__pnl--dn' : ''}>{slHits}</strong>],
                    ...(data?.tmCap != null ? [['Trading capital', <strong>₹{data.tmCap.toLocaleString('en-IN')}</strong>]] : []),
                    ...(avgInitCap != null ? [['Avg initial cap', <strong>₹{avgInitCap.toLocaleString('en-IN')}</strong>]] : []),
                  ].map(([k, v]) => (
                    <div className="an__tm-sim-stat" key={k}>
                      <span className="an__tm-sim-stat-lbl">{k}</span>
                      {v}
                    </div>
                  ))}
                </div>
              </div>
            )
          })()}

          {/* ── Range Day Summary ── */}
          {(() => {
            const rdDays = results.filter(r => r.rangeDay)
            if (!rdDays.length) return null
            const wins   = rdDays.filter(r => r.rangeDay.pnl > 0)
            const losses = rdDays.filter(r => r.rangeDay.pnl < 0)
            const total  = rdDays.reduce((s, r) => s + r.rangeDay.pnl, 0)
            const avg    = Math.round(total / rdDays.length)
            const best   = rdDays.reduce((b, r) => !b || r.rangeDay.pnl > b.pnl ? { date: r.date, pnl: r.rangeDay.pnl } : b, null)
            const worst  = rdDays.reduce((b, r) => !b || r.rangeDay.pnl < b.pnl ? { date: r.date, pnl: r.rangeDay.pnl } : b, null)
            const rdTrades  = rdDays.flatMap(r => r.rangeDay.trades ?? [])
            const slHits    = rdTrades.filter(t => t.exitReason === 'sl').length
            const lockHits  = rdTrades.filter(t => t.exitReason === 'lock_profit').length
            return (
              <div className="an__rd-sim-section">
                <div className="an__rd-sim-hdr">
                  <span className="an__rd-sim-badge">RANGE DAY</span>
                  <span className="an__rd-sim-title">Range Day Results</span>
                  <span className="an__rd-sim-count">{rdDays.length} range days · 2 SL max</span>
                </div>
                <div className="an__rd-sim-stats">
                  {[
                    ['Wins',      <strong className="an__pnl--up">{wins.length}</strong>],
                    ['Losses',    <strong className="an__pnl--dn">{losses.length}</strong>],
                    ['Total P&L', <strong className={total >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}>{fmtRs(total)}</strong>],
                    ['Avg P&L',   <strong className={avg >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}>{fmtRs(avg)}</strong>],
                    ['Best',      <strong className="an__pnl--up">{best?.date} ({fmtRs(best?.pnl)})</strong>],
                    ['Worst',     <strong className="an__pnl--dn">{worst?.date} ({fmtRs(worst?.pnl)})</strong>],
                    ...(slHits   > 0 ? [['SL exits',  <strong>{slHits}</strong>]]   : []),
                    ...(lockHits > 0 ? [['Lock exits', <strong className="an__pnl--up">{lockHits}</strong>]] : []),
                  ].map(([k, v]) => (
                    <div className="an__rd-sim-stat" key={k}>
                      <span className="an__rd-sim-stat-lbl">{k}</span>
                      {v}
                    </div>
                  ))}
                </div>
              </div>
            )
          })()}

          {/* ── Gap & Go Summary ── */}
          {(() => {
            const ggDays = results.filter(r => r.gapGo)
            if (!ggDays.length) return null
            const ggTrades = ggDays.flatMap(r => r.gapGo.trades ?? [])
            const wins   = ggDays.filter(r => r.gapGo.pnl > 0)
            const losses = ggDays.filter(r => r.gapGo.pnl < 0)
            const total  = ggDays.reduce((s, r) => s + r.gapGo.pnl, 0)
            const avg    = Math.round(total / ggDays.length)
            const best   = ggDays.reduce((b, r) => !b || r.gapGo.pnl > b.pnl ? { date: r.date, pnl: r.gapGo.pnl } : b, null)
            const worst  = ggDays.reduce((b, r) => !b || r.gapGo.pnl < b.pnl ? { date: r.date, pnl: r.gapGo.pnl } : b, null)
            const slHits = ggTrades.filter(t => t.exitReason === 'sl').length
            const lockHits = ggTrades.filter(t => t.exitReason === 'lock_profit').length
            const upDays = ggDays.filter(r => r.gapGo.gapSide === 'up').length
            const dnDays = ggDays.filter(r => r.gapGo.gapSide === 'down').length
            return (
              <div className="an__gg-sim-section">
                <div className="an__gg-sim-hdr">
                  <span className="an__gg-sim-badge">GAP &amp; GO</span>
                  <span className="an__gg-sim-title">Gap &amp; Go Results</span>
                  <span className="an__gg-sim-count">{ggDays.length} gap days · {upDays} up · {dnDays} down</span>
                </div>
                <div className="an__gg-sim-stats">
                  {[
                    ['Wins',       <strong className="an__pnl--up">{wins.length}</strong>],
                    ['Losses',     <strong className="an__pnl--dn">{losses.length}</strong>],
                    ['Total P&L',  <strong className={total >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}>{fmtRs(total)}</strong>],
                    ['Avg P&L',    <strong className={avg >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}>{fmtRs(avg)}</strong>],
                    ['Best',       <strong className="an__pnl--up">{best?.date} ({fmtRs(best?.pnl)})</strong>],
                    ['Worst',      <strong className="an__pnl--dn">{worst?.date} ({fmtRs(worst?.pnl)})</strong>],
                    ...(slHits   > 0 ? [['SL exits',   <strong>{slHits}</strong>]]   : []),
                    ...(lockHits > 0 ? [['Lock exits',  <strong className="an__pnl--up">{lockHits}</strong>]] : []),
                  ].map(([k, v]) => (
                    <div className="an__gg-sim-stat" key={k}>
                      <span className="an__gg-sim-stat-lbl">{k}</span>
                      {v}
                    </div>
                  ))}
                </div>
              </div>
            )
          })()}

          {/* ── Table ── */}
          <div className="an__table-wrap">
            <table className="an__table an__opt-tbl">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>{effectiveLiveMode ? 'Trigger Candle' : 'First Touch'}</th>
                  <th>Entry<br /><span className="an__th-sub">spot · strike · lots</span></th>
                  {effectiveLiveMode
                    ? <th>{simTargetMode ? 'Target Mode P&amp;L' : 'Live Mode P&amp;L'}<br /><span className="an__th-sub">{simTargetMode ? '10%/20% target · 2 SL · 30% cap' : 'trail milestones · expiry %'}</span></th>
                    : <>
                        <th>Hold to EOD<br /><span className="an__th-sub">SL only</span></th>
                        <th>Book 50 pts<br /><span className="an__th-sub">or SL/EOD</span></th>
                        <th>Book 100 pts<br /><span className="an__th-sub">or SL/EOD</span></th>
                        <th>Trail 150/160<br /><span className="an__th-sub">lock 150 after 160</span></th>
                      </>
                  }
                  <th>Range Day<br /><span className="an__th-sub">10:15 breakout · 2 SL max</span></th>
                  <th>Gap &amp; Go<br /><span className="an__th-sub">OR breakout · index lock</span></th>
                </tr>
              </thead>
              <tbody>
                {results.map((row, i) => {
                  const firstTrade = row.eod?.trades?.[0]
                  return (
                    <tr key={i} className={`an__row${row.isExpiryDay ? ' an__row--expiry' : ''}`}>
                      <td className="an__date-cell">
                        <div className="an__date">{row.date}</div>
                        <div className="an__dayname">{DAY_NAMES[new Date(row.date+'T00:00:00').getDay()]}</div>
                        {row.isExpiryDay && <span className="an__expiry-badge">EXPIRY</span>}
                        {fce && liveMode && !simTargetMode && row.live?.trades?.[0]?.isFce && (
                          <span className="an__fce-day-badge">FCE</span>
                        )}
                        {simTargetMode && row.live?.trades?.[0]?.isFce && (
                          <span className="an__target-day-badge">FCE</span>
                        )}
                      </td>
                      <td className="an__ft-cell">
                        {row.noTrade
                          ? <span className="an__none">No touch</span>
                          : <>
                              <span className="an__ft-time">{row.ft}</span>
                              <span className={`an__ft-type an__ft-type--${row.ftype?.toLowerCase()}`}>{row.ftype}</span>
                              <span className="an__ft-spot">{fmtLevel(row.fspot)}</span>
                            </>}
                      </td>
                      {(() => {
                        const firstTrade = effectiveLiveMode ? row.live?.trades?.[0] : row.eod?.trades?.[0]
                        return (
                          <td className="an__entry-cell">
                            {firstTrade
                              ? <>
                                  <div className="an__entry-row">
                                    <span className="an__entry-lbl">Spot</span>
                                    <span className="an__entry-val">{firstTrade.spot?.toLocaleString('en-IN')}</span>
                                  </div>
                                  <div className="an__entry-row">
                                    <span className="an__entry-lbl">K</span>
                                    <span className="an__entry-val">{firstTrade.K?.toLocaleString('en-IN')}</span>
                                  </div>
                                  <div className="an__entry-row">
                                    <span className="an__entry-lbl">Lots</span>
                                    <span className="an__entry-val">{firstTrade.lots}</span>
                                  </div>
                                  <div className="an__entry-row">
                                    <span className="an__entry-lbl">Prem</span>
                                    <span className="an__entry-val">₹{firstTrade.ep?.toFixed(2)}</span>
                                  </div>
                                </>
                              : <span className="an__none">—</span>}
                          </td>
                        )
                      })()}
                      {effectiveLiveMode
                        ? <PnlCell sc={row.live} onClickTrades={t => setPopup({ trades: t })} />
                        : <>
                            <PnlCell sc={row.eod}   onClickTrades={t => setPopup({ trades: t })} />
                            <PnlCell sc={row.t50}   onClickTrades={t => setPopup({ trades: t })} />
                            <PnlCell sc={row.t100}  onClickTrades={t => setPopup({ trades: t })} />
                            <PnlCell sc={row.trail} onClickTrades={t => setPopup({ trades: t })} />
                          </>
                      }
                      <td className="an__rd-sim-cell">
                        {row.rangeDay
                          ? <>
                              <div className="an__rd-sim-pnl-row">
                                <span className={`an__rd-sim-pnl ${row.rangeDay.pnl > 0 ? 'an__pnl--up' : row.rangeDay.pnl < 0 ? 'an__pnl--dn' : ''}`}>
                                  {fmtRs(row.rangeDay.pnl)}
                                </span>
                              </div>
                              <div className="an__rd-sim-levels">
                                <span className="an__rd-h">H {fmtLevel(row.rangeDay.rdHigh)}</span>
                                <span className="an__rd-sep"> / </span>
                                <span className="an__rd-l">L {fmtLevel(row.rangeDay.rdLow)}</span>
                              </div>
                              {row.rangeDay.trades?.length > 0 && (
                                <div className="an__gg-sim-trades">
                                  {row.rangeDay.trades.map((t, ti) => (
                                    <span key={ti} className={`an__gg-sim-trade-tag ${t.pnl >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}`}>
                                      {t.type} {t.exitReason === 'sl' ? 'SL' : t.exitReason === 'lock_profit' ? 'LOCK' : 'EOD'}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </>
                          : <span className="an__none">No range</span>
                        }
                      </td>
                      <td className="an__gg-sim-cell">
                        {row.gapGo
                          ? <>
                              <div className="an__gg-sim-gap-row">
                                <span className={`an__gg-sim-side an__gg-sim-side--${row.gapGo.gapSide}`}>
                                  {row.gapGo.gapSide === 'up' ? 'GAP UP' : 'GAP DN'}
                                </span>
                                <span className={`an__gg-sim-pnl ${row.gapGo.pnl > 0 ? 'an__pnl--up' : row.gapGo.pnl < 0 ? 'an__pnl--dn' : ''}`}>
                                  {fmtRs(row.gapGo.pnl)}
                                </span>
                              </div>
                              <div className="an__gg-sim-or">
                                <span className="an__gg-or-h">H {fmtLevel(row.gapGo.orHigh)}</span>
                                <span className="an__gg-or-sep"> / </span>
                                <span className="an__gg-or-l">L {fmtLevel(row.gapGo.orLow)}</span>
                              </div>
                              {row.gapGo.trades?.length > 0 && (
                                <div className="an__gg-sim-trades">
                                  {row.gapGo.trades.map((t, ti) => (
                                    <span key={ti} className={`an__gg-sim-trade-tag ${t.pnl >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}`}>
                                      {t.type} {t.exitReason === 'sl' ? 'SL' : t.exitReason === 'lock_profit' ? 'LOCK' : 'EOD'}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </>
                          : <span className="an__none">No gap</span>
                        }
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {/* ── Note ── */}
          <div className="an__opt-note">
            {data?.dataSource === 'historical'
              ? <span className="an__hist-badge">Historical Data</span>
              : 'Black-Scholes: IV 15% · RF 6.5% · '
            }
            {data?.dataSource === 'historical'
              ? `Actual traded premiums · Historically accurate lot sizes · ${lots} lot${lots > 1 ? 's' : ''} · ${slLabel} · Strike ${otm === 0 ? 'ATM' : `${otm} OTM`}`
              : `Lot 65 · ${lots} lot${lots > 1 ? 's' : ''} · ${slLabel} · Strike ${otm === 0 ? 'ATM' : `${otm} OTM`}`
            }
            {simTargetMode
              ? ` · Target Mode: 30% of live margin${data?.tmCap != null ? ` = ₹${data.tmCap.toLocaleString('en-IN')}` : ''} · FCE on · 2 SL max · exit at 10% (expiry 20%) P&L target`
              : liveMode
                ? ' · Live criteria: candle close within 21 pts of PDH/PDL · green→CE, red→PE · trail 100/150/200 pts → lock 50/75/120 · SL→reverse'
                : ' · PDH touch → CE; PDL touch → PE · SL hit → reverse trade'
            }
            {' · '}Click any P&amp;L cell for trade details.
          </div>
        </>
      )}

      {popup && <TradePopup trades={popup.trades} onClose={() => setPopup(null)} />}

      {/* Live trading panel lives below the simulation section */}
      <LiveTradingPanel lots={lots} slType={slType} otm={otm} capitalMode={capitalMode} fce={fce} onFceToggle={setFce} lockProfit={lockProfit} onLockProfitToggle={setLockProfit} capMode={capMode} capAmount={capAmount} onCapModeChange={setCapMode} onCapAmountChange={setCapAmount} onLotsChange={setLots} />
    </div>
  )
}

// ── Live Trading Panel ────────────────────────────────────────────────
function capMult(slCount) {
  if (slCount <= 2) return 1.0
  if (slCount <= 4) return 0.8
  return 0.5
}

function LiveTradingPanel({ lots = 1, slType, otm = 0, capitalMode = 'default', fce = false, onFceToggle, lockProfit = true, onLockProfitToggle, capMode = 'amount', capAmount = 10000, onCapModeChange, onCapAmountChange, onLotsChange }) {
  const [liveData,     setLiveData]     = useState(null)
  const [pending,      setPending]      = useState(null)  // touchInfo from server pendingTrigger
  const [countdown,    setCountdown]    = useState(0)     // display only — actual timer is server-side
  const [closeLoading, setCloseLoading] = useState(false)
  const [manualLoading,setManualLoading]= useState(false)
  const [placing,      setPlacing]      = useState(false) // PLACE NOW in-flight
  const [liveErr,      setLiveErr]      = useState(null)

  const [targetIdx,    setTargetIdx]    = useState('')
  const [targetExt,    setTargetExt]    = useState('')
  const [targetLoading,setTargetLoading]= useState(false)

  const [customLevel,      setCustomLevel]      = useState('')
  const [customLevelLoading, setCustomLevelLoading] = useState(false)

  const [cachedCap, setCachedCap] = useState(() => {
    const k = `an_pnl_cap_${new Date().toLocaleDateString('en-CA')}`
    const v = localStorage.getItem(k)
    return v ? Number(v) : null
  })

  const pollTimerRef        = useRef(null)
  const cdTimerRef          = useRef(null)
  const lotsInitialised     = useRef(false)   // set lots from suggestedLots once on first load
  const capAmountInitialised = useRef(false)  // set capAmount from margin once on first load
  const prevGapConfirmed    = useRef(false)   // track gap-confirmed transitions to re-set capAmount
  const prevIsExpiry        = useRef(false)   // track expiry day transitions to re-set capAmount
  const capAmountRef        = useRef(capAmount) // always-current capAmount for use inside stale closures
  const prevTradeCountRef   = useRef(0)         // detect newly closed trades for loss-triggered cap decrease
  const prevTargetRef       = useRef(null)      // track target levels to detect server-side clears

  // Keep capAmountRef in sync so stale-closure poll can read the latest value
  useEffect(() => { capAmountRef.current = capAmount })

  // Clear input fields when server clears targets (e.g. manual exit sync)
  useEffect(() => {
    const tl = liveData?.targetLevels
    const wasSet = prevTargetRef.current?.targetIndex != null || prevTargetRef.current?.targetExit != null
    const nowNull = !tl || (tl.targetIndex == null && tl.targetExit == null)
    if (wasSet && nowNull) { setTargetIdx(''); setTargetExt('') }
    prevTargetRef.current = tl
  }, [liveData?.targetLevels])

  // Sync custom level input from server state (e.g. after page reload)
  useEffect(() => {
    if (liveData?.customTriggerLevel != null) {
      setCustomLevel(String(liveData.customTriggerLevel))
    } else if (liveData && liveData.customTriggerLevel == null && customLevel !== '') {
      // Server cleared it (not via our own clear action — keep input as-is so user sees it)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveData?.customTriggerLevel])

  // Polling effect — server drives all trade logic; frontend just reflects state
  useEffect(() => {
    let active = true

    const getInterval = () => {
      const now    = Date.now()
      const istNow = new Date(now + 330 * 60000)
      const istM   = istNow.getUTCHours() * 60 + istNow.getUTCMinutes()
      return (istM >= 555 && istM < 930) ? 1000 : 3000  // 1s during 9:15–15:30
    }

    const doPoll = async () => {
      try {
        const capParam = capMode === 'amount' ? `capital=${capAmount}` : `lots=${lots}`
        const r = await fetch(`/api/live/pdhl-state?${capParam}&sltype=${slType}&otm=${otm}`)
        const d = await r.json()
        if (!active) return
        if (d.error) { setLiveErr(d.error); return }
        setLiveErr(null)
        setLiveData(d)
        if (d.initialCapital != null) {
          const k = `an_pnl_cap_${new Date().toLocaleDateString('en-CA')}`
          localStorage.setItem(k, d.initialCapital)
          setCachedCap(d.initialCapital)
        }

        // ── Capital ceiling + loss-triggered decrease ──────────────────────
        const ic = d.initialCapital ?? null
        if (ic != null && !d.targetMode) {
          const curCap = capAmountRef.current
          // Hard ceiling: capAmount must never exceed initialCapital
          if (curCap > ic) onCapAmountChange?.(ic)

          // Loss-triggered decrease: check if a new trade closed with a loss
          const history = d.tradeHistory ?? []
          if (history.length !== prevTradeCountRef.current) {
            if (history.length > prevTradeCountRef.current) {
              const newTrades = history.slice(prevTradeCountRef.current)
              if (newTrades.some(t => (t.closedPnl ?? 0) < 0)) {
                const _mgn  = d.funds?.total ?? 0
                const _ggA  = !!(d.gapGo?.gapConfirmed && !d.gapGo?.gapInvalidated)
                const _pct  = d.isExpiry ? 0.05 : _ggA ? 0.10 : 0.15
                const suggested = Math.max(2000, Math.floor(_mgn * _pct / 2000) * 2000)
                const newCap    = Math.min(ic, suggested)
                if (newCap < curCap) onCapAmountChange?.(newCap)
              }
            }
            prevTradeCountRef.current = history.length
          }
        }
        // ──────────────────────────────────────────────────────────────────

        // Sync FCE state from server if parent hasn't updated yet
        if (d.firstCandleException !== undefined && d.firstCandleException !== fce) {
          onFceToggle?.(d.firstCandleException)
        }
        // Sync lock profit state from server
        if (d.lockProfit !== undefined && d.lockProfit !== lockProfit) {
          onLockProfitToggle?.(d.lockProfit)
        }
        // Set lots to suggestedLots on first successful load (non-gap day default)
        if (!lotsInitialised.current && d.suggestedLots && d.suggestedLots >= 1
            && !d.gapGo?.gapConfirmed && !d.gapGo?.gapInvalidated) {
          lotsInitialised.current = true
          onLotsChange?.(d.suggestedLots)
        }

        // Set capAmount default based on margin: 5% expiry, 10% gap day, 15% normal
        const _ggActive  = !!(d.gapGo?.gapConfirmed && !d.gapGo?.gapInvalidated)
        const _isExpiry  = !!d.isExpiry
        const _mgn = d.funds?.total ?? 0
        const _pct = _isExpiry ? 0.05 : _ggActive ? 0.10 : 0.15
        const _suggestedCap = _mgn > 0
          ? Math.max(2000, Math.floor(_mgn * _pct / 2000) * 2000)
          : 2000
        if (!d.targetMode && !capAmountInitialised.current && _mgn > 0) {
          capAmountInitialised.current = true
          prevGapConfirmed.current = _ggActive
          prevIsExpiry.current     = _isExpiry
          onCapAmountChange?.(_suggestedCap)
        } else if (!d.targetMode && capAmountInitialised.current && (_ggActive !== prevGapConfirmed.current || _isExpiry !== prevIsExpiry.current)) {
          prevGapConfirmed.current = _ggActive
          prevIsExpiry.current     = _isExpiry
          const _ic = d.initialCapital ?? null
          if (_ic != null) {
            // After first trade: day-type transitions can only decrease, never raise above initialCapital
            const _capped = Math.min(_ic, _suggestedCap)
            if (_capped < capAmountRef.current) onCapAmountChange?.(_capped)
          } else {
            onCapAmountChange?.(_suggestedCap)
          }
        }

        // Show popup from server's pendingTrigger — skip for FCE/touch-window (auto-placed immediately)
        if (d.pendingTrigger && d.status === 'idle') {
          const ti = d.pendingTrigger.touchInfo
          if (ti.isFirstCandleException || ti.isTouchWindow) {
            setPending(null)  // FCE / default touch-window triggers auto-place; no user confirmation
          } else {
            setPending(prev => {
              const isSame = prev?.candleTime === ti.candleTime
              if (isSame) return prev
              return { ...ti, expiresAt: d.pendingTrigger.expiresAt }
            })
          }
        } else {
          setPending(null)
        }
      } catch (e) {
        if (active) setLiveErr(e.message)
      }
    }

    doPoll()
    const scheduleNext = () => {
      if (!active) return
      pollTimerRef.current = setTimeout(() => { doPoll().then(scheduleNext) }, getInterval())
    }
    scheduleNext()
    return () => { active = false; clearTimeout(pollTimerRef.current) }
  }, [lots, slType, otm, capMode, capAmount])

  // Countdown display — re-renders every second based on server expiresAt
  useEffect(() => {
    if (!pending?.expiresAt) { clearInterval(cdTimerRef.current); setCountdown(0); return }
    const tick = () => setCountdown(Math.max(0, Math.ceil((pending.expiresAt - Date.now()) / 1000)))
    tick()
    cdTimerRef.current = setInterval(tick, 500)
    return () => clearInterval(cdTimerRef.current)
  }, [pending?.expiresAt])

  // Sync capitalMode to server whenever it changes
  useEffect(() => {
    fetch('/api/live/pdhl-enable', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reducingCapital: capitalMode === 'reducing' }),
    }).catch(() => {})
  }, [capitalMode])

  // Voice alert: announce when NIFTY is within 10 pts of PDH or PDL
  // Max 4 alerts per level per half-day (pre/post 12:30 PM IST); 5-min cooldown per level
  const voiceAlertsRef = useRef({
    date: null,
    pdh: { pre: 0, post: 0, lastAt: 0 },
    pdl: { pre: 0, post: 0, lastAt: 0 },
  })

  useEffect(() => {
    const nifty = liveData?.niftyLtp
    const pdh   = liveData?.pdh
    const pdl   = liveData?.pdl
    const today = liveData?.today
    if (!nifty || !pdh || !pdl || !today) return

    const now     = Date.now()
    const istMins = new Date(now + 330 * 60000).getUTCHours() * 60
                  + new Date(now + 330 * 60000).getUTCMinutes()

    // Only during market hours: 9:15 AM (555) to 3:30 PM (930) IST
    if (istMins < 555 || istMins >= 930) return

    const isPre   = istMins < 750   // before 12:30 PM
    const halfKey = isPre ? 'pre' : 'post'

    // Reset tracker on new trading day
    if (voiceAlertsRef.current.date !== today) {
      voiceAlertsRef.current = {
        date: today,
        pdh: { pre: 0, post: 0, lastAt: 0 },
        pdl: { pre: 0, post: 0, lastAt: 0 },
      }
    }

    const PROXIMITY = 10
    const COOLDOWN  = 5 * 60 * 1000

    for (const [key, level] of [['pdh', pdh], ['pdl', pdl]]) {
      if (Math.abs(nifty - level) > PROXIMITY) continue

      const ls = voiceAlertsRef.current[key]
      if (ls[halfKey] >= 4) continue            // cap reached for this half
      if (now - ls.lastAt < COOLDOWN) continue  // still in cooldown

      const newCount = ls[halfKey] + 1
      const is4th    = newCount === 4
      const name     = key === 'pdh' ? "Previous day's HIGH" : "Previous day's LOW"
      const base     = `NIFTY near ${name}.`
      const suffix   = is4th ? (isPre ? ' Last attempt before mid day.' : ' Last attempt.') : ''
      const text     = base + suffix

      // Update ref before speaking to prevent double-fire on next poll
      voiceAlertsRef.current = {
        ...voiceAlertsRef.current,
        [key]: { ...ls, [halfKey]: newCount, lastAt: now },
      }

      // Speak 3 times
      if (window.speechSynthesis) {
        window.speechSynthesis.cancel()
        for (let i = 0; i < 3; i++) {
          window.speechSynthesis.speak(new SpeechSynthesisUtterance(text))
        }
      }
    }
  }, [liveData])

  const toggleEnabled = async () => {
    try {
      await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !liveData?.enabled }),
      })
      const _capP = capMode === 'amount' ? `capital=${capAmount}` : `lots=${lots}`
      const r = await fetch(`/api/live/pdhl-state?${_capP}&sltype=${slType}&otm=${otm}`)
      const d = await r.json()
      if (!d.error) setLiveData(d)
    } catch (e) { setLiveErr(e.message) }
  }

  const cancelPending = async () => {
    setPending(null); setCountdown(0)
    try {
      await fetch('/api/live/pdhl-cancel-trigger', { method: 'POST' })
    } catch (e) { setLiveErr(e.message) }
  }

  const closeTrade = async () => {
    setCloseLoading(true)
    try {
      const r = await fetch('/api/live/pdhl-close', { method: 'POST' })
      const d = await r.json()
      if (d.error) setLiveErr(d.error)
      else {
        const _capP2 = capMode === 'amount' ? `capital=${capAmount}` : `lots=${lots}`
        const r2 = await fetch(`/api/live/pdhl-state?${_capP2}&sltype=${slType}&otm=${otm}`)
        const d2 = await r2.json()
        if (!d2.error) setLiveData(d2)
      }
    } catch (e) { setLiveErr(e.message) }
    finally { setCloseLoading(false) }
  }

  const doManualTrade = async (type) => {
    if (!liveData?.niftyLtp) { setLiveErr('NIFTY price not available'); return }
    setManualLoading(true); setLiveErr(null)
    try {
      const _manCapP = capMode === 'amount' ? `capital=${capAmount}` : `lots=${lots}`
      const r1 = await fetch(`/api/live/pdhl-option?type=${type}&spot=${liveData.niftyLtp}&${_manCapP}&otm=${otm}`)
      const info = await r1.json()
      if (info.error) { setLiveErr(info.error); return }

      const r2 = await fetch('/api/live/pdhl-place', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: info.type, symbol: info.symbol, strike: info.strike,
          lots: info.lots, slType, capital: info.lots * 65 * 100,
          entrySpot: liveData.niftyLtp, source: 'manual',
          pdh: liveData.pdh ?? null, pdl: liveData.pdl ?? null,
        }),
      })
      const d2 = await r2.json()
      if (d2.error) { setLiveErr(d2.error); return }

      const r3 = await fetch(`/api/live/pdhl-state?${_manCapP}&sltype=${slType}&otm=${otm}`)
      const d3 = await r3.json()
      if (!d3.error) setLiveData(d3)
    } catch (e) { setLiveErr(e.message) }
    finally { setManualLoading(false) }
  }


  const toggleRiskRules = async () => {
    const next = !(liveData?.riskRulesEnabled ?? true)
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riskRulesEnabled: next }),
      })
      const d = await r.json()
      if (!d.error) setLiveData(prev => ({ ...prev, riskRulesEnabled: d.riskRulesEnabled }))
    } catch (e) { setLiveErr(e.message) }
  }

  const toggleFCELive = async () => {
    const next = !(liveData?.firstCandleException ?? fce)
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstCandleException: next }),
      })
      const d = await r.json()
      if (!d.error) {
        setLiveData(prev => ({ ...prev, firstCandleException: d.firstCandleException }))
        onFceToggle?.(d.firstCandleException)
      }
    } catch (e) { setLiveErr(e.message) }
  }

  const toggleLockProfitLive = async () => {
    const next = !(liveData?.lockProfit ?? lockProfit)
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lockProfit: next }),
      })
      const d = await r.json()
      if (!d.error) {
        setLiveData(prev => ({ ...prev, lockProfit: d.lockProfit }))
        onLockProfitToggle?.(d.lockProfit)
      }
    } catch (e) { setLiveErr(e.message) }
  }

  const toggleIndexLock = async () => {
    const next = !(liveData?.indexLockEnabled ?? false)
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ indexLockEnabled: next }),
      })
      const d = await r.json()
      if (!d.error) setLiveData(prev => ({ ...prev, indexLockEnabled: d.indexLockEnabled }))
    } catch (e) { setLiveErr(e.message) }
  }

  const toggleTargetMode = async () => {
    const next = !(liveData?.targetMode ?? false)
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetMode: next }),
      })
      const d = await r.json()
      if (!d.error) setLiveData(prev => ({ ...prev, targetMode: d.targetMode }))
    } catch (e) { setLiveErr(e.message) }
  }

  const setLossMode = async (mode) => {
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lossMode: mode }),
      })
      const d = await r.json()
      if (!d.error) setLiveData(prev => ({ ...prev, lossMode: d.lossMode }))
    } catch (e) { setLiveErr(e.message) }
  }

  const toggleApplyOnExpiry = async () => {
    const next = !(liveData?.applyOnExpiry ?? false)
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applyOnExpiry: next }),
      })
      const d = await r.json()
      if (!d.error) setLiveData(prev => ({ ...prev, applyOnExpiry: d.applyOnExpiry }))
    } catch (e) { setLiveErr(e.message) }
  }

  const submitTarget = async () => {
    if (!targetIdx.trim() && !targetExt.trim()) return
    setTargetLoading(true); setLiveErr(null)
    try {
      const r = await fetch('/api/live/target-levels', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetIndex: targetIdx.trim() !== '' ? Number(targetIdx) : null,
          targetExit:  targetExt.trim() !== '' ? Number(targetExt)  : null,
        }),
      })
      const d = await r.json()
      if (d.ok) setLiveData(prev => prev ? { ...prev, targetLevels: { targetIndex: d.targetIndex, targetExit: d.targetExit, triggered: false } } : prev)
    } catch (e) { setLiveErr(e.message) }
    finally { setTargetLoading(false) }
  }

  const clearTarget = async () => {
    setTargetLoading(true); setLiveErr(null)
    try {
      await fetch('/api/live/target-levels', { method: 'DELETE' })
      setTargetIdx(''); setTargetExt('')
      setLiveData(prev => prev ? { ...prev, targetLevels: { targetIndex: null, targetExit: null, triggered: false } } : prev)
    } catch (e) { setLiveErr(e.message) }
    finally { setTargetLoading(false) }
  }

  const submitCustomLevel = async () => {
    const val = customLevel.trim()
    if (!val) return
    const lvl = Number(val)
    if (!isFinite(lvl) || lvl <= 0) { setLiveErr('Invalid custom level'); return }
    setCustomLevelLoading(true); setLiveErr(null)
    try {
      const r = await fetch('/api/live/pdhl-custom-level', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: lvl }),
      })
      const d = await r.json()
      if (d.ok) setLiveData(prev => prev ? { ...prev, customTriggerLevel: d.customTriggerLevel, customTriggerUsed: false } : prev)
    } catch (e) { setLiveErr(e.message) }
    finally { setCustomLevelLoading(false) }
  }

  const clearCustomLevel = async () => {
    setCustomLevelLoading(true); setLiveErr(null)
    try {
      const r = await fetch('/api/live/pdhl-custom-level', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: '' }),
      })
      const d = await r.json()
      if (d.ok) {
        setCustomLevel('')
        setLiveData(prev => prev ? { ...prev, customTriggerLevel: null, customTriggerUsed: false } : prev)
      }
    } catch (e) { setLiveErr(e.message) }
    finally { setCustomLevelLoading(false) }
  }

  const trade            = liveData?.trade
  const status           = liveData?.status || 'idle'
  const enabled          = liveData?.enabled ?? false
  const riskRulesEnabled = liveData?.riskRulesEnabled ?? true
  const lossMode         = liveData?.lossMode ?? 1
  const applyOnExpiry    = liveData?.applyOnExpiry ?? false
  const slCountPre       = liveData?.slCountPre  ?? 0
  const slCountPost      = liveData?.slCountPost ?? 0
  const dayHLWait        = liveData?.dayHLWait ?? null
  const targetMode       = liveData?.targetMode ?? false

  const displayPnl  = liveData?.kiteDayPnl ?? liveData?.dayPnl ?? 0
  const displayCap  = liveData?.initialCapital ?? cachedCap ?? (capMode === 'amount' && capAmount > 0 ? capAmount : null)
  const pnlPct      = displayCap > 0 ? (displayPnl / displayCap * 100) : null

  const totalMargin  = liveData?.funds?.total ?? 0
  const maxCapAmount = Math.floor(totalMargin * 0.25 / 2000) * 2000
  const amountOptions = []
  for (let _a = 2000; _a <= Math.max(maxCapAmount, 2000); _a += 2000) amountOptions.push(_a)

  const STATUS_LABEL = {
    idle:            'Watching',
    placing:         'Placing order…',
    pending_fill:    'Awaiting fill',
    active:          'Trade Active',
    closing:         'Closing trade…',
    closed:          'Trade Closed',
    disabled_profit: 'Disabled — profit booked',
    disabled_loss:   'Disabled — daily loss limit',
  }

  const slLabel = SL_OPTIONS.find(o => o.value === slType)?.label ?? slType
  const isInFlight = ['placing', 'pending_fill', 'closing'].includes(status)
  const isActive   = status === 'active'

  return (
    <div className="an__live">
      {/* ─ Header ─ */}
      <div className="an__live-hdr">
        <span className="an__live-title">LIVE TRADING</span>
        {liveData && (
          <span className={`an__live-status an__live-status--${status}`}>
            {STATUS_LABEL[status] ?? status}
          </span>
        )}
        <button
          className={`an__live-toggle ${enabled ? 'an__live-toggle--on' : ''}`}
          onClick={toggleEnabled}
          title={enabled ? 'Click to disable — no new auto-trades after this' : 'Click to enable auto trade detection'}
        >
          {enabled ? 'AUTO ON' : 'AUTO OFF'}
        </button>
        {liveData && (
          <button
            className={`an__live-criteria-btn ${riskRulesEnabled ? 'an__live-criteria-btn--rules' : 'an__live-criteria-btn--rules-off'}`}
            onClick={toggleRiskRules}
            title={riskRulesEnabled
              ? 'Rules ON — daily profit/loss limits apply. Click to disable for unrestricted manual orders.'
              : 'Rules OFF — limits bypassed, orders placed freely. Click to re-enable restrictions.'}
          >
            {riskRulesEnabled ? 'RULES ON' : 'RULES OFF'}
          </button>
        )}
        {liveData && (
          <button
            className={`an__live-criteria-btn ${(liveData.firstCandleException ?? fce) ? 'an__live-criteria-btn--fce' : ''} ${liveData.fceDone ? 'an__live-criteria-btn--fce-done' : ''}`}
            onClick={toggleFCELive}
            disabled={['active', 'pending_fill', 'placing', 'closing'].includes(status)}
            title={(liveData.firstCandleException ?? fce)
              ? 'FCE ON — 9:15–9:20: level touch + 10pt move → instant entry. SL 20 pts. Max 2 trades. 20% gain→ floor at 5%; 60% gain→ trail to 50%. After 9:20: holds open with standard lock-profit + 5% carried floor.'
              : 'FCE OFF — normal criteria applies from open'}
          >
            {(liveData.firstCandleException ?? fce)
              ? liveData.fceDone
                ? `FCE DONE (${liveData.fceSlCount ?? 0} SL)`
                : `FCE ON${liveData.fceSlCount > 0 ? ` (${liveData.fceSlCount}/2 SL)` : ''}`
              : 'FCE OFF'}
          </button>
        )}
        {liveData && (
          <button
            className={`an__live-criteria-btn ${(liveData.lockProfit ?? lockProfit) ? 'an__live-criteria-btn--lock' : ''}`}
            onClick={toggleLockProfitLive}
            disabled={['placing', 'closing'].includes(status)}
            title={(liveData.lockProfit ?? lockProfit)
              ? 'Lock Profit ON — every 15% milestone locks a floor: 15%→0%, 30%→20%, 45%→30%…'
              : 'Lock Profit OFF — no floor protection on milestone gains'}
          >
            {(liveData.lockProfit ?? lockProfit) ? 'LOCK ON' : 'LOCK OFF'}
          </button>
        )}
        {liveData && (
          <button
            className={`an__live-criteria-btn ${(liveData.indexLockEnabled) ? 'an__live-criteria-btn--idxlock' : ''}`}
            onClick={toggleIndexLock}
            title={(liveData.indexLockEnabled)
              ? 'Index Lock ON — auto-enabled at 100 pts: locks 90 pts, steps +10 every +15 pts'
              : 'Index Lock OFF — auto-enables at 100 index pts from entry'}
          >
            {(liveData.indexLockEnabled) ? 'IDX LOCK ON' : 'IDX LOCK OFF'}
          </button>
        )}
        {liveData && (
          <button
            className={`an__live-criteria-btn ${targetMode ? 'an__live-criteria-btn--target' : ''}`}
            onClick={toggleTargetMode}
            disabled={['active', 'pending_fill', 'placing', 'closing'].includes(status)}
            title={targetMode
              ? 'Target Mode ON — 30% capital, 10% (20% expiry) cumulative P&L target, 2-SL hard stop, FCE on. Click to disable.'
              : 'Target Mode OFF — click to enable 10% (20% expiry) cumulative P&L target mode with 30% capital'}
          >
            {targetMode ? 'TARGET ON' : 'TARGET OFF'}
          </button>
        )}
      </div>

      {/* ─ Loss management mode ─ */}
      {liveData && !targetMode && (
        <div className="an__live-loss-rules">
          <span className="an__live-loss-lbl">Loss Limit:</span>
          {[
            { val: 1, label: 'Capital %', title: 'Normal: 25% of capital. Expiry: max(₹15k, 3× capital).' },
            { val: 2, label: '4 SL + 4 SL (12:30)', title: 'Max 4 stop-losses before 12:30 PM, then 4 more after 12:30 PM.' },
            { val: 3, label: '6 SL / day',           title: 'Max 6 stop-losses for the whole trading day.' },
          ].map(opt => (
            <label key={opt.val} className={`an__live-loss-opt ${lossMode === opt.val ? 'an__live-loss-opt--active' : ''}`} title={opt.title}>
              <input
                type="radio" name="lossMode" value={opt.val}
                checked={lossMode === opt.val}
                onChange={() => setLossMode(opt.val)}
              />
              <span>{opt.label}</span>
              {opt.val === 2 && lossMode === 2 && (
                <span className="an__live-loss-count">
                  {slCountPre}<span className="an__live-loss-sep">/4</span>
                  &nbsp;·&nbsp;
                  {slCountPost}<span className="an__live-loss-sep">/4</span>
                </span>
              )}
              {opt.val === 3 && lossMode === 3 && (
                <span className="an__live-loss-count">{slCountPre + slCountPost}<span className="an__live-loss-sep">/6</span></span>
              )}
            </label>
          ))}
          {lossMode !== 1 && (
            <label className="an__live-loss-expiry" title="When checked, the selected rule also applies on expiry day. When unchecked, expiry uses the default Capital % rule.">
              <input type="checkbox" checked={applyOnExpiry} onChange={toggleApplyOnExpiry} />
              <span>Apply on expiry</span>
            </label>
          )}
        </div>
      )}

      {liveErr && <div className="an__error">{liveErr}</div>}

      {/* ─ Target Levels ─ (shown always so user can set before a trade) */}
      <div className="an__live-target-row">
        <span className="an__live-target-lbl">Target:</span>
        <div className="an__live-target-field">
          <span className="an__live-target-sublbl">Index</span>
          <input
            type="number"
            className="an__live-target-input"
            placeholder="e.g. 24500"
            value={targetIdx}
            onChange={e => setTargetIdx(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && submitTarget()}
          />
        </div>
        <div className="an__live-target-field">
          <span className="an__live-target-sublbl">Exit</span>
          <input
            type="number"
            className="an__live-target-input"
            placeholder="e.g. 24450"
            value={targetExt}
            onChange={e => setTargetExt(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && submitTarget()}
          />
        </div>
        <button
          className="an__live-target-btn an__live-target-btn--set"
          onClick={submitTarget}
          disabled={targetLoading || (!targetIdx.trim() && !targetExt.trim())}
        >SET</button>
        {liveData?.targetLevels?.targetIndex != null || liveData?.targetLevels?.targetExit != null ? (
          <button
            className="an__live-target-btn an__live-target-btn--clear"
            onClick={clearTarget}
            disabled={targetLoading}
          >CLEAR</button>
        ) : null}
        {(liveData?.targetLevels?.targetIndex != null || liveData?.targetLevels?.targetExit != null) && (
          <span className="an__live-target-active">
            {liveData.targetLevels.targetIndex != null && (
              <span className={`an__live-target-chip ${liveData.targetLevels.triggered ? 'an__live-target-chip--triggered' : ''}`}>
                IDX {liveData.targetLevels.targetIndex.toLocaleString('en-IN')}
                {liveData.targetLevels.triggered && ' ✓'}
              </span>
            )}
            {liveData.targetLevels.targetExit != null && (
              <span className="an__live-target-chip an__live-target-chip--exit">
                EXIT {liveData.targetLevels.targetExit.toLocaleString('en-IN')}
              </span>
            )}
          </span>
        )}
      </div>

      {/* ─ Custom Trigger Level ─ */}
      <div className="an__live-target-row">
        <span className="an__live-target-lbl">Custom Level:</span>
        <div className="an__live-target-field">
          <input
            type="number"
            className="an__live-target-input"
            placeholder="e.g. 24500"
            value={customLevel}
            onChange={e => setCustomLevel(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && submitCustomLevel()}
          />
        </div>
        <button
          className="an__live-target-btn an__live-target-btn--set"
          onClick={submitCustomLevel}
          disabled={customLevelLoading || !customLevel.trim()}
        >SET</button>
        {liveData?.customTriggerLevel != null && (
          <button
            className="an__live-target-btn an__live-target-btn--clear"
            onClick={clearCustomLevel}
            disabled={customLevelLoading}
          >CLEAR</button>
        )}
        {liveData?.customTriggerLevel != null && (
          <span className="an__live-target-active">
            <span className={`an__live-target-chip${liveData.customTriggerUsed ? ' an__live-target-chip--triggered' : ''}`}>
              {liveData.customTriggerLevel.toLocaleString('en-IN')}
              {liveData.customTriggerUsed ? ' — triggered' : ' — watching'}
            </span>
          </span>
        )}
      </div>

      {liveData && (
        <>
          {/* ─ Market overview ─ */}
          <div className="an__live-market">
            <div className="an__live-mitem">
              <span className="an__live-mlbl">NIFTY</span>
              <span className="an__live-mval">{liveData.niftyLtp?.toLocaleString('en-IN') ?? '—'}</span>
            </div>
            <div className="an__live-mitem">
              <span className="an__live-mlbl">PDH</span>
              <span className="an__live-mval an__live-mval--pdh">{fmtLevel(liveData.pdh)}</span>
              {liveData.pdh != null && (
                <span className="an__live-mbuf">candle-close</span>
              )}
            </div>
            <div className="an__live-mitem">
              <span className="an__live-mlbl">PDL</span>
              <span className="an__live-mval an__live-mval--pdl">{fmtLevel(liveData.pdl)}</span>
              {liveData.pdl != null && (
                <span className="an__live-mbuf">candle-close</span>
              )}
            </div>
            {liveData.isExpiry && <span className="an__expiry-badge">EXPIRY DAY</span>}
          </div>

          {/* ─ Funds ─ */}
          <div className="an__live-funds">
            <span className="an__live-flbl">Available</span>
            <span className="an__live-fval">
              ₹{(liveData.funds?.available ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
            </span>
            <span className="an__live-fsep">·</span>
            <span className="an__live-flbl">Total Margin</span>
            <span className="an__live-fval">
              ₹{(liveData.funds?.total ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
            </span>
            <span className="an__live-fsep">·</span>
            <span className="an__live-flbl">Today P&amp;L</span>
            <span className={`an__live-fval ${displayPnl >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}`}>
              {fmtRs(displayPnl)}
              {pnlPct != null && (
                <span className="an__pnl-pct-inline">
                  &nbsp;({pnlPct >= 0 ? '+' : ''}{pnlPct.toFixed(1)}%)
                </span>
              )}
            </span>
            <span className="an__live-fsep">·</span>
            <span className="an__live-flbl">Trades</span>
            <span className="an__live-fval">{liveData.dayTrades}</span>
          </div>

          {/* ─ Capital settings ─ */}
          <div className="an__live-cap-row">
            <span className="an__live-cap-lbl">Capital:</span>
            {targetMode ? (
              <span className="an__live-cap-info an__live-cap-info--target">
                30% of margin = ₹{totalMargin > 0 ? Math.max(5000, Math.floor(totalMargin * 0.30 / 5000) * 5000).toLocaleString('en-IN') : '—'} (server-set)
              </span>
            ) : (
              <>
                <button
                  className={`an__live-cap-toggle ${capMode === 'lots' ? 'an__live-cap-toggle--active' : ''}`}
                  onClick={() => onCapModeChange?.('lots')}
                >LOT SIZE</button>
                <button
                  className={`an__live-cap-toggle ${capMode === 'amount' ? 'an__live-cap-toggle--active' : ''}`}
                  onClick={() => onCapModeChange?.('amount')}
                >AMOUNT</button>
                {capMode === 'amount' ? (
                  <select
                    className="an__live-cap-select"
                    value={capAmount}
                    onChange={e => onCapAmountChange?.(Number(e.target.value))}
                  >
                    {amountOptions.map(a => (
                      <option key={a} value={a}>₹{a.toLocaleString('en-IN')}</option>
                    ))}
                  </select>
                ) : (
                  <span className="an__live-cap-info">{lots} lot{lots !== 1 ? 's' : ''}</span>
                )}
              </>
            )}
          </div>

          {/* ─ Manual trade buttons ─ */}
          {!isInFlight && !isActive && !pending &&
           (!riskRulesEnabled || (status === 'idle' && !liveData.dayProfitBooked)) && (
            <div className="an__live-manual">
              <span className="an__live-manual-lbl">Manual Trade</span>
              {!riskRulesEnabled && liveData.dayProfitBooked && (
                <span className="an__live-manual-warn">Rules OFF — profit limit bypassed</span>
              )}
              <button
                className="an__live-manual-btn an__live-manual-btn--ce"
                onClick={() => doManualTrade('CE')}
                disabled={manualLoading}
              >
                {manualLoading ? '…' : 'BUY CE'}
              </button>
              <button
                className="an__live-manual-btn an__live-manual-btn--pe"
                onClick={() => doManualTrade('PE')}
                disabled={manualLoading}
              >
                {manualLoading ? '…' : 'BUY PE'}
              </button>
            </div>
          )}

          {/* ─ In-flight status card ─ */}
          {isInFlight && (
            <div className="an__live-inflight">
              <span className="an__live-inflight-dot" />
              {STATUS_LABEL[status]}
              {trade && <span className="an__live-inflight-sym">{trade.symbol}</span>}
            </div>
          )}

          {/* ─ Active trade card ─ */}
          {isActive && trade && (
            <div className="an__live-trade">
              <div className="an__live-trade-top">
                <span className="an__live-tsym">{trade.symbol}</span>
                <span className={`an__ft-type an__ft-type--${trade.type?.toLowerCase()}`}>{trade.type}</span>
                {trade.source === 'manual' && <span className="an__live-badge--manual">MANUAL</span>}
                {trade.source === 'manual' && (
                  trade.kiteManagedSl
                    ? <span className="an__live-badge--kitesl" title={`${trade.kiteSlType === 'gtt' ? 'GTT' : 'SL order'} @ ₹${trade.kiteSlTriggerPrice ?? '—'}`}>
                        KITE SL{trade.kiteSlTriggerPrice != null ? ` @ ₹${trade.kiteSlTriggerPrice}` : ''}
                      </span>
                    : Date.now() < (trade.slGraceUntil ?? 0)
                      ? <span className="an__live-badge--grace">SL GRACE {Math.max(0, Math.ceil(((trade.slGraceUntil ?? 0) - Date.now()) / 1000))}s</span>
                      : <span className="an__live-badge--appsl">APP SL</span>
                )}
                <span className="an__live-tin">since {trade.openedAt}</span>
              </div>
              <div className="an__live-trade-grid">
                <div className="an__live-tg-cell"><span>Strike</span><strong>{fmtLevel(trade.strike)}</strong></div>
                <div className="an__live-tg-cell"><span>Lots</span><strong>{trade.lots}</strong></div>
                <div className="an__live-tg-cell">
                  <span>Money Used</span>
                  <strong>₹{Math.round((trade.lots ?? 0) * (trade.lotSize ?? 65) * (trade.entryPremium ?? 0)).toLocaleString('en-IN')}</strong>
                </div>
                <div className="an__live-tg-cell"><span>Entry prem</span><strong>₹{trade.entryPremium?.toFixed(2)}</strong></div>
                <div className="an__live-tg-cell"><span>Current prem</span><strong>{trade.currentPremium != null ? `₹${trade.currentPremium.toFixed(2)}` : '…'}</strong></div>
                <div className="an__live-tg-cell"><span>Entry spot</span><strong>{fmtLevel(trade.entrySpot)}</strong></div>
                <div className="an__live-tg-cell an__live-tg-niftymove">
                  <span>NIFTY move</span>
                  {(() => {
                    const ltp   = liveData.niftyLtp
                    const entry = trade.entrySpot
                    if (ltp == null || entry == null) return <strong style={{ fontSize: '14px', color: '#64748b' }}>…</strong>
                    const pts     = ltp - entry
                    const abs     = Math.abs(pts)
                    const inFavor = trade.type === 'CE' ? pts > 0 : pts < 0
                    const fs      = abs > 150 ? '30px' : abs > 99 ? '24px' : abs >= 50 ? '18px' : '14px'
                    const fw      = abs >= 50 ? 700 : 400
                    const col     = inFavor ? '#4ade80' : '#94a3b8'
                    return (
                      <strong style={{ fontSize: fs, fontWeight: fw, color: col, lineHeight: 1.1 }}>
                        {pts >= 0 ? '+' : ''}{Math.round(pts)} pts
                      </strong>
                    )
                  })()}
                </div>
                <div className="an__live-tg-cell an__live-tg-pnl">
                  <span>P&amp;L %</span>
                  {(() => {
                    const ep = trade.entryPremium ?? 0
                    const cp = trade.currentPremium
                    if (!ep || cp == null) return <strong style={{ fontSize: '14px', color: '#64748b' }}>…</strong>
                    const pct = (cp - ep) / ep * 100
                    const abs = Math.abs(pct)
                    const fs  = abs >= 100 ? '30px' : abs >= 50 ? '25px' : abs >= 25 ? '18px' : '14px'
                    const fw  = abs >= 25 ? 700 : 400
                    const col = pct >= 0 ? '#4ade80' : '#f87171'
                    return (
                      <strong style={{ fontSize: fs, fontWeight: fw, color: col, lineHeight: 1.1 }}>
                        {pct >= 0 ? '+' : ''}{pct.toFixed(1)}%
                      </strong>
                    )
                  })()}
                </div>
                {/* Trailing SL display */}
                {(() => {
                  const pm = trade.peakMove ?? 0
                  let lock = 0
                  if (pm >= 160) lock = 150
                  if (lock === 0) return null
                  const trailLevel = trade.type === 'CE'
                    ? (trade.entrySpot ?? 0) + lock
                    : (trade.entrySpot ?? 0) - lock
                  return (
                    <div className="an__live-tg-cell an__live-tg-trail" style={{ gridColumn: '1 / -1' }}>
                      <span>Trail SL active</span>
                      <strong className="an__live-trail-val">
                        {fmtLevel(trailLevel)} ({lock} pts from entry)
                      </strong>
                    </div>
                  )
                })()}
                {/* Lock profit floor display — milestones based on cumulative day P&L, not individual trade */}
                {(liveData.lockProfit ?? lockProfit) && (() => {
                  const cumPct = pnlPct != null ? pnlPct / 100 : null
                  if (cumPct === null) return null
                  const floorPct = cumPct < 0.15 ? null
                    : cumPct < 0.30 ? 0
                    : cumPct < 0.45 ? 0.20
                    : (Math.floor(cumPct / 0.15) - 1) * 0.15
                  if (floorPct === null) return null
                  return (
                    <div className="an__live-tg-cell an__live-tg-lock" style={{ gridColumn: '1 / -1' }}>
                      <span>Lock floor</span>
                      <strong className="an__live-lock-val">
                        {floorPct === 0 ? 'Breakeven (0%)' : `+${(floorPct * 100).toFixed(0)}% locked`}
                      </strong>
                    </div>
                  )
                })()}
              </div>
              <button className="an__live-close-btn" onClick={closeTrade} disabled={closeLoading}>
                {closeLoading ? 'Closing…' : 'SELL / CLOSE TRADE'}
              </button>
            </div>
          )}

          {/* ─ Closed trade summary ─ */}
          {['closed', 'disabled_profit', 'disabled_loss'].includes(status) && trade && (
            <div className="an__live-closed">
              <span className="an__live-creason">{(trade.closeReason ?? 'closed').toUpperCase()}</span>
              <span className={`an__live-cpnl ${(trade.closedPnl ?? 0) >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}`}>
                {fmtRs(trade.closedPnl)}
              </span>
              <span className="an__live-ctrade">{trade.symbol} · {trade.type}</span>
            </div>
          )}

          {/* ─ Default mode: touch window + SL count status ─ */}
          {(liveData.slCount ?? 0) > 0 && (
            <div className="an__live-note an__live-note--dayhl-warn">
              <span className="an__live-dayhl-icon">⚡</span>
              {liveData.slCount}/{targetMode ? 2 : 8} hard SL today
              {!targetMode && (liveData.slCount ?? 0) >= 4 ? ' — switched to Day H/L levels' : ''}
            </div>
          )}
          {targetMode && liveData.initialCapital != null && (
            <div className="an__live-note an__live-note--profit">
              Target: {fmtRs(displayPnl)} / {fmtRs(Math.round(liveData.initialCapital * (liveData.isExpiry ? 0.20 : 0.10)))}
              {pnlPct != null ? ` (${pnlPct.toFixed(1)}%)` : ''}
            </div>
          )}
          {liveData.pdhTouchWindow && (
            <div className="an__live-note an__live-note--dayhl-warn">
              <span className="an__live-dayhl-icon">⚡</span>
              Touch window open: {liveData.pdhTouchWindow.side} @ {fmtLevel(liveData.pdhTouchWindow.level)} — waiting for 10-pt move
            </div>
          )}

          {/* ─ Day H/L wait banner ─ */}
          {dayHLWait && (
            <div className="an__live-note an__live-note--dayhl">
              <span className="an__live-dayhl-icon">⚠</span>
              <span className="an__live-dayhl-msg">4 SL hits — next trade only when NIFTY touches:</span>
              <span className="an__live-dayhl-h">Day High {fmtLevel(dayHLWait.dayHigh)}</span>
              <span className="an__live-dayhl-sep"> or </span>
              <span className="an__live-dayhl-l">Day Low {fmtLevel(dayHLWait.dayLow)}</span>
            </div>
          )}

          {/* ─ Day notes ─ */}
          {liveData.dayProfitBooked && riskRulesEnabled && (
            <div className="an__live-note an__live-note--profit">
              Profit booked today — no new automated trades will be initiated.
            </div>
          )}
          {status === 'disabled_loss' && riskRulesEnabled && (
            <div className="an__live-note an__live-note--loss">
              {targetMode
                ? `3 SL limit reached — no new trades today.`
                : lossMode === 2
                  ? `Loss limit (mode 2): ${slCountPost} SL hits after 12:30 PM — no new trades today.`
                  : lossMode === 3
                    ? `Loss limit (mode 3): ${slCountPre + slCountPost} SL hits today — no new trades today.`
                    : 'Daily loss limit reached — no new trades today.'}
            </div>
          )}
          {/* Mode 2: pre-12:30 temporary block (status stays idle but trading is paused) */}
          {!targetMode && lossMode === 2 && status === 'idle' && slCountPre >= 4 &&
           (() => { const n = new Date(); const m = n.getHours()*60+n.getMinutes(); return m < 750 })() && (
            <div className="an__live-note an__live-note--loss">
              Loss limit (mode 2): {slCountPre} SL hits before 12:30 PM — trading paused until 12:30.
            </div>
          )}

          {/* ─ Session Trade History ─ */}
          {(() => {
            const hist   = liveData.tradeHistory ?? []
            const active = isActive && trade ? [{ ...trade, _isActive: true }] : []
            const rows   = [...active, ...[...hist].reverse()]
            if (!rows.length) return null
            return (
              <div className="an__live-history">
                <div className="an__live-hist-title">Session Trades</div>
                <table className="an__live-hist-tbl">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>In</th>
                      <th>Type</th>
                      <th>Symbol</th>
                      <th>Lots</th>
                      <th>Money Used</th>
                      <th className="an__r">Entry ₹</th>
                      <th className="an__r">Nifty In / Out</th>
                      <th>Out</th>
                      <th className="an__r">P&amp;L</th>
                      <th>Reason / Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((t, i) => {
                      const moneyUsed = Math.round((t.lots ?? 0) * (t.lotSize ?? 65) * (t.entryPremium ?? 0))
                      const pnlVal   = t._isActive ? (t.pnl ?? 0) : (t.closedPnl ?? 0)
                      const rowCls   = t._isActive
                        ? 'an__live-hist-active'
                        : pnlVal > 0 ? 'an__live-hist-win' : pnlVal < 0 ? 'an__live-hist-loss' : ''
                      return (
                        <tr key={i} className={rowCls}>
                          <td className="an__live-hist-num">{i + 1}</td>
                          <td className="an__live-hist-time">{t.openedAt ?? '—'}</td>
                          <td>
                            <span className={`an__ft-type an__ft-type--${(t.type ?? '').toLowerCase()}`}>{t.type}</span>
                          </td>
                          <td className="an__live-hist-sym">{t.symbol ?? '—'}</td>
                          <td>{t.lots}</td>
                          <td className="an__live-hist-money">₹{moneyUsed.toLocaleString('en-IN')}</td>
                          <td className="an__r an__mono" style={{ fontSize: 12 }}>₹{(t.entryPremium ?? 0).toFixed(2)}</td>
                          <td className="an__r an__live-hist-spot">
                            <div>{t.entrySpot != null ? fmtLevel(t.entrySpot) : '—'}</div>
                            {t._isActive && liveData.niftyLtp != null && t.entrySpot != null && (() => {
                              const pts     = liveData.niftyLtp - t.entrySpot
                              const abs     = Math.abs(pts)
                              const inFavor = t.type === 'CE' ? pts > 0 : pts < 0
                              const fs      = abs > 150 ? '18px' : abs > 99 ? '15px' : abs >= 50 ? '13px' : '11px'
                              const fw      = abs >= 50 ? 700 : 400
                              const col     = inFavor ? '#4ade80' : '#94a3b8'
                              return (
                                <div style={{ fontSize: fs, fontWeight: fw, color: col, lineHeight: 1.2 }}>
                                  {pts >= 0 ? '+' : ''}{Math.round(pts)}pts
                                </div>
                              )
                            })()}
                            {!t._isActive && <div className="an__live-hist-spot-exit">{t.exitSpot != null ? fmtLevel(t.exitSpot) : '—'}</div>}
                          </td>
                          <td className="an__live-hist-time">{t._isActive ? <span className="an__live-open-badge">OPEN</span> : (t.closedAt ?? '—')}</td>
                          <td className={`an__r ${pnlVal > 0 ? 'an__pnl--up' : pnlVal < 0 ? 'an__pnl--dn' : ''}`} style={{ fontWeight: 700 }}>
                            {fmtRs(pnlVal)}
                          </td>
                          <td>
                            {t._isActive
                              ? <button className="an__live-hist-sell" onClick={closeTrade} disabled={closeLoading}>
                                  {closeLoading ? '…' : 'SELL'}
                                </button>
                              : <span className="an__live-hist-reason">{t.closeReasonLabel ?? t.closeReason ?? '—'}</span>}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )
          })()}
        </>
      )}

      {/* ─ Gap & Go panel ─ */}
      {(() => {
        const gg = liveData?.gapGo
        if (!gg) return null
        const lockFloor = gg.peakMove >= 50
          ? Math.floor(gg.peakMove / 25) * 25 - 25
          : null
        const gapPct = gg.gapSide && liveData.pdh && liveData.pdl && liveData.niftyLtp
          ? gg.gapSide === 'up'
            ? ((liveData.niftyLtp - liveData.pdh) / liveData.pdh * 100).toFixed(2)
            : ((liveData.pdl - liveData.niftyLtp) / liveData.pdl * 100).toFixed(2)
          : null
        const statusColor = {
          idle: '#64748b', done: '#64748b',
          placing: '#fbbf24', pending_fill: '#fbbf24',
          active: '#34d399', closing: '#f87171',
        }[gg.status] ?? '#94a3b8'
        const gapLabel = gg.gapSide === 'up' ? 'GAP UP' : gg.gapSide === 'down' ? 'GAP DOWN' : null
        return (
          <div className="an__gg-panel">
            <div className="an__gg-header">
              <span className="an__gg-title">Gap &amp; Go</span>
              <span className="an__gg-status" style={{ color: statusColor }}>
                {gg.dayDone ? 'DONE' : gg.status.replace('_', ' ').toUpperCase()}
              </span>
            </div>

            {/* Gap detection status */}
            <div className="an__gg-row">
              <span className="an__gg-k">Gap</span>
              <span className="an__gg-v">
                {gg.gapInvalidated
                  ? <span className="an__gg-badge an__gg-badge--invalid">Invalidated</span>
                  : gg.gapConfirmed
                    ? <span className="an__gg-badge an__gg-badge--ok">{gapLabel} Confirmed{gapPct ? ` (+${gapPct}%)` : ''}</span>
                    : gg.gapSide
                      ? <span className="an__gg-badge an__gg-badge--watch">{gapLabel} Detected — watching…</span>
                      : <span style={{ color: '#64748b' }}>Watching for gap</span>
                }
              </span>
            </div>

            {/* OR levels */}
            {gg.orActivated && gg.orHigh != null && (
              <div className="an__gg-row">
                <span className="an__gg-k">OR Range</span>
                <span className="an__gg-v an__gg-levels">
                  <span className="an__gg-or-h">H {fmtLevel(gg.orHigh)}</span>
                  <span className="an__gg-or-sep"> / </span>
                  <span className="an__gg-or-l">L {fmtLevel(gg.orLow)}</span>
                </span>
              </div>
            )}
            {gg.gapConfirmed && !gg.orActivated && (
              <div className="an__gg-row">
                <span className="an__gg-k">OR Range</span>
                <span className="an__gg-v" style={{ color: '#64748b' }}>Waiting for 9:30…</span>
              </div>
            )}

            {/* Active trade card */}
            {gg.trade && (
              <div className="an__gg-trade-card">
                <div className="an__gg-trade-row">
                  <span className={`an__gg-type an__gg-type--${gg.trade.type.toLowerCase()}`}>{gg.trade.type}</span>
                  <span className="an__gg-trade-sym">{gg.trade.symbol}</span>
                  <span className="an__gg-trade-lots">{gg.trade.lots} lots</span>
                </div>
                <div className="an__gg-trade-row" style={{ marginTop: 4 }}>
                  {[
                    ['Entry', fmtLevel(gg.trade.entrySpot)],
                    ['SL', fmtLevel(gg.trade.slLevel)],
                    ['Move', gg.peakMove != null ? `${gg.peakMove >= 0 ? '+' : ''}${Math.round(gg.peakMove)}pts` : '—'],
                    ['Lock', lockFloor != null ? `${lockFloor}pts` : '—'],
                  ].map(([k, v]) => (
                    <div className="an__gg-trade-stat" key={k}>
                      <span className="an__gg-trade-sk">{k}</span>
                      <span className="an__gg-trade-sv"
                        style={k === 'Move' && gg.peakMove > 0 ? { color: '#34d399' } : undefined}
                      >{v}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Trade history */}
            {gg.history && gg.history.length > 0 && (
              <div className="an__gg-hist">
                <div className="an__gg-hist-hdr">History</div>
                {gg.history.map((h, i) => (
                  <div className="an__gg-hist-row" key={i}>
                    <span className={`an__gg-type an__gg-type--${h.type.toLowerCase()}`} style={{ fontSize: 10 }}>{h.type}</span>
                    <span className="an__gg-hist-sym">{h.symbol}</span>
                    <span className="an__gg-hist-lots">{h.lots}L</span>
                    <span className="an__gg-hist-reason">{h.reason?.replace('_', ' ')}</span>
                    <span className={`an__gg-hist-pnl ${h.pnl >= 0 ? 'an__gg-hist-pnl--up' : 'an__gg-hist-pnl--dn'}`}>
                      {h.pnl >= 0 ? '+' : ''}{fmtRs(h.pnl)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })()}

      {/* ─ 15-second confirmation popup (auto-trade only) ─ */}
      {pending && (
        <div className="an__popup-overlay" onClick={placing ? undefined : cancelPending}>
          <div className="an__live-confirm" onClick={e => e.stopPropagation()}>
            <div className="an__live-confirm-hdr">
              <span>{pending.isDayHL ? 'Day H/L Touch (4-in-1h Rule)' : pending.isReverse ? 'Reverse Trade (SL Hit)' : 'Auto Trade Detected'}</span>
              {placing
                ? <span className="an__live-countdown" style={{ fontSize: 13, color: '#fbbf24' }}>Placing…</span>
                : <span className={`an__live-countdown ${countdown <= 3 ? 'an__live-countdown--urgent' : ''}`}>
                    {countdown > 0 ? `${countdown}s` : '…'}
                  </span>
              }
            </div>
            {liveErr && <div className="an__error" style={{ margin: '0 0 10px', fontSize: 12 }}>{liveErr}</div>}
            <div className="an__live-confirm-body">
              {(() => {
                const levelLabel = pending.isDayHL
                  ? `${pending.nearLevel === 'DayHigh' ? 'Day High' : 'Day Low'} @ ${fmtLevel(pending.level)}`
                  : `${pending.nearLevel ?? ''} @ ${fmtLevel(pending.level)}`
                return [
                  pending.isDayHL
                    ? ['Trigger', <span style={{ color: '#f59e0b' }}>Day H/L Touch ({pending.nearLevel === 'DayHigh' ? 'High' : 'Low'})</span>]
                    : null,
                  ['Level',   levelLabel],
                  pending.candleColor
                    ? ['Candle', `${pending.candleColor === 'green' ? 'Green (bullish)' : 'Red (bearish)'} — close ${fmtLevel(pending.candleClose)}`]
                    : pending.candleClose != null
                      ? ['Candle close', fmtLevel(pending.candleClose)]
                      : null,
                  ['Signal',  pending.type],
                  ['Option',  pending.symbol],
                  ['Strike',  fmtLevel(pending.strike)],
                  ['Lots',    `${pending.lots} × ${pending.lotSize ?? 65} = ${(pending.lots ?? 0) * (pending.lotSize ?? 65)} units`],
                  ['Premium', pending.currentPremium != null ? `₹${pending.currentPremium.toFixed(2)}` : '—'],
                  ['SL',      slLabel],
                ].filter(Boolean).map(([k, v]) => (
                  <div className="an__live-cline" key={k}>
                    <span className="an__live-ck">{k}</span>
                    <strong className="an__live-cv">{v}</strong>
                  </div>
                ))
              })()}
            </div>
            <div className="an__live-confirm-note">
              {pending.isDayHL
                ? <>Day H/L touch — 4-in-1h rule. Trade in <strong>{countdown > 0 ? `${countdown}s` : 'a moment'}</strong>. Click CANCEL to skip.</>
                : <>Trade will be placed automatically in <strong>{countdown > 0 ? `${countdown}s` : 'a moment'}</strong>. Click CANCEL to skip.</>
              }
            </div>
            <div className="an__live-confirm-btns">
              <button className="an__live-cancel-btn" onClick={cancelPending} disabled={placing}>CANCEL</button>
              <button className="an__live-place-btn" disabled={placing} onClick={async () => {
                if (!pending || placing) return
                setPlacing(true); setLiveErr(null)
                try {
                  // Cancel server timer then place immediately
                  await fetch('/api/live/pdhl-cancel-trigger', { method: 'POST' })
                  const r = await fetch('/api/live/pdhl-place', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      type: pending.type, symbol: pending.symbol,
                      strike: pending.strike, lots: pending.lots,
                      slType, capital: (pending.lots ?? lots) * 65 * 100,
                      entrySpot: pending.level, source: 'auto',
                    }),
                  })
                  const d = await r.json()
                  if (d.error) { setLiveErr(d.error); return }
                  // Success — close popup and immediately refresh live state
                  setPending(null); setCountdown(0)
                  const _popCapP = capMode === 'amount' ? `capital=${capAmount}` : `lots=${lots}`
                  const r2 = await fetch(`/api/live/pdhl-state?${_popCapP}&sltype=${slType}&otm=${otm}`)
                  const d2 = await r2.json()
                  if (!d2.error) setLiveData(d2)
                } catch (e) {
                  setLiveErr(e.message)
                } finally {
                  setPlacing(false)
                }
              }}>{placing ? 'Placing…' : 'PLACE NOW'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

// ── Sub-tab 4: Chart View ─────────────────────────────────────────────
function ChartView() {
  const containerRef = useRef(null)
  const chartRef     = useRef(null)

  const [date,       setDate]       = useState(getISTNow().toISOString().slice(0, 10))
  const [loading,    setLoading]    = useState(false)
  const [error,      setError]      = useState(null)
  const [data,       setData]       = useState(null)

  const nowIST   = getISTNow()
  const curYear  = nowIST.getFullYear()
  const [calYear,    setCalYear]    = useState('')
  const [calMonth,   setCalMonth]   = useState('')
  const [calData,    setCalData]    = useState(null)
  const [calLoading, setCalLoading] = useState(false)
  const [calError,   setCalError]   = useState(null)

  useEffect(() => {
    if (!calYear || !calMonth) { setCalData(null); return }
    setCalLoading(true); setCalError(null)
    fetch(`/api/analysis/calendar?year=${calYear}&month=${calMonth}`)
      .then(r => r.json())
      .then(d => {
        if (!d.connected) throw new Error('Zerodha not connected. Please log in first.')
        if (d.error)      throw new Error(d.error)
        setCalData(d.days)
      })
      .catch(e => setCalError(e.message))
      .finally(() => setCalLoading(false))
  }, [calYear, calMonth])

  const calGrid = (() => {
    if (!calData || !calYear || !calMonth) return null
    const y = parseInt(calYear), m = parseInt(calMonth)
    const daysInMonth = new Date(y, m, 0).getDate()
    const firstDow    = new Date(y, m - 1, 1).getDay() // 0=Sun
    // Mon-based: shift so Mon=0 ... Sun=6
    const startOffset = (firstDow + 6) % 7
    const tradingDayMap = {}
    for (const d of calData) tradingDayMap[d.date] = d
    const cells = []
    for (let i = 0; i < startOffset; i++) cells.push({ type: 'empty' })
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${calYear}-${String(m).padStart(2,'0')}-${String(day).padStart(2,'0')}`
      const dow     = (new Date(dateStr + 'T00:00:00').getDay() + 6) % 7 // Mon=0
      if (dow === 5 || dow === 6) { cells.push({ type: 'weekend', day, dateStr }); continue }
      const info = tradingDayMap[dateStr]
      cells.push({ type: 'trading', day, dateStr, dayType: info?.dayType ?? 'holiday', info })
    }
    return cells
  })()

  const DAY_TYPE_CLASS = { pdhl: 'an__cal-cell--pdhl', gap: 'an__cal-cell--gap', range: 'an__cal-cell--range', none: 'an__cal-cell--none', holiday: 'an__cal-cell--holiday' }
  const DAY_TYPE_LABEL = { pdhl: 'PDH/PDL', gap: 'Gap', range: 'Range', none: 'No trade', holiday: '' }

  const run = async () => {
    if (!date) { setError('Please select a date.'); return }
    setLoading(true); setError(null); setData(null)
    try {
      const r = await fetch(`/api/analysis/chart?date=${date}`)
      const d = await r.json()
      if (!d.connected) throw new Error('Zerodha not connected. Please log in first.')
      if (d.error)      throw new Error(d.error)
      setData(d)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!data || !containerRef.current) return
    if (chartRef.current) { chartRef.current.remove(); chartRef.current = null }

    const chart = createChart(containerRef.current, {
      width:  containerRef.current.clientWidth,
      height: 560,
      layout: {
        background: { type: ColorType.Solid, color: '#0f1117' },
        textColor:  '#c9d1d9',
      },
      grid: {
        vertLines: { color: '#1c2130' },
        horzLines: { color: '#1c2130' },
      },
      crosshair:       { mode: 1 },
      rightPriceScale: { borderColor: '#2a2e39' },
      timeScale: {
        borderColor: '#2a2e39', timeVisible: true, secondsVisible: false,
        rightOffset: 8, fixLeftEdge: true,
      },
    })
    chartRef.current = chart

    if (data.prevDayCandles?.length) {
      const prevSeries = chart.addCandlestickSeries({
        upColor: '#0e6b5e', downColor: '#7b2226',
        borderUpColor: '#14b8a6', borderDownColor: '#f87171',
        wickUpColor: '#14b8a6', wickDownColor: '#f87171',
      })
      prevSeries.setData(
        data.prevDayCandles.map(c => ({
          time: toChartTime(c[0]), open: c[1], high: c[2], low: c[3], close: c[4],
        }))
      )
      if (data.prevDayCandles[0]) {
        prevSeries.setMarkers([{
          time: toChartTime(data.prevDayCandles[0][0]),
          position: 'aboveBar', color: '#94a3b8', shape: 'arrowDown',
          text: `Prev Day  ${data.prevDate}`,
        }])
      }
    }

    const selSeries = chart.addCandlestickSeries({
      upColor: '#26a69a', downColor: '#ef5350',
      borderUpColor: '#26a69a', borderDownColor: '#ef5350',
      wickUpColor: '#26a69a', wickDownColor: '#ef5350',
    })
    selSeries.setData(
      data.selectedDayCandles.map(c => ({
        time: toChartTime(c[0]), open: c[1], high: c[2], low: c[3], close: c[4],
      }))
    )
    if (data.selectedDayCandles[0]) {
      selSeries.setMarkers([{
        time: toChartTime(data.selectedDayCandles[0][0]),
        position: 'aboveBar', color: '#4f8ef7', shape: 'arrowDown',
        text: `Selected  ${data.date}`,
      }])
    }

    if (data.prevDayHigh != null)
      selSeries.createPriceLine({ price: data.prevDayHigh, color: '#ef4444', lineWidth: 2, lineStyle: LineStyle.Solid, axisLabelVisible: true, title: `PDH  ₹${fmtLevel(data.prevDayHigh)}` })
    if (data.prevDayLow != null)
      selSeries.createPriceLine({ price: data.prevDayLow, color: '#22c55e', lineWidth: 2, lineStyle: LineStyle.Solid, axisLabelVisible: true, title: `PDL  ₹${fmtLevel(data.prevDayLow)}` })
    if (data.first15High != null)
      selSeries.createPriceLine({ price: data.first15High, color: '#f59e0b', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `15M H  ₹${fmtLevel(data.first15High)}` })
    if (data.first15Low != null)
      selSeries.createPriceLine({ price: data.first15Low, color: '#60a5fa', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `15M L  ₹${fmtLevel(data.first15Low)}` })

    chart.timeScale().fitContent()

    const onResize = () => {
      if (containerRef.current && chartRef.current)
        chartRef.current.applyOptions({ width: containerRef.current.clientWidth })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      if (chartRef.current) { chartRef.current.remove(); chartRef.current = null }
    }
  }, [data])

  return (
    <div className="an__chartview">
      <div className="an__controls">
        <span className="an__label">Year</span>
        <select className="an__select" value={calYear} onChange={e => setCalYear(e.target.value)}>
          <option value="">— Year —</option>
          {Array.from({ length: 5 }, (_, i) => curYear - i).map(y => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
        <span className="an__label">Month</span>
        <select className="an__select" value={calMonth} onChange={e => setCalMonth(e.target.value)}>
          <option value="">— Month —</option>
          {MONTH_NAMES.map((mn, mi) => (
            <option key={mi + 1} value={mi + 1}>{mn}</option>
          ))}
        </select>
        <span className="an__label an__label--sep">|</span>
        <span className="an__label">Date</span>
        <input type="date" className="an__dateinput" value={date}
          max={getISTNow().toISOString().slice(0, 10)}
          onChange={e => setDate(e.target.value)} />
        <button className="an__btn" onClick={run} disabled={loading || !date}>
          {loading ? <><span className="an__spinner" /> Loading…</> : 'RUN'}
        </button>
      </div>

      {/* ── Calendar ── */}
      {(calYear && calMonth) && (
        <div className="an__cal-wrap">
          <div className="an__cal-header">
            <span className="an__cal-title">{MONTH_NAMES[parseInt(calMonth) - 1]} {calYear}</span>
            <div className="an__cal-legend">
              {[['pdhl','PDH/PDL'],['gap','Gap Up/Down'],['range','Range Day'],['none','No Trade']].map(([k,l]) => (
                <span key={k} className={`an__cal-leg an__cal-leg--${k}`}>{l}</span>
              ))}
            </div>
          </div>
          {calLoading && <div className="an__empty">Loading calendar…</div>}
          {calError   && <div className="an__error">{calError}</div>}
          {!calLoading && !calError && calGrid && (
            <div className="an__cal-grid">
              {['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(d => (
                <div key={d} className="an__cal-dow">{d}</div>
              ))}
              {calGrid.map((cell, ci) => {
                if (cell.type === 'empty') return <div key={ci} className="an__cal-cell an__cal-cell--empty" />
                if (cell.type === 'weekend') return <div key={ci} className="an__cal-cell an__cal-cell--weekend"><span className="an__cal-day">{cell.day}</span></div>
                const cls = DAY_TYPE_CLASS[cell.dayType] ?? ''
                const lbl = DAY_TYPE_LABEL[cell.dayType] ?? ''
                const isSelected = cell.dateStr === date
                return (
                  <div
                    key={ci}
                    className={`an__cal-cell ${cls}${isSelected ? ' an__cal-cell--selected' : ''}${cell.dayType !== 'holiday' ? ' an__cal-cell--clickable' : ''}`}
                    onClick={() => { if (cell.dayType !== 'holiday') setDate(cell.dateStr) }}
                    title={cell.dateStr}
                  >
                    <span className="an__cal-day">{cell.day}</span>
                    {lbl && <span className="an__cal-type">{lbl}</span>}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {error && <div className="an__error">{error}</div>}

      {!data && !loading && !error && (
        <div className="an__empty">Select a trading date and click RUN to view the chart.</div>
      )}

      {data && (
        <div className="an__chart-legend">
          {data.prevDate    && <span className="an__leg an__leg--prev">▪ {data.prevDate} (prev day)</span>}
          {data.date        && <span className="an__leg an__leg--sel">▪ {data.date} (selected)</span>}
          {data.prevDayHigh != null && <span className="an__leg an__leg--pdh">━ PDH ₹{fmt(data.prevDayHigh)}</span>}
          {data.prevDayLow  != null && <span className="an__leg an__leg--pdl">━ PDL ₹{fmt(data.prevDayLow)}</span>}
          {data.first15High != null && <span className="an__leg an__leg--15h">┄ 15M High ₹{fmt(data.first15High)}</span>}
          {data.first15Low  != null && <span className="an__leg an__leg--15l">┄ 15M Low ₹{fmt(data.first15Low)}</span>}
        </div>
      )}

      <div ref={containerRef} className="an__chart" />
    </div>
  )
}

// ── Main component ────────────────────────────────────────────────────
export default function Analysis() {
  const [subTab, setSubTab] = useState('pdhl')

  return (
    <div className="an">
      <div className="an__header">
        <span className="an__title">NIFTY Analysis</span>
        <div className="an__subtabs">
          <button
            className={`an__subtab${subTab === 'pdhl' ? ' an__subtab--active' : ''}`}
            onClick={() => setSubTab('pdhl')}
          >
            PDH / PDL Analysis
          </button>
          <button
            className={`an__subtab${subTab === 'options' ? ' an__subtab--active' : ''}`}
            onClick={() => setSubTab('options')}
          >
            Options P&amp;L
          </button>
          <button
            className={`an__subtab${subTab === 'chart' ? ' an__subtab--active' : ''}`}
            onClick={() => setSubTab('chart')}
          >
            Chart View
          </button>
        </div>
      </div>

      {subTab === 'pdhl'    && <PDHLAnalysis />}
      {subTab === 'options' && <OptionsPnL />}
      {subTab === 'chart'   && <ChartView />}
    </div>
  )
}
