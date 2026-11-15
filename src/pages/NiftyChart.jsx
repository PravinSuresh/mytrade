import { useEffect, useRef, useState, useCallback } from 'react'
import { createChart, ColorType, LineStyle } from 'lightweight-charts'
import './NiftyChart.css'

const REFRESH_MS = 60_000

function istNow() { return new Date(Date.now() + 330 * 60000) }

function isMarketOpen() {
  const ist = istNow()
  const day = ist.getUTCDay()
  if (day === 0 || day === 6) return false
  const m = ist.getUTCHours() * 60 + ist.getUTCMinutes()
  return m >= 555 && m < 930
}

// Shift Kite's UTC timestamp so IST wall-clock time shows as-is on x-axis
function toChartTime(iso) {
  return Math.floor((new Date(iso).getTime() + 5.5 * 3600000) / 1000)
}

function fmt(n) {
  return n != null ? n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'
}

// Returns top N 20-point bands most touched/crossed by candles during the day.
// "Touched" = candle's [low, high] range overlaps the band [bBot, bBot+bandSize].
function computeTopRanges(candles, count = 2, bandSize = 20) {
  if (!candles.length) return []
  const dayHigh = Math.max(...candles.map(c => c[2]))
  const dayLow  = Math.min(...candles.map(c => c[3]))
  const start   = Math.floor(dayLow / bandSize) * bandSize
  const tally   = {}
  for (let b = start; b <= dayHigh + bandSize; b += bandSize) tally[b] = 0
  for (const c of candles) {
    const lo = c[3], hi = c[2]
    for (const key of Object.keys(tally)) {
      const bBot = Number(key)
      if (lo <= bBot + bandSize && hi >= bBot) tally[key]++
    }
  }
  return Object.entries(tally)
    .map(([b, n]) => ({ bottom: Number(b), top: Number(b) + bandSize, count: n }))
    .sort((a, b) => b.count - a.count)
    .slice(0, count)
}

