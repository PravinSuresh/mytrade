import { useState, useEffect, useRef } from 'react'
import './NiftyLiveSignal.css'

// ── IST helpers ───────────────────────────────────────────────────────
const istNow   = () => new Date(Date.now() + 330 * 60000)
const istToday = () => istNow().toISOString().slice(0, 10)

function fmtTimeIST() {
  const t = istNow()
  const h = t.getUTCHours().toString().padStart(2, '0')
  const m = t.getUTCMinutes().toString().padStart(2, '0')
  const s = t.getUTCSeconds().toString().padStart(2, '0')
  return `${h}:${m}:${s}`
}

const fmtNum = n =>
  Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function enrichEvents(events) {
  let slNum = 0
  return (events ?? []).map(ev => ({ ...ev, slNum: ev.type === 'sl' ? ++slNum : null }))
}

// 9:15 AM IST = 555 min. Market to 3:30 PM = 930 min.
function isMonitoringTime() {
  const t   = istNow()
  const day = t.getUTCDay()
  if (day === 0 || day === 6) return false
  const m = t.getUTCHours() * 60 + t.getUTCMinutes()
  return m >= 555 && m < 930
}

// ── Constants ─────────────────────────────────────────────────────────
const SR_TOUCH_PTS  = 5
const EMA_TOUCH_PTS = 5
const COOLDOWN_MS   = 10 * 60 * 1000
const SR_MAX        = 4
const MA_MAX        = 3
const FUND          = 55_000
const LOT_SIZE      = 65

// ── Per-day localStorage store ────────────────────────────────────────
const storeKey = () => `nls2_${istToday()}`

const EMPTY_STORE = () => ({
  levels:             [],
  srCount:            0,
  maCount:            0,
  lastSrTime:         null,
  lastMaTime:         null,
  announcements:      [],
  openingRangeAdded:  false,
})

function loadStore() {
  try {
    const raw = localStorage.getItem(storeKey())
    if (raw) return JSON.parse(raw)
  } catch {}
  return EMPTY_STORE()
}

function saveStore(data) {
  try { localStorage.setItem(storeKey(), JSON.stringify(data)) } catch {}
}

// ── Per-day level tracking ────────────────────────────────────────────
// Keyed by level id: { ceLastSl, peLastSl } — SL frozen when NIFTY leaves zone
const trackingKey = () => `nls2_trk_${istToday()}`

function loadTracking() {
  try {
    const raw = localStorage.getItem(trackingKey())
    if (raw) return JSON.parse(raw)
  } catch {}
  return {}
}

function saveTracking(data) {
  try { localStorage.setItem(trackingKey(), JSON.stringify(data)) } catch {}
}


// ── TTS ───────────────────────────────────────────────────────────────
function speak(text) {
  if (!window.speechSynthesis) return
  window.speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  u.rate = 1.0; u.volume = 1.0
  window.speechSynthesis.speak(u)
}

