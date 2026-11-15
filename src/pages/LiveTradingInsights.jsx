import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import './LiveTradingInsights.css'
import { playAlarm, speakSymbol, speakNiftyMaTouch } from '../utils/alarm'
import RuleToggles, { rulesFromStorage, rulesToQuery } from '../components/RuleToggles'

const QUOTE_INTERVAL = 1_000
const QUOTE_CLOSED   = 60_000
const MA_INTERVAL    = 5 * 60_000

// ── NSE public holidays (update variable ones each year) ─────────────
// Fixed: Republic Day (Jan 26), Dr. Ambedkar Jayanti (Apr 14),
//        Maharashtra Day (May 1), Independence Day (Aug 15),
//        Gandhi Jayanti (Oct 2), Christmas (Dec 25)
// Variable: Mahashivratri, Holi, Eid, Good Friday, Ganesh Chaturthi,
//           Dussehra, Diwali, Gurunanak Jayanti — verify dates each year
const NSE_HOLIDAYS = {
  // ── 2025 ──
  '2025-02-26': 'Mahashivratri',
  '2025-03-14': 'Holi',
  '2025-03-31': 'Id-Ul-Fitr (Eid)',
  '2025-04-10': 'Shri Ram Navami',
  '2025-04-14': 'Dr. Baba Saheb Ambedkar Jayanti',
  '2025-04-18': 'Good Friday',
  '2025-05-01': 'Maharashtra Day',
  '2025-08-15': 'Independence Day',
  '2025-08-27': 'Ganesh Chaturthi',
  '2025-10-02': 'Gandhi Jayanti',
  '2025-10-21': 'Diwali — Laxmi Puja',
  '2025-10-22': 'Diwali — Balipratipada',
  '2025-11-05': 'Gurunanak Jayanti',
  '2025-12-25': 'Christmas',
  // ── 2026 ──
  '2026-01-26': 'Republic Day',
  '2026-02-17': 'Mahashivratri',
  '2026-03-03': 'Holi',
  '2026-03-20': 'Id-Ul-Fitr (Eid)',
  '2026-04-03': 'Good Friday',
  '2026-04-14': 'Dr. Baba Saheb Ambedkar Jayanti',
  '2026-05-01': 'Maharashtra Day',
  '2026-10-02': 'Gandhi Jayanti',
  '2026-10-20': 'Dussehra',
  '2026-11-10': 'Diwali — Balipratipada',
  '2026-11-24': 'Prakash Gurpurb Sri Guru Nanak Dev',
  '2026-12-25': 'Christmas',
}

// Special sessions on otherwise-closed days (weekends/holidays).
// start/end in IST minutes from midnight. F&O window used throughout.
const SPECIAL_SESSIONS = {
  '2026-11-08': { name: 'Muhurat Trading', start: 14 * 60 + 20, end: 15 * 60 + 40 }, // F&O: 2:20–3:40 PM
}

// ── IST helpers ──────────────────────────────────────────────────────
function istNow() { return new Date(Date.now() + 330 * 60000) }

// Returns { open: bool, reason: string|null, holiday: string|null }
function marketStatus() {
  const ist     = istNow()
  const dateStr = ist.toISOString().slice(0, 10)
  const special = SPECIAL_SESSIONS[dateStr]
  const m       = ist.getUTCHours() * 60 + ist.getUTCMinutes()
  if (special) {
    return m >= special.start && m < special.end
      ? { open: true,  reason: null,          holiday: null }
      : { open: false, reason: 'after-hours', holiday: null }
  }
  const day = ist.getUTCDay()
  if (day === 0 || day === 6) return { open: false, reason: 'weekend',  holiday: null }
  const holiday = NSE_HOLIDAYS[dateStr]
  if (holiday) return { open: false, reason: 'holiday', holiday }
  if (m < 555)  return { open: false, reason: 'pre-market',  holiday: null }
  if (m >= 930) return { open: false, reason: 'after-hours', holiday: null }
  return { open: true, reason: null, holiday: null }
}

function isMarketOpen() { return marketStatus().open }

function isWatchlistTime() {
  const ist     = istNow()
  const dateStr = ist.toISOString().slice(0, 10)
  const special = SPECIAL_SESSIONS[dateStr]
  const m       = ist.getUTCHours() * 60 + ist.getUTCMinutes()
  if (special) return m >= special.start && m < special.end
  const day = ist.getUTCDay()
  if (day === 0 || day === 6) return false
  if (NSE_HOLIDAYS[dateStr]) return false
  return m >= 555 && m < 900 // 9:15 AM – 3:00 PM IST
}

// ── Row class helper — candle pattern + 55MA position ────────────────
function rowClasses(...classes) { return classes.filter(Boolean).join(' ') }

function patternClass(sig) {
  return sig?.hhPattern ? 'row--hh' : sig?.llPattern ? 'row--ll' : ''
}

function ma55Class(sig) {
  if (sig?.aboveMa20 === true)  return 'row--above-ma55'
  if (sig?.aboveMa20 === false) return 'row--below-ma55'
  return ''
}

function pullbackClass(sig) {
  return (sig?.bullPullback || sig?.bearPullback) ? 'row--pullback' : ''
}

// ── localStorage hook ────────────────────────────────────────────────
function useLS(key, init, validate) {
  const [val, setVal] = useState(() => {
    try {
      const s = localStorage.getItem(key)
      if (s === null) return init
      const parsed = JSON.parse(s)
      if (validate && !validate(parsed)) { localStorage.removeItem(key); return init }
      return parsed
    }
    catch { return init }
  })
  const save = v => {
    setVal(v)
    try { v === null || v === '' ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(v)) } catch {}
  }
  return [val, save]
}