export default function NiftyChart() {
  const containerRef     = useRef(null)
  const chartRef         = useRef(null)
  const todaySeriesRef   = useRef(null)   // kept so overlays can add/remove lines
  const dayHLLinesRef    = useRef([])     // handles for day H/L price lines
  const topRangeLinesRef = useRef([])     // handles for zone price lines
  const selectedDateRef  = useRef('')
  const loadingRef       = useRef(false)

  const [data,           setData]           = useState(null)
  const [availableDates, setAvailableDates] = useState([])
  const [selectedDate,   setSelectedDate]   = useState('')
  const [loading,        setLoading]        = useState(true)
  const [error,          setError]          = useState(null)
  const [showDayHL,      setShowDayHL]      = useState(false)
  const [showTopRanges,  setShowTopRanges]  = useState(false)

  // ── Data fetching ─────────────────────────────────────────────────
  const fetchData = useCallback(async (date = '') => {
    if (loadingRef.current) return
    loadingRef.current = true
    setLoading(true)
    setError(null)
    try {
      const url = date ? `/api/nifty-chart?date=${date}` : '/api/nifty-chart'
      const r   = await fetch(url)
      const d   = await r.json()
      if (!d.connected) { setError('Zerodha not connected — log in first.'); return }
      if (d.error)      { setError(d.error); return }
      setData(d)
      if (d.availableDates?.length) setAvailableDates(d.availableDates)
      if (d.date) { setSelectedDate(d.date); selectedDateRef.current = d.date }
    } catch (e) {
      setError('Failed to load chart: ' + e.message)
    } finally {
      setLoading(false)
      loadingRef.current = false
    }
  }, [])

  useEffect(() => { fetchData() }, [fetchData])

  useEffect(() => {
    const iv = setInterval(() => {
      if (isMarketOpen()) fetchData(selectedDateRef.current)
    }, REFRESH_MS)
    return () => clearInterval(iv)
  }, [fetchData])

  // ── Build / rebuild chart when data changes ───────────────────────
  // After rebuilding, todaySeriesRef is updated; the two overlay effects
  // (which also depend on `data`) run afterwards and re-attach their lines.
  useEffect(() => {
    if (!data || !containerRef.current) return

    // Destroy old chart — invalidates all existing price line handles
    if (chartRef.current) { chartRef.current.remove(); chartRef.current = null }
    dayHLLinesRef.current    = []
    topRangeLinesRef.current = []
    todaySeriesRef.current   = null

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
      crosshair: { mode: 1 },
      rightPriceScale: { borderColor: '#2a2e39' },
      timeScale: {
        borderColor:    '#2a2e39',
        timeVisible:    true,
        secondsVisible: false,
        rightOffset:    8,
        fixLeftEdge:    true,
      },
    })
    chartRef.current = chart

    // ── Today's candles ──
    const todaySeries = chart.addCandlestickSeries({
      upColor:         '#26a69a',
      downColor:       '#ef5350',
      borderUpColor:   '#26a69a',
      borderDownColor: '#ef5350',
      wickUpColor:     '#26a69a',
      wickDownColor:   '#ef5350',
    })
    todaySeries.setData(
      data.todayCandles.map(c => ({
        time: toChartTime(c[0]), open: c[1], high: c[2], low: c[3], close: c[4],
      }))
    )
    todaySeriesRef.current = todaySeries

    // ── Next-day candles (muted palette) ──
    if (data.nextDayCandles?.length) {
      const nextSeries = chart.addCandlestickSeries({
        upColor:         '#0e6b5e',
        downColor:       '#7b2226',
        borderUpColor:   '#14b8a6',
        borderDownColor: '#f87171',
        wickUpColor:     '#14b8a6',
        wickDownColor:   '#f87171',
      })
      nextSeries.setData(
        data.nextDayCandles.map(c => ({
          time: toChartTime(c[0]), open: c[1], high: c[2], low: c[3], close: c[4],
        }))
      )
      if (data.nextDayCandles[0]) {
        nextSeries.setMarkers([{
          time:     toChartTime(data.nextDayCandles[0][0]),
          position: 'aboveBar',
          color:    '#4f8ef7',
          shape:    'arrowDown',
          text:     `Next Day  ${data.nextDate}`,
        }])
      }
    }

    // ── CPR ──
    if (data.cpr) {
      const { top, bottom, pivot } = data.cpr
      todaySeries.createPriceLine({ price: top,    color: '#f59e0b', lineWidth: 1, lineStyle: LineStyle.Dashed,  axisLabelVisible: true, title: `CPR Top  ₹${fmt(top)}`    })
      todaySeries.createPriceLine({ price: bottom, color: '#f59e0b', lineWidth: 1, lineStyle: LineStyle.Dashed,  axisLabelVisible: true, title: `CPR Bot  ₹${fmt(bottom)}` })
      todaySeries.createPriceLine({ price: pivot,  color: '#d97706', lineWidth: 1, lineStyle: LineStyle.Dotted,  axisLabelVisible: true, title: `Pivot  ₹${fmt(pivot)}`    })
    }

    // ── Prev-Day S/R ──
    if (data.prevDayHigh != null)
      todaySeries.createPriceLine({ price: data.prevDayHigh, color: '#ef4444', lineWidth: 2, lineStyle: LineStyle.Solid,        axisLabelVisible: true, title: `PD High  ₹${fmt(data.prevDayHigh)}`       })
    if (data.prevDayLow != null)
      todaySeries.createPriceLine({ price: data.prevDayLow,  color: '#22c55e', lineWidth: 2, lineStyle: LineStyle.Solid,        axisLabelVisible: true, title: `PD Low  ₹${fmt(data.prevDayLow)}`         })
    if (data.tenDayResistance != null)
      todaySeries.createPriceLine({ price: data.tenDayResistance, color: '#fb923c', lineWidth: 1, lineStyle: LineStyle.SparseDotted, axisLabelVisible: true, title: `10D Res  ₹${fmt(data.tenDayResistance)}` })
    if (data.tenDaySupport != null)
      todaySeries.createPriceLine({ price: data.tenDaySupport,    color: '#86efac', lineWidth: 1, lineStyle: LineStyle.SparseDotted, axisLabelVisible: true, title: `10D Sup  ₹${fmt(data.tenDaySupport)}`    })

    chart.timeScale().fitContent()

    const handleResize = () => {
      if (containerRef.current && chartRef.current)
        chartRef.current.applyOptions({ width: containerRef.current.clientWidth })
    }
    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
      if (chartRef.current) { chartRef.current.remove(); chartRef.current = null }
    }
  }, [data])

  // ── Overlay: Day High / Low ───────────────────────────────────────
  // Runs after the chart effect (React runs effects in definition order).
  // Uses todaySeriesRef so no chart rebuild is needed on checkbox toggle.
  useEffect(() => {
    const series = todaySeriesRef.current
    dayHLLinesRef.current.forEach(l => { try { series?.removePriceLine(l) } catch {} })
    dayHLLinesRef.current = []

    if (!showDayHL || !series || !data?.todayCandles?.length) return

    const dayHigh = Math.max(...data.todayCandles.map(c => c[2]))
    const dayLow  = Math.min(...data.todayCandles.map(c => c[3]))

    dayHLLinesRef.current.push(
      series.createPriceLine({ price: dayHigh, color: '#c084fc', lineWidth: 2, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true, title: `Day High  ₹${fmt(dayHigh)}` }),
      series.createPriceLine({ price: dayLow,  color: '#c084fc', lineWidth: 2, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true, title: `Day Low  ₹${fmt(dayLow)}`  }),
    )
  }, [showDayHL, data])

  // ── Overlay: Top 2 Price Zones ────────────────────────────────────
  useEffect(() => {
    const series = todaySeriesRef.current
    topRangeLinesRef.current.forEach(l => { try { series?.removePriceLine(l) } catch {} })
    topRangeLinesRef.current = []

    if (!showTopRanges || !series || !data?.todayCandles?.length) return

    const zones  = computeTopRanges(data.todayCandles, 2)
    const colors = ['#818cf8', '#a5b4fc']  // zone1 indigo-400, zone2 indigo-300

    zones.forEach((zone, i) => {
      topRangeLinesRef.current.push(
        series.createPriceLine({ price: zone.top,    color: colors[i], lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `Zone ${i + 1}▲  ₹${zone.top}  (${zone.count} candles)` }),
        series.createPriceLine({ price: zone.bottom, color: colors[i], lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `Zone ${i + 1}▼  ₹${zone.bottom}` }),
      )
    })
  }, [showTopRanges, data])

  const handleDateChange = e => {
    const d = e.target.value
    setSelectedDate(d)
    selectedDateRef.current = d
    fetchData(d)
  }

  const isLive = isMarketOpen()

  // Compute display values for legend (only when checked)
  const dayHigh  = showDayHL && data?.todayCandles?.length ? Math.max(...data.todayCandles.map(c => c[2])) : null
  const dayLow   = showDayHL && data?.todayCandles?.length ? Math.min(...data.todayCandles.map(c => c[3])) : null
  const topZones = showTopRanges && data?.todayCandles?.length ? computeTopRanges(data.todayCandles, 2) : []

  return (
    <div className="nc">

      {/* ── Header ── */}
      <div className="nc__header">
        <span className="nc__title">
          NIFTY 50 · 5-min Chart
          {isLive && <span className="nc__live-badge">● LIVE</span>}
        </span>
        <div className="nc__controls">
          <label className="nc__chk">
            <input type="checkbox" checked={showDayHL} onChange={e => setShowDayHL(e.target.checked)} />
            Day High/Low
          </label>
          <label className="nc__chk">
            <input type="checkbox" checked={showTopRanges} onChange={e => setShowTopRanges(e.target.checked)} />
            Top 2 Price Zones
          </label>
          {availableDates.length > 0 && (
            <select className="nc__date-select" value={selectedDate} onChange={handleDateChange} disabled={loading}>
              {availableDates.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          )}
          <button className="nc__refresh-btn" onClick={() => fetchData(selectedDate)} disabled={loading} title="Refresh">
            {loading ? '…' : '↺'}
          </button>
        </div>
      </div>

      {/* ── Legend ── */}
      {data && (
        <div className="nc__legend">
          {data.prevDayHigh != null && <span className="nc__leg nc__leg--res-pd">━ PD Resistance ₹{fmt(data.prevDayHigh)}</span>}
          {data.prevDayLow  != null && <span className="nc__leg nc__leg--sup-pd">━ PD Support ₹{fmt(data.prevDayLow)}</span>}
          {data.tenDayResistance != null && <span className="nc__leg nc__leg--res-10d">┄ 10D Resistance ₹{fmt(data.tenDayResistance)}</span>}
          {data.tenDaySupport    != null && <span className="nc__leg nc__leg--sup-10d">┄ 10D Support ₹{fmt(data.tenDaySupport)}</span>}
          {data.cpr && (
            <span className="nc__leg nc__leg--cpr">
              ┅ CPR ₹{fmt(data.cpr.bottom)} – ₹{fmt(data.cpr.top)} (Pivot ₹{fmt(data.cpr.pivot)})
            </span>
          )}
          {data.nextDayCandles?.length > 0 && (
            <span className="nc__leg nc__leg--next">▪ Next Day Preview {data.nextDate}</span>
          )}
          {dayHigh != null && (
            <span className="nc__leg nc__leg--dayhl">
              ╌ Day H ₹{fmt(dayHigh)} / L ₹{fmt(dayLow)}
            </span>
          )}
          {topZones.map((z, i) => (
            <span key={i} className={`nc__leg nc__leg--zone${i + 1}`}>
              ┤ Zone {i + 1}: ₹{z.bottom}–{z.top} ({z.count} candles)
            </span>
          ))}
        </div>
      )}

      {error   && <div className="nc__error">{error}</div>}
      {loading && !data && <div className="nc__loading">Loading NIFTY chart…</div>}

      <div ref={containerRef} className="nc__chart" />

      {data && (
        <div className="nc__footer">
          {data.prevDayClose != null && <>Prev Close: ₹{fmt(data.prevDayClose)}</>}
          {data.cpr && <>&ensp;·&ensp;Pivot: ₹{fmt(data.cpr.pivot)}&ensp;·&ensp;CPR: ₹{fmt(data.cpr.bottom)} – ₹{fmt(data.cpr.top)}</>}
          {data.nextDate && <>&ensp;·&ensp;Next trading day: {data.nextDate}</>}
          {isLive && <>&ensp;·&ensp;<span className="nc__footer-live">Auto-refreshes every 60s</span></>}
        </div>
      )}
    </div>
  )
}