// ── Component ─────────────────────────────────────────────────────────
export default function NiftyLiveSignal() {
  const [store,      setStore]     = useState(loadStore)
  const [inputVal,   setInputVal]  = useState('')
  const [inputType,  setInputType] = useState('support')
  const [niftyLtp,   setNiftyLtp]  = useState(null)
  const [ema20,      setEma20]     = useState(null)
  const [srOptions,     setSrOptions]     = useState({})
  const [levelTracking, setLevelTracking] = useState(loadTracking)
  const [monitoring,    setMonitoring]    = useState(isMonitoringTime)
  const [audioReady,    setAudioReady]    = useState(false)

  // Refs for the monitoring interval (avoids stale closures)
  const storeRef       = useRef(store)
  const ltpRef         = useRef(null)
  const emaRef         = useRef(null)
  const srOptionsRef   = useRef({})
  const trackingRef    = useRef(loadTracking())
  const prevNearRef    = useRef({})   // { [levelId]: bool } — previous proximity state
  const prevAboveSlRef = useRef({})   // { [levelId]: { ceAbove, peAbove } } — above-SL state
  useEffect(() => { storeRef.current     = store },        [store])
  useEffect(() => { ltpRef.current       = niftyLtp },     [niftyLtp])
  useEffect(() => { emaRef.current       = ema20 },        [ema20])
  useEffect(() => { srOptionsRef.current = srOptions },    [srOptions])
  useEffect(() => { trackingRef.current  = levelTracking }, [levelTracking])

  // ── Persist on every store change ────────────────────────────────
  useEffect(() => { saveStore(store) }, [store])

  // ── Reset at midnight IST (new trading day) ───────────────────────
  const todayRef = useRef(istToday())
  useEffect(() => {
    const t = setInterval(() => {
      const today = istToday()
      if (today !== todayRef.current) {
        todayRef.current = today
        setStore(EMPTY_STORE())
        setLevelTracking({})
        setSrOptions({})
        prevNearRef.current = {}
      }
    }, 60_000)
    return () => clearInterval(t)
  }, [])

  // ── Auto-add opening-range high/low after 10:15 AM IST ──────────
  // Polls every 60 s until the range is fetched (requires ≥12 candles).
  useEffect(() => {
    const tryFetch = async () => {
      const t   = istNow()
      const day = t.getUTCDay()
      if (day === 0 || day === 6) return                          // skip weekends
      const mins = t.getUTCHours() * 60 + t.getUTCMinutes()
      if (mins < 615) return                                      // before 10:15 AM
      if (storeRef.current.openingRangeAdded) return             // already done today
      try {
        const r = await fetch('/api/nifty50/opening-range')
        const d = await r.json()
        if (d.error || d.high == null || d.low == null) return
        const today = istToday()
        setStore(s => {
          if (s.openingRangeAdded) return s
          const toAdd = []
          if (!s.levels.some(l => Math.abs(l.value - d.high) <= SR_TOUCH_PTS))
            toAdd.push({ id: `or-high-${today}`, type: 'resistance', value: d.high, auto: true, label: 'OR High' })
          if (!s.levels.some(l => Math.abs(l.value - d.low) <= SR_TOUCH_PTS))
            toAdd.push({ id: `or-low-${today}`,  type: 'support',    value: d.low,  auto: true, label: 'OR Low' })
          return { ...s, openingRangeAdded: true, levels: [...s.levels, ...toAdd] }
        })
      } catch {}
    }
    tryFetch()
    const t = setInterval(tryFetch, 60_000)
    return () => clearInterval(t)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Poll NIFTY LTP — every second ────────────────────────────────
  useEffect(() => {
    const poll = async () => {
      try {
        const r = await fetch('/api/nifty50/nifty-quote')
        const d = await r.json()
        if (d.nifty?.ltp != null) setNiftyLtp(d.nifty.ltp)
      } catch {}
    }
    poll()
    const t = setInterval(poll, 1_000)
    return () => clearInterval(t)
  }, [])

  // ── Poll 20 EMA — every 60 s ─────────────────────────────────────
  useEffect(() => {
    const poll = async () => {
      try {
        const r = await fetch('/api/nifty50/nifty-ema20')
        const d = await r.json()
        if (d.ema20 != null) setEma20(d.ema20)
      } catch {}
    }
    poll()
    const t = setInterval(poll, 60_000)
    return () => clearInterval(t)
  }, [])

  // ── Poll SR option premiums — every second when levels exist ────
  useEffect(() => {
    if (!store.levels.length) { setSrOptions({}); return }
    const levels = store.levels  // captured at effect mount
    const poll = async () => {
      try {
        const vals = levels.map(l => l.value).join(',')
        const r = await fetch(`/api/nifty/sr-options?levels=${vals}`)
        const d = await r.json()
        if (!d.options) return
        setSrOptions(d.options)
      } catch {}
    }
    poll()
    const t = setInterval(poll, 1_000)
    return () => clearInterval(t)
  }, [store.levels]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Update monitoring flag — every 30 s ──────────────────────────
  useEffect(() => {
    const t = setInterval(() => setMonitoring(isMonitoringTime()), 30_000)
    return () => clearInterval(t)
  }, [])

  // ── Chrome speechSynthesis keepalive — prevents silent pause after ~14 s ──
  useEffect(() => {
    const t = setInterval(() => {
      if (!window.speechSynthesis) return
      window.speechSynthesis.pause()
      window.speechSynthesis.resume()
    }, 10_000)
    return () => clearInterval(t)
  }, [])

  const testAudio = () => {
    if (!window.speechSynthesis) return
    window.speechSynthesis.cancel()
    const u = new SpeechSynthesisUtterance('Audio ready')
    u.rate = 1.0; u.volume = 1.0
    window.speechSynthesis.speak(u)
    setAudioReady(true)
  }

  // ── Core monitoring — runs every second ──────────────────────────
  useEffect(() => {
    const t = setInterval(() => {
      if (!isMonitoringTime()) return
      const ltp = ltpRef.current
      const ema = emaRef.current
      const s   = storeRef.current
      const now = Date.now()

      let next    = { ...s }
      let updated = false

      // ── S/R proximity check ──────────────────────────────────
      if (ltp != null && s.levels.length > 0 && s.srCount < SR_MAX) {
        const coolOk = !s.lastSrTime || now - s.lastSrTime >= COOLDOWN_MS
        if (coolOk) {
          for (const lvl of s.levels) {
            if (Math.abs(ltp - lvl.value) <= SR_TOUCH_PTS) {
              const speechLabel = lvl.auto && lvl.label
                ? lvl.label.toLowerCase()
                : (lvl.type === 'support' ? 'support' : 'resistance')
              const display = lvl.auto && lvl.label
                ? `NIFTY near ${lvl.label} ${fmtNum(lvl.value)}`
                : `NIFTY near ${lvl.type.toUpperCase()} ${fmtNum(lvl.value)}`
              speak(`NIFTY near ${speechLabel} at ${Math.round(lvl.value)}`)
              const entry = { time: fmtTimeIST(), message: display, type: 'sr' }
              next = {
                ...next,
                srCount:       next.srCount + 1,
                lastSrTime:    now,
                announcements: [entry, ...next.announcements].slice(0, 30),
              }
              updated = true
              break
            }
          }
        }
      }

      // ── 20 EMA proximity check ───────────────────────────────
      if (ltp != null && ema != null && next.maCount < MA_MAX) {
        const coolOk = !next.lastMaTime || now - next.lastMaTime >= COOLDOWN_MS
        if (coolOk && Math.abs(ltp - ema) <= EMA_TOUCH_PTS) {
          speak('NIFTY touching twenty E M A')
          const entry = { time: fmtTimeIST(), message: 'NIFTY touching 20 EMA', type: 'ma' }
          next = {
            ...next,
            maCount:       next.maCount + 1,
            lastMaTime:    now,
            announcements: [entry, ...next.announcements].slice(0, 30),
          }
          updated = true
        }
      }

      if (updated) setStore(next)

      // ── Level activity: SL freeze, touch capture, milestones & SL hits ──
      if (ltp != null && s.levels.length > 0) {
        const tracking  = trackingRef.current
        const opts      = srOptionsRef.current
        const nextTrk   = { ...tracking }
        let   trkChanged = false

        for (const lvl of s.levels) {
          const isNear  = Math.abs(ltp - lvl.value) <= SR_TOUCH_PTS
          const wasNear = prevNearRef.current[lvl.id] ?? false
          prevNearRef.current[lvl.id] = isNear
          const opt     = opts[lvl.value]
          let   entry   = nextTrk[lvl.id] ?? {}

          // Freeze display SL + target on zone exit
          if (wasNear && !isNear && opt) {
            entry = {
              ...entry,
              ...(opt.otm1CePremium != null ? {
                ceLastSl:     parseFloat((opt.otm1CePremium * 0.96).toFixed(1)),
                ceLastTarget: parseFloat((opt.otm1CePremium * 1.08).toFixed(1)),
              } : {}),
              ...(opt.otm1PePremium != null ? {
                peLastSl:     parseFloat((opt.otm1PePremium * 0.96).toFixed(1)),
                peLastTarget: parseFloat((opt.otm1PePremium * 1.08).toFixed(1)),
              } : {}),
            }
            nextTrk[lvl.id] = entry
            trkChanged = true
          }

          // Capture touch premium on first zone entry
          if (isNear && !wasNear && opt) {
            const updates = {}
            if (opt.otm1CePremium != null && entry.ceTouchPremium == null) {
              updates.ceTouchPremium  = opt.otm1CePremium
              updates.ceNextMilestone = 8
              updates.ceEvents        = entry.ceEvents  ?? []
              updates.ceSlCount       = entry.ceSlCount ?? 0
              updates.ceSlMaxed       = entry.ceSlMaxed ?? false
              if (!prevAboveSlRef.current[lvl.id]) prevAboveSlRef.current[lvl.id] = {}
              prevAboveSlRef.current[lvl.id].ceAbove = true
            }
            if (opt.otm1PePremium != null && entry.peTouchPremium == null) {
              updates.peTouchPremium  = opt.otm1PePremium
              updates.peNextMilestone = 8
              updates.peEvents        = entry.peEvents  ?? []
              updates.peSlCount       = entry.peSlCount ?? 0
              updates.peSlMaxed       = entry.peSlMaxed ?? false
              if (!prevAboveSlRef.current[lvl.id]) prevAboveSlRef.current[lvl.id] = {}
              prevAboveSlRef.current[lvl.id].peAbove = true
            }
            if (Object.keys(updates).length) {
              entry = { ...entry, ...updates }
              nextTrk[lvl.id] = entry
              trkChanged = true
            }
          }

          // Milestone & SL event detection — runs every second once touched
          if (!opt) continue
          const prevAb = prevAboveSlRef.current[lvl.id] ?? {}

          // CE
          if (entry.ceTouchPremium != null && !entry.ceSlMaxed && opt.otm1CePremium != null) {
            const cur      = opt.otm1CePremium
            const ref      = entry.ceTouchPremium
            let   ceEvents = [...(entry.ceEvents ?? [])]
            let   nextMs   = entry.ceNextMilestone ?? 8
            let   slCnt    = entry.ceSlCount ?? 0
            let   slMaxed  = false
            let   evChanged = false

            while (nextMs <= 500 && cur >= ref * (1 + nextMs / 100)) {
              ceEvents.push({ type: 'milestone', pct: nextMs, time: fmtTimeIST() })
              speak(`${Math.round(lvl.value)} C E ${nextMs} percent target reached`)
              nextMs += 8; evChanged = true
            }

            const ceIsAbove = cur > ref * 0.96
            if (!ceIsAbove && (prevAb.ceAbove ?? true)) {
              slCnt += 1
              ceEvents.push({ type: 'sl', time: fmtTimeIST() })
              speak(`${Math.round(lvl.value)} C E stop loss hit, ${slCnt} of 3`)
              if (slCnt >= 3) slMaxed = true
              evChanged = true
            }
            prevAboveSlRef.current[lvl.id] = { ...prevAb, ceAbove: ceIsAbove }

            if (evChanged) {
              entry = { ...entry, ceEvents, ceNextMilestone: nextMs, ceSlCount: slCnt, ceSlMaxed: slMaxed }
              nextTrk[lvl.id] = entry
              trkChanged = true
            }
          }

          // PE
          if (entry.peTouchPremium != null && !entry.peSlMaxed && opt.otm1PePremium != null) {
            const cur      = opt.otm1PePremium
            const ref      = entry.peTouchPremium
            let   peEvents = [...(entry.peEvents ?? [])]
            let   nextMs   = entry.peNextMilestone ?? 8
            let   slCnt    = entry.peSlCount ?? 0
            let   slMaxed  = false
            let   evChanged = false

            while (nextMs <= 500 && cur >= ref * (1 + nextMs / 100)) {
              peEvents.push({ type: 'milestone', pct: nextMs, time: fmtTimeIST() })
              speak(`${Math.round(lvl.value)} P E ${nextMs} percent target reached`)
              nextMs += 8; evChanged = true
            }

            const updPrevAb = prevAboveSlRef.current[lvl.id] ?? {}
            const peIsAbove = cur > ref * 0.96
            if (!peIsAbove && (updPrevAb.peAbove ?? true)) {
              slCnt += 1
              peEvents.push({ type: 'sl', time: fmtTimeIST() })
              speak(`${Math.round(lvl.value)} P E stop loss hit, ${slCnt} of 3`)
              if (slCnt >= 3) slMaxed = true
              evChanged = true
            }
            prevAboveSlRef.current[lvl.id] = { ...updPrevAb, peAbove: peIsAbove }

            if (evChanged) {
              entry = { ...entry, peEvents, peNextMilestone: nextMs, peSlCount: slCnt, peSlMaxed: slMaxed }
              nextTrk[lvl.id] = entry
              trkChanged = true
            }
          }
        }

        if (trkChanged) { saveTracking(nextTrk); setLevelTracking(nextTrk) }
      }
    }, 1_000)
    return () => clearInterval(t)
  }, [])

  // ── Add a level ───────────────────────────────────────────────────
  const addLevel = () => {
    const val = parseFloat(inputVal)
    if (isNaN(val) || val <= 0) return
    const entry = { id: Date.now(), type: inputType, value: val }
    setStore(s => ({ ...s, levels: [...s.levels, entry] }))
    setInputVal('')
  }

  const removeLevel = id =>
    setStore(s => ({ ...s, levels: s.levels.filter(l => l.id !== id) }))

  const handleKey = e => { if (e.key === 'Enter') addLevel() }

  const srCooldownLeft = store.lastSrTime
    ? Math.max(0, COOLDOWN_MS - (Date.now() - store.lastSrTime))
    : 0
  const maCooldownLeft = store.lastMaTime
    ? Math.max(0, COOLDOWN_MS - (Date.now() - store.lastMaTime))
    : 0

  return (
    <div className="nls2">

      {/* ── Left panel — input + levels list ─────────────────── */}
      <div className="nls2__left">

        <div className="nls2__section-title">Add S/R Level</div>

        <div className="nls2__input-area">
          <input
            className="nls2__input"
            type="number"
            placeholder="NIFTY index level"
            value={inputVal}
            onChange={e => setInputVal(e.target.value)}
            onKeyDown={handleKey}
          />
          <button
            className={`nls2__type-btn nls2__type-btn--${inputType}`}
            onClick={() => setInputType(t => t === 'support' ? 'resistance' : 'support')}
          >
            {inputType === 'support' ? 'SUPPORT' : 'RESISTANCE'}
          </button>
          <button
            className="nls2__add-btn"
            onClick={addLevel}
            disabled={!inputVal.trim()}
          >
            + Add
          </button>
        </div>

        <div className="nls2__section-title nls2__levels-title">
          Today's Levels
          {store.levels.length > 0 && (
            <span className="nls2__levels-count">{store.levels.length}</span>
          )}
        </div>

        <div className="nls2__levels">
          {store.levels.length === 0 && (
            <div className="nls2__empty">No levels added yet</div>
          )}
          {[...store.levels].reverse().map(lvl => {
            const near = niftyLtp != null && Math.abs(niftyLtp - lvl.value) <= SR_TOUCH_PTS
            const opt  = srOptions[lvl.value]
            const trk  = levelTracking[lvl.id]
            const ceSl  = near && opt?.otm1CePremium != null
              ? parseFloat((opt.otm1CePremium * 0.96).toFixed(1))
              : (trk?.ceLastSl ?? null)
            const peSl  = near && opt?.otm1PePremium != null
              ? parseFloat((opt.otm1PePremium * 0.96).toFixed(1))
              : (trk?.peLastSl ?? null)
            const ceLots   = opt?.otm1CePremium > 0 ? Math.floor(FUND / (opt.otm1CePremium * LOT_SIZE)) : null
            const peLots   = opt?.otm1PePremium > 0 ? Math.floor(FUND / (opt.otm1PePremium * LOT_SIZE)) : null
            const ceTarget = near && opt?.otm1CePremium != null
              ? parseFloat((opt.otm1CePremium * 1.08).toFixed(1))
              : (trk?.ceLastTarget ?? null)
            const peTarget = near && opt?.otm1PePremium != null
              ? parseFloat((opt.otm1PePremium * 1.08).toFixed(1))
              : (trk?.peLastTarget ?? null)
            return (
              <div key={lvl.id} className="nls2__level-wrap">
                <div className={`nls2__level nls2__level--${lvl.type}${near ? ' nls2__level--near' : ''}`}>
                  <span className={`nls2__level-badge nls2__level-badge--${lvl.auto ? 'auto' : lvl.type}`}>
                    {lvl.auto ? (lvl.label || 'OR') : (lvl.type === 'support' ? 'SUP' : 'RES')}
                  </span>
                  <span className="nls2__level-val">{fmtNum(lvl.value)}</span>
                  {near && <span className="nls2__near-dot" title="Within 5 pts" />}
                  <button className="nls2__del-btn" onClick={() => removeLevel(lvl.id)}>✕</button>
                </div>
                {opt && (
                  <div className="nls2__opts">
                    <div className="nls2__opt-row">
                      <span className="nls2__opt nls2__opt--ce">
                        {opt.otm1CeStrike} CE
                        {opt.otm1CePremium != null
                          ? <strong> ₹{opt.otm1CePremium.toFixed(1)}</strong>
                          : ' —'}
                      </span>
                      {ceLots != null && (
                        <span className="nls2__lots">{ceLots} {ceLots === 1 ? 'lot' : 'lots'}</span>
                      )}
                      <div className="nls2__tgt-sl">
                        {ceTarget != null && (
                          <span className="nls2__target" title={near ? 'Target: 8% above current premium (live)' : 'Target: 8% above last premium when near (frozen)'}>
                            TGT ₹{ceTarget.toFixed(1)}
                          </span>
                        )}
                        {ceSl != null && (
                          <span className="nls2__sl" title={near ? 'Stop loss: 96% of current premium (live)' : 'Stop loss: 96% of last premium when near (frozen)'}>
                            SL ₹{ceSl.toFixed(1)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="nls2__opt-row">
                      <span className="nls2__opt nls2__opt--pe">
                        {opt.otm1PeStrike} PE
                        {opt.otm1PePremium != null
                          ? <strong> ₹{opt.otm1PePremium.toFixed(1)}</strong>
                          : ' —'}
                      </span>
                      {peLots != null && (
                        <span className="nls2__lots">{peLots} {peLots === 1 ? 'lot' : 'lots'}</span>
                      )}
                      <div className="nls2__tgt-sl">
                        {peTarget != null && (
                          <span className="nls2__target" title={near ? 'Target: 8% above current premium (live)' : 'Target: 8% above last premium when near (frozen)'}>
                            TGT ₹{peTarget.toFixed(1)}
                          </span>
                        )}
                        {peSl != null && (
                          <span className="nls2__sl" title={near ? 'Stop loss: 96% of current premium (live)' : 'Stop loss: 96% of last premium when near (frozen)'}>
                            SL ₹{peSl.toFixed(1)}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* ── Right panel — live data + log ────────────────────── */}
      <div className="nls2__right">

        {/* Live prices */}
        <div className="nls2__live">
          <div className="nls2__live-row">
            <span className="nls2__live-label">NIFTY LTP</span>
            <span className="nls2__live-val">
              {niftyLtp != null ? fmtNum(niftyLtp) : '—'}
            </span>
          </div>
          <div className="nls2__live-row">
            <span className="nls2__live-label">20 EMA</span>
            <span className="nls2__live-val nls2__live-val--ema">
              {ema20 != null ? fmtNum(ema20) : '—'}
            </span>
            {niftyLtp != null && ema20 != null && (
              <span className={`nls2__ema-dist ${Math.abs(niftyLtp - ema20) <= EMA_TOUCH_PTS ? 'nls2__ema-dist--near' : ''}`}>
                {niftyLtp >= ema20 ? '+' : ''}{(niftyLtp - ema20).toFixed(1)} pts
              </span>
            )}
          </div>
          <div className="nls2__monitor-row">
            <span className={`nls2__dot nls2__dot--${monitoring ? 'on' : 'off'}`} />
            <span className="nls2__monitor-label">
              {monitoring ? 'Monitoring active (9:15 AM – 3:30 PM)' : 'Monitoring starts at 9:15 AM IST'}
            </span>
            <button
              className={`nls2__audio-btn ${audioReady ? 'nls2__audio-btn--ready' : ''}`}
              onClick={testAudio}
              title="Click once to enable voice announcements"
            >
              {audioReady ? '🔊 On' : 'Enable audio'}
            </button>
          </div>
        </div>

        {/* Quota / cooldown summary */}
        <div className="nls2__quotas">
          <div className={`nls2__quota ${store.srCount >= SR_MAX ? 'nls2__quota--maxed' : ''}`}>
            <span className="nls2__quota-label">S/R alerts</span>
            <span className="nls2__quota-val">{store.srCount} / {SR_MAX}</span>
            {srCooldownLeft > 0 && (
              <span className="nls2__quota-cd">
                cooldown {Math.ceil(srCooldownLeft / 60000)}m
              </span>
            )}
          </div>
          <div className={`nls2__quota ${store.maCount >= MA_MAX ? 'nls2__quota--maxed' : ''}`}>
            <span className="nls2__quota-label">20 EMA alerts</span>
            <span className="nls2__quota-val">{store.maCount} / {MA_MAX}</span>
            {maCooldownLeft > 0 && (
              <span className="nls2__quota-cd">
                cooldown {Math.ceil(maCooldownLeft / 60000)}m
              </span>
            )}
          </div>
        </div>

        {/* Level Activity */}
        {store.levels.some(lvl => {
          const trk = levelTracking[lvl.id]
          return trk && (trk.ceTouchPremium != null || trk.peTouchPremium != null)
        }) && (
          <>
            <div className="nls2__section-title">Level Activity</div>
            <div className="nls2__activity">
              {store.levels.map(lvl => {
                const trk = levelTracking[lvl.id]
                if (!trk || (trk.ceTouchPremium == null && trk.peTouchPremium == null)) return null
                const opt   = srOptions[lvl.value]
                const cePct = opt?.otm1CePremium != null && trk.ceTouchPremium != null
                  ? (opt.otm1CePremium - trk.ceTouchPremium) / trk.ceTouchPremium * 100 : null
                const pePct = opt?.otm1PePremium != null && trk.peTouchPremium != null
                  ? (opt.otm1PePremium - trk.peTouchPremium) / trk.peTouchPremium * 100 : null
                const lvlLabel = lvl.auto && lvl.label
                  ? lvl.label
                  : `${fmtNum(lvl.value)} ${lvl.type === 'support' ? 'SUP' : 'RES'}`
                return (
                  <div key={lvl.id} className="nls2__act-lvl">
                    <div className="nls2__act-lvl-header">{lvlLabel}</div>

                    {trk.ceTouchPremium != null && (
                      <div className="nls2__act-side">
                        <div className="nls2__act-row">
                          <span className="nls2__act-badge nls2__act-badge--ce">CE</span>
                          {trk.ceSlMaxed
                            ? <span className="nls2__act-maxed">SL limit reached</span>
                            : cePct != null && (
                              <span className={`nls2__act-pct ${cePct >= 0 ? 'nls2__act-pct--pos' : 'nls2__act-pct--neg'}`}>
                                {cePct >= 0 ? '+' : ''}{cePct.toFixed(1)}%
                              </span>
                            )
                          }
                          <span className="nls2__act-ref">ref ₹{trk.ceTouchPremium.toFixed(1)}</span>
                        </div>
                        {enrichEvents(trk.ceEvents).map((ev, i) => (
                          <div key={i} className={`nls2__act-ev nls2__act-ev--${ev.type}`}>
                            <span className="nls2__act-ev-icon">{ev.type === 'milestone' ? '✓' : '✗'}</span>
                            <span className="nls2__act-ev-time">{ev.time}</span>
                            <span className="nls2__act-ev-desc">
                              {ev.type === 'milestone' ? `+${ev.pct}% target` : `SL hit (${ev.slNum}/3)`}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {trk.peTouchPremium != null && (
                      <div className="nls2__act-side">
                        <div className="nls2__act-row">
                          <span className="nls2__act-badge nls2__act-badge--pe">PE</span>
                          {trk.peSlMaxed
                            ? <span className="nls2__act-maxed">SL limit reached</span>
                            : pePct != null && (
                              <span className={`nls2__act-pct ${pePct >= 0 ? 'nls2__act-pct--pos' : 'nls2__act-pct--neg'}`}>
                                {pePct >= 0 ? '+' : ''}{pePct.toFixed(1)}%
                              </span>
                            )
                          }
                          <span className="nls2__act-ref">ref ₹{trk.peTouchPremium.toFixed(1)}</span>
                        </div>
                        {enrichEvents(trk.peEvents).map((ev, i) => (
                          <div key={i} className={`nls2__act-ev nls2__act-ev--${ev.type}`}>
                            <span className="nls2__act-ev-icon">{ev.type === 'milestone' ? '✓' : '✗'}</span>
                            <span className="nls2__act-ev-time">{ev.time}</span>
                            <span className="nls2__act-ev-desc">
                              {ev.type === 'milestone' ? `+${ev.pct}% target` : `SL hit (${ev.slNum}/3)`}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )}

        {/* Announcement log */}
        <div className="nls2__section-title">Announcement Log</div>
        <div className="nls2__log">
          {store.announcements.length === 0 && (
            <div className="nls2__empty">No announcements yet today</div>
          )}
          {store.announcements.map((a, i) => (
            <div key={i} className={`nls2__log-entry nls2__log-entry--${a.type}`}>
              <span className="nls2__log-time">{a.time}</span>
              <span className="nls2__log-msg">{a.message}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