// ── Root ─────────────────────────────────────────────────────────────
export default function LiveTradingInsights() {
  const VIEWS = [
    { id: 'option-expiry',   label: 'Option Expiry'     },
  ]

  const [exitedToday, setExitedToday] = useState(() => {
    try {
      const s = JSON.parse(localStorage.getItem('lti_wl_exited_today') || 'null')
      if (!s) return {}
      const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
      return s.date === today ? (s.items || {}) : {}
    } catch { return {} }
  })

  const [view,        setView]        = useState('option-expiry')
  const [ruleToggles, setRuleToggles] = useState(rulesFromStorage)
  const [stocks,      setStocks]      = useState([])
  const [nifty,       setNifty]       = useState(null)
  const [maSignals,   setMaSignals]   = useState({})
  const [funds,       setFunds]       = useState(null)
  const [utilized,    setUtilized]    = useState(null)
  const [zkLossRuleEnabled,  setZkLossRuleEnabled]  = useLS('lti_zk_loss_rule', true)
  const [loading,     setLoading]     = useState(true)
  const [maLoading,   setMaLoading]   = useState(false)
  const [error,       setError]       = useState(null)
  const [lastUpdate,  setLastUpdate]  = useState(null)
  const [clockTime,   setClockTime]   = useState(new Date())
  const [marketOpen,  setMarketOpen]  = useState(isMarketOpen())

  const [zkDayNetPnl,  setZkDayNetPnl]  = useState(0)

  const effectiveFunds = funds ?? 0

  // ── Zerodha day net P&L — poll every 10 s ────────────────────────
  useEffect(() => {
    const check = async () => {
      try {
        const r = await fetch('/api/zerodha/day-activity')
        const d = await r.json()
        if (d.connected && d.positions) {
          const net = d.positions.reduce((s, p) => s + (p.pnl ?? 0), 0)
          setZkDayNetPnl(net)
        }
      } catch {}
    }
    check()
    const t = setInterval(check, 10_000)
    return () => clearInterval(t)
  }, [])

  // ── Reset zkDayNetPnl at midnight IST ─────────────────────────────
  const zkDateRef = useRef(istNow().toISOString().slice(0, 10))
  useEffect(() => {
    const t = setInterval(() => {
      const today = istNow().toISOString().slice(0, 10)
      if (today !== zkDateRef.current) {
        zkDateRef.current = today
        setZkDayNetPnl(0)
        allSymsRef.current = []
      }
    }, 60_000)
    return () => clearInterval(t)
  }, [])

  const zkLossExceeded          = effectiveFunds > 0 && zkDayNetPnl <= -(effectiveFunds * 0.05)
  const effectiveZkLossExceeded = zkLossRuleEnabled && zkLossExceeded

  // ── Market status — re-derived every second via clockTime ─────────
  const mktStatus  = useMemo(() => marketStatus(),    [clockTime])
  const wlActive   = useMemo(() => isWatchlistTime(), [clockTime])
  const wlActiveRef = useRef(isWatchlistTime())
  useEffect(() => { wlActiveRef.current = wlActive }, [wlActive])

  // ── Derived lists ──────────────────────────────────────────────────

  // ── Market-open ticker ─────────────────────────────────────────────
  useEffect(() => {
    const t = setInterval(() => setMarketOpen(isMarketOpen()), 30_000)
    return () => clearInterval(t)
  }, [])

  // ── Live IST clock ────────────────────────────────────────────────
  useEffect(() => {
    const t = setInterval(() => setClockTime(new Date()), 1_000)
    return () => clearInterval(t)
  }, [])

  // ── Quotes ────────────────────────────────────────────────────────
  const fetchQuotes = useCallback(async () => {
    try {
      const [qr, nr] = await Promise.all([
        fetch('/api/nifty50/quotes'),
        fetch('/api/nifty50/nifty-quote'),
      ])
      const [qd, nd] = await Promise.all([qr.json(), nr.json()])
      if (!qd.connected) { setError('Zerodha not connected — log in first.'); return }
      setStocks(qd.stocks || [])
      if (nd.nifty) setNifty(nd.nifty)
      setLastUpdate(new Date())
      setError(null)
    } catch (e) { setError('Network error: ' + e.message) }
    finally { setLoading(false) }
  }, [])

  useEffect(() => {
    fetchQuotes()
    const iv = marketOpen ? QUOTE_INTERVAL : QUOTE_CLOSED
    const t  = setInterval(fetchQuotes, iv)
    return () => clearInterval(t)
  }, [fetchQuotes, marketOpen])

  // ── User funds — poll every 2 s; refreshFunds() forces an immediate bypass ──
  const refreshFunds = useCallback((force = false) => {
    const url = force ? '/api/user/funds?force=1' : '/api/user/funds'
    fetch(url).then(r => r.json())
      .then(d => {
        if (d.funds    != null) setFunds(d.funds)
        if (d.utilized != null) setUtilized(d.utilized)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshFunds()
    const t = setInterval(refreshFunds, 2_000)
    return () => clearInterval(t)
  }, [refreshFunds])

  // ── MA signals ────────────────────────────────────────────────────
  const ruleTogglesRef = useRef(ruleToggles)
  useEffect(() => { ruleTogglesRef.current = ruleToggles }, [ruleToggles])

  const fetchMaSignals = useCallback(async (syms) => {
    if (!syms) return
    setMaLoading(true)
    try {
      const d = await fetch(`/api/nifty50/ma-signals?symbols=${encodeURIComponent(syms)}&${rulesToQuery(ruleTogglesRef.current)}`).then(r => r.json())
      if (d.signals) setMaSignals(prev => ({ ...prev, ...d.signals }))
    } catch {}
    finally { setMaLoading(false) }
  }, [])

  // ── Per-view polling ───────────────────────────────────────────────

  // ── All-stocks MA signals: initial load + background refresh (powers watchlist badge)
  const allSymsRef = useRef([])
  useEffect(() => {
    if (!wlActive || !stocks.length || allSymsRef.current.length) return
    allSymsRef.current = stocks.map(s => s.symbol)
    const syms = allSymsRef.current
    for (let i = 0; i < syms.length; i += 10)
      fetchMaSignals(syms.slice(i, i + 10).join(','))
  }, [stocks, fetchMaSignals, wlActive])

  // Re-fetch all signals when rule toggles change
  useEffect(() => {
    if (!wlActive || !allSymsRef.current.length) return
    setMaSignals({})
    const syms = allSymsRef.current
    for (let i = 0; i < syms.length; i += 10)
      fetchMaSignals(syms.slice(i, i + 10).join(','))
  }, [ruleToggles, fetchMaSignals, wlActive]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const t = setInterval(() => {
      if (!wlActiveRef.current) return
      const syms = allSymsRef.current
      if (!syms.length) return
      for (let i = 0; i < syms.length; i += 10)
        fetchMaSignals(syms.slice(i, i + 10).join(','))
    }, MA_INTERVAL)
    return () => clearInterval(t)
  }, [fetchMaSignals])

  // Persist exitedToday to localStorage whenever it changes
  useEffect(() => {
    try {
      const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
      localStorage.setItem('lti_wl_exited_today', JSON.stringify({ date: today, items: exitedToday }))
    } catch {}
  }, [exitedToday])

  // NIFTY index MA signal — always fetched regardless of view
  useEffect(() => {
    fetchMaSignals('NIFTY')
    const t = setInterval(() => fetchMaSignals('NIFTY'), MA_INTERVAL)
    return () => clearInterval(t)
  }, [fetchMaSignals])

  // NIFTY MA touch callout — speak when 20MA or 55MA touch time changes
  const niftyMaTouchRef = useRef(null)
  useEffect(() => {
    const sig     = maSignals['NIFTY']
    const touch20 = sig?.lastTouchTime   ?? null
    const touch55 = sig?.last55TouchTime ?? null

    if (niftyMaTouchRef.current === null) {
      niftyMaTouchRef.current = { touch20, touch55 }
      return
    }

    const prev = niftyMaTouchRef.current
    if (touch20 && touch20 !== prev.touch20) {
      speakNiftyMaTouch('20')
    } else if (touch55 && touch55 !== prev.touch55) {
      speakNiftyMaTouch('55')
    }
    niftyMaTouchRef.current = { touch20, touch55 }
  }, [maSignals['NIFTY']?.lastTouchTime, maSignals['NIFTY']?.last55TouchTime]) // eslint-disable-line react-hooks/exhaustive-deps

  // 1-minute fast refresh for stocks currently in the watchlist so pullback
  // detection (and therefore BUY signals) lag by at most ~1 minute after
  // the pullback candle closes, rather than the full 5-minute background cycle.
  const wlSymsStr = useMemo(() => {
    if (!wlActive) return ''
    return stocks
      .filter(s => { const sig = maSignals[s.symbol]; return !!(sig?.clearBullTrend || sig?.clearBearTrend) })
      .map(s => s.symbol)
      .join(',')
  }, [stocks, maSignals, wlActive])

  useEffect(() => {
    if (!wlSymsStr) return
    const t = setInterval(() => fetchMaSignals(wlSymsStr), 60_000)
    return () => clearInterval(t)
  }, [wlSymsStr, fetchMaSignals])


  const watchlistCount = useMemo(() =>
    !wlActive ? 0 : stocks.filter(s => {
      const sig = maSignals[s.symbol]
      return !!(sig?.clearBullTrend || sig?.clearBearTrend)
    }).length,
  [stocks, maSignals, wlActive])

  // ── Render ─────────────────────────────────────────────────────────
  return (
    <div className="lti">
      <div className="lti__header">
        <span className="lti__title">Live Trading Insights</span>
        <div className="lti__tabs">
          {VIEWS.map(v => {
            const isWL    = v.id === 'watchlist'
            const hasAlert = isWL && watchlistCount > 0
            return (
              <button
                key={v.id}
                className={`lti__tab ${view === v.id ? 'lti__tab--active' : ''} ${hasAlert ? 'lti__tab--alert' : ''}`}
                onClick={() => setView(v.id)}
              >
                {v.label}{hasAlert ? ` (${watchlistCount})` : ''}
              </button>
            )
          })}
        </div>
        <span className={`mkt-badge ${marketOpen ? 'mkt-badge--open' : 'mkt-badge--closed'}`}>
          {marketOpen ? '● LIVE' : '○ CLOSED'}
        </span>
        <span className="lti__refresh">
          {(loading || maLoading) && <span className="lti__spinner" />}
          {clockTime.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
        </span>
      </div>

      {error && <div className="lti__error">{error}</div>}
      {loading && !stocks.length && <div className="lti__loading">Loading NIFTY50 data…</div>}

      {view === 'option-expiry' && <OptionExpiryStrategyView />}

      {(effectiveZkLossExceeded || !mktStatus.open) && (
        <div className="lti__bottom-bars">
          {effectiveZkLossExceeded && (
            <div className="lti__bottom-bar lti__bottom-bar--loss">
              <span className="lti__bottom-bar-icon">🚫</span>
              <span className="lti__bottom-bar-msg">
                No more trades for today — 5% daily loss limit reached
                {zkDayNetPnl < 0 && ` (₹${Math.abs(Math.round(zkDayNetPnl)).toLocaleString('en-IN')} loss in Zerodha)`}
              </span>
            </div>
          )}
          {!mktStatus.open && (
            <div className="lti__bottom-bar lti__bottom-bar--mkt">
              <span className="lti__bottom-bar-icon">⏸</span>
              <span className="lti__bottom-bar-msg">
                {mktStatus.reason === 'weekend'    && 'No trading — Weekend'}
                {mktStatus.reason === 'holiday'    && `No trading — NSE Public Holiday: ${mktStatus.holiday}`}
                {mktStatus.reason === 'pre-market' && 'No trading — Out of trading hours  ·  Market opens 9:15 AM IST'}
                {mktStatus.reason === 'after-hours'&& 'No trading — Out of trading hours  ·  Market closed at 3:30 PM IST'}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════
// WATCHLIST
// ═══════════════════════════════════════════════════════════════════
const fmtExpiry = iso => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })

function WatchlistRow({ stock, sig, opt, trend, funds, lotMode, activeSymbol, buyBlocked, marketClosed, onTradeClose, onTradeOpen, onTradeEnd, onTimelineEvent, refreshFunds, onTradeModal, zkPositions, zkNfoOrders, stickyEntry, buySignalTime, onBuySignal, ma1m }) {
  const sym              = stock.symbol
  const optType          = trend === 'bullish' ? 'CE' : 'PE'
  const optPremium       = opt ? (trend === 'bullish' ? opt.otm1CePremium       : opt.otm1PePremium)       : null
  const optStrike        = opt ? (trend === 'bullish' ? opt.otm1CeStrike        : opt.otm1PeStrike)        : null
  const optTradingsymbol = opt ? (trend === 'bullish' ? opt.otm1CeTradingsymbol : opt.otm1PeTradingsymbol) : null
  const lotSize          = opt?.lotSize ?? 1
  const numLots          = lotMode === '1lot'
    ? 1
    : (funds > 0 && optPremium > 0 && lotSize > 0)
      ? Math.max(0, Math.floor(funds * (lotMode / 100) / (optPremium * lotSize))) : 0

  const [trade,      setTrade]      = useLS(`lti_wl_trade_${sym}`, null, v => {
    if (!v?.buyTime) return true
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
    return new Date(v.buyTime).toISOString().slice(0, 10) === today
  })
  const [livePnl,    setLivePnl]    = useState(null)
  const [orderError, setOrderError] = useState(null)
  const [ordering,   setOrdering]   = useState(false)
  const [pbEnabledAt, setPbEnabledAt] = useState(null)

  const tradeRef       = useRef(trade)
  const stockRef       = useRef(stock)
  const optRef         = useRef(opt)
  const sigRef         = useRef(sig)
  const onCloseRef     = useRef(onTradeClose)
  const onTradeOpenRef = useRef(onTradeOpen)
  const onTradeEndRef  = useRef(onTradeEnd)
  const onBuySignalRef = useRef(onBuySignal)
  useEffect(() => { tradeRef.current    = trade },         [trade])
  useEffect(() => { stockRef.current    = stock },         [stock])
  useEffect(() => { optRef.current      = opt },           [opt])
  useEffect(() => { sigRef.current      = sig },           [sig])
  useEffect(() => { onCloseRef.current  = onTradeClose },  [onTradeClose])
  useEffect(() => { onTradeOpenRef.current = onTradeOpen }, [onTradeOpen])
  useEffect(() => { onTradeEndRef.current  = onTradeEnd },  [onTradeEnd])
  useEffect(() => { onBuySignalRef.current = onBuySignal }, [onBuySignal])

  // Reset when a new pullback starts (buy signal goes false after having been true, or level changes)
  useEffect(() => {
    const level = trend === 'bullish' ? (sig?.bullPullbackHigh ?? null) : (sig?.bearPullbackLow ?? null)
    if (level !== pbPrevLevelRef.current) {
      pbPrevLevelRef.current = level
      pbPrevReadyRef.current = false
      setPbEnabledAt(null)
    }
  }, [sig?.bullPullbackHigh, sig?.bearPullbackLow, sig?.bullBuySignal, sig?.bearBuySignal, trend])

  // Record timestamp the first moment LTP breaks the pullback level
  useEffect(() => {
    const ready = (trend === 'bullish' && sig?.bullBuySignal === true)
               || (trend === 'bearish' && sig?.bearBuySignal === true)
    if (ready && !pbPrevReadyRef.current) {
      setPbEnabledAt(new Date().toISOString())
      if (!tradeRef.current?.inTrade) {
        speakSymbol(sym)
        onBuySignalRef.current?.(sym)
      }
    }
    pbPrevReadyRef.current = ready
  }, [sig?.bullBuySignal, sig?.bearBuySignal, trend])

  const onTradeModalRef = useRef(onTradeModal)
  useEffect(() => { onTradeModalRef.current = onTradeModal }, [onTradeModal])

  // ── Pullback entry timestamp tracking ────────────────────────────
  const pbPrevLevelRef = useRef(null)
  const pbPrevReadyRef = useRef(false)

  const zkNfoOrdersRef = useRef(zkNfoOrders)
  useEffect(() => { zkNfoOrdersRef.current = zkNfoOrders }, [zkNfoOrders])

  // Live position qty ref — checked before every app-initiated sell to prevent shorts
  const zkPositionsRef = useRef(zkPositions)
  useEffect(() => { zkPositionsRef.current = zkPositions }, [zkPositions])

  const onTimelineEventRef = useRef(onTimelineEvent)
  useEffect(() => { onTimelineEventRef.current = onTimelineEvent }, [onTimelineEvent])
  const buyTimeRef = useRef(null)

  // ── Zerodha position sync (runs every 2s via zkPositions prop) ────

  // 1. Detect manual close: trade opened via app but closed on Zerodha
  useEffect(() => {
    const tr = tradeRef.current
    if (!tr?.inTrade || !tr?.tradingsymbol) return
    const pos = zkPositions?.[tr.tradingsymbol]
    if (pos === undefined) return           // symbol not in positions map yet
    if ((pos.quantity ?? 0) !== 0) return   // still open — nothing to do

    // Use actual Zerodha fill price when available (more accurate than cached LTP)
    const fillPrice   = zkNfoOrdersRef.current?.[tr.tradingsymbol]?.sellFillPrice
    const exitPremium = fillPrice ?? pos.lastPrice ?? tr.buyOptionPremium ?? 0
    const pnlPct = tr.buyOptionPremium > 0
      ? parseFloat(((exitPremium - tr.buyOptionPremium) / tr.buyOptionPremium * 100).toFixed(2)) : 0
    const pnlAbs = parseFloat(((exitPremium - tr.buyOptionPremium) * tr.numLots * (tr.lotSize ?? 1)).toFixed(2))
    onCloseRef.current?.({
      sym, optType: tr.trend === 'bullish' ? 'CE' : 'PE',
      strike: tr.optStrike, buyTime: tr.buyTime,
      lots: tr.numLots, lotSize: tr.lotSize, units: tr.numLots * tr.lotSize,
      buyPremium: tr.buyOptionPremium, sellTime: new Date().toISOString(),
      exitPremium, pnlPct, pnlAbs, exitReason: 'manual',
    })
    onTradeEndRef.current?.(pnlAbs)
    onTradeModalRef.current?.({
      kind: 'sell', sym,
      optType: tr.trend === 'bullish' ? 'CE' : 'PE',
      strike: tr.optStrike, tradingsymbol: tr.tradingsymbol,
      numLots: tr.numLots, lotSize: tr.lotSize, units: tr.numLots * tr.lotSize,
      buyPremium: tr.buyOptionPremium, exitPremium,
      pnlAbs, pnlPct, exitReason: 'manual',
      time: new Date().toISOString(),
    })
    onTimelineEventRef.current?.({
      id: Date.now() + Math.random(),
      tradeKey: `${sym}_${tr.buyTime ?? buyTimeRef.current}`,
      time: new Date().toISOString(), type: 'sell', sym,
      optType: tr.trend === 'bullish' ? 'CE' : 'PE',
      strike: tr.optStrike, tradingsymbol: tr.tradingsymbol,
      exitPremium, pnlAbs, pnlPct, reason: 'manual',
    })
    buyTimeRef.current = null
    const next = { ...tr, inTrade: false, exitPnl: pnlAbs }
    setTrade(next); tradeRef.current = next
    setLivePnl(null)
    refreshFunds?.(true)
  }, [zkPositions]) // eslint-disable-line react-hooks/exhaustive-deps

  // 2. Detect manual open: open NFO position in Zerodha not yet tracked by app
  useEffect(() => {
    const tr = tradeRef.current
    if (tr?.inTrade) return  // already tracking a trade for this sym

    if (!zkPositions) return
    const entry = Object.entries(zkPositions).find(([ts, pos]) => {
      if ((pos?.quantity ?? 0) === 0) return false
      if (!ts.startsWith(sym)) return false
      const c = ts[sym.length]
      return c >= '0' && c <= '9'  // next char is expiry year digit
    })
    if (!entry) return

    const [ts, pos] = entry
    const detectedType   = ts.includes('CE') ? 'CE' : 'PE'
    const detectedTrend  = detectedType === 'CE' ? 'bullish' : 'bearish'
    const strikeMatch    = ts.match(/(\d+)(CE|PE)$/)
    const detectedStrike = strikeMatch ? parseInt(strikeMatch[1]) : null
    const lotSz      = optRef.current?.lotSize ?? 1
    const qty        = Math.abs(pos.quantity ?? 0)
    const lots       = lotSz > 0 ? Math.round(qty / lotSz) : 1
    const buyPremium = pos.dayBuyPrice > 0 ? pos.dayBuyPrice : (pos.lastPrice ?? 0)

    const next = {
      inTrade: true, numLots: lots, trend: detectedTrend,
      buyOptionPremium: buyPremium, buyPremiumConfirmed: true,
      exitPnl: null,
      buyTime: new Date().toISOString(),
      optStrike: detectedStrike, lotSize: lotSz,
      tradingsymbol: ts, orderId: null, isManual: true,
    }
    setTrade(next); tradeRef.current = next
    buyTimeRef.current = next.buyTime
    onTimelineEventRef.current?.({
      id: Date.now() + Math.random(),
      tradeKey: `${sym}_${next.buyTime}`,
      time: next.buyTime, type: 'buy', sym,
      optType: detectedType, strike: detectedStrike,
      tradingsymbol: ts, premium: buyPremium,
      lots, units: lots * lotSz, isManual: true,
    })
    setLivePnl(0)
    onTradeOpenRef.current?.(sym)
  }, [zkPositions]) // eslint-disable-line react-hooks/exhaustive-deps

  // 3. Reconcile app-initiated buy premium with actual Zerodha fill price (arrives ≤2s after BUY)
  useEffect(() => {
    const tr = tradeRef.current
    if (!tr?.inTrade || tr.isManual || tr.buyPremiumConfirmed || !tr.tradingsymbol) return
    const pos = zkPositions?.[tr.tradingsymbol]
    if (!pos || !(pos.dayBuyPrice > 0)) return
    const updated = { ...tr, buyOptionPremium: pos.dayBuyPrice, buyPremiumConfirmed: true }
    setTrade(updated)
    tradeRef.current = updated
  }, [zkPositions]) // eslint-disable-line react-hooks/exhaustive-deps

  // Live P&L tracking — runs every second
  useEffect(() => {
    const iv = setInterval(() => {
      const tr = tradeRef.current
      if (!tr?.inTrade) return
      const curOpt  = optRef.current
      const curPrem = tr.trend === 'bullish' ? curOpt?.otm1CePremium : curOpt?.otm1PePremium
      if (curPrem == null) return
      const pnl = parseFloat(((curPrem - tr.buyOptionPremium) * tr.numLots * (curOpt?.lotSize ?? 1)).toFixed(2))
      setLivePnl(pnl)
    }, 1_000)
    return () => clearInterval(iv)
  }, []) // intentionally empty — all reads go through refs

  const handleBuy = async () => {
    if (!opt || optPremium == null || numLots === 0 || !optTradingsymbol) return
    // Guard: check Zerodha positions live — if an open position already exists for
    // this underlying, block the buy to prevent creating an untracked double position.
    const hasOpenZkPos = zkPositionsRef.current && Object.entries(zkPositionsRef.current).some(([ts, pos]) => {
      if ((pos?.quantity ?? 0) === 0) return false
      if (!ts.startsWith(sym)) return false
      const c = ts[sym.length]
      return c >= '0' && c <= '9'
    })
    if (hasOpenZkPos) {
      setOrderError('Open position already exists in Zerodha — wait for app to sync (up to 2s)')
      return
    }
    setOrdering(true); setOrderError(null)
    try {
      const r = await fetch('/api/orders/place', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradingsymbol: optTradingsymbol, exchange: 'NFO',
          transaction_type: 'BUY', quantity: numLots * lotSize, product: 'NRML',
        }),
      })
      const d = await r.json()
      if (!d.orderId) {
        const msg = d.error || 'Order failed'
        setOrderError(msg)
        onTradeModalRef.current?.({ kind: 'error', action: 'BUY', sym, optType, strike: optStrike, errorMsg: msg })
        return
      }
      const buyTime = new Date().toISOString()
      const next = {
        inTrade: true, numLots, trend,
        buyOptionPremium: optPremium, buyPremiumConfirmed: false,
        exitPnl: null,
        buyTime, optStrike, lotSize, tradingsymbol: optTradingsymbol,
        orderId: d.orderId,
      }
      setTrade(next); tradeRef.current = next
      buyTimeRef.current = buyTime
      onTimelineEventRef.current?.({
        id: Date.now() + Math.random(),
        tradeKey: `${sym}_${buyTime}`,
        time: buyTime, type: 'buy', sym,
        optType, strike: optStrike,
        tradingsymbol: optTradingsymbol,
        premium: optPremium, lots: numLots, units: numLots * lotSize,
        isManual: false,
      })
      setLivePnl(0)
      onTradeOpenRef.current?.(sym)
      refreshFunds?.(true)
      onTradeModalRef.current?.({
        kind: 'buy', sym, optType, strike: optStrike,
        tradingsymbol: optTradingsymbol,
        numLots, lotSize, units: numLots * lotSize,
        premium: optPremium, time: buyTime,
      })
    } catch (e) {
      setOrderError(e.message)
      onTradeModalRef.current?.({ kind: 'error', action: 'BUY', sym, optType, strike: optStrike, errorMsg: e.message })
    }
    finally { setOrdering(false) }
  }


  const inTrade       = trade?.inTrade ?? false
  const displayPnl    = inTrade ? livePnl : (trade?.exitPnl ?? null)
  const pnlClass      = displayPnl != null ? (displayPnl >= 0 ? 'up' : 'dn') : ''
  // While in trade, freeze strike/type at what was actually bought
  const displayStrike  = inTrade && trade?.optStrike  != null ? trade.optStrike  : optStrike
  const displayOptType = inTrade && trade?.trend       != null
    ? (trade.trend === 'bullish' ? 'CE' : 'PE') : optType
  const pctToMa      = (stock.ltp - sig.ma20) / sig.ma20 * 100
  const pctToMa55_5m = sig.ma55 ? Math.abs((stock.ltp - sig.ma55) / sig.ma55 * 100) : null
  const pctToMa20_1m = ma1m?.ma20 ? Math.abs((stock.ltp - ma1m.ma20) / ma1m.ma20 * 100) : null
  const pctToMa55_1m = ma1m?.ma55 ? Math.abs((stock.ltp - ma1m.ma55) / ma1m.ma55 * 100) : null
  const nearAnyMa    = !marketClosed && (
    (sig.ma20 && Math.abs(pctToMa) <= 0.25)
    || (pctToMa55_5m != null && pctToMa55_5m <= 0.25)
    || (pctToMa20_1m != null && pctToMa20_1m <= 0.25)
    || (pctToMa55_1m != null && pctToMa55_1m <= 0.25)
  )
  const pctFromBuy = inTrade && trade.buyOptionPremium > 0 && optPremium != null
    ? parseFloat(((optPremium - trade.buyOptionPremium) / trade.buyOptionPremium * 100).toFixed(2))
    : null
  const isHeld     = false
  const touchTime  = sig.lastTouchTime
    ? new Date(sig.lastTouchTime).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '—'

  // ── Pullback breakout state ───────────────────────────────────────
  const bullPbHigh      = sig.bullPullbackHigh ?? null
  const bearPbLow       = sig.bearPullbackLow  ?? null
  const sigLastClose    = sig.lastClose        ?? null
  // const bullPbAllowed   = sig.bullPullbackAllowed !== false  // gap filter disabled
  // const bearPbAllowed   = sig.bearPullbackAllowed !== false
  const bullBuyReady    = sig.clearBullTrend && trend === 'bullish' && sig.bullBuySignal === true
  const bearBuyReady    = sig.clearBearTrend && trend === 'bearish' && sig.bearBuySignal === true
  const pbBuyReady      = bullBuyReady || bearBuyReady
  const isInAnyPullback = (trend === 'bullish' && sig.bullPullback === true) || (trend === 'bearish' && sig.bearPullback === true)
  const pbGapTooWide    = false  // gap filter disabled
  const showBuyBtn      = pbBuyReady || !isInAnyPullback

  const rowBg    = pbBuyReady ? 'row--pb-entry' : (isInAnyPullback ? 'row--pullback' : (trend === 'bullish' ? 'row--bull' : 'row--bear'))
  const isFlash  = buySignalTime > 0 && Date.now() - buySignalTime < 10_000
  const cls      = rowClasses(rowBg, ma55Class(sig), inTrade ? 'row--in-trade' : '', isFlash ? 'row--buy-flash' : '', nearAnyMa ? 'row--near-ma' : '')

  return (
    <tr className={cls}>
      <td className="td-sym">{sym}</td>
      <td className="td-ltp">₹{fmt(stock.ltp)}</td>
      <td className={stock.pctChange >= 0 ? 'up' : 'dn'}>{stock.pctChange >= 0 ? '+' : ''}{stock.pctChange.toFixed(2)}%</td>
      <td><TrendBadge trend={trend} /></td>
      <td>{sig.rvolSpike ? <span className="rvol-spike" title="Relative volume ≥2× historical avg occurred today">RVOL ✓</span> : <span className="vol-none">—</span>}</td>
      <td className={Math.abs(pctToMa) < 0.25 ? 'near' : ''}>
        {pctToMa >= 0 ? '+' : ''}{pctToMa.toFixed(2)}%
        {isHeld && <span className="wl__held-badge">HELD</span>}
      </td>
      <td className="col-touch">
        <span className={`touch touch--${sig.lastTouchColor || 'grey'}`}>{touchTime}</span>
      </td>
      <td className="col-opt">
        {displayStrike != null
          ? <span className={`opt-badge opt-badge--${displayOptType.toLowerCase()}`}>{displayStrike} {displayOptType}</span>
          : '—'}
      </td>
      <td className="col-opt">
        {optPremium != null ? `₹${fmt(optPremium)}` : opt ? '—' : <span className="lti__spinner" />}
      </td>
      {/* BUY / SELL */}
      <td className="col-trade">
        {!inTrade
          ? <>
              {showBuyBtn
                ? <button className="wl__btn wl__btn--buy" onClick={handleBuy}
                    disabled={optPremium == null || numLots === 0 || !optTradingsymbol || ordering || (activeSymbol !== null && activeSymbol !== sym) || buyBlocked || marketClosed}>
                    {ordering ? <span className="lti__spinner" /> : 'BUY'}
                  </button>
                : pbGapTooWide
                  ? <span className="wl__pb-reject">
                      Gap wide
                      {(trend === 'bullish' ? sig.lastCompletedBullGap : sig.lastCompletedBearGap) != null &&
                        <span className="wl__pb-reject-sub">
                          &nbsp;≤₹{((trend === 'bullish' ? sig.lastCompletedBullGap : sig.lastCompletedBearGap) * 1.10).toFixed(1)}
                        </span>
                      }
                    </span>
                  : isInAnyPullback && <span className="wl__pb-wait">{trend === 'bullish' ? '↑ Break >' : '↓ Break <'}&nbsp;{trend === 'bullish' ? bullPbHigh : bearPbLow}</span>
              }
              {pbEnabledAt && (
                <div className="wl__pb-time">
                  {new Date(pbEnabledAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </div>
              )}
            </>
          : <span className="wl__active-badge">ACTIVE</span>
        }
        {orderError && <div className="wl__order-err">{orderError}</div>}
      </td>
      <td className="col-trade">{trade?.buyOptionPremium != null ? `₹${fmt(trade.buyOptionPremium)}` : '—'}</td>
      <td className={`col-chg ${pctFromBuy != null ? (pctFromBuy >= 0 ? 'up' : 'dn') : ''}`}>
        {pctFromBuy != null ? `${pctFromBuy >= 0 ? '+' : ''}${pctFromBuy.toFixed(2)}%` : '—'}
      </td>
      <td className={`col-trade col-pnl ${pnlClass}`}>
        {displayPnl != null ? `${displayPnl >= 0 ? '+' : ''}₹${Math.abs(displayPnl).toLocaleString('en-IN')}` : '—'}
      </td>
    </tr>
  )
}

const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

// ═══════════════════════════════════════════════════════════════════
// TRADE MODAL
// ═══════════════════════════════════════════════════════════════════
const EXIT_REASON_LABEL = { manual: 'Zerodha Exit' }

function TradeModal({ modal, onClose }) {
  const [secs, setSecs] = useState(5)

  useEffect(() => {
    if (!modal || modal.kind === 'error') return
    setSecs(5)
    const t = setInterval(() => {
      setSecs(s => {
        if (s <= 1) { clearInterval(t); onClose(); return 0 }
        return s - 1
      })
    }, 1000)
    return () => clearInterval(t)
  }, [modal]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!modal) return null

  const isBuy  = modal.kind === 'buy'
  const isSell = modal.kind === 'sell'
  const isErr  = modal.kind === 'error'
  const accent = isErr ? '#ef4444' : isBuy ? '#22c55e' : '#4f8ef7'
  const icon   = isErr ? '❌' : '✅'
  const title  = isErr
    ? `Order Failed — ${modal.action ?? ''}`
    : isBuy ? 'Order Placed — BUY' : 'Order Executed — SELL'
  const pnlPos = (modal.pnlAbs ?? 0) >= 0

  const fmtTime = iso => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

  return (
    <div className="tmodal__overlay" onClick={onClose}>
      <div className="tmodal" style={{ borderTopColor: accent }} onClick={e => e.stopPropagation()}>

        <div className="tmodal__header">
          <span className="tmodal__icon">{icon}</span>
          <span className="tmodal__title" style={{ color: accent }}>{title}</span>
          <button className="tmodal__x" onClick={onClose}>✕</button>
        </div>

        <div className="tmodal__body">
          <div className="tmodal__row"><span className="tmodal__key">Symbol</span><span className="tmodal__val">{modal.sym}</span></div>
          <div className="tmodal__row">
            <span className="tmodal__key">Option</span>
            <span className="tmodal__val">
              {modal.strike != null ? `${modal.strike} ` : ''}
              <span className={`opt-badge opt-badge--${(modal.optType || '').toLowerCase()}`}>{modal.optType}</span>
            </span>
          </div>

          {!isErr && <>
            <div className="tmodal__row">
              <span className="tmodal__key">Lots</span>
              <span className="tmodal__val">{modal.numLots} lot{modal.numLots !== 1 ? 's' : ''} · {modal.units} units · {modal.lotSize} units/lot</span>
            </div>
            {isBuy && <>
              <div className="tmodal__row"><span className="tmodal__key">Buy Premium</span><span className="tmodal__val">₹{fmt(modal.premium)}</span></div>
              <div className="tmodal__row"><span className="tmodal__key">Buy Time</span><span className="tmodal__val">{fmtTime(modal.time)}</span></div>
            </>}
            {isSell && <>
              <div className="tmodal__row"><span className="tmodal__key">Buy @</span><span className="tmodal__val">₹{fmt(modal.buyPremium)}</span></div>
              <div className="tmodal__row"><span className="tmodal__key">Exit @</span><span className="tmodal__val">₹{fmt(modal.exitPremium)}</span></div>
              <div className={`tmodal__row tmodal__row--pnl ${pnlPos ? 'up' : 'dn'}`}>
                <span className="tmodal__key">P&amp;L</span>
                <span className="tmodal__val">
                  {pnlPos ? '+' : ''}₹{Math.abs(Math.round(modal.pnlAbs)).toLocaleString('en-IN')}
                  &ensp;({pnlPos ? '+' : ''}{modal.pnlPct?.toFixed(2)}%)
                </span>
              </div>
              <div className="tmodal__row"><span className="tmodal__key">Exit Reason</span><span className="tmodal__val">{EXIT_REASON_LABEL[modal.exitReason] ?? modal.exitReason}</span></div>
              <div className="tmodal__row"><span className="tmodal__key">Exit Time</span><span className="tmodal__val">{fmtTime(modal.time)}</span></div>
            </>}
          </>}

          {isErr && (
            <div className="tmodal__row tmodal__row--err">
              <span className="tmodal__key">Error</span>
              <span className="tmodal__val">{modal.errorMsg}</span>
            </div>
          )}
        </div>

        <div className="tmodal__footer">
          {!isErr && (
            <div className="tmodal__progress">
              <div className="tmodal__progress-bar" style={{ width: `${(secs / 5) * 100}%`, background: accent }} />
            </div>
          )}
          <button className="tmodal__close-btn" onClick={onClose}>
            {isErr ? 'Close' : `Close (${secs}s)`}
          </button>
        </div>

      </div>
    </div>
  )
}


function NiftyWatchlistRow({ nifty, sig, maLoading }) {
  if (!nifty) return null
  const trend      = sig?.clearBullTrend ? 'bullish' : sig?.clearBearTrend ? 'bearish' : null
  const inPullback = trend === 'bullish' ? !!sig?.bullPullback : trend === 'bearish' ? !!sig?.bearPullback : false
  const buySignal  = trend === 'bullish'
    ? sig?.bullBuySignal === true
    : trend === 'bearish'
    ? sig?.bearBuySignal === true
    : false
  const pctToMa   = sig?.ma20 ? ((nifty.ltp - sig.ma20) / sig.ma20 * 100) : null
  const touchTime  = sig?.lastTouchTime
    ? new Date(sig.lastTouchTime).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '—'
  const rowClass = ['wl__nifty-row',
    buySignal    ? 'row--pb-entry'
    : inPullback ? 'row--pullback'
    : trend === 'bullish' ? 'row--bull'
    : trend === 'bearish' ? 'row--bear'
    : ''
  ].filter(Boolean).join(' ')

  return (
    <tr className={rowClass}>
      <td>
        <span className="wl__nifty-row-sym">NIFTY 50</span>
        <span className="wl__nifty-row-idx">INDEX</span>
      </td>
      <td className="td-ltp">₹{fmt(nifty.ltp)}</td>
      <td className={nifty.pctChange >= 0 ? 'up' : 'dn'}>{nifty.pctChange >= 0 ? '+' : ''}{nifty.pctChange?.toFixed(2)}%</td>
      <td><TrendBadge trend={trend || 'neutral'} /></td>
      <td>{sig?.rvolSpike ? <span className="rvol-spike" title="NIFTY: relative volume ≥2× historical avg occurred today">RVOL ✓</span> : <span className="vol-none">—</span>}</td>
      <td>
        {pctToMa != null
          ? <span className={Math.abs(pctToMa) < 0.25 ? 'near' : ''}>{pctToMa >= 0 ? '+' : ''}{pctToMa.toFixed(2)}%</span>
          : maLoading ? <span className="lti__spinner" /> : '—'}
      </td>
      <td className="col-touch">
        <span className={`touch touch--${sig?.lastTouchColor || 'grey'}`}>{touchTime}</span>
      </td>
      <td className="col-opt">—</td>
      <td className="col-opt">—</td>
      <td className="col-trade">
        {buySignal
          ? <span className="wl__pb-wait">★ BUY</span>
          : inPullback
          ? <span className="wl__pb-wait">{trend === 'bullish' ? '↑ Break >' : '↓ Break <'}&nbsp;{(trend === 'bullish' ? sig.bullPullbackHigh : sig.bearPullbackLow)?.toFixed(2)}</span>
          : '—'}
      </td>
      <td className="col-trade">—</td>
      <td className="col-chg">—</td>
      <td className="col-trade">—</td>
    </tr>
  )
}

function WatchlistView({ nifty, stocks, maSignals, maLoading, funds, utilized, refreshFunds, marketClosed, zkLossExceeded, zkDayNetPnl, watchlistActive, zkLossRuleEnabled, onToggleZkLossRule, exitedToday, setExitedToday, ruleToggles, onRuleChange }) {
  const [lotMode,        setLotMode]       = useLS('lti_wl_lot_mode', '1lot')
  const [appLossRuleEnabled, setAppLossRuleEnabled] = useLS('lti_app_loss_rule', true)
  const [showBullish,    setShowBullish]   = useLS('lti_wl_show_bull', true)
  const [showBearish,    setShowBearish]   = useLS('lti_wl_show_bear', true)
  const [tradeModal,     setTradeModal]    = useState(null)
  const [activeSymbol,   setActiveSymbol]  = useLS('lti_wl_active_sym', null)
  const [stickySymbols,  setStickySymbols] = useState({})
  const [buySignalTimes, setBuySignalTimes] = useState({})
  const [ma1mSignals,    setMa1mSignals]    = useState({})
  // { [sym]: { entryTime: ms, trend: 'bullish'|'bearish' } }
  // { [sym]: { symbol, entryTime: ms, exitTime: ms, trend } } — lifted to parent
  const prevWlSymsRef   = useRef(new Set())
  const wlEntryTimesRef = useRef((() => {
    try {
      const s = JSON.parse(localStorage.getItem('lti_wl_entry_times') || 'null')
      if (!s) return {}
      const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
      return s.date === today ? (s.entries || {}) : {}
    } catch { return {} }
  })())
  const [wlOptions,      setWlOptions]     = useState({})
  const [dayActivity,    setDayActivity]   = useState({ positions: [], orders: [] })
  const [activityLoad,   setActivityLoad]  = useState(true)
  const [eodSnapshot,    setEodSnapshot]   = useState(() => {
    try {
      const s = JSON.parse(localStorage.getItem('lti_wl_eod_snapshot') || 'null')
      if (!s) return null
      const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
      return s.date === today ? s : null
    } catch { return null }
  })
  const [tradeHistory,   setTradeHistory]  = useState(() => {
    try { return JSON.parse(localStorage.getItem('lti_wl_history') || '[]') } catch { return [] }
  })
  const [timeline, setTimeline] = useState([])

  const getDayStats = () => {
    try { return JSON.parse(localStorage.getItem('lti_wl_day_stats') || 'null') } catch { return null }
  }
  const saveDayStats = d => {
    try { localStorage.setItem('lti_wl_day_stats', JSON.stringify(d)) } catch {}
  }
  const [dayStats, setDayStats] = useState(() => getDayStats() ?? { date: istToday(), count: 0, netPnlAbs: 0 })

  // ── Build live NFO position map from Zerodha (updated every 2s) ───
  const zkNfoPositions = useMemo(() => {
    const map = {}
    for (const p of dayActivity.positions) {
      if (p.exchange !== 'NFO') continue
      map[p.tradingsymbol] = {
        quantity:    p.quantity,
        lastPrice:   p.last_price,
        dayBuyPrice: p.day_buy_price,
        dayBuyQty:   p.day_buy_quantity,
        pnl:         p.pnl,
      }
    }
    return map
  }, [dayActivity.positions])

  // Per-tradingsymbol order info: latest BUY timestamp + whether a sell/SL exists
  const zkNfoOrders = useMemo(() => {
    const map = {}
    for (const o of dayActivity.orders) {
      if (o.exchange !== 'NFO') continue
      const ts = o.tradingsymbol
      if (!map[ts]) map[ts] = { buyOrderTime: null, hasSellOrSL: false }
      if (o.transaction_type === 'BUY' && o.status === 'COMPLETE') {
        if (!map[ts].buyOrderTime || new Date(o.order_timestamp) > new Date(map[ts].buyOrderTime))
          map[ts].buyOrderTime = o.order_timestamp
      }
      if (o.transaction_type === 'SELL' && !['CANCELLED', 'REJECTED'].includes(o.status)) {
        map[ts].hasSellOrSL = true
        if ((o.order_type === 'SL' || o.order_type === 'SL-M') && o.status !== 'COMPLETE')
          map[ts].slTriggerPrice = o.trigger_price
        if (o.status === 'COMPLETE' && o.average_price > 0)
          map[ts].sellFillPrice = o.average_price  // actual fill price for P&L accuracy
      }
    }
    return map
  }, [dayActivity.orders])

  // Count unique NFO instruments bought today (includes manual trades)
  const zkTradeCount = useMemo(() =>
    new Set(
      dayActivity.orders
        .filter(o => o.transaction_type === 'BUY' && o.status === 'COMPLETE' && o.exchange === 'NFO')
        .map(o => o.tradingsymbol)
    ).size,
  [dayActivity.orders])

  const today      = istToday()
  const todayStats = dayStats.date === today ? dayStats : { date: today, count: 0, netPnlAbs: 0 }
  const lossLimit  = appLossRuleEnabled && funds > 0 ? -(funds * 0.03) : -Infinity

  // Prefer Zerodha's authoritative data; fall back to app-tracked when unavailable
  const effectiveCount = zkTradeCount > 0 ? zkTradeCount : todayStats.count
  const effectiveLoss  = zkDayNetPnl < 0  ? zkDayNetPnl  : todayStats.netPnlAbs

  const buyBlocked = effectiveCount >= 3 || effectiveLoss <= lossLimit || zkLossExceeded

  const nowIST    = new Date(Date.now() + 5.5 * 3600 * 1000)
  const showNotif = (effectiveCount >= 3 || effectiveLoss <= lossLimit) && nowIST.getUTCHours() < 16

  const handleTradeOpen = useCallback((sym) => {
    setActiveSymbol(sym)
  }, [setActiveSymbol])

  const addTimelineEvent = useCallback((event) => {
    if (event.type === 'exit_reconcile') {
      setTimeline(prev => prev.map(e => {
        if (e.tradeKey !== event.tradeKey || e.type !== 'sell') return e
        return { ...e, exitPremium: event.actualFill, pnlAbs: event.pnlAbs ?? e.pnlAbs, pnlPct: event.pnlPct ?? e.pnlPct }
      }))
      return
    }
    setTimeline(prev => [...prev, event].slice(-500))
  }, [])

  const handleBuySignal = useCallback((sym) => {
    setBuySignalTimes(prev => ({ ...prev, [sym]: Date.now() }))
  }, [])

  const handleTradeEnd = useCallback((pnlAbs) => {
    setActiveSymbol(null)
    const today = istToday()
    const prev  = getDayStats() ?? { date: today, count: 0, netPnlAbs: 0 }
    const base  = prev.date === today ? prev : { date: today, count: 0, netPnlAbs: 0 }
    const next  = { date: today, count: base.count + 1, netPnlAbs: base.netPnlAbs + (pnlAbs ?? 0) }
    saveDayStats(next)
    setDayStats(next)
  }, [setActiveSymbol])

  const addToHistory = useCallback(entry => {
    setTradeHistory(prev => {
      const next = [entry, ...prev].slice(0, 200)
      try { localStorage.setItem('lti_wl_history', JSON.stringify(next)) } catch {}
      return next
    })
  }, [])

  const TEN_MIN = 10 * 60 * 1000

  const watchlist = useMemo(() => {
    if (!watchlistActive) return []
    return stocks
      .filter(s => {
        const sig = maSignals[s.symbol]
        if (sig?.clearBullTrend && showBullish) return true
        if (sig?.clearBearTrend && showBearish) return true
        return false
      })
      .sort((a, b) => {
        const aActive = a.symbol === activeSymbol ? 0 : 1
        const bActive = b.symbol === activeSymbol ? 0 : 1
        if (aActive !== bActive) return aActive - bActive
        // Newest event (BUY signal time or entry time) first
        const aTime = Math.max(buySignalTimes[a.symbol] || 0, wlEntryTimesRef.current[a.symbol]?.entryTime || 0)
        const bTime = Math.max(buySignalTimes[b.symbol] || 0, wlEntryTimesRef.current[b.symbol]?.entryTime || 0)
        return bTime - aTime
      })
  }, [stocks, maSignals, watchlistActive, activeSymbol, buySignalTimes, showBullish, showBearish]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Watchlist entry tracking ──────────────────────────────────────
  // Records when each stock first enters the watchlist.
  // Cleared on trend reversal (price crosses MA20 wrong-way by >0.1%), unless active trade.
  useEffect(() => {
    if (!watchlistActive) return
    const now = Date.now()
    setStickySymbols(prev => {
      const next = { ...prev }
      const stockSet = new Set(stocks.map(s => s.symbol))

      for (const s of stocks) {
        const sig = maSignals[s.symbol]
        if (!sig?.ma20) continue
        const trend      = sig.clearBullTrend ? 'bullish' : sig.clearBearTrend ? 'bearish' : null
        const passesBase = trend !== null
        const existing   = next[s.symbol]
        const hasActive  = activeSymbol === s.symbol

        if (existing && !passesBase && !hasActive) { delete next[s.symbol]; continue }
        if (passesBase && !existing) next[s.symbol] = { entryTime: now, trend }
      }

      // Remove symbols that disappeared from the stock universe
      for (const sym of Object.keys(next)) {
        if (!stockSet.has(sym)) delete next[sym]
      }

      return next
    })
  }, [stocks, maSignals, watchlistActive, activeSymbol]) // eslint-disable-line react-deps

  // ── Track watchlist exits for "Exited Today" panel ───────────────
  useEffect(() => {
    const currentSyms = new Set(watchlist.map(s => s.symbol))
    const now = Date.now()

    // Record entry times for newly-appearing stocks
    let anyNew = false
    for (const s of watchlist) {
      if (!prevWlSymsRef.current.has(s.symbol)) {
        anyNew = true
        const sig = maSignals[s.symbol]
        wlEntryTimesRef.current[s.symbol] = {
          entryTime: now,
          trend: sig?.clearBullTrend ? 'bullish' : 'bearish',
        }
      }
    }
    // Skip alarm on initial page load (prevWlSymsRef empty means first render)
    if (anyNew && prevWlSymsRef.current.size > 0) playAlarm('watchlist')

    // Snapshot prev before calling setState — the functional update runs deferred
    // (next render cycle), by which time prevWlSymsRef.current would already be
    // updated to currentSyms, making the exit detection always see an empty diff.
    const prevSyms = new Set(prevWlSymsRef.current)
    prevWlSymsRef.current = currentSyms

    setExitedToday(prev => {
      const next = { ...prev }
      // Stocks that dropped off → move to exited panel
      for (const sym of prevSyms) {
        if (!currentSyms.has(sym)) {
          const entry = wlEntryTimesRef.current[sym]
          if (entry) next[sym] = { symbol: sym, ...entry, exitTime: now }
        }
      }
      // Stocks that re-entered → remove from exited panel
      for (const sym of currentSyms) {
        delete next[sym]
      }
      return next
    })

    // Persist entry times so they survive a page refresh
    try {
      const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
      localStorage.setItem('lti_wl_entry_times', JSON.stringify({ date: today, entries: wlEntryTimesRef.current }))
    } catch {}
  }, [watchlist]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── 3:30 PM snapshot — capture eligible watchlist stocks ────────────
  useEffect(() => {
    const iv = setInterval(() => {
      const nowIST  = new Date(Date.now() + 5.5 * 3600 * 1000)
      const h = nowIST.getUTCHours(), m = nowIST.getUTCMinutes()
      if (h !== 15 || m < 30) return
      const today = nowIST.toISOString().slice(0, 10)
      const existing = eodSnapshot?.date === today
      if (existing) return
      const snap = {
        date: today,
        capturedAt: new Date().toISOString(),
        symbols: watchlist.map(s => ({
          symbol: s.symbol,
          ltp: s.ltp,
          pctChange: s.pctChange,
          trend: maSignals[s.symbol]?.clearBullTrend ? 'bullish' : 'bearish',
          pctToMa: maSignals[s.symbol]?.ma20
            ? parseFloat(((s.ltp - maSignals[s.symbol].ma20) / maSignals[s.symbol].ma20 * 100).toFixed(2))
            : null,
        })),
      }
      try { localStorage.setItem('lti_wl_eod_snapshot', JSON.stringify(snap)) } catch {}
      setEodSnapshot(snap)
    }, 10_000)
    return () => clearInterval(iv)
  }, [watchlist, maSignals, eodSnapshot]) // eslint-disable-line react-hooks/exhaustive-deps

  const fetchWlOptions = useCallback(async syms => {
    if (!syms.length) return
    try {
      const r = await fetch(`/api/nifty50/watchlist-options?symbols=${syms.join(',')}`)
      const d = await r.json()
      if (d.options) setWlOptions(prev => ({ ...prev, ...d.options }))
    } catch {}
  }, [])

  useEffect(() => {
    const syms = watchlist.map(s => s.symbol)
    if (!syms.length) return
    fetchWlOptions(syms)
    const t = setInterval(() => fetchWlOptions(syms), 1_000)
    return () => clearInterval(t)
  }, [watchlist, fetchWlOptions])

  // ── 1-min MA proximity — poll every 60 s for watchlist stocks ─────
  const fetchMa1m = useCallback(async syms => {
    if (!syms.length) return
    try {
      const r = await fetch(`/api/nifty50/ma-1min?symbols=${syms.join(',')}`)
      const d = await r.json()
      if (d.signals) setMa1mSignals(prev => ({ ...prev, ...d.signals }))
    } catch {}
  }, [])

  useEffect(() => {
    const syms = watchlist.map(s => s.symbol)
    if (!syms.length) return
    const fetchAll = () => {
      for (let i = 0; i < syms.length; i += 10)
        fetchMa1m(syms.slice(i, i + 10))
    }
    fetchAll()
    const t = setInterval(fetchAll, 60_000)
    return () => clearInterval(t)
  }, [watchlist, fetchMa1m])

  // ── Zerodha day activity — positions + orders, poll every 2 s ─────
  const loadActivity = useCallback(async () => {
    try {
      const r = await fetch('/api/zerodha/day-activity')
      const d = await r.json()
      if (d.connected) setDayActivity({ positions: d.positions ?? [], orders: d.orders ?? [] })
    } catch {}
    finally { setActivityLoad(false) }
  }, [])

  useEffect(() => {
    loadActivity()
    const t = setInterval(loadActivity, 2_000)
    return () => clearInterval(t)
  }, [loadActivity])

  // ── Auto-reset day stats + Zerodha activity at midnight IST ──────
  useEffect(() => {
    const t = setInterval(() => {
      const today  = istToday()
      const stored = getDayStats()
      if (stored && stored.date !== today) {
        const fresh = { date: today, count: 0, netPnlAbs: 0 }
        saveDayStats(fresh)
        setDayStats(fresh)
        setDayActivity({ positions: [], orders: [] })
        setTimeline([])
        setStickySymbols({})
        setExitedToday({})
        prevWlSymsRef.current   = new Set()
        wlEntryTimesRef.current = {}
        try { localStorage.removeItem('lti_wl_exited_today') } catch {}
        try { localStorage.removeItem('lti_wl_entry_times')  } catch {}
        setEodSnapshot(null)
        try { localStorage.removeItem('lti_wl_eod_snapshot') } catch {}
      }
    }, 60_000)
    return () => clearInterval(t)
  }, [])

  return (
    <div className="wl">
      <TradeModal modal={tradeModal} onClose={() => setTradeModal(null)} />

      {nifty && (
        <div className="wl__nifty">
          <span className="wl__nifty-label">NIFTY 50</span>
          <span className="wl__nifty-ltp">₹{fmt(nifty.ltp)}</span>
          <span className={`wl__nifty-pct ${nifty.pctChange >= 0 ? 'up' : 'dn'}`}>
            {nifty.pctChange >= 0 ? '+' : ''}{nifty.pctChange?.toFixed(2)}%
          </span>
          <span className="wl__nifty-meta">Open ₹{fmt(nifty.open)} · Prev ₹{fmt(nifty.prevClose)}</span>
        </div>
      )}

      {showNotif && (
        <div className="wl__notif">
          {effectiveLoss <= lossLimit && funds > 0
            ? `BUY disabled — 3% daily loss limit reached (₹${Math.abs(Math.round(effectiveLoss)).toLocaleString('en-IN')} loss today, including Zerodha manual trades). Resumes tomorrow.`
            : `BUY disabled — ${effectiveCount} trades completed for today (limit: 3, includes Zerodha manual trades).`}
        </div>
      )}
      {zkLossExceeded && (
        <div className="wl__notif wl__notif--loss">
          No more trades for today — 5% daily loss limit reached
          {zkDayNetPnl < 0 && ` (₹${Math.abs(Math.round(zkDayNetPnl)).toLocaleString('en-IN')} loss detected in Zerodha including manual trades).`}
        </div>
      )}

      <div className="wl__fund-selector">
        <span className="wl__fund-label">Lots to trade:</span>
        {(['1lot', 30, 50, 70]).map(mode => (
          <label key={mode} className={`wl__fund-radio ${lotMode === mode ? 'wl__fund-radio--active' : ''} ${activeSymbol !== null ? 'wl__fund-radio--disabled' : ''}`}>
            <input type="radio" name="lotMode" value={mode} checked={lotMode === mode}
              disabled={activeSymbol !== null}
              onChange={() => setLotMode(mode)} />
            {mode === '1lot' ? '1 Lot' : `${mode}%`}
          </label>
        ))}
        {funds > 0 && (
          <span className="wl__fund-avail">
            of ₹{Math.round(funds).toLocaleString('en-IN')}
            {utilized != null && utilized > 0 && (
              <span className="wl__fund-used">&ensp;·&ensp;Used ₹{Math.round(utilized).toLocaleString('en-IN')}</span>
            )}
          </span>
        )}
        <button
          className={`wl__loss-rule-btn ${appLossRuleEnabled ? 'wl__loss-rule-btn--on' : 'wl__loss-rule-btn--off'}`}
          onClick={() => setAppLossRuleEnabled(v => !v)}
          title={appLossRuleEnabled ? 'Click to disable the 3% daily app loss rule' : 'Click to enable the 3% daily app loss rule'}
        >
          3% Loss Rule: {appLossRuleEnabled ? 'ON' : 'OFF'}
        </button>

        <button
          className={`wl__loss-rule-btn ${zkLossRuleEnabled ? 'wl__loss-rule-btn--on' : 'wl__loss-rule-btn--off'}`}
          onClick={onToggleZkLossRule}
          title={zkLossRuleEnabled ? 'Click to disable the 5% capital loss rule' : 'Click to enable the 5% capital loss rule'}
        >
          5% Loss Rule: {zkLossRuleEnabled ? 'ON' : 'OFF'}
        </button>
      </div>

      <RuleToggles rules={ruleToggles} onChange={onRuleChange} />

      <div className="wl__trend-filters">
        <span className="wl__trend-label">Show:</span>
        <label className={`wl__trend-item wl__trend-bull${showBullish ? ' wl__trend-item--on' : ''}`}>
          <input type="checkbox" checked={showBullish} onChange={() => setShowBullish(v => !v)} />
          ▲ Bullish
        </label>
        <label className={`wl__trend-item wl__trend-bear${showBearish ? ' wl__trend-item--on' : ''}`}>
          <input type="checkbox" checked={showBearish} onChange={() => setShowBearish(v => !v)} />
          ▼ Bearish
        </label>
      </div>

      <div className="wl__info">
        {watchlistActive && (
          <strong className={`flat__count ${watchlist.length ? '' : 'flat__count--zero'}`}>{watchlist.length} found</strong>
        )}
        {maLoading && <span className="lti__spinner" />}
      </div>

      <div className="flat__scroll">
        <table className="flat__table wl__table">
            <thead>
              <tr>
                <th>Symbol</th>
                <th>LTP</th>
                <th>Chg%</th>
                <th>Trend</th>
                <th>RVOL&gt;2</th>
                <th>% to 20MA</th>
                <th className="col-touch">Last Touch</th>
                <th className="col-opt">OTM Strike</th>
                <th className="col-opt">Premium</th>
                <th className="col-trade">BUY</th>
                <th className="col-trade">Buy Price</th>
                <th className="col-chg">Chg from Buy</th>
                <th className="col-trade">P&amp;L</th>
              </tr>
            </thead>
            <tbody>
              <NiftyWatchlistRow nifty={nifty} sig={maSignals['NIFTY']} maLoading={maLoading} />
              {!watchlist.length && (
                <tr>
                  <td colSpan={13} className="wl__empty-cell">
                    {watchlistActive
                      ? 'No stocks meet the criteria right now'
                      : 'Watchlist is active only during market hours (9:15 AM – 3:00 PM IST on trading days)'}
                  </td>
                </tr>
              )}
              {watchlist.map(s => {
                const sig        = maSignals[s.symbol]
                const trend      = sig.clearBullTrend ? 'bullish' : 'bearish'
                return (
                  <WatchlistRow
                    key={s.symbol}
                    stock={s} sig={sig}
                    opt={wlOptions[s.symbol]}
                    trend={trend}
                    funds={funds}
                    lotMode={lotMode}
                    activeSymbol={activeSymbol}
                    buyBlocked={buyBlocked}
                    marketClosed={marketClosed}
                    onTradeClose={addToHistory}
                    onTradeOpen={handleTradeOpen}
                    onTradeEnd={handleTradeEnd}
                    onTimelineEvent={addTimelineEvent}
                    refreshFunds={refreshFunds}
                    onTradeModal={setTradeModal}
                    zkPositions={zkNfoPositions}
                    zkNfoOrders={zkNfoOrders}
                    stickyEntry={stickySymbols[s.symbol] ?? null}
                    buySignalTime={buySignalTimes[s.symbol] || 0}
                    onBuySignal={handleBuySignal}
                    ma1m={ma1mSignals[s.symbol] ?? null}
                  />
                )
              })}
            </tbody>
          </table>
      </div>

      {/* ── Trading Timeline ─────────────────────────────────────── */}
      {(() => {
        const fmtT = iso => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        const fmtP = v => v != null ? `₹${fmt(v)}` : '—'
        const today = istToday()
        const toISTDate = iso => new Date(new Date(iso).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
        const todayEvents = timeline.filter(e => e.time && toISTDate(e.time) === today)

        // Group events by tradeKey
        const groups = []
        const keyMap = {}
        for (const ev of todayEvents) {
          const key = ev.tradeKey || ev.sym
          if (!keyMap[key]) {
            const grp = { key, sym: ev.sym, optType: null, strike: null, tradingsymbol: null, buyPremium: null, lots: null, events: [] }
            keyMap[key] = grp
            groups.push(grp)
          }
          if (ev.type === 'buy') {
            keyMap[key].optType = ev.optType
            keyMap[key].strike  = ev.strike
            keyMap[key].tradingsymbol = ev.tradingsymbol
            keyMap[key].buyPremium    = ev.premium
            keyMap[key].lots          = ev.lots
          }
          keyMap[key].events.push(ev)
        }

        const eventLabel = ev => {
          switch (ev.type) {
            case 'buy':
              return `BUY  ${ev.lots} lot${ev.lots !== 1 ? 's' : ''} @ ${fmtP(ev.premium)}${ev.isManual ? '  · Zerodha' : '  · App'}`
            case 'sell': {
              const exitLabel = { manual: 'Zerodha exit' }[ev.reason] ?? 'Sold'
              const pnlSign = (ev.pnlAbs ?? 0) >= 0 ? '+' : ''
              const pnlStr  = ev.pnlAbs != null ? `  ${pnlSign}₹${Math.abs(Math.round(ev.pnlAbs)).toLocaleString('en-IN')} (${pnlSign}${ev.pnlPct}%)` : ''
              return `${exitLabel} @ ${fmtP(ev.exitPremium)}${pnlStr}`
            }
            default: return ev.type
          }
        }

        const dotCls = ev => {
          if (ev.type === 'buy')  return 'tl__dot--buy'
          if (ev.type === 'sell') return (ev.pnlAbs ?? 0) >= 0 ? 'tl__dot--profit' : 'tl__dot--loss'
          return ''
        }

        const labelCls = ev => {
          if (ev.type === 'sell') return (ev.pnlAbs ?? 0) >= 0 ? 'tl__label--profit' : 'tl__label--loss'
          return ''
        }

        return (
          <div className="tl">
            <div className="tl__header">
              <span className="tl__title">Trading Timeline</span>
              {todayEvents.length > 0 && (
                <button className="wl__history-clear" onClick={() => setTimeline([])}>Clear</button>
              )}
            </div>

            {groups.length === 0
              ? <div className="flat__empty tl__empty">No trading activity today</div>
              : groups.map((grp, gi) => {
                const lastEv = grp.events[grp.events.length - 1]
                const isOpen = lastEv?.type !== 'sell'
                return (
                  <div key={grp.key} className="tl__group">
                    {gi > 0 && <div className="tl__divider" />}
                    <div className="tl__group-header">
                      <span className="tl__group-sym">{grp.sym}</span>
                      {grp.optType && <span className={`opt-badge opt-badge--${grp.optType.toLowerCase()}`}>{grp.optType}</span>}
                      {grp.strike  && <span className="tl__group-strike">{grp.strike}</span>}
                      {grp.lots    && <span className="tl__group-meta">{grp.lots} lot{grp.lots !== 1 ? 's' : ''}</span>}
                      {grp.buyPremium != null && <span className="tl__group-meta">@ {fmtP(grp.buyPremium)}</span>}
                      {isOpen && <span className="tl__group-open">OPEN</span>}
                    </div>
                    <div className="tl__events">
                      {grp.events.map((ev, ei) => {
                        const isLast = ei === grp.events.length - 1
                        return (
                          <div key={ev.id ?? ei} className="tl__event">
                            <div className="tl__line-col">
                              <div className={`tl__dot ${dotCls(ev)}`} />
                              {(!isLast || isOpen) && <div className="tl__connector" />}
                            </div>
                            <div className="tl__event-body">
                              <span className="tl__time">{fmtT(ev.time)}</span>
                              <span className={`tl__label ${labelCls(ev)}`}>{eventLabel(ev)}</span>
                            </div>
                          </div>
                        )
                      })}
                      {isOpen && (
                        <div className="tl__event">
                          <div className="tl__line-col">
                            <div className="tl__dot tl__dot--pulse" />
                          </div>
                          <div className="tl__event-body">
                            <span className="tl__label tl__label--active">Trade in progress…</span>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            }
          </div>
        )
      })()}

      {/* ── 3:30 PM EOD Snapshot ─────────────────────────────── */}
      {eodSnapshot && eodSnapshot.symbols.length > 0 && (
        <div className="zk__activity eod-snap">
          <div className="zk__header">
            <span className="zk__title">Watchlist at 3:30 PM</span>
            <span className="eod-snap__meta">
              {new Date(eodSnapshot.capturedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
              &ensp;·&ensp;{eodSnapshot.symbols.length} stock{eodSnapshot.symbols.length !== 1 ? 's' : ''}
            </span>
          </div>
          <div className="flat__scroll">
            <table className="flat__table zk__table">
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th>Trend</th>
                  <th>LTP at Capture</th>
                  <th>Day Chg%</th>
                  <th>% to MA20</th>
                </tr>
              </thead>
              <tbody>
                {eodSnapshot.symbols.map((s, i) => (
                  <tr key={i}>
                    <td className="zk-sym">{s.symbol}</td>
                    <td><TrendBadge trend={s.trend} /></td>
                    <td>₹{fmt(s.ltp)}</td>
                    <td className={s.pctChange >= 0 ? 'up' : 'dn'}>
                      {s.pctChange >= 0 ? '+' : ''}{s.pctChange?.toFixed(2)}%
                    </td>
                    <td className={s.pctToMa != null && Math.abs(s.pctToMa) < 0.25 ? 'near' : ''}>
                      {s.pctToMa != null ? `${s.pctToMa >= 0 ? '+' : ''}${s.pctToMa}%` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Zerodha Account Activity ──────────────────────────── */}
      {(() => {
        const { positions, orders } = dayActivity
        const fmtT  = iso => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        const fmtSym = s => s.length > 22 ? s.slice(0, 22) + '…' : s

        const netPositionPnl = positions.reduce((s, p) => s + (p.pnl ?? 0), 0)
        const netPnlRnd = Math.round(netPositionPnl)

        const statusCls = st => {
          if (st === 'COMPLETE') return 'zk-status--ok'
          if (st === 'REJECTED') return 'zk-status--err'
          if (st === 'OPEN' || st === 'TRIGGER PENDING') return 'zk-status--pending'
          return 'zk-status--neutral'
        }

        return (
          <div className="zk__activity">
            <div className="zk__header">
              <span className="zk__title">Zerodha — Today's Account Activity</span>
              {activityLoad && <span className="lti__spinner" />}
              {positions.length > 0 && (
                <span className={`zk__net ${netPnlRnd >= 0 ? 'up' : 'dn'}`}>
                  Net P&amp;L&nbsp;{netPnlRnd >= 0 ? '+' : ''}₹{Math.abs(netPnlRnd).toLocaleString('en-IN')}
                </span>
              )}
            </div>

            {/* ── Day Positions ── */}
            <div className="zk__sub-title">Positions</div>
            {positions.length === 0
              ? <div className="flat__empty zk__empty">No positions for today</div>
              : (
                <div className="flat__scroll">
                  <table className="flat__table zk__table">
                    <thead>
                      <tr>
                        <th>Symbol</th>
                        <th>Exch</th>
                        <th>Prod</th>
                        <th>Buy Qty</th>
                        <th>Buy Avg</th>
                        <th>Sell Qty</th>
                        <th>Sell Avg</th>
                        <th>Sell vs Buy</th>
                        <th>LTP</th>
                        <th>P&amp;L ₹</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {positions.map((p, i) => {
                        const isOpen   = (p.quantity ?? 0) !== 0
                        const pnlRnd   = Math.round(p.pnl ?? 0)
                        const pnlCls   = pnlRnd >= 0 ? 'up' : 'dn'
                        const hasBoth  = p.day_buy_price > 0 && p.day_sell_price > 0
                        const sellVsBuy = hasBoth
                          ? parseFloat(((p.day_sell_price - p.day_buy_price) / p.day_buy_price * 100).toFixed(2))
                          : null
                        return (
                          <tr key={i} className={isOpen ? 'zk-row--open' : ''}>
                            <td className="zk-sym" title={p.tradingsymbol}>{fmtSym(p.tradingsymbol)}</td>
                            <td className="zk-exch">{p.exchange}</td>
                            <td className="zk-prod">{p.product}</td>
                            <td>{p.day_buy_quantity  || '—'}</td>
                            <td>{p.day_buy_price  > 0 ? `₹${fmt(p.day_buy_price)}`  : '—'}</td>
                            <td>{p.day_sell_quantity || '—'}</td>
                            <td>{p.day_sell_price > 0 ? `₹${fmt(p.day_sell_price)}` : '—'}</td>
                            <td className={sellVsBuy != null ? (sellVsBuy >= 0 ? 'up' : 'dn') : ''}>
                              {sellVsBuy != null ? `${sellVsBuy >= 0 ? '+' : ''}${sellVsBuy}%` : '—'}
                            </td>
                            <td>{p.last_price != null ? `₹${fmt(p.last_price)}` : '—'}</td>
                            <td className={pnlCls}>{pnlRnd >= 0 ? '+' : '-'}₹{Math.abs(pnlRnd).toLocaleString('en-IN')}</td>
                            <td><span className={`zk-status ${isOpen ? 'zk-status--open' : 'zk-status--closed'}`}>{isOpen ? 'OPEN' : 'CLOSED'}</span></td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )
            }

            {/* ── Order Book ── */}
            <div className="zk__sub-title" style={{ marginTop: '14px' }}>Orders</div>
            {orders.length === 0
              ? <div className="flat__empty zk__empty">No orders for today</div>
              : (
                <div className="flat__scroll">
                  <table className="flat__table zk__table">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Symbol</th>
                        <th>B/S</th>
                        <th>Qty</th>
                        <th>Filled</th>
                        <th>Avg Price</th>
                        <th>Product</th>
                        <th>Status</th>
                        <th>Note</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...orders].reverse().map((o, i) => (
                        <tr key={i}>
                          <td className="hist-time">{o.order_timestamp ? fmtT(o.order_timestamp) : '—'}</td>
                          <td className="zk-sym" title={o.tradingsymbol}>{fmtSym(o.tradingsymbol)}</td>
                          <td className={o.transaction_type === 'BUY' ? 'up' : 'dn'}>{o.transaction_type}</td>
                          <td>{o.quantity}</td>
                          <td>{o.filled_quantity}</td>
                          <td>{o.average_price > 0 ? `₹${fmt(o.average_price)}` : '—'}</td>
                          <td className="zk-prod">{o.product}</td>
                          <td><span className={`zk-status ${statusCls(o.status)}`}>{o.status}</span></td>
                          <td className="zk-note">{o.status === 'REJECTED' ? (o.status_message || '—') : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </div>
        )
      })()}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════
// WATCHLIST RULES
// ═══════════════════════════════════════════════════════════════════
const WATCHLIST_RULES = [
  {
    id: 'R1',
    label: 'MA Trend',
    defaultOn: true,
    bull: 'MA20 must be above MA55 — confirms the stock is in an uptrend on the daily/intraday timeframe.',
    bear: 'MA20 must be below MA55 — confirms the stock is in a downtrend.',
    note: 'This is the primary trend filter. If MA20 and MA55 are very close together (flat market), the stock will not qualify.',
  },
  {
    id: 'R2',
    label: 'Last-2 Candles + Recovery Ban',
    defaultOn: true,
    bull: 'The last 2 completed candles must both close above MA20. Ensures recent price action is consistently bullish.',
    bear: 'The last 2 completed candles must both close below MA20. Ensures recent price action is consistently bearish.',
    note: 'Recovery ban: if a stock dips below MA20 (bull) or rises above MA20 (bear) and then recovers within 1 hour, it is permanently banned for the day. This prevents chasing false bounces.',
  },
  {
    id: 'R3',
    label: 'Body Violation Ban',
    defaultOn: false,
    bull: 'If any candle\'s full body (both open AND close) is below MA20, the stock is banned from the bullish watchlist for the rest of the day.',
    bear: 'If any candle\'s full body (both open AND close) is above MA20, the stock is banned from the bearish watchlist for the rest of the day.',
    note: 'Off by default. More strict than R2 — a single deeply-closed candle on the wrong side causes a permanent ban. Useful to filter out stocks that are genuinely reversing.',
  },
  {
    id: 'R4',
    label: 'Last-4 Close Ban',
    defaultOn: false,
    bull: 'If 2 or more of the last 4 candles closed below MA20, the stock is disqualified. Signals that the stock is losing bullish momentum.',
    bear: 'If 2 or more of the last 4 candles closed above MA20, the stock is disqualified. Signals that the bearish momentum is weakening.',
    note: 'Off by default. Looks at a wider 4-candle window for weakness. Works well in choppy markets to avoid false signals.',
  },
  {
    id: 'R5',
    label: 'Opening Body Breakout',
    defaultOn: true,
    bull: 'Current price must be above the high of the opening candle\'s body (max of opening open/close). Stock must break out above where it opened.',
    bear: 'Current price must be below the low of the opening candle\'s body (min of opening open/close). Stock must break down below where it opened.',
    note: 'Prevents watchlist entries when the stock is still inside the opening range. The opening body is fixed at market open and does not change during the day.',
  },
  {
    id: 'R7',
    label: 'CPR Breakout',
    defaultOn: false,
    bull: 'Current close must be above the CPR Top — the upper boundary of the Central Pivot Range calculated from the previous trading day\'s High, Low, and Close.',
    bear: 'Current close must be below the CPR Bottom — the lower boundary of the Central Pivot Range calculated from the previous trading day\'s High, Low, and Close.',
    note: 'CPR = Central Pivot Range. Formulas: PP = (prevHigh + prevLow + prevClose) / 3 · BC = (prevHigh + prevLow) / 2 · TC = 2×PP − BC · CPR Top = max(TC, BC) · CPR Bottom = min(TC, BC). Stocks trading inside the CPR zone are in a contested zone — this rule forces the stock to have already escaped it before being tracked. Off by default as it can be too restrictive on wide-range days.',
  },
  {
    id: 'R6',
    label: 'Price Movement %',
    defaultOn: true,
    bull: 'Stock must be up at least 1.4% from previous close — OR — up at least 1% from the day\'s opening price AND the last 2 candles are consecutive green HH+HL candles (each closing and opening higher than the prior).',
    bear: 'Stock must be down at least 1.4% from previous close — OR — down at least 1% from the day\'s opening price AND the last 2 candles are consecutive red LL+LH candles (each closing and opening lower than the prior).',
    note: 'The 2-candle momentum path triggers as soon as the 1% threshold from the opening price is crossed, provided both momentum candles were already in place. This allows earlier entries on fast-moving stocks without waiting for the higher 1.4% threshold.',
  },
]

const BUY_SIGNAL_RULES = [
  {
    label: 'Pullback Detection',
    desc: 'After entering the watchlist, the system watches for a pullback — a temporary price retracement toward MA20. For bullish stocks, pullback starts when price moves lower; for bearish, when price moves higher.',
  },
  {
    label: 'BUY Signal Trigger',
    desc: 'A BUY signal fires when price breaks back in the original direction after a pullback. Bullish: price crosses above the pullback\'s highest close. Bearish: price crosses below the pullback\'s lowest close.',
  },
  {
    label: 'Watchlist Gate',
    desc: 'The pullback must have started while the stock was already on the watchlist. Pullbacks that began before the stock qualified are ignored — this prevents late entries on stale moves.',
  },
]

function WatchlistRulesView() {
  return (
    <div className="rules-view">
      <div className="rules-view__header">
        <h2 className="rules-view__title">Watchlist Entry Rules</h2>
        <p className="rules-view__sub">
          A stock must pass all enabled rules (checked in the Watchlist) to appear. Rules are evaluated on every 5-minute candle close.
        </p>
      </div>

      <div className="rules-view__section-title">Entry Rules (R1 – R6)</div>
      <div className="rules-view__cards">
        {WATCHLIST_RULES.map(r => (
          <div key={r.id} className="rules-view__card">
            <div className="rules-view__card-head">
              <span className="rules-view__badge">{r.id}</span>
              <span className="rules-view__card-label">{r.label}</span>
              <span className={`rules-view__default ${r.defaultOn ? 'rules-view__default--on' : 'rules-view__default--off'}`}>
                {r.defaultOn ? 'ON by default' : 'OFF by default'}
              </span>
            </div>
            <div className="rules-view__conditions">
              <div className="rules-view__cond rules-view__cond--bull">
                <span className="rules-view__dir">▲ Bullish</span>
                <span>{r.bull}</span>
              </div>
              <div className="rules-view__cond rules-view__cond--bear">
                <span className="rules-view__dir">▼ Bearish</span>
                <span>{r.bear}</span>
              </div>
            </div>
            {r.note && <div className="rules-view__note">{r.note}</div>}
          </div>
        ))}
      </div>

      <div className="rules-view__section-title" style={{ marginTop: '28px' }}>BUY Signal Rules</div>
      <div className="rules-view__cards">
        {BUY_SIGNAL_RULES.map(r => (
          <div key={r.label} className="rules-view__card rules-view__card--buy">
            <div className="rules-view__card-head">
              <span className="rules-view__badge rules-view__badge--buy">★</span>
              <span className="rules-view__card-label">{r.label}</span>
            </div>
            <div className="rules-view__note rules-view__note--buy">{r.desc}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════
// OPTION EXPIRY STRATEGY — intraday chart + reference
// ═══════════════════════════════════════════════════════════════════

const EXPIRY_SCHEDULE = [
  { index: 'NIFTY 50',     day: 'Tuesday',   type: 'Weekly + Monthly', lot: 25, exchange: 'NSE' },
  { index: 'BANK NIFTY',   day: 'Wednesday', type: 'Weekly + Monthly', lot: 15, exchange: 'NSE' },
  { index: 'FIN NIFTY',    day: 'Tuesday',   type: 'Weekly + Monthly', lot: 40, exchange: 'NSE' },
  { index: 'MIDCAP NIFTY', day: 'Monday',    type: 'Weekly + Monthly', lot: 50, exchange: 'NSE' },
  { index: 'SENSEX',       day: 'Friday',    type: 'Weekly + Monthly', lot: 10, exchange: 'BSE' },
]

const EXPIRY_STRATEGIES = [
  {
    id: 'buy-near-expiry', tag: 'BUY', tagClass: 'oes__tag--buy',
    title: 'Buying Options Near Expiry (0–2 DTE)',
    detail: 'Buy OTM options only on strong directional conviction. Theta decay is steepest in the final 2 days — premiums can drop 50–80% in hours if price stalls.',
    rules: [
      'Enter after a confirmed candle close beyond a key level — never anticipate',
      'Prefer ATM or 1-strike OTM; deep OTM options rarely recover enough',
      'Target: 50–100% gain on premium; exit partial position immediately on target',
      'Hard stop: if premium drops 30–40% from entry, exit without waiting',
      'Avoid buying options after 2:00 PM on expiry day — theta crush accelerates',
    ],
  },
  {
    id: 'theta-decay', tag: 'THETA', tagClass: 'oes__tag--theta',
    title: 'Theta Decay Awareness',
    detail: 'Options lose time value every day, but the rate accelerates sharply in the last week. The final 2 days (DTE 0–1) see the fastest decay.',
    rules: [
      'DTE 7+: theta is moderate — moves in your favour have time to play out',
      'DTE 3–6: theta becomes meaningful — buyers need a move within 1–2 sessions',
      'DTE 1–2: theta is aggressive — only enter if expecting a large move same day',
      'DTE 0 (expiry day): premiums can go to near-zero in minutes if price stalls',
      'Weekly options lose ~15–25% of time value over the weekend if held',
    ],
  },
  {
    id: 'strike-selection', tag: 'STRIKE', tagClass: 'oes__tag--strike',
    title: 'Strike Selection Near Expiry',
    detail: 'Strike selection is more critical near expiry because small price moves cause large delta swings (gamma risk).',
    rules: [
      'ATM strike: highest gamma — fastest gain if price moves, fastest loss if it stalls',
      'OTM1 (1 strike out): good balance of cost and delta exposure on trending days',
      'OTM2+: avoid near expiry unless premium is negligible — recovery probability is low',
      'If index is 0.5% away from strike with <1 DTE, that strike is likely worthless',
      'Check open interest — strikes with very high OI act as magnets (max pain effect)',
    ],
  },
  {
    id: 'expiry-day-rules', tag: 'EXPIRY DAY', tagClass: 'oes__tag--expiry',
    title: 'Expiry Day Rules',
    detail: 'Expiry days have unique characteristics: high volatility in the morning, IV crush after 12 PM if no big move, and rapid premium collapse in the final hour.',
    rules: [
      'First 30 minutes (9:15–9:45): avoid trading — gaps and reversals are common',
      'If a strong trend establishes by 10:00 AM, enter with tight stops',
      'Do not hold long options past 2:30 PM unless deep ITM — decay is severe',
      'Square off all positions by 3:00 PM — per trading rules enforced by this app',
      'Max pain tends to pull index price toward a specific level by 3:30 PM',
    ],
  },
  {
    id: 'risk-management', tag: 'RISK', tagClass: 'oes__tag--risk',
    title: 'Risk Management for Expiry Trades',
    detail: 'Option buying near expiry is high-risk, high-reward. Position sizing and discipline matter more than strategy selection.',
    rules: [
      'Limit total capital in expiry-day buys to 2–3% of total capital',
      'Never average down on a losing expiry option — buy it right or don\'t buy it',
      'One trade at a time — consistent with the app\'s 1-active-position rule',
      'Set a daily loss limit before trading expiry: if 2 trades lose, stop for the day',
      'Log every trade with entry reason — review after each expiry session',
    ],
  },
]

// ── Nice linear tick generator ───────────────────────────────────────
function niceTicks(lo, hi, count = 5) {
  const range = hi - lo || 1
  const rough = range / (count - 1)
  const mag   = Math.pow(10, Math.floor(Math.log10(rough)))
  const nice  = [1, 2, 2.5, 5, 10].map(x => x * mag).find(s => s >= rough) ?? rough
  const start = Math.ceil((lo - nice * 0.001) / nice) * nice
  const ticks = []
  for (let v = start; ticks.length < count + 3 && v <= hi + nice * 0.001; v = +(v + nice).toFixed(12))
    ticks.push(+v.toFixed(8))
  return ticks.filter(t => t >= lo - nice * 0.5 && t <= hi + nice * 0.5)
}

// ── Black-Scholes pricer ─────────────────────────────────────────────
function normCDF(x) {
  const a1 =  0.254829592, a2 = -0.284496736, a3 =  1.421413741
  const a4 = -1.453152027, a5 =  1.061405429, p  =  0.3275911
  const sign = x < 0 ? -1 : 1
  const t = 1 / (1 + p * Math.abs(x))
  const y = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-x * x / 2)
  return 0.5 * (1 + sign * y)
}

function bsGreeks(S, K, T, r, sigma, type) {
  const intrinsic = type === 'CE' ? Math.max(0, S - K) : Math.max(0, K - S)
  if (T <= 0) return { price: intrinsic, intrinsic, delta: intrinsic > 0 ? (type === 'CE' ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 }
  const sqrtT = Math.sqrt(T)
  const d1  = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT)
  const d2  = d1 - sigma * sqrtT
  const npd1 = Math.exp(-d1 * d1 / 2) / Math.sqrt(2 * Math.PI)
  const price = type === 'CE'
    ? S * normCDF(d1)  - K * Math.exp(-r * T) * normCDF(d2)
    : K * Math.exp(-r * T) * normCDF(-d2) - S * normCDF(-d1)
  const delta = type === 'CE' ? normCDF(d1) : normCDF(d1) - 1
  const gamma = npd1 / (S * sigma * sqrtT)
  const theta = type === 'CE'
    ? (-(S * npd1 * sigma) / (2 * sqrtT) - r * K * Math.exp(-r * T) * normCDF(d2))  / 365
    : (-(S * npd1 * sigma) / (2 * sqrtT) + r * K * Math.exp(-r * T) * normCDF(-d2)) / 365
  const vega = S * npd1 * sqrtT / 100
  return { price, intrinsic, delta, gamma, theta, vega }
}

// ── Theoretical dual-axis SVG chart ──────────────────────────────────
// data[i] = { time, price, intrinsic, nifty }
function TheoreticalChart({ data }) {
  const [hover, setHover] = useState(null)

  const W = 920, H = 310
  const PAD = { top: 28, right: 78, bottom: 44, left: 74 }
  const cW = W - PAD.left - PAD.right
  const cH = H - PAD.top - PAD.bottom
  const n  = data.length
  if (!n) return <div className="oes__chart-empty">No data to display.</div>

  const prices     = data.map(d => d.price)
  const intrinsics = data.map(d => d.intrinsic)
  const niftys     = data.map(d => d.nifty)

  const oLo = Math.min(...prices, ...intrinsics)
  const oHi = Math.max(...prices, ...intrinsics)
  const iLo = Math.min(...niftys)
  const iHi = Math.max(...niftys)
  const oPad = Math.max((oHi - oLo) * 0.08, 0.5)
  const iPad = Math.max((iHi - iLo) * 0.08, 5)
  const [oMin, oMax] = [oLo - oPad, oHi + oPad]
  const [iMin, iMax] = [iLo - iPad, iHi + iPad]

  const xPx  = i => PAD.left + (n === 1 ? cW / 2 : (i / (n - 1)) * cW)
  const oYPx = v => PAD.top + cH - ((v - oMin) / (oMax - oMin)) * cH
  const iYPx = v => PAD.top + cH - ((v - iMin) / (iMax - iMin)) * cH

  const makePath = (key, yFn) => {
    let d = ''
    data.forEach((pt, i) => {
      const v = pt[key]
      if (v == null) return
      d += `${d === '' ? 'M' : 'L'}${xPx(i).toFixed(1)},${yFn(v).toFixed(1)} `
    })
    return d
  }

  const oTicks = niceTicks(oMin, oMax)
  const iTicks = niceTicks(iMin, iMax)
  const step   = Math.max(1, Math.round(n / 7))
  const xTicks = []
  for (let i = 0; i < n; i += step) xTicks.push(i)
  if (xTicks[xTicks.length - 1] !== n - 1) xTicks.push(n - 1)

  const istTime = iso => iso.slice(11, 16)
  const fmtOpt  = v => v >= 100 ? Math.round(v).toLocaleString('en-IN') : v.toFixed(2)
  const fmtIdx  = v => Math.round(v).toLocaleString('en-IN')

  const handleMouseMove = e => {
    const rect = e.currentTarget.getBoundingClientRect()
    const svgX = ((e.clientX - rect.left) / rect.width) * W
    setHover(Math.max(0, Math.min(n - 1, Math.round(((svgX - PAD.left) / cW) * (n - 1)))))
  }

  const TIP_W = 210, TIP_H = 80
  const tipX = hover !== null
    ? (xPx(hover) + 12 + TIP_W > W - PAD.right ? xPx(hover) - TIP_W - 12 : xPx(hover) + 12)
    : 0

  return (
    <div className="oes__chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="oes__chart-svg"
        onMouseMove={handleMouseMove} onMouseLeave={() => setHover(null)}>

        {oTicks.map((v, i) => (
          <line key={i} x1={PAD.left} x2={W - PAD.right}
            y1={oYPx(v).toFixed(1)} y2={oYPx(v).toFixed(1)} stroke="#1a1d26" strokeWidth={1} />
        ))}

        {/* NIFTY spot (orange, right axis) */}
        <path d={makePath('nifty', iYPx)} fill="none" stroke="#f59e0b" strokeWidth={1.5} opacity={0.8} />
        {/* Intrinsic value (blue dashed) */}
        <path d={makePath('intrinsic', oYPx)} fill="none" stroke="#4f8ef7" strokeWidth={1.5} opacity={0.45} strokeDasharray="5,4" />
        {/* BS theoretical price (blue solid) */}
        <path d={makePath('price', oYPx)} fill="none" stroke="#4f8ef7" strokeWidth={2} />

        <line x1={PAD.left}      x2={PAD.left}      y1={PAD.top} y2={PAD.top + cH} stroke="#252836" />
        <line x1={W - PAD.right} x2={W - PAD.right} y1={PAD.top} y2={PAD.top + cH} stroke="#252836" />
        <line x1={PAD.left}      x2={W - PAD.right}  y1={PAD.top + cH} y2={PAD.top + cH} stroke="#252836" />

        {oTicks.map((v, i) => (
          <text key={i} x={PAD.left - 6} y={oYPx(v) + 4}
            textAnchor="end" fill="#4f8ef7" fontSize={10} fontFamily="monospace">{fmtOpt(v)}</text>
        ))}
        {iTicks.map((v, i) => (
          <text key={i} x={W - PAD.right + 6} y={iYPx(v) + 4}
            textAnchor="start" fill="#f59e0b" fontSize={10} fontFamily="monospace">{fmtIdx(v)}</text>
        ))}
        {xTicks.map(i => (
          <g key={i}>
            <line x1={xPx(i)} x2={xPx(i)} y1={PAD.top + cH} y2={PAD.top + cH + 5} stroke="#424242" />
            <text x={xPx(i)} y={PAD.top + cH + 18}
              textAnchor="middle" fill="#424242" fontSize={10} fontFamily="monospace">
              {istTime(data[i].time)}
            </text>
          </g>
        ))}

        {hover !== null && (() => {
          const d = data[hover]
          return (
            <>
              <line x1={xPx(hover)} x2={xPx(hover)} y1={PAD.top} y2={PAD.top + cH}
                stroke="#424242" strokeWidth={1} strokeDasharray="3,3" />
              <circle cx={xPx(hover)} cy={oYPx(d.price)}    r={3.5} fill="#4f8ef7" />
              <circle cx={xPx(hover)} cy={iYPx(d.nifty)}    r={3.5} fill="#f59e0b" />
              <rect x={tipX} y={PAD.top + 8} width={TIP_W} height={TIP_H}
                rx={4} fill="#13151f" stroke="#252836" strokeWidth={1} />
              <text x={tipX + 10} y={PAD.top + 24} fill="#616161" fontSize={10}>{istTime(d.time)}</text>
              <text x={tipX + 10} y={PAD.top + 40} fill="#4f8ef7" fontSize={11} fontWeight="600">
                {'BS Price ₹' + fmtOpt(d.price)}
              </text>
              <text x={tipX + 10} y={PAD.top + 56} fill="#4f8ef7" fontSize={10} opacity={0.55}>
                {'Intrinsic ₹' + fmtOpt(d.intrinsic)}
              </text>
              <text x={tipX + 10} y={PAD.top + 72} fill="#f59e0b" fontSize={11} fontWeight="600">
                {'NIFTY ' + fmtIdx(d.nifty)}
              </text>
            </>
          )
        })()}
      </svg>
    </div>
  )
}

function OptionExpiryStrategyView() {
  const [date,    setDate]    = useState('')
  const [strike,  setStrike]  = useState('')
  const [optType, setOptType] = useState('CE')
  const [iv,      setIv]      = useState(15)
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState(null)
  const [candles, setCandles] = useState(null)

  const todayIST = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)

  const fetchChart = async () => {
    if (!date || !strike) return
    setLoading(true); setError(null); setCandles(null)
    try {
      const r = await fetch(`/api/options/nifty-intraday?date=${date}`)
      const d = await r.json()
      if (d.error) { setError(d.error); return }
      setCandles(d.candles)
    } catch (e) { setError(e.message) }
    finally { setLoading(false) }
  }

  const onKey = e => { if (e.key === 'Enter') fetchChart() }

  // Recompute chart without refetch whenever IV / strike / optType change
  const chartData = useMemo(() => {
    if (!candles || !strike) return null
    const K     = parseFloat(strike)
    const sigma = iv / 100
    const R     = 0.065

    return candles.map(c => {
      const S = c.close
      const [hh, mm] = c.time.slice(11, 16).split(':').map(Number)
      const minsElapsed = (hh - 9) * 60 + (mm - 15)
      const minsLeft    = Math.max(0, 375 - minsElapsed)
      const T           = minsLeft / (365 * 24 * 60)
      const { price, intrinsic } = bsGreeks(S, K, T, R, sigma, optType)
      return { time: c.time, price, intrinsic, nifty: S }
    })
  }, [candles, strike, optType, iv])

  // Greeks at open, midday, close
  const greeksSnap = useMemo(() => {
    if (!candles || !strike) return null
    const K = parseFloat(strike), sigma = iv / 100, R = 0.065
    return [0, Math.floor(candles.length / 2), candles.length - 1].map(i => {
      const c = candles[i]
      if (!c) return null
      const [hh, mm] = c.time.slice(11, 16).split(':').map(Number)
      const minsLeft = Math.max(0, 375 - ((hh - 9) * 60 + (mm - 15)))
      const T = minsLeft / (365 * 24 * 60)
      return { time: c.time.slice(11, 16), S: c.close, ...bsGreeks(c.close, K, T, R, sigma, optType) }
    }).filter(Boolean)
  }, [candles, strike, optType, iv])

  const fmtG = (v, dp = 4) => v?.toFixed(dp) ?? '—'

  return (
    <div className="oes">
      <div className="oes__header">
        <h2 className="oes__title">Option Expiry Strategy</h2>
        <p className="oes__sub">Theoretical Black-Scholes price for any NIFTY weekly option on expiry day — driven by historical NIFTY price movement</p>
      </div>

      <div className="oes__tool">
        <div className="oes__section-title">Intraday Chart — Theoretical Pricing</div>

        <div className="oes__controls">
          <div className="oes__ctrl-group">
            <label className="oes__ctrl-label">Expiry Date (Tuesday)</label>
            <input className="oes__ctrl-input" type="date" value={date} max={todayIST}
              onChange={e => setDate(e.target.value)} onKeyDown={onKey} />
          </div>
          <div className="oes__ctrl-group">
            <label className="oes__ctrl-label">Strike (₹)</label>
            <input className="oes__ctrl-input oes__ctrl-strike" type="number"
              value={strike} placeholder="e.g. 24000" step="50" min="1000" max="99999"
              onChange={e => setStrike(e.target.value)} onKeyDown={onKey} />
          </div>
          <div className="oes__ctrl-group">
            <label className="oes__ctrl-label">Type</label>
            <div className="oes__type-toggle">
              <button className={`oes__type-btn ${optType === 'CE' ? 'oes__type-btn--ce' : ''}`}
                onClick={() => setOptType('CE')}>CE</button>
              <button className={`oes__type-btn ${optType === 'PE' ? 'oes__type-btn--pe' : ''}`}
                onClick={() => setOptType('PE')}>PE</button>
            </div>
          </div>
          <div className="oes__ctrl-group">
            <label className="oes__ctrl-label">IV — {iv}%</label>
            <input className="oes__ctrl-iv" type="range" min="5" max="60" step="1"
              value={iv} onChange={e => setIv(Number(e.target.value))} />
          </div>
          <button className="oes__fetch-btn" onClick={fetchChart}
            disabled={!date || !strike || loading}>
            {loading ? <span className="lti__spinner" /> : 'Load Chart'}
          </button>
        </div>

        <p className="oes__hint">
          Uses Black-Scholes with NIFTY's actual intraday price movement. Adjust <strong>IV</strong> to match conditions — lower (10–12%) for calm days, higher (20–30%) for volatile days. Works for <strong>any historical date</strong> — no option tokens required.
        </p>

        {error && <div className="oes__error">{error}</div>}

        {chartData && (
          <div className="oes__result">
            <div className="oes__chart-legend">
              <span className="oes__chart-leg oes__chart-leg--opt">BS Price (IV {iv}%)</span>
              <span className="oes__chart-leg oes__chart-leg--int">Intrinsic Value</span>
              <span className="oes__chart-leg oes__chart-leg--idx">NIFTY 50</span>
            </div>

            <TheoreticalChart data={chartData} />

            {greeksSnap && (
              <div className="oes__greeks">
                <div className="oes__greeks-title">Greeks Snapshot</div>
                <table className="oes__greeks-table">
                  <thead>
                    <tr>
                      <th>Time</th><th>NIFTY</th><th>BS Price</th><th>Intrinsic</th>
                      <th>Δ Delta</th><th>Γ Gamma</th><th>Θ Theta/day</th><th>ν Vega/1%IV</th>
                    </tr>
                  </thead>
                  <tbody>
                    {greeksSnap.map((g, i) => (
                      <tr key={i}>
                        <td className="oes__g-time">{g.time}</td>
                        <td>{Math.round(g.S).toLocaleString('en-IN')}</td>
                        <td className="up">₹{g.price >= 100 ? Math.round(g.price) : g.price.toFixed(2)}</td>
                        <td>₹{g.intrinsic >= 100 ? Math.round(g.intrinsic) : g.intrinsic.toFixed(2)}</td>
                        <td className={g.delta >= 0 ? 'up' : 'dn'}>{fmtG(g.delta, 3)}</td>
                        <td>{fmtG(g.gamma, 5)}</td>
                        <td className="dn">₹{fmtG(Math.abs(g.theta), 2)}</td>
                        <td>₹{fmtG(g.vega, 2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── Expiry schedule ── */}
      <div className="oes__section-title" style={{ marginTop: '28px' }}>Expiry Schedule — India</div>
      <div className="oes__schedule-wrap">
        <table className="oes__schedule-table">
          <thead>
            <tr><th>Index</th><th>Expiry Day</th><th>Type</th><th>Lot Size</th><th>Exchange</th></tr>
          </thead>
          <tbody>
            {EXPIRY_SCHEDULE.map(row => (
              <tr key={row.index}>
                <td className="oes__sym">{row.index}</td>
                <td><span className="oes__day-badge">{row.day}</span></td>
                <td className="oes__type">{row.type}</td>
                <td>{row.lot}</td>
                <td className="oes__exch">{row.exchange}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Strategy cards ── */}
      <div className="oes__section-title" style={{ marginTop: '28px' }}>Strategies &amp; Rules</div>
      <div className="oes__cards">
        {EXPIRY_STRATEGIES.map(s => (
          <div key={s.id} className="oes__card">
            <div className="oes__card-head">
              <span className={`oes__tag ${s.tagClass}`}>{s.tag}</span>
              <span className="oes__card-title">{s.title}</span>
            </div>
            <p className="oes__card-detail">{s.detail}</p>
            <ul className="oes__rules">
              {s.rules.map((r, i) => <li key={i}>{r}</li>)}
            </ul>
          </div>
        ))}
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════
// SHARED SMALL COMPONENTS
// ═══════════════════════════════════════════════════════════════════
function SignalDot({ signal }) {
  if (!signal) return <span className="dot dot--grey" title="Loading…" />
  if (!signal.signalColor) return <span className="dot dot--grey" title="No signal yet" />
  const tip = signal.signalColor === 'green'
    ? 'Bullish — closed above 20MA & 55MA after touch'
    : 'Bearish — closed below 20MA & 55MA after touch'
  return <span className={`dot dot--${signal.signalColor}`} title={tip} />
}

function TouchInfo({ signal }) {
  if (!signal?.lastTouchTime) return <span className="touch-none">—</span>
  const t = new Date(signal.lastTouchTime).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
  return <span className={`touch touch--${signal.lastTouchColor || 'grey'}`}>{t}</span>
}

function TrendBadge({ trend }) {
  if (!trend || trend === 'neutral') return <span className="trend trend--neutral">Neutral</span>
  return <span className={`trend trend--${trend}`}>{trend === 'bullish' ? 'Bullish ↑' : 'Bearish ↓'}</span>
}

function VolumeUp({ signal }) {
  if (!signal?.volumeUp) return <span className="vol-none">—</span>
  return <span className="vol-up" title="Current 5-min candle volume ≥110% of previous candle">Volume Up ↑</span>
}

function fmt(n) {
  return Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
