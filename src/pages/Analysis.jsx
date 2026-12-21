import { useState, useRef, useEffect, useMemo } from 'react'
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
  { value: 'index', label: 'SL: 25 pts from PDH/PDL' },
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
      const r = await fetch(`/api/analysis/pdhl-options?start=${start}&end=${end}&${_simCapP}&sltype=${slType}&livemode=${liveMode && !simTargetMode ? 1 : 0}&otm=${otm}&reducingcapital=${capitalMode === 'reducing' ? 1 : 0}&lockprofit=${lockProfit ? 1 : 0}&targetmode=${simTargetMode ? 1 : 0}`)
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

    // ── charge helpers ───────────────────────────────────────────────────────
    const SLIP_PTS = 0.75  // slippage per unit per side (buy higher, sell lower)
    const computeCharges = (ep, xp, lots, lotSz = 65) => {
      const buy  = ep * lots * lotSz
      const sell = xp * lots * lotSz
      const turn = buy + sell
      const br   = 40                           // Rs.20 x 2 orders (1 buy + 1 sell)
      const stt  = 0.0015    * sell             // STT 0.15% on sell value
      const nse  = 0.0003503 * turn             // NSE transaction charge 0.03503%
      const sebi = turn / 10_000_000            // SEBI Rs.10/crore
      const stmp = 0.00003   * buy              // Stamp duty 0.003% on buy value
      const gst  = 0.18 * (br + nse + sebi)     // GST 18% on brokerage + NSE + SEBI
      const slip = SLIP_PTS * lots * lotSz * 2  // 0.75 pts × lots × 65 × 2 sides
      return Math.round(br + stt + nse + sebi + stmp + gst + slip)
    }
    const tradePrm  = t => ({ ep: t.ep ?? t.entryPremium ?? 0, xp: t.xprem ?? t.exitPremium ?? 0, lots: t.lots ?? 1 })
    const tNetPnl   = t => { const { ep, xp, lots } = tradePrm(t); return (t.pnl ?? 0) - (ep && xp ? computeCharges(ep, xp, lots) : 0) }
    const scNetPnl  = sc => sc ? Math.round((sc.trades ?? []).reduce((s, t) => s + tNetPnl(t), 0)) : null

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
      `Period: ${start} to ${end}  |  ${capMode === 'amount' ? `Capital Rs.${capAmount.toLocaleString('en-IN')}` : `Lots: ${lots}`}  |  ${slLabel}  |  Strike: ${otm === 0 ? 'ATM' : `${otm} OTM`}  |  IV 15%  |  Lot 65  |  P&L net of charges + 0.75pt slippage  |  Entry at next-candle open`,
      14, 20, { align: 'left' }
    )

    const fmtRsP     = v => v == null ? '-' : (v < 0 ? '-Rs.' : 'Rs.') + Math.abs(v).toLocaleString('en-IN')
    // handles both main-scenario trades (why) and RD/GG trades (exitReason)
    const pdfCntSl   = trades => (trades ?? []).filter(t => t.why === 'sl' || t.why === 'trail' || t.exitReason === 'sl').length
    const pdfSlLoss  = trades =>
      (trades ?? []).filter(t => ((t.why === 'sl' || t.why === 'trail' || t.exitReason === 'sl') && t.pnl < 0))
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
        (trades ?? []).filter(t => (t.why === 'sl' || t.exitReason === 'sl') && t.pnl < 0).reduce((s, t) => s + Math.abs(t.pnl), 0)
      const totalPureSL = tradeDays.reduce((a, r) => a + pdfPureSLLoss(r[key]?.trades), 0)
      const avgSL = tradeDays.length > 0 && totalPureSL > 0
        ? Math.round(totalPureSL / tradeDays.length) : null
      const noSlDays = tradeDays.filter(r =>
        !(r[key]?.trades ?? []).some(t => t.why === 'sl' || t.exitReason === 'sl')
      ).length
      if (!vals.length || vals.every(v => v === 0)) return { max: '-', avg: '-', noSl: tradeDays.length > 0 ? `${noSlDays} / ${tradeDays.length}` : '-' }
      return {
        max: '-Rs.' + Math.max(...vals).toLocaleString('en-IN'),
        avg: avgSL != null ? '-Rs.' + avgSL.toLocaleString('en-IN') : '-',
        noSl: `${noSlDays} / ${tradeDays.length} days`,
      }
    }
    const pdfDayStr = (d) => d ? `${fmtShortDate(d.date)}${d.isExpiry ? ' E' : ''} (${fmtRsP(d.pnl)})` : '-'
    // Period stats computed on net P&L (after charges)
    const pdfPeriodStats = key => {
      const days     = (data.results ?? []).filter(r => !r.noTrade && r[key])
      const netDays  = days.map(r => ({ date: r.date, isExpiry: r.isExpiryDay, pnl: scNetPnl(r[key]) }))
      const winItems = netDays.filter(r => r.pnl > 0)
      const lossItems= netDays.filter(r => r.pnl < 0)
      const winDays  = winItems.length
      const lossDays = lossItems.length
      const avgW = winDays  ? winItems.reduce((a, r) => a + r.pnl, 0) / winDays  : null
      const avgL = lossDays ? lossItems.reduce((a, r) => a + Math.abs(r.pnl), 0) / lossDays : null
      const ratio = avgW != null && avgL != null && avgL > 0
        ? (avgW / avgL).toFixed(2) + 'x' : '-'
      const best  = netDays.reduce((b, r) => !b || r.pnl > b.pnl ? { date: r.date, pnl: r.pnl, isExpiry: r.isExpiry } : b, null)
      const worst = netDays.reduce((b, r) => !b || r.pnl < b.pnl ? { date: r.date, pnl: r.pnl, isExpiry: r.isExpiry } : b, null)
      return { winDays, lossDays, ratio, best: pdfDayStr(best), worst: pdfDayStr(worst) }
    }
    // Net summary stats per scenario — recomputed from individual trade charges
    const netScenStats = key => {
      const days = (data.results ?? []).filter(r => !r.noTrade && r[key])
      const nets = days.map(r => scNetPnl(r[key]))
      if (!nets.length) return { avg: null, sum: null }
      const sum = nets.reduce((a, b) => a + b, 0)
      return { avg: Math.round(sum / nets.length), sum: Math.round(sum) }
    }

    // ── Summary P&L table (net of charges) ───────────────────────────────────
    const _pdfLive = liveMode || simTargetMode
    const summaryHead = _pdfLive
      ? [['Days Traded', simTargetMode ? 'Target Mode Avg (net)' : 'Live Mode Avg (net)', simTargetMode ? 'Target Mode Total (net)' : 'Live Mode Total (net)', 'Avg SL/Day', 'Total SLs', 'Max SL/Day']]
      : [['Days Traded', 'EOD Avg (net)', 'EOD Total (net)', '50pt Avg (net)', '50pt Total (net)', '100pt Avg (net)', '100pt Total (net)', 'Trail Avg (net)', 'Trail Total (net)']]
    const summaryBody = _pdfLive
      ? [[ data.tradeDays + ' / ' + data.totalDays,
           fmtRsP(netScenStats('live').avg), fmtRsP(netScenStats('live').sum),
           pdfSlStats('live').avg, pdfSlStats('live').total, pdfSlStats('live').max ]]
      : [[
          data.tradeDays + ' / ' + data.totalDays,
          fmtRsP(netScenStats('eod').avg),   fmtRsP(netScenStats('eod').sum),
          fmtRsP(netScenStats('t50').avg),   fmtRsP(netScenStats('t50').sum),
          fmtRsP(netScenStats('t100').avg),  fmtRsP(netScenStats('t100').sum),
          fmtRsP(netScenStats('trail').avg), fmtRsP(netScenStats('trail').sum),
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

    // Period stats table (win/loss days, ratio, best/worst day — NET of charges)
    if (!_pdfLive) {
      const ps = ['eod', 't50', 'trail'].map(pdfPeriodStats)
      const psHead = [['', 'EOD', '50 pts', 'Trail']]
      const psBody = [
        ['Win / Loss Days',      `${ps[0].winDays}W / ${ps[0].lossDays}L`, `${ps[1].winDays}W / ${ps[1].lossDays}L`, `${ps[2].winDays}W / ${ps[2].lossDays}L`],
        ['Avg Win : Avg Loss',   ps[0].ratio,  ps[1].ratio,  ps[2].ratio],
        ['Best Day (net)',        ps[0].best,   ps[1].best,   ps[2].best],
        ['Worst Day (net)',       ps[0].worst,  ps[1].worst,  ps[2].worst],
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
      const psHead = [['Win / Loss Days', 'Avg Win : Avg Loss', 'Best Day (net)', 'Worst Day (net)']]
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

    // ── Range Day summary ──────────────────────────────────────────────────
    const rdDays = (data.results ?? []).filter(r => r.rangeDay)
    if (rdDays.length) {
      const rdNets   = rdDays.map(r => scNetPnl(r.rangeDay))
      const rdWins   = rdNets.filter(n => n > 0).length
      const rdLoss   = rdNets.filter(n => n <= 0).length
      const rdSum    = rdNets.reduce((a, b) => a + b, 0)
      const rdAvg    = Math.round(rdSum / rdDays.length)
      const rdBest   = Math.max(...rdNets)
      const rdWorst  = Math.min(...rdNets)
      const rdSlHits = rdDays.reduce((s, r) => s + pdfCntSl(r.rangeDay?.trades), 0)
      doc.setFontSize(8)
      doc.setFont('helvetica', 'bold')
      doc.text('Range Day Strategy (net of charges)', 14, doc.lastAutoTable.finalY + 8)
      autoTable(doc, {
        startY: doc.lastAutoTable.finalY + 10,
        head: [['Range Days', 'Win / Loss', 'SL Hits', 'Total Net P&L', 'Avg Net/Day', 'Best Day (net)', 'Worst Day (net)']],
        body: [[rdDays.length, `${rdWins}W / ${rdLoss}L`, rdSlHits, fmtRsP(rdSum), fmtRsP(rdAvg), fmtRsP(rdBest), fmtRsP(rdWorst)]],
        theme: 'grid',
        headStyles: { fillColor: [30, 70, 50], fontSize: 7 },
        bodyStyles: { fontSize: 7 },
      })
    }

    // ── Gap & Go summary ───────────────────────────────────────────────────
    const ggDays = (data.results ?? []).filter(r => r.gapGo)
    if (ggDays.length) {
      const ggNets   = ggDays.map(r => scNetPnl(r.gapGo))
      const ggWins   = ggNets.filter(n => n > 0).length
      const ggLoss   = ggNets.filter(n => n <= 0).length
      const ggSum    = ggNets.reduce((a, b) => a + b, 0)
      const ggAvg    = Math.round(ggSum / ggDays.length)
      const ggBest   = Math.max(...ggNets)
      const ggWorst  = Math.min(...ggNets)
      const ggSlHits = ggDays.reduce((s, r) => s + pdfCntSl(r.gapGo?.trades), 0)
      doc.setFontSize(8)
      doc.setFont('helvetica', 'bold')
      doc.text('Gap & Go Strategy (net of charges)', 14, doc.lastAutoTable.finalY + 8)
      autoTable(doc, {
        startY: doc.lastAutoTable.finalY + 10,
        head: [['Gap & Go Days', 'Win / Loss', 'SL Hits', 'Total Net P&L', 'Avg Net/Day', 'Best Day (net)', 'Worst Day (net)']],
        body: [[ggDays.length, `${ggWins}W / ${ggLoss}L`, ggSlHits, fmtRsP(ggSum), fmtRsP(ggAvg), fmtRsP(ggBest), fmtRsP(ggWorst)]],
        theme: 'grid',
        headStyles: { fillColor: [70, 50, 30], fontSize: 7 },
        bodyStyles: { fontSize: 7 },
      })
    }

    // Per-day table — adapts to mode; shows net P&L (after charges)
    const sc = s => {
      if (!s) return '-'
      const net    = scNetPnl(s)
      const sl     = pdfCntSl(s.trades)
      const slLoss = pdfSlLoss(s.trades)
      const t1     = s.trades?.[0]
      const ep0    = t1?.ep ?? t1?.entryPremium ?? 0
      const epStr  = t1 ? ` ep:${ep0.toFixed(1)} x${t1.lots ?? 1}L` : ''
      return `${fmtRsP(net)} (${s.n ?? s.trades?.length ?? 0}t${epStr}${sl > 0 ? `, ${sl}sl` : ''}${slLoss > 0 ? `, -Rs.${slLoss.toLocaleString('en-IN')}sl` : ''})`
    }
    const rdSc = r => {
      const s = r.rangeDay
      if (!s) return '-'
      const net = scNetPnl(s)
      const sl  = pdfCntSl(s.trades)
      return `${fmtRsP(net)} (${s.trades?.length ?? 0}t${sl > 0 ? `, ${sl}sl` : ''})`
    }
    const ggSc = r => {
      const s = r.gapGo
      if (!s) return '-'
      const net = scNetPnl(s)
      const sl  = pdfCntSl(s.trades)
      return `${fmtRsP(net)} (${s.trades?.length ?? 0}t${sl > 0 ? `, ${sl}sl` : ''})`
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
        ? [row.date, ft, sc(row.live), rdSc(row), ggSc(row)]
        : [row.date, ft, sc(row.eod), sc(row.t50), sc(row.t100), sc(row.trail), rdSc(row), ggSc(row)]
    })
    autoTable(doc, {
      startY: doc.lastAutoTable.finalY + 4,
      head: (liveMode || simTargetMode)
        ? [['Date', 'Touch / Strike', simTargetMode ? 'Target Mode (net)' : 'Live Mode (net)', 'Range Day (net)', 'Gap & Go (net)']]
        : [['Date', 'Touch / Strike', 'EOD (net)', '50 pts (net)', '100 pts (net)', 'Trail (net)', 'Range Day (net)', 'Gap & Go (net)']],
      body: rows,
      theme: 'striped',
      headStyles: { fillColor: [40, 60, 100], fontSize: 6.5 },
      bodyStyles: { fontSize: 6.5 },
      alternateRowStyles: { fillColor: [245, 247, 250] },
      columnStyles: (liveMode || simTargetMode) ? {
        0: { cellWidth: 16 },
        1: { cellWidth: 30 },
      } : {
        0: { cellWidth: 16 },
        1: { cellWidth: 26 },
        2: { cellWidth: 'auto' },
        3: { cellWidth: 'auto' },
        4: { cellWidth: 'auto' },
        5: { cellWidth: 'auto' },
        6: { cellWidth: 36 },
        7: { cellWidth: 36 },
      },
    })

    // ── Glossary ────────────────────────────────────────────────────────
    const glossaryEntries = [
      ['CE',               'Call Option - bought when PDH is touched; profits if NIFTY rises'],
      ['PE',               'Put Option - bought when PDL is touched; profits if NIFTY falls'],
      ['EOD',              'End of Day - hold until 3:30 PM with no intraday profit target'],
      ['PDH / PDL',        'Previous Day High / Low - NIFTY H/L of the prior trading session'],
      ['K',                'Strike Price - NIFTY index level at which the option is exercised'],
      ['ep',               'Entry Premium - Black-Scholes option price (Rs/share) at trade entry'],
      ['net',              'Net P&L after deducting all transaction charges and slippage from gross profit/loss'],
      ['chg',              'Charges: brokerage Rs.40 + STT(0.15% sell) + NSE(0.03503% turnover) + SEBI(Rs.10/cr) + Stamp(0.003% buy) + GST(18% on br+NSE+SEBI) + slippage 0.75pt/unit/side'],
      ['Slippage',         'Bid-ask friction: 0.75 pts per unit per side. Entry premium +0.75/unit, exit premium -0.75/unit (Rs.0.75 x lots x 65 x 2 per round trip)'],
      ['t  (e.g. 3t)',     'Trades - option trades that day; an SL hit triggers a reversal into a new trade'],
      ['L  (e.g. x2L)',   'Lots - NIFTY option lots bought (1 lot = 65 shares); floor(capital / (ep x 65))'],
      ['sl  (e.g. 2sl)',  'Stop-Loss hits - SL exits that day; each triggers a reversal in the opposite direction'],
      ['SL loss',          'Total Rs. lost to stop-loss and trailing SL exits on that day'],
      ['LK',               'Lock Profit - SL moved to protect minimum pts (50/100 mode: lock 20pts; Trail: lock 150pts when +160pts)'],
      ['Trail 150/160',    'Trail SL scenario: once +160pts, SL locks minimum 150pts profit'],
      ['E  (in date)',     'Expiry Day - Thursday pre-Sep-2025, Tuesday from Sep-2025'],
      ['Range Day',        'NIFTY stays inside PDH/PDL all morning (9:15-10:15); trades ORH/ORL/PDH/PDL after 10:15'],
      ['Gap & Go',         'Gap open >0.25%; Opening Range from first 3 candles (9:15-9:30); trade OR breakout'],
      ['OR High / Low',    'Opening Range High / Low - extremes of first 3 five-minute candles (9:15-9:30)'],
      ['GAP UP / DN',      'NIFTY opens above (GAP UP) or below (GAP DN) prior close by >0.25%'],
      ['avg  (SL stats)',  'Average SL hits per trading day across the selected period'],
      ['total  (SL stats)','Total SL hits across all trading days in the selected period'],
      ['max  (SL stats)',  'Maximum SL hits recorded in any single trading day'],
      ['Max SL Loss/Day',  'Largest total Rs. lost to SL + trailing-SL exits in any single trading day'],
      ['Avg SL Loss/Day',  'Average daily pure stop-loss loss (trailing SL excluded) across all trading days'],
      ['Days No SL Hit',   'Count of trading days with zero pure stop-loss exits (trailing SL not counted)'],
      ['W / L',            'Win Days / Loss Days - days where net P&L was positive / negative'],
      ['W:L Ratio',        'Avg winning day P&L / avg losing day P&L (e.g. 2.5x means wins are 2.5x the losses)'],
      ['Best / Worst Day', 'Day with highest / lowest net P&L in the period; suffix E = expiry day'],
      ['Rs.',              'Indian Rupees (INR) - all monetary values are in Rs.'],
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
      bodyStyles: { fontSize: 6.5, overflow: 'linebreak' },
      columnStyles: {
        0: { cellWidth: 42, fontStyle: 'bold' },
        1: { cellWidth: 'auto' },
      },
    })

    // ── Strategy Rules Reference Page ──────────────────────────────────────
    doc.addPage()
    doc.setFontSize(10)
    doc.setFont('helvetica', 'bold')
    doc.text('Strategy Rules Reference', 14, 15)
    doc.setFontSize(7.5)
    doc.setFont('helvetica', 'normal')
    doc.text('All rules applied by this simulation. Net P&L = Gross P&L - Transaction Charges (see "chg" in Glossary).', 14, 21)
    doc.setFontSize(7.5)
    doc.setTextColor(40, 80, 140)
    doc.text('Live Market Data: NIFTY index prices are sourced directly from Zerodha via WebSocket (token 256265, NSE:NIFTY 50) with REST API fallback - real-time market feed, not calculated values.', 14, 27)
    doc.setTextColor(30, 30, 30)
    autoTable(doc, {
      startY: 32,
      head: [['Rule', 'Details']],
      body: [
        ['1. Entry Trigger',
         'First touch of PDH -> buy CE; first touch of PDL -> buy PE. Window: 9:30 AM - 2:30 PM. ' +
         'Only one side per day (CE or PE). A reversal trade is entered immediately after each SL hit.'],
        ['2. Strike Selection',
         'ATM or N x OTM strike on the current weekly expiry. ' +
         'Expiry = Thursday pre-Sep-2025, Tuesday from Sep-2025 (or prior trading day if holiday). ' +
         'ATM = nearest 50-pt strike to NIFTY spot at entry.'],
        ['3. Lot Sizing',
         'Capital mode: lots = floor(available_capital / (entry_premium x 65)). ' +
         'After each SL hit, capital reduces by (SL loss + charges). Minimum 1 lot. ' +
         'Fixed-lots mode: same lot count every trade.'],
        ['4. Stop Loss (SL)',
         'CE SL = max(anchor_premium - 25, entry_premium - 45). ' +
         'PE SL = min(anchor_premium + 25, entry_premium + 45). ' +
         'Anchor = entry premium of first trade (re-anchors after reversal).'],
        ['5. Lock Profit (LK)',
         '50-pt scenario: when premium gains 50 pts, SL moved to lock 20 pts profit. ' +
         '100-pt scenario: when premium gains 100 pts, SL moved to lock 20 pts profit. ' +
         'Trail scenario: when gain reaches 160 pts, trailing SL locks minimum 150 pts profit.'],
        ['6. Daily Trade Limits',
         'Default mode (4 scenarios): no hard SL count limit; reversal fired after every SL hit, ' +
         'capped at 8 trades per day. ' +
         'Range Day / Gap & Go: max 2 SL hits per day, day ends after 2nd SL. ' +
         'Target mode: max 2 SL hits per day (1 on expiry day).'],
        ['7. Reducing Capital',
         'Capital-mode only: after each SL exit, available capital = prior capital - (SL loss + charges on that trade). ' +
         'If capital falls below 0, trading stops for that day.'],
        ['8. FCE Filter',
         'If the first 5-min candle (9:15-9:20) range exceeds the FCE threshold, the day is skipped. ' +
         'Erratic open-auction volatility makes PDH/PDL touches unreliable as signals.'],
        ['9. Range Day',
         'Detected when NIFTY stays strictly inside PDH/PDL for the entire morning (9:15-10:15). ' +
         'Trades fire after 10:15 on breakout of OR High / OR Low or on touch of PDH / PDL. ' +
         'Range Day trades are independent of the main PDH/PDL strategy.'],
        ['10. Gap & Go',
         'Gap condition: NIFTY opens >0.25% above/below prior close. ' +
         'Opening Range (OR) = High and Low of first three 5-min candles (9:15-9:30). ' +
         'Trade: buy CE on OR High breakout (gap up) or PE on OR Low breakdown (gap down). ' +
         'SL and profit rules mirror main strategy.'],
        ['11. Transaction Charges & Slippage',
         'Per trade pair (1 buy + 1 sell): ' +
         'Brokerage Rs.40 (Rs.20 x buy + Rs.20 x sell). ' +
         'STT 0.15% x sell turnover. ' +
         'NSE 0.03503% x total turnover (buy+sell). ' +
         'SEBI Rs.10 per crore of turnover. ' +
         'Stamp duty 0.003% x buy turnover. ' +
         'GST 18% x (brokerage + NSE + SEBI). ' +
         'Slippage: 0.75 pts/unit/side (Rs.0.75 x lots x 65 x 2 per round trip). ' +
         'Entry is at the open of the candle following the PDH/PDL touch (next-candle open). ' +
         'All costs deducted per trade to arrive at Net P&L.'],
      ],
      theme: 'grid',
      headStyles: { fillColor: [30, 50, 90], fontSize: 8 },
      bodyStyles: { fontSize: 7, cellPadding: 3, overflow: 'linebreak' },
      columnStyles: {
        0: { cellWidth: 48, fontStyle: 'bold', valign: 'top' },
        1: { cellWidth: 'auto', valign: 'top' },
      },
    })

    doc.save(`options-pnl-${start}-${end}.pdf`)
  }

  const results = data?.results ?? []
  const effectiveLiveMode = liveMode || simTargetMode
  const scenarios = effectiveLiveMode
    ? [{ key: 'live', label: simTargetMode ? 'Target Mode' : 'Live Mode', sub: simTargetMode ? '30% cap · 2 SL · 10%/20% target' : 'Candle close · Trail milestones', color: simTargetMode ? 'target' : 'live' }]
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
            ? 'Target Sim ON — 30% capital · 2 SL max · exit at 10% (20% expiry) cumulative P&L. Click to disable.'
            : 'Target Sim OFF — click to simulate target mode: 30% of capital input, 10%/20% profit exit'}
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

          {/* ── Target Mode Summary ── */}
          {simTargetMode && (() => {
            const tradeDays  = results.filter(r => !r.noTrade && r.live)
            if (!tradeDays.length) return null
            const allTrades  = tradeDays.flatMap(r => r.live.trades ?? [])
            const tmTargets  = tradeDays.filter(r => (r.live.trades ?? []).some(t => t.why === 'tm_target'))
            const slHits     = allTrades.filter(t => t.why === 'sl').length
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
                  <span className="an__tm-sim-count">30% capital · 2 SL max</span>
                </div>
                <div className="an__tm-sim-stats">
                  {[
                    ['Trade days',      <strong>{tradeDays.length}</strong>],
                    ['Target exits',    <strong className="an__pnl--up">{tmTargets.length}</strong>],
                    ['Non-expiry 10%',  <strong className="an__pnl--up">{tmTargets.filter(r => !r.isExpiryDay).length}</strong>],
                    ['Expiry 20%',      <strong className="an__pnl--up">{expiryTgt.length}</strong>],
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
      <LiveTradingPanel lots={lots} slType={slType} otm={otm} capitalMode={capitalMode} lockProfit={lockProfit} onLockProfitToggle={setLockProfit} capMode={capMode} capAmount={capAmount} onCapModeChange={setCapMode} onCapAmountChange={setCapAmount} onLotsChange={setLots} />
    </div>
  )
}

// ── Live Trading Panel ────────────────────────────────────────────────
function capMult(slCount) {
  if (slCount <= 2) return 1.0
  if (slCount <= 4) return 0.8
  return 0.5
}

function LiveTradingPanel({ lots = 1, slType, otm = 0, capitalMode = 'default', lockProfit = true, onLockProfitToggle, capMode = 'amount', capAmount = 10000, onCapModeChange, onCapAmountChange, onLotsChange }) {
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

  const [atmEnabled,       setAtmEnabled]       = useState(false)
  const [atmToggleLoading, setAtmToggleLoading] = useState(false)
  const [atmCloseLoading,  setAtmCloseLoading]  = useState(false)

  const [tmCloseLoading,   setTmCloseLoading]   = useState(false)
  const [weeklyData,       setWeeklyData]       = useState(null)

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
        fetch('/api/live/weekly-state').then(r => r.ok ? r.json() : null).then(w => { if (active && w) setWeeklyData(w) }).catch(() => {})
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

        // Sync ATM enabled state
        if (d.atm?.enabled !== undefined) setAtmEnabled(d.atm.enabled)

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

  const toggleAtmEnabled = async () => {
    setAtmToggleLoading(true)
    try {
      const newVal = !atmEnabled
      await fetch('/api/live/atm-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: newVal }),
      })
      setAtmEnabled(newVal)
    } catch (e) { setLiveErr(e.message) }
    finally { setAtmToggleLoading(false) }
  }

  const closeAtmTrade = async () => {
    setAtmCloseLoading(true)
    try {
      const r = await fetch('/api/live/atm-close', { method: 'POST' })
      const d = await r.json()
      if (d.error) setLiveErr(d.error)
    } catch (e) { setLiveErr(e.message) }
    finally { setAtmCloseLoading(false) }
  }

  const closeTmTrade = async () => {
    setTmCloseLoading(true)
    try {
      const r = await fetch('/api/live/tm-close', { method: 'POST' })
      const d = await r.json()
      if (d.error) setLiveErr(d.error)
    } catch (e) { setLiveErr(e.message) }
    finally { setTmCloseLoading(false) }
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
    const next = !liveData?.firstCandleException
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstCandleException: next }),
      })
      const d = await r.json()
      if (!d.error) {
        setLiveData(prev => ({ ...prev, firstCandleException: d.firstCandleException }))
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

  const toggleStopAfterFirstLoss = async () => {
    const next = !(liveData?.stopAfterFirstLoss ?? false)
    try {
      const r = await fetch('/api/live/pdhl-enable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stopAfterFirstLoss: next }),
      })
      const d = await r.json()
      if (!d.error) setLiveData(prev => ({ ...prev, stopAfterFirstLoss: d.stopAfterFirstLoss }))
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
  const displayCap  = (targetMode ? liveData?.tm?.dayCapital : null) ?? liveData?.initialCapital ?? cachedCap ?? (capMode === 'amount' && capAmount > 0 ? capAmount : null)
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
            className={`an__live-criteria-btn ${liveData.firstCandleException ? 'an__live-criteria-btn--fce' : ''} ${liveData.fceDone ? 'an__live-criteria-btn--fce-done' : ''}`}
            onClick={toggleFCELive}
            disabled={['active', 'pending_fill', 'placing', 'closing'].includes(status)}
            title={liveData.firstCandleException
              ? 'FCE ON — 9:15–9:20: level touch + 10pt move → instant entry. SL 20 pts. Max 2 trades. 20% gain→ floor at 5%; 60% gain→ trail to 50%. After 9:20: holds open with standard lock-profit + 5% carried floor.'
              : 'FCE OFF — normal criteria applies from open'}
          >
            {liveData.firstCandleException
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
        {liveData && targetMode && (
          <button
            className={`an__live-criteria-btn ${(liveData.stopAfterFirstLoss) ? 'an__live-criteria-btn--on' : ''}`}
            onClick={toggleStopAfterFirstLoss}
            title={(liveData.stopAfterFirstLoss)
              ? '1-SL ON — bot stops after first losing trade. Manual trades still managed by server.'
              : '1-SL OFF — bot allows up to 2 SLs before stopping for the day.'}
          >
            {(liveData.stopAfterFirstLoss) ? '1-SL ON' : '1-SL OFF'}
          </button>
        )}
        {liveData && (
          <button
            className={`an__live-criteria-btn ${targetMode ? 'an__live-criteria-btn--target' : ''}`}
            onClick={toggleTargetMode}
            disabled={['active', 'pending_fill', 'placing', 'closing'].includes(status)}
            title={targetMode
              ? 'Target Mode ON — ATM option, 30% capital (10% expiry), PDH/PDL 0.11% zone breakout, 0.12% index SL, profit lock at 100pts, 2-SL max. Click to disable.'
              : 'Target Mode OFF — click to enable PDH/PDL 0.11% zone breakout: ATM option, 30% capital, 0.12% SL, 2 SL max'}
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
                <span className="an__live-mbuf">{liveData.pdhDate ? fmtShortDate(liveData.pdhDate) + ' · ' : ''}candle-close</span>
              )}
            </div>
            <div className="an__live-mitem">
              <span className="an__live-mlbl">PDL</span>
              <span className="an__live-mval an__live-mval--pdl">{fmtLevel(liveData.pdl)}</span>
              {liveData.pdl != null && (
                <span className="an__live-mbuf">{liveData.pdhDate ? fmtShortDate(liveData.pdhDate) + ' · ' : ''}candle-close</span>
              )}
            </div>
            {liveData.nextDayPdh != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#94a3b8' }}>Next PDH</span>
                <span className="an__live-mval an__live-mval--pdh">{fmtLevel(liveData.nextDayPdh)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · session H</span>
              </div>
            )}
            {liveData.nextDayExtraHigh != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#fbbf24' }}>Next High+</span>
                <span className="an__live-mval an__live-mval--pdh" style={{ color: '#fbbf24' }}>{fmtLevel(liveData.nextDayExtraHigh)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · above PDH</span>
              </div>
            )}
            {liveData.nextDayPdl != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#94a3b8' }}>Next PDL</span>
                <span className="an__live-mval an__live-mval--pdl">{fmtLevel(liveData.nextDayPdl)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · session L</span>
              </div>
            )}
            {liveData.nextDayExtraLow != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#fbbf24' }}>Next Low−</span>
                <span className="an__live-mval an__live-mval--pdl" style={{ color: '#fbbf24' }}>{fmtLevel(liveData.nextDayExtraLow)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · below PDL</span>
              </div>
            )}
            {liveData.nextDayHistAbove != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#a78bfa' }}>Next Hist H</span>
                <span className="an__live-mval an__live-mval--pdh" style={{ color: '#a78bfa' }}>{fmtLevel(liveData.nextDayHistAbove)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayHistAboveDate)} · old level above range</span>
              </div>
            )}
            {liveData.nextDayHistBelow != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#a78bfa' }}>Next Hist L</span>
                <span className="an__live-mval an__live-mval--pdl" style={{ color: '#a78bfa' }}>{fmtLevel(liveData.nextDayHistBelow)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayHistBelowDate)} · old level below range</span>
              </div>
            )}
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
            <span className="an__live-fval">{targetMode ? (liveData?.tm?.tradeHistory?.length ?? 0) : liveData.dayTrades}</span>
          </div>

          {/* ─ Capital settings ─ */}
          <div className="an__live-cap-row">
            <span className="an__live-cap-lbl">Capital:</span>
            {targetMode ? (
              <span className="an__live-cap-info an__live-cap-info--target">
                {weeklyData ? `${weeklyData.lots ?? 1} lot${(weeklyData.lots ?? 1) > 1 ? 's' : ''} · ATM · ₹${(weeklyData.dailyTarget ?? 1000).toLocaleString('en-IN')}/day target` : '— lots · ATM'} (server-set)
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
          {targetMode && !liveData.dayProfitBooked && status !== 'disabled_profit' && status !== 'disabled_loss' && (
            <div className="an__live-note an__live-note--profit">
              P&amp;L: {fmtRs(displayPnl)} · Day target: {fmtRs(weeklyData?.dailyTarget ?? 1000)}
              {pnlPct != null ? ` (${pnlPct.toFixed(1)}% on capital)` : ''}
            </div>
          )}
          {targetMode && (liveData.dayProfitBooked || status === 'disabled_profit') && (
            <div className="an__live-note an__live-note--profit">
              Day done · P&amp;L: {fmtRs(displayPnl)} · Target was: {fmtRs(weeklyData?.dailyTarget ?? 1000)}
              {pnlPct != null ? ` (${pnlPct.toFixed(1)}% on capital)` : ''}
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
              <span className="an__live-dayhl-h">Day High {fmtLevel(dayHLWait.dayHigh)}{liveData?.today ? <span style={{ fontSize: 10, opacity: 0.65, marginLeft: 4 }}>{fmtShortDate(liveData.today)}</span> : null}</span>
              <span className="an__live-dayhl-sep"> or </span>
              <span className="an__live-dayhl-l">Day Low {fmtLevel(dayHLWait.dayLow)}{liveData?.today ? <span style={{ fontSize: 10, opacity: 0.65, marginLeft: 4 }}>{fmtShortDate(liveData.today)}</span> : null}</span>
            </div>
          )}

          {/* ─ Day notes ─ */}
          {liveData.dayProfitBooked && riskRulesEnabled && !targetMode && (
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
                      <th>Entry Tag</th>
                      <th>Exit Tag</th>
                      <th>Reason / Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(() => {
                      const AUTO_EXIT_REASONS = new Set(['sl','trail_sl','lock_profit','index_lock','fce_trail','fce_floor','target_exit','tm_target','tm_loss_lock','auto_sl','auto_target','gg_auto','emergency_sl_expiry','emergency_sl_final','eod','target'])
                      return rows.map((t, i) => {
                      const moneyUsed = Math.round((t.lots ?? 0) * (t.lotSize ?? 65) * (t.entryPremium ?? 0))
                      const pnlVal   = t._isActive ? (t.pnl ?? 0) : (t.closedPnl ?? 0)
                      const rowCls   = t._isActive
                        ? 'an__live-hist-active'
                        : pnlVal > 0 ? 'an__live-hist-win' : pnlVal < 0 ? 'an__live-hist-loss' : ''
                      const entryTag = t.source === 'auto' ? 'AUTO' : t.source === 'manual' ? 'MANUAL' : null
                      const exitTag  = t._isActive ? null
                        : AUTO_EXIT_REASONS.has(t.closeReason) ? 'AUTO'
                        : t.closeReason === 'sync' ? 'KITE'
                        : t.closeReason === 'manual' ? 'MANUAL'
                        : null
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
                            {entryTag
                              ? <span className={`an__trade-tag an__trade-tag--${entryTag.toLowerCase()}`}>{entryTag}</span>
                              : <span className="an__live-hist-reason">—</span>}
                          </td>
                          <td>
                            {exitTag
                              ? <span className={`an__trade-tag an__trade-tag--${exitTag.toLowerCase()}`}>{exitTag}</span>
                              : <span className="an__live-hist-reason">—</span>}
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
                    })
                    })()}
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

      {/* ─ Target Mode panel ─ */}
      {liveData?.targetMode && (() => {
        const tm     = liveData?.tm
        const pdh    = liveData?.pdh
        const pdl    = liveData?.pdl
        const nifty  = liveData?.niftyLtp
        const statusColor = {
          idle: '#64748b', done: '#64748b',
          placing: '#fbbf24', pending_fill: '#fbbf24',
          active: '#34d399', closing: '#f87171',
        }[tm?.status] ?? '#94a3b8'
        const fmtRs2 = v => v != null ? `₹${Math.round(v).toLocaleString('en-IN')}` : '—'

        const ZoneBox = ({ name, level, inZone, touched, dateLabel, dimmed, accentColor }) => {
          const zonePts = Math.ceil(level * 0.0012)
          const lo = level - zonePts, hi = level + zonePts
          const ac = accentColor ?? null
          const nameColor = touched ? '#fde047' : inZone ? '#38bdf8' : (ac ?? '#64748b')
          const border = touched ? '2px solid #fde047' : inZone ? '2px solid #38bdf8' : ac ? `1px solid ${ac}44` : '1px solid #374151'
          const bg     = touched ? 'rgba(253,224,71,0.07)' : inZone ? 'rgba(56,189,248,0.07)' : 'transparent'
          return (
            <div style={{ border, background: bg, borderRadius: 6, padding: '3px 8px', display: 'inline-flex', flexDirection: 'column', gap: 1, opacity: dimmed ? 0.7 : 1 }}>
              <span style={{ fontSize: 10, color: nameColor, fontWeight: 600 }}>
                {name}{dateLabel ? <span style={{ fontWeight: 400, marginLeft: 4, opacity: 0.75 }}>{dateLabel}</span> : null}
              </span>
              <span style={{ fontSize: 12, color: '#e2e8f0', fontWeight: 700, letterSpacing: '0.02em' }}>{level}</span>
              <span style={{ fontSize: 10, color: '#475569' }}>{lo} – {hi}</span>
            </div>
          )
        }

        const pdhDate      = liveData?.pdhDate
        const todayDate    = liveData?.today
        const nextDayPdh   = liveData?.nextDayPdh
        const nextDayPdl   = liveData?.nextDayPdl
        const nextDayDate  = liveData?.nextDayDate

        const zoneBoxes = (() => {
          if (tm?.touchedLevel) {
            const { name, level } = tm.touchedLevel
            const dl = pdhDate ? fmtShortDate(pdhDate) : null
            return [<ZoneBox key={name} name={name} level={level} inZone={false} touched={true} dateLabel={dl} />]
          }
          // prefer post-10:15 day H/L; fall back to PDH/PDL when candle data absent (weekend/holiday)
          const post1015Levels = tm?.post1015
            ? [tm?.post1015Hi != null && { name: 'Day High', level: tm.post1015Hi, dl: todayDate ? fmtShortDate(todayDate) : null },
               tm?.post1015Lo != null && { name: 'Day Low',  level: tm.post1015Lo, dl: todayDate ? fmtShortDate(todayDate) : null }].filter(Boolean)
            : []
          const pdhDl = pdhDate ? fmtShortDate(pdhDate) : null
          const levels = post1015Levels.length > 0
            ? post1015Levels
            : [pdh != null && { name: 'PDH', level: pdh, dl: pdhDl },
               pdl != null && { name: 'PDL', level: pdl, dl: pdhDl }].filter(Boolean)
          return levels.map(({ name, level, dl }) => {
            const zonePts = Math.ceil(level * 0.0012)
            const inZone  = nifty != null && nifty >= level - zonePts && nifty <= level + zonePts
            return <ZoneBox key={name} name={name} level={level} inZone={inZone} touched={false} dateLabel={dl} />
          })
        })()

        const nextDayZoneBoxes = (() => {
          const nextDayExtraHigh    = liveData?.nextDayExtraHigh
          const nextDayExtraLow     = liveData?.nextDayExtraLow
          const nextDayHistAbove    = liveData?.nextDayHistAbove
          const nextDayHistAboveDate = liveData?.nextDayHistAboveDate
          const nextDayHistBelow    = liveData?.nextDayHistBelow
          const nextDayHistBelowDate = liveData?.nextDayHistBelowDate
          if (nextDayPdh == null && nextDayPdl == null && nextDayExtraHigh == null && nextDayExtraLow == null
              && nextDayHistAbove == null && nextDayHistBelow == null) return []
          const dl = nextDayDate ? fmtShortDate(nextDayDate) : null
          return [
            nextDayHistAbove != null && { name: 'Hist H', level: nextDayHistAbove, dl: nextDayHistAboveDate ? fmtShortDate(nextDayHistAboveDate) : dl, accent: '#a78bfa' },
            nextDayPdh       != null && { name: 'PDH',    level: nextDayPdh,       dl },
            nextDayExtraHigh != null && { name: 'High+',  level: nextDayExtraHigh, dl, accent: '#fbbf24' },
            nextDayPdl       != null && { name: 'PDL',    level: nextDayPdl,       dl },
            nextDayExtraLow  != null && { name: 'Low−',   level: nextDayExtraLow,  dl, accent: '#fbbf24' },
            nextDayHistBelow != null && { name: 'Hist L', level: nextDayHistBelow, dl: nextDayHistBelowDate ? fmtShortDate(nextDayHistBelowDate) : dl, accent: '#a78bfa' },
          ].filter(Boolean).map(({ name, level, dl: dateLabel, accent }) => {
            const zonePts = Math.ceil(level * 0.0012)
            const inZone  = nifty != null && nifty >= level - zonePts && nifty <= level + zonePts
            return <ZoneBox key={'next-' + name} name={name} level={level} inZone={inZone} touched={false} dateLabel={dateLabel} dimmed={!accent} accentColor={accent} />
          })
        })()

        // Extra levels active TODAY in TM engine (computed yesterday, before 10:15 AM)
        const tmExtraLevels = tm?.extraLevels ?? []
        const extraZoneBoxes = (() => {
          if (tmExtraLevels.length === 0 || tm?.post1015) return []
          return tmExtraLevels.map(({ name, level, date: srcDate }) => {
            const zonePts = Math.ceil(level * 0.0012)
            const inZone  = nifty != null && nifty >= level - zonePts && nifty <= level + zonePts
            const isTouch = tm?.touchedLevel?.level === level
            const isHist  = name === 'HistH' || name === 'HistL'
            const accent  = isHist ? '#a78bfa' : '#fbbf24'
            const label   = isHist ? (name === 'HistH' ? 'Hist H' : 'Hist L') : name
            const dl      = srcDate ? fmtShortDate(srcDate) : null
            return <ZoneBox key={'extra-' + name} name={label} level={level} inZone={inZone} touched={isTouch} accentColor={accent} dateLabel={dl} />
          })
        })()

        return (
          <div className="an__gg-panel">
            <div className="an__gg-header">
              <span className="an__gg-title">Target Mode — PDH/PDL Breakout</span>
              {tm?.status && (
                <span className="an__gg-status" style={{ color: statusColor }}>
                  {tm.dayDone ? 'DONE' : (tm.status || 'idle').replace(/_/g, ' ').toUpperCase()}
                </span>
              )}
            </div>

            {/* Zone boxes */}
            <div className="an__gg-row" style={{ alignItems: 'flex-start' }}>
              <span className="an__gg-k" style={{ paddingTop: 4 }}>Zone</span>
              <span className="an__gg-v" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {zoneBoxes.length > 0
                  ? zoneBoxes
                  : <span style={{ color: '#64748b', fontSize: 12 }}>Waiting for PDH/PDL…</span>
                }
                {tm?.waitForReentry && (
                  <span style={{ color: '#fbbf24', fontSize: 11, alignSelf: 'center' }}>waiting re-entry</span>
                )}
                {tm?.zonesOverlap && (
                  <span style={{ color: '#f87171', fontSize: 11, alignSelf: 'center', fontWeight: 600 }}>⚠ zones overlap — outer boundary only</span>
                )}
                {extraZoneBoxes.length > 0 && (
                  <>
                    <span style={{ color: '#475569', fontSize: 11, alignSelf: 'center', margin: '0 2px' }}>|</span>
                    {extraZoneBoxes}
                  </>
                )}
                {nextDayZoneBoxes.length > 0 && (
                  <>
                    <span style={{ color: '#475569', fontSize: 11, alignSelf: 'center', margin: '0 2px' }}>|</span>
                    <span style={{ color: '#94a3b8', fontSize: 10, alignSelf: 'center', marginRight: 2 }}>next day</span>
                    {nextDayZoneBoxes}
                  </>
                )}
              </span>
            </div>

            {/* Weekly target & min capital */}
            {weeklyData && (
              <div className="an__gg-row">
                <span className="an__gg-k">Weekly Target</span>
                <span className="an__gg-v" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'baseline' }}>
                  <span style={{ color: '#e2e8f0' }}>
                    ₹{(weeklyData.dailyTarget ?? 1000).toLocaleString('en-IN')}/day
                    <span style={{ color: '#64748b', marginLeft: 4 }}>· ₹{(weeklyData.weekTarget ?? 5000).toLocaleString('en-IN')}/week</span>
                  </span>
                  <span style={{ fontSize: 11, color: '#64748b' }}>
                    {weeklyData.lots ?? 1} lot{(weeklyData.lots ?? 1) > 1 ? 's' : ''} ATM
                  </span>
                </span>
              </div>
            )}

            {/* SL count */}
            <div className="an__gg-row">
              <span className="an__gg-k">SLs</span>
              <span className="an__gg-v">
                <span style={{ color: (tm?.slCount ?? 0) >= 2 ? '#f87171' : (tm?.slCount ?? 0) === 1 ? '#fbbf24' : '#94a3b8' }}>
                  {tm?.slCount ?? 0} / 2
                </span>
              </span>
            </div>

            {/* Capital & profit lock */}
            {tm?.dayCapital != null && (
              <div className="an__gg-row">
                <span className="an__gg-k">Capital</span>
                <span className="an__gg-v">
                  {fmtRs2(tm.dayCapital)}
                  {(tm.lockedPts ?? 0) > 0 && (
                    <span style={{ marginLeft: 8, color: '#fbbf24', fontSize: 11 }}>
                      {tm.lockedPts} pts locked &nbsp;
                      <span style={{ color: '#94a3b8' }}>(peak {tm.peakFavorableMove ?? 0} pts)</span>
                    </span>
                  )}
                  {tm.expiryProfitFloorArmed && (
                    <span style={{ marginLeft: 8, color: '#34d399', fontSize: 11 }}>
                      50% cumul floor armed
                    </span>
                  )}
                </span>
              </div>
            )}

            {/* Cumulative P&L */}
            {tm?.dayCapital != null && (
              <div className="an__gg-row">
                <span className="an__gg-k">Cumul P&L</span>
                <span className="an__gg-v" style={{ color: displayPnl >= 0 ? '#34d399' : '#f87171' }}>
                  {fmtRs2(displayPnl)}
                </span>
              </div>
            )}

            {/* Active trade card */}
            {tm?.trade && (
              <div className="an__gg-trade-card">
                <div className="an__gg-trade-row">
                  <span className={`an__gg-type an__gg-type--${(tm.trade.type || '').toLowerCase()}`}>{tm.trade.type}</span>
                  <span className="an__gg-trade-sym">{tm.trade.symbol}</span>
                  <span className="an__gg-trade-lots">{tm.trade.lots} lots</span>
                  {tm.status === 'active' && (
                    <button
                      className="an__live-close-btn"
                      onClick={closeTmTrade}
                      disabled={tmCloseLoading}
                      style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 8px' }}
                    >
                      {tmCloseLoading ? 'Closing…' : 'Close'}
                    </button>
                  )}
                </div>
                <div className="an__gg-trade-row" style={{ marginTop: 4 }}>
                  {[
                    ['Entry ₹', fmtLevel(tm.trade.entryPremium)],
                    ['Spot',    fmtLevel(tm.trade.entrySpot)],
                    ['Idx SL',  fmtLevel(tm.trade.slLevel)],
                  ].map(([k, v]) => (
                    <div className="an__gg-trade-stat" key={k}>
                      <span className="an__gg-trade-sk">{k}</span>
                      <span className="an__gg-trade-sv">{v ?? '—'}</span>
                    </div>
                  ))}
                </div>
                <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                  Opened {tm.trade.openedAt}
                </div>
              </div>
            )}

            {/* Trade history */}
            {tm?.tradeHistory && tm.tradeHistory.length > 0 && (
              <div className="an__gg-hist">
                <div className="an__gg-hist-hdr">History</div>
                {[...tm.tradeHistory].reverse().map((h, i) => (
                  <div className="an__gg-hist-row" key={i}>
                    <span className={`an__gg-type an__gg-type--${(h.type || '').toLowerCase()}`} style={{ fontSize: 10 }}>{h.type}</span>
                    <span className="an__gg-hist-sym">{h.symbol}</span>
                    <span className="an__gg-hist-lots">{h.lots}L</span>
                    <span className="an__gg-hist-reason">{(h.reason || '').replace(/_/g, ' ')}</span>
                    <span className={`an__gg-hist-pnl ${(h.pnl ?? 0) >= 0 ? 'an__gg-hist-pnl--up' : 'an__gg-hist-pnl--dn'}`}>
                      {(h.pnl ?? 0) >= 0 ? '+' : ''}{fmtRs(h.pnl ?? 0)}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {tm?.dayDone && (
              <div className="an__gg-row" style={{ color: '#64748b', fontSize: 12, marginTop: 4 }}>
                {(() => {
                  const lastH = (tm.tradeHistory ?? []).slice(-1)[0]
                  const wasProfit = tm.profitBooked || (lastH && lastH.reason !== 'sl' && lastH.pnl != null && lastH.pnl >= 0) || displayPnl > 0
                  return wasProfit ? 'Day done — profit booked.' : tm.slCount >= 2 ? 'Day done — 2 SLs hit.' : 'Day done — loss limit hit.'
                })()}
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
// Convert IST trade timestamp "YYYY-MM-DD HH:MM:SS" → lightweight-charts Unix seconds
function tradeTimeToChart(ts) {
  const [d, t] = ts.split(' ')
  const [Y, Mo, D] = d.split('-').map(Number)
  const [H, Mi]    = t.split(':').map(Number)
  return Math.floor(Date.UTC(Y, Mo - 1, D, H, Mi) / 1000)
}

function ChartView() {
  const containerRef = useRef(null)
  const chartRef     = useRef(null)

  const [date,       setDate]       = useState(getISTNow().toISOString().slice(0, 10))
  const [loading,    setLoading]    = useState(false)
  const [error,      setError]      = useState(null)
  const [data,       setData]       = useState(null)
  const [tmDay,      setTmDay]      = useState(null)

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

  // Compute TM zone data from API response — used by both chart effect and legend
  const zoneData = useMemo(() => {
    if (!data) return null

    // Returns IST minutes-since-midnight for a candle timestamp
    const istMin = iso => {
      const d = new Date(new Date(iso).getTime() + 5.5 * 3600000)
      return d.getUTCHours() * 60 + d.getUTCMinutes()
    }
    const pre1015 = data.selectedDayCandles.filter(c => istMin(c[0]) < 10 * 60 + 15)

    let pdhZone = null, pdlZone = null, dayHLZone = null

    if (data.prevDayHigh != null) {
      const pts     = Math.floor(data.prevDayHigh * 0.0012)
      const upper   = parseFloat((data.prevDayHigh + pts).toFixed(2))
      const lower   = parseFloat((data.prevDayHigh - pts).toFixed(2))
      // "touched" = candle straddled PDH from below (low <= PDH <= high); a gap-up open above PDH is NOT a touch
      const touched = pre1015.some(c => c[3] <= data.prevDayHigh && c[2] >= data.prevDayHigh)
      pdhZone = { level: data.prevDayHigh, pts, upper, lower, touched }
    }
    if (data.prevDayLow != null) {
      const pts     = Math.floor(data.prevDayLow * 0.0012)
      const upper   = parseFloat((data.prevDayLow + pts).toFixed(2))
      const lower   = parseFloat((data.prevDayLow - pts).toFixed(2))
      // "touched" = candle straddled PDL from above (low <= PDL <= high); a gap-down open below PDL is NOT a touch
      const touched = pre1015.some(c => c[3] <= data.prevDayLow && c[2] >= data.prevDayLow)
      pdlZone = { level: data.prevDayLow, pts, upper, lower, touched }
    }

    const neitherTouched = !pdhZone?.touched && !pdlZone?.touched
    if (neitherTouched && pre1015.length > 0) {
      const h    = parseFloat(Math.max(...pre1015.map(c => c[2])).toFixed(2))
      const l    = parseFloat(Math.min(...pre1015.map(c => c[3])).toFixed(2))
      const hPts = Math.floor(h * 0.0012)
      const lPts = Math.floor(l * 0.0012)
      dayHLZone = {
        high: h, hPts, hUpper: parseFloat((h + hPts).toFixed(2)), hLower: parseFloat((h - hPts).toFixed(2)),
        low:  l, lPts, lUpper: parseFloat((l + lPts).toFixed(2)), lLower: parseFloat((l - lPts).toFixed(2)),
      }
    }

    // Hist levels: nearest unvisited old H/L above PDH and below PDL
    const histZones = (data.histLevels ?? []).map(h => {
      const pts   = Math.ceil(h.level * 0.0012)
      const side  = h.level > (data.prevDayHigh ?? 0) ? 'high' : 'low'
      return {
        level: h.level,
        date:  h.date,
        side,
        pts,
        upper: parseFloat((h.level + pts).toFixed(2)),
        lower: parseFloat((h.level - pts).toFixed(2)),
      }
    })

    return { pdhZone, pdlZone, dayHLZone, histZones }
  }, [data])

  const run = async () => {
    if (!date) { setError('Please select a date.'); return }
    setLoading(true); setError(null); setData(null); setTmDay(null)
    try {
      const [chartRes, simRes] = await Promise.all([
        fetch(`/api/analysis/chart?date=${date}`).then(r => r.json()),
        fetch(`/api/simulation/tm-backtest?start=${date}&end=${date}&slMode=total`)
          .then(r => r.ok ? r.json() : null).catch(() => null),
      ])
      if (!chartRes.connected) throw new Error('Zerodha not connected. Please log in first.')
      if (chartRes.error)      throw new Error(chartRes.error)
      setData(chartRes)
      if (simRes && !simRes.error && simRes.days?.length) setTmDay(simRes.days[0])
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
    // Build markers: day label + TM trade entries/exits
    const markers = []
    if (data.selectedDayCandles[0]) {
      markers.push({
        time: toChartTime(data.selectedDayCandles[0][0]),
        position: 'aboveBar', color: '#4f8ef7', shape: 'arrowDown',
        text: `Selected  ${data.date}`,
      })
    }
    for (const t of (tmDay?.trades ?? [])) {
      markers.push({
        time:     tradeTimeToChart(t.entryTime),
        position: t.type === 'CE' ? 'belowBar' : 'aboveBar',
        color:    t.type === 'CE' ? '#22c55e' : '#f43f5e',
        shape:    t.type === 'CE' ? 'arrowUp' : 'arrowDown',
        text:     `${t.type} ${t.strike} @${t.entryPrem}`,
      })
      markers.push({
        time:     tradeTimeToChart(t.exitTime),
        position: t.type === 'CE' ? 'aboveBar' : 'belowBar',
        color:    t.reason === 'sl' ? '#ef4444' : t.pnl >= 0 ? '#22c55e' : '#94a3b8',
        shape:    'circle',
        text:     `Exit @${t.exitPrem} · ${t.reason} · ${t.pnl >= 0 ? '+' : ''}₹${Math.round(t.pnl)}`,
      })
    }
    markers.sort((a, b) => a.time - b.time)
    if (markers.length) selSeries.setMarkers(markers)

    if (zoneData?.pdhZone) {
      const { level, pts, upper, lower } = zoneData.pdhZone
      selSeries.createPriceLine({ price: level, color: '#ef4444', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `PDH  ${fmtLevel(level)}` })
      selSeries.createPriceLine({ price: upper, color: '#f97316', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `CE ≥${fmtLevel(upper)}  (+${pts}pts)` })
      selSeries.createPriceLine({ price: lower, color: '#fbbf24', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PDH zone −${pts}pts` })
    }
    if (zoneData?.pdlZone) {
      const { level, pts, upper, lower } = zoneData.pdlZone
      selSeries.createPriceLine({ price: level, color: '#22c55e', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `PDL  ${fmtLevel(level)}` })
      selSeries.createPriceLine({ price: upper, color: '#34d399', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PDL zone +${pts}pts` })
      selSeries.createPriceLine({ price: lower, color: '#06b6d4', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PE ≤${fmtLevel(lower)}  (−${pts}pts)` })
    }
    if (zoneData?.dayHLZone) {
      const { high, hPts, hUpper, hLower, low, lPts, lUpper, lLower } = zoneData.dayHLZone
      selSeries.createPriceLine({ price: high,   color: '#8b5cf6', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `10:15 H  ${fmtLevel(high)}` })
      selSeries.createPriceLine({ price: hUpper, color: '#a78bfa', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `CE ≥${fmtLevel(hUpper)}  (+${hPts}pts)` })
      selSeries.createPriceLine({ price: hLower, color: '#c4b5fd', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `H zone −${hPts}pts` })
      selSeries.createPriceLine({ price: low,    color: '#f43f5e', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `10:15 L  ${fmtLevel(low)}` })
      selSeries.createPriceLine({ price: lUpper, color: '#fb7185', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `L zone +${lPts}pts` })
      selSeries.createPriceLine({ price: lLower, color: '#fda4af', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PE ≤${fmtLevel(lLower)}  (−${lPts}pts)` })
    }
    for (const h of (zoneData?.histZones ?? [])) {
      const isAbove  = h.side === 'high'
      const [cLine, cUpper, cLower] = isAbove
        ? ['#d97706', '#f59e0b', '#92400e']   // amber family — resistance above PDH
        : ['#4f46e5', '#818cf8', '#3730a3']   // indigo family — support below PDL
      const label = isAbove ? 'HistH' : 'HistL'
      selSeries.createPriceLine({ price: h.level, color: cLine,  lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `${label} ${fmtLevel(h.level)}  (${h.date})` })
      selSeries.createPriceLine({ price: h.upper, color: cUpper, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: `${label} +${h.pts}pts` })
      selSeries.createPriceLine({ price: h.lower, color: cLower, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: `${label} −${h.pts}pts` })
    }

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
  }, [data, zoneData, tmDay])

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

      {data && zoneData && (
        <div className="an__chart-legend">
          <div className="an__leg-row">
            {data.prevDate && <span className="an__leg an__leg--prev">▪ {data.prevDate} (prev day)</span>}
            {data.date     && <span className="an__leg an__leg--sel">▪ {data.date} (selected)</span>}
          </div>
          <div className="an__leg-zones">
            <span className="an__leg-zone-label">TM ZONES</span>
            {zoneData.pdhZone && (
              <span className="an__leg-zone-group">
                <span className="an__leg an__leg--pdh">━ PDH {fmtLevel(zoneData.pdhZone.level)}</span>
                <span className="an__leg an__leg--pdh-upper">┄ CE ≥{fmtLevel(zoneData.pdhZone.upper)} (+{zoneData.pdhZone.pts})</span>
                <span className="an__leg an__leg--pdh-lower">┄ Lower {fmtLevel(zoneData.pdhZone.lower)} (−{zoneData.pdhZone.pts})</span>
              </span>
            )}
            {zoneData.pdlZone && (
              <span className="an__leg-zone-group">
                <span className="an__leg an__leg--pdl">━ PDL {fmtLevel(zoneData.pdlZone.level)}</span>
                <span className="an__leg an__leg--pdl-upper">┄ Upper {fmtLevel(zoneData.pdlZone.upper)} (+{zoneData.pdlZone.pts})</span>
                <span className="an__leg an__leg--pdl-lower">┄ PE ≤{fmtLevel(zoneData.pdlZone.lower)} (−{zoneData.pdlZone.pts})</span>
              </span>
            )}
            {zoneData.dayHLZone && (
              <span className="an__leg-zone-group an__leg-zone-group--dayhl">
                <span className="an__leg-zone-group-title">10:15 H/L (PDH/PDL not touched)</span>
                <span className="an__leg an__leg--dh">━ Day H {fmtLevel(zoneData.dayHLZone.high)}</span>
                <span className="an__leg an__leg--dh-upper">┄ CE ≥{fmtLevel(zoneData.dayHLZone.hUpper)} (+{zoneData.dayHLZone.hPts})</span>
                <span className="an__leg an__leg--dh-lower">┄ H lower {fmtLevel(zoneData.dayHLZone.hLower)} (−{zoneData.dayHLZone.hPts})</span>
                <span className="an__leg an__leg--dl">━ Day L {fmtLevel(zoneData.dayHLZone.low)}</span>
                <span className="an__leg an__leg--dl-upper">┄ L upper {fmtLevel(zoneData.dayHLZone.lUpper)} (+{zoneData.dayHLZone.lPts})</span>
                <span className="an__leg an__leg--dl-lower">┄ PE ≤{fmtLevel(zoneData.dayHLZone.lLower)} (−{zoneData.dayHLZone.lPts})</span>
              </span>
            )}
            {zoneData.histZones?.length > 0 && (
              <span className="an__leg-zone-group an__leg-zone-group--hist">
                <span className="an__leg-zone-group-title">Hist Levels</span>
                {zoneData.histZones.map((h, i) => (
                  <span key={i} className={`an__leg-hist-item an__leg-hist-item--${h.side}`}>
                    <span className={`an__leg ${h.side === 'high' ? 'an__leg--histh' : 'an__leg--histl'}`}>
                      ━ {h.side === 'high' ? 'H' : 'L'} {fmtLevel(h.level)}
                    </span>
                    <span className={`an__leg ${h.side === 'high' ? 'an__leg--histh-z' : 'an__leg--histl-z'}`}>
                      ±{h.pts}pts
                    </span>
                    <span className="an__leg-hist-date">{h.date}</span>
                  </span>
                ))}
              </span>
            )}
          </div>
        </div>
      )}

      <div ref={containerRef} className="an__chart" />

      {/* ── TM Trade Details ── */}
      {tmDay && (
        <div className="an__tm">
          <div className="an__tm-hdr">
            <span className="an__tm-title">Target Mode — {date}</span>
            <span className="an__tm-meta">
              {tmDay.isExpiry && <span className="an__tm-exp">EXPIRY</span>}
              <span>Trades: {tmDay.tradeCount}</span>
              <span>SLs: {tmDay.slCount}</span>
              {tmDay.profitBooked && <span className="an__tm-profit">Profit booked</span>}
            </span>
            <span className={`an__tm-pnl ${tmDay.totalPnl >= 0 ? 'an__tm-pnl--up' : 'an__tm-pnl--dn'}`}>
              {tmDay.totalPnl >= 0 ? '+' : ''}₹{Math.abs(Math.round(tmDay.totalPnl)).toLocaleString('en-IN')}
            </span>
          </div>

          {tmDay.tradeCount === 0 ? (
            <div className="an__tm-empty">No trades on this day</div>
          ) : (
            <table className="an__tm-tbl">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Type</th>
                  <th>Strike</th>
                  <th>Entry Time</th>
                  <th>Entry ₹</th>
                  <th>Exit Time</th>
                  <th>Exit ₹</th>
                  <th>Reason</th>
                  <th>P&amp;L</th>
                </tr>
              </thead>
              <tbody>
                {tmDay.trades.map((t, i) => (
                  <tr key={i} className={t.pnl >= 0 ? 'an__tm-row--win' : 'an__tm-row--loss'}>
                    <td className="an__tm-idx">{i + 1}</td>
                    <td>
                      <span className={`an__tm-chip an__tm-chip--${t.type.toLowerCase()}`}>{t.type}</span>
                    </td>
                    <td className="an__tm-num">{t.strike}</td>
                    <td className="an__tm-time">{t.entryTime.slice(11, 16)}</td>
                    <td className="an__tm-num">{t.entryPrem}</td>
                    <td className="an__tm-time">{t.exitTime.slice(11, 16)}</td>
                    <td className="an__tm-num">{t.exitPrem}</td>
                    <td>
                      <span className={`an__tm-reason an__tm-reason--${t.reason}`}>{t.reason.toUpperCase()}</span>
                    </td>
                    <td className={`an__tm-num ${t.pnl >= 0 ? 'an__tm-pnl--up' : 'an__tm-pnl--dn'}`}>
                      {t.pnl >= 0 ? '+' : ''}₹{Math.abs(Math.round(t.pnl)).toLocaleString('en-IN')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  )
}

// ── Main component ────────────────────────────────────────────────────
// ── Sub-tab 4: Weekly Target Tracker ─────────────────────────────────
function WeeklyTracker() {
  const [data,    setData]    = useState(null)
  const [error,   setError]   = useState(null)
  const intervalRef = useRef(null)

  const load = async () => {
    try {
      const r = await fetch('/api/live/weekly-state')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      setData(await r.json())
      setError(null)
    } catch (e) {
      setError(e.message)
    }
  }

  useEffect(() => {
    load()
    intervalRef.current = setInterval(load, 5000)
    return () => clearInterval(intervalRef.current)
  }, [])

  const fmtRs = (n) => {
    if (n == null) return '—'
    const abs = Math.abs(Math.round(n))
    return (n < 0 ? '−' : '') + '₹' + abs.toLocaleString('en-IN')
  }

  const fmtDate = (iso) => {
    if (!iso) return '—'
    const [, m, d] = iso.split('-')
    return `${parseInt(d)} ${SHORT_MONTHS[parseInt(m) - 1]}`
  }

  // Week ends on Tuesday expiry = Wednesday start + 6 days
  const weekEnd = (wednesdayISO) => {
    if (!wednesdayISO) return null
    const d = new Date(wednesdayISO + 'T00:00:00Z')
    d.setDate(d.getDate() + 6)
    return d.toISOString().slice(0, 10)
  }

  if (error) return <div className="an__error">{error}</div>
  if (!data)  return <div className="an__spinner" style={{ margin: '48px auto' }} />

  const grossPnl   = data.weekCumulPnl ?? 0
  const pnl        = data.weekNetPnl ?? grossPnl  // net P&L after charges
  const charges    = data.weekCharges ?? 0
  const target     = data.weekTarget   ?? 5000
  const remaining  = data.remaining    ?? target
  const pct        = target > 0 ? Math.min(100, Math.max(0, Math.round(pnl / target * 100))) : 0
  const pnlClass   = pnl > 0 ? 'wt__val--pos' : pnl < 0 ? 'wt__val--neg' : ''
  const remClass   = remaining <= 0 ? 'wt__val--pos' : ''

  const lots     = data.lots ?? 1
  const nextLots = data.nextWeekLots ?? lots

  let statusText, statusClass
  if (data.expiryEvalDone) {
    if (data.inauguralEvalDone) {
      statusText = `Inaugural week — ${lots} lot${lots > 1 ? 's' : ''} continues next week`
      statusClass = 'wt__status--ok'
    } else if (nextLots > lots) {
      statusText = `Target achieved — adding 1 lot next week (${nextLots} lots)`
      statusClass = 'wt__status--hit'
    } else if (pnl < 0) {
      statusText = `Week ended in loss — dropping to ${nextLots} lot${nextLots > 1 ? 's' : ''} next week`
      statusClass = 'wt__status--loss'
    } else {
      statusText = `Target missed — continuing with ${lots} lot${lots > 1 ? 's' : ''} next week`
      statusClass = 'wt__status--miss'
    }
  } else {
    if (pnl >= target)      { statusText = 'Target reached'; statusClass = 'wt__status--hit' }
    else if (pnl < 0)       { statusText = 'Week in loss'; statusClass = 'wt__status--loss' }
    else if (pct >= 50)     { statusText = 'On track'; statusClass = 'wt__status--ok' }
    else                    { statusText = 'Below pace'; statusClass = 'wt__status--miss' }
  }

  const friday = weekEnd(data.weekStartDate)

  return (
    <div className="wt">
      <div className="wt__toprow">
        <div className="wt__weekinfo">
          Week of {fmtDate(data.weekStartDate)} – {fmtDate(friday)}, {data.weekStartDate?.slice(0, 4) ?? '—'}
        </div>
        <div className="wt__level">{lots} Lot{lots > 1 ? 's' : ''} ATM</div>
      </div>

      <div className="wt__lot-plan">
        <div className="wt__lot-plan-row">
          <span className="wt__lot-plan-label">This week</span>
          <span className="wt__lot-plan-lots">{lots} lot{lots > 1 ? 's' : ''} ATM</span>
          <span className="wt__lot-plan-daily">₹{(data.dailyTarget ?? 1000).toLocaleString('en-IN')}/day</span>
        </div>
        <div className="wt__lot-plan-row">
          <span className="wt__lot-plan-label">Next week</span>
          <span className={`wt__lot-plan-lots${nextLots > lots ? ' wt__lot-plan-lots--up' : nextLots < lots ? ' wt__lot-plan-lots--down' : ''}`}>
            {nextLots} lot{nextLots > 1 ? 's' : ''} ATM
          </span>
          <span className="wt__lot-plan-daily">₹{(data.nextWeekDailyTarget ?? data.dailyTarget ?? 1000).toLocaleString('en-IN')}/day</span>
          {data.expiryEvalDone
            ? <span className="wt__lot-plan-badge wt__lot-plan-badge--set">confirmed</span>
            : <span className="wt__lot-plan-badge">pending eval</span>
          }
        </div>
      </div>

      <div className="wt__cards">
        <div className="wt__card">
          <div className="wt__card-label">Daily Target</div>
          <div className="wt__card-val">₹{(data.dailyTarget ?? 1000).toLocaleString('en-IN')}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Weekly Target</div>
          <div className="wt__card-val">₹{(target).toLocaleString('en-IN')}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Lot Size</div>
          <div className="wt__card-val">{lots} Lot{lots > 1 ? 's' : ''}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Week P&amp;L (net)</div>
          <div className={`wt__card-val ${pnlClass}`}>{fmtRs(pnl)}</div>
          {charges > 0 && <div className="wt__card-sub">gross {fmtRs(grossPnl)} · charges {fmtRs(charges)}</div>}
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Still Needed</div>
          <div className={`wt__card-val ${remClass}`}>{remaining <= 0 ? 'Target met' : fmtRs(remaining)}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Current Margin</div>
          <div className="wt__card-val">{fmtRs(data.lastKiteMargin)}</div>
        </div>
      </div>

      <div className="wt__progress-wrap">
        <div className="wt__progress-bar">
          <div
            className={`wt__progress-fill ${pnl < 0 ? 'wt__progress-fill--neg' : ''}`}
            style={{ width: `${pnl < 0 ? Math.min(100, Math.round(Math.abs(pnl) / target * 100)) : pct}%` }}
          />
        </div>
        <span className="wt__progress-pct">{pnl < 0 ? `-${Math.round(Math.abs(pnl) / target * 100)}%` : `${pct}%`}</span>
      </div>

      <div className="wt__footer">
        <span className={`wt__status ${statusClass}`}>{statusText}</span>
      </div>

      {data.lastKiteMarginTime && (
        <div className="wt__updated">
          Last synced: {new Date(data.lastKiteMarginTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit' })} IST
        </div>
      )}
    </div>
  )
}

// ── TM Simulation Section ─────────────────────────────────────────────────
const SL_MODE_OPTIONS = [
  { value: 'total',   label: '2 SLs per day (total)' },
  { value: 'split22', label: '2 SLs before 12 PM  +  2 SLs after 12 PM' },
  { value: 'split21', label: '2 SLs before 12 PM  +  1 SL after 12 PM' },
]

function fmtSimRs(v) {
  if (v == null) return '—'
  const abs = Math.abs(Math.round(v))
  return (v < 0 ? '-' : '+') + '₹' + abs.toLocaleString('en-IN')
}

function TMSimulation() {
  const [simStart,  setSimStart]  = useState('2026-01-01')
  const [simEnd,    setSimEnd]    = useState('2026-10-23')
  const [slMode,    setSlMode]    = useState('total')
  const [loading,   setLoading]   = useState(false)
  const [error,     setError]     = useState(null)
  const [data,      setData]      = useState(null)
  const [showDays,  setShowDays]  = useState(false)

  const run = async () => {
    if (!simStart || !simEnd || simStart > simEnd) { setError('Select a valid date range.'); return }
    setLoading(true); setError(null); setData(null)
    try {
      const r = await fetch(`/api/simulation/tm-backtest?start=${simStart}&end=${simEnd}&slMode=${slMode}`)
      const d = await r.json()
      if (d.error) throw new Error(d.error)
      setData(d)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const s = data?.summary

  return (
    <div className="sim__wrap">
      <div className="sim__hdr">
        <span className="sim__title">Target Mode Simulation</span>
        <span className="sim__badge">
          PARQUET DATA · {data?.coverageStart?.slice(0,7).replace('-',' ').toUpperCase() ?? 'JAN 2026'} – {data?.coverageEnd?.slice(0,7).replace('-',' ').toUpperCase() ?? 'OCT 2026'}
        </span>
      </div>

      {/* Controls */}
      <div className="sim__controls">
        <span className="an__label">From</span>
        <input type="date" className="an__dateinput" value={simStart}
          min="2026-01-01" max={simEnd}
          onChange={e => { setSimStart(e.target.value); setData(null); setError(null) }} />
        <span className="an__label">To</span>
        <input type="date" className="an__dateinput" value={simEnd}
          min={simStart} max="2026-10-23"
          onChange={e => { setSimEnd(e.target.value); setData(null); setError(null) }} />
        <div className="sim__sl-group">
          {SL_MODE_OPTIONS.map(opt => (
            <label key={opt.value} className={`sim__sl-opt${slMode === opt.value ? ' sim__sl-opt--on' : ''}`}>
              <input type="radio" name="simSlMode" value={opt.value}
                checked={slMode === opt.value}
                onChange={() => { setSlMode(opt.value); setData(null); setError(null) }} />
              <span>{opt.label}</span>
            </label>
          ))}
        </div>
        <button className="an__btn" onClick={run} disabled={loading}>
          {loading ? <><span className="an__spinner" /> Running…</> : 'RUN'}
        </button>
      </div>

      {error && <div className="an__error">{error}</div>}
      {!data && !loading && !error && (
        <div className="an__empty">
          Select a date range within Jan–Sep 2026, choose an SL mode, and click RUN.<br />
          Uses real NIFTY 1-min + actual options premiums (parquet). Dynamic lot sizing + mid-week protection included.
        </div>
      )}
      {loading && <div className="an__empty">Running backtest…</div>}

      {data && s && (
        <>
          {/* Summary cards */}
          <div className="sim__summary">
            {[
              { lbl: 'Total P&L',       val: fmtSimRs(s.totalPnl),      cls: s.totalPnl >= 0 ? 'sim__card--up' : 'sim__card--dn' },
              { lbl: 'Win Rate',         val: `${s.winRate}%  (${s.wins}W/${s.losses}L)`, cls: '' },
              { lbl: 'Profit Factor',    val: s.profitFactor ?? '—',     cls: '' },
              { lbl: 'Avg Win',          val: fmtSimRs(s.avgWin),        cls: 'sim__card--up' },
              { lbl: 'Avg Loss',         val: fmtSimRs(s.avgLoss),       cls: 'sim__card--dn' },
              { lbl: 'Best Day',         val: fmtSimRs(s.bestDay),       cls: 'sim__card--up' },
              { lbl: 'Worst Day',        val: fmtSimRs(s.worstDay),      cls: 'sim__card--dn' },
              { lbl: 'Peak Lots',        val: s.peakLots,                cls: '' },
              { lbl: 'Non-Expiry P&L',   val: fmtSimRs(s.nonExpiryPnl), cls: s.nonExpiryPnl >= 0 ? 'sim__card--up' : 'sim__card--dn' },
              { lbl: 'Expiry P&L',       val: `${fmtSimRs(s.expiryPnl)} (${s.expiryW}W/${s.expiryL}L)`, cls: s.expiryPnl >= 0 ? 'sim__card--up' : 'sim__card--dn' },
            ].map(({ lbl, val, cls }) => (
              <div key={lbl} className={`sim__card ${cls}`}>
                <div className="sim__card-lbl">{lbl}</div>
                <div className="sim__card-val">{val}</div>
              </div>
            ))}
          </div>

          {/* Lot breakdown */}
          {s.lotDist && (
            <div className="sim__lot-dist">
              <span className="sim__lot-hdr">Lot Breakdown</span>
              {Object.entries(s.lotDist).map(([lot, { days, pnl }]) => (
                <span key={lot} className="sim__lot-item">
                  <span className="sim__lot-n">{lot}L</span>
                  <span className="sim__lot-days">{days}d</span>
                  <span className={`sim__lot-pnl ${pnl >= 0 ? 'sim__card--up' : 'sim__card--dn'}`}>{fmtSimRs(pnl)}</span>
                </span>
              ))}
            </div>
          )}

          {/* Monthly breakdown */}
          {data.monthly?.length > 0 && (
            <div className="sim__monthly">
              <div className="sim__section-hdr">Monthly Breakdown</div>
              <table className="sim__tbl">
                <thead>
                  <tr><th>Month</th><th className="sim__r">Days</th><th className="sim__r">Trades</th><th className="sim__r">P&L</th><th className="sim__r">W</th><th className="sim__r">L</th></tr>
                </thead>
                <tbody>
                  {data.monthly.map(m => (
                    <tr key={m.month} className={m.pnl >= 0 ? 'sim__row--up' : 'sim__row--dn'}>
                      <td>{m.month}</td>
                      <td className="sim__r">{m.days}</td>
                      <td className="sim__r">{m.trades}</td>
                      <td className={`sim__r sim__bold ${m.pnl >= 0 ? 'sim__card--up' : 'sim__card--dn'}`}>{fmtSimRs(m.pnl)}</td>
                      <td className="sim__r sim__card--up">{m.wins}</td>
                      <td className="sim__r sim__card--dn">{m.losses}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Weekly breakdown */}
          {data.weeks?.length > 0 && (
            <div className="sim__monthly">
              <div className="sim__section-hdr">Weekly Breakdown</div>
              <table className="sim__tbl">
                <thead>
                  <tr>
                    <th>Wk</th><th>Expiry</th>
                    <th className="sim__r">Lots</th><th className="sim__r">Threshold</th>
                    <th className="sim__r">Week P&L</th>
                    <th className="sim__r">Prot</th><th className="sim__r">Next Lots</th>
                  </tr>
                </thead>
                <tbody>
                  {data.weeks.map(w => (
                    <tr key={w.week} className={w.weekPnl >= 0 ? 'sim__row--up' : 'sim__row--dn'}>
                      <td>{w.week}</td>
                      <td>{w.expiry || '—'}</td>
                      <td className="sim__r">{w.lots}</td>
                      <td className="sim__r">+{(w.threshold ?? 0).toLocaleString('en-IN')}</td>
                      <td className={`sim__r sim__bold ${w.weekPnl >= 0 ? 'sim__card--up' : 'sim__card--dn'}`}>{fmtSimRs(w.weekPnl)}</td>
                      <td className="sim__r">{w.protected ? <span className="sim__prot-badge">P</span> : ''}</td>
                      <td className="sim__r">{w.nextLots}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Day-by-day table */}
          <div className="sim__monthly">
            <div className="sim__section-hdr" style={{ cursor: 'pointer' }} onClick={() => setShowDays(d => !d)}>
              Day-by-Day Results {showDays ? '▲' : '▼'}
            </div>
            {showDays && (
              <table className="sim__tbl sim__tbl--days">
                <thead>
                  <tr>
                    <th>Date</th><th>E</th><th className="sim__r">Lots</th>
                    <th className="sim__r">SL</th><th className="sim__r">P&L</th>
                    <th>Trades</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.days ?? []).map(r => (
                    <tr key={r.date} className={`${r.isExpiry ? 'sim__row--expiry' : ''} ${r.totalPnl >= 0 ? 'sim__row--up' : 'sim__row--dn'}`}>
                      <td className="sim__mono">{r.date}</td>
                      <td>{r.isExpiry ? <span className="sim__exp-badge">E</span> : ''}</td>
                      <td className="sim__r">{r.lots}</td>
                      <td className="sim__r sim__mono">
                        {slMode === 'total'
                          ? r.slCount
                          : `${r.slAm}+${r.slPm}`}
                      </td>
                      <td className={`sim__r sim__bold ${r.totalPnl >= 0 ? 'sim__card--up' : 'sim__card--dn'}`}>
                        {fmtSimRs(r.totalPnl)}
                      </td>
                      <td className="sim__trades-cell">
                        {(r.trades ?? []).map((t, i) => (
                          <span key={i} className={`sim__trade-chip sim__trade-chip--${t.type.toLowerCase()}`}>
                            {t.type}@{Math.round(t.entrySpot)} [{t.session}]
                            {' '}{t.entryPrem.toFixed(1)}&rarr;{t.exitPrem.toFixed(1)}
                            {' '}<span className={t.pnl >= 0 ? 'sim__card--up' : 'sim__card--dn'}>{t.reason}</span>
                          </span>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export default function Analysis() {
  const [subTab, setSubTab] = useState('options')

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
          <button
            className={`an__subtab${subTab === 'weekly' ? ' an__subtab--active' : ''}`}
            onClick={() => setSubTab('weekly')}
          >
            Weekly Target
          </button>
        </div>
      </div>

      {subTab === 'pdhl'    && <PDHLAnalysis />}
      {subTab === 'options' && <><OptionsPnL /><TMSimulation /></>}
      {subTab === 'chart'   && <ChartView />}
      {subTab === 'weekly'  && <WeeklyTracker />}
    </div>
  )
}
