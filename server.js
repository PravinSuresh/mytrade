import dns from 'dns'
dns.setDefaultResultOrder('ipv4first')

import express from 'express'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { spawn } from 'child_process'
import Anthropic from '@anthropic-ai/sdk'

const __dirname    = path.dirname(fileURLToPath(import.meta.url))
const SESSION_FILE  = path.join(__dirname, 'zerodha_session.json')
const SIGNALS_FILE  = path.join(__dirname, 'trade_signals.json')
const PDH_PDL_FILE       = path.join(__dirname, 'pdhl_dayhl.json')
const PDHL_DAY_STATE_FILE = path.join(__dirname, 'pdhl_day_state.json')

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

const app = express()
app.use(express.json({ limit: '20mb' }))

// ── File helpers ────────────────────────────────────────────────────

const readJson  = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback } }
const writeJson = (file, data)     => fs.writeFileSync(file, JSON.stringify(data, null, 2))

// ── NFO token archive — persists instrument tokens for expired options ─
const NFO_ARCHIVE_FILE = path.join(__dirname, 'nfo_tokens_archive.json')
let _nfoArchive = readJson(NFO_ARCHIVE_FILE, {})

// ── Zerodha session ─────────────────────────────────────────────────

const loadSession  = ()    => readJson(SESSION_FILE, null)
const saveSession  = (d)   => writeJson(SESSION_FILE, d)

function getAccessToken() {
  const s = loadSession()
  if (s?.access_token) return s.access_token
  const t = process.env.ZERODHA_ACCESS_TOKEN
  return (t && !t.toLowerCase().includes('dummy')) ? t : null
}

function kiteHeaders() {
  return {
    'Authorization' : `token ${process.env.ZERODHA_API_KEY}:${getAccessToken()}`,
    'X-Kite-Version': '3',
  }
}

async function kiteGet(path) {
  const res  = await fetch(`https://api.kite.trade${path}`, { headers: kiteHeaders() })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || `Kite API error ${res.status}`)
  return data
}

// ── Market Protection — mirrors Zerodha's "Mkt. Prot." checkbox ──────
// Fetches the live LTP then returns a protective LIMIT price:
//   BUY  → rounds UP   to the next ₹0.05 tick above LTP × (1 + pct)
//   SELL → rounds DOWN to the next ₹0.05 tick below LTP × (1 − pct)
// Returns null if the quote lookup fails (caller falls back to MARKET).
const MARKET_PROTECTION_PCT = 0.01  // 1 % — same default as Zerodha UI
const NFO_TICK               = 0.05

async function protectedLimitPrice(exchange, tradingsymbol, transactionType) {
  try {
    const key  = `${exchange}:${tradingsymbol}`
    const d    = await kiteGet(`/quote?i=${encodeURIComponent(key)}`)
    const ltp  = d.data?.[key]?.last_price
    if (!(ltp > 0)) return null
    if (transactionType === 'BUY')
      return parseFloat((Math.ceil(ltp  * (1 + MARKET_PROTECTION_PCT) / NFO_TICK) * NFO_TICK).toFixed(2))
    else
      return parseFloat((Math.max(NFO_TICK, Math.floor(ltp * (1 - MARKET_PROTECTION_PCT) / NFO_TICK) * NFO_TICK)).toFixed(2))
  } catch {
    return null   // non-fatal — caller uses MARKET as fallback
  }
}

function escapeHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

// ── Zerodha auth ────────────────────────────────────────────────────

app.get('/api/zerodha/login-url', (req, res) => {
  const k = process.env.ZERODHA_API_KEY
  if (!k) return res.status(500).json({ error: 'ZERODHA_API_KEY not set' })
  res.json({ loginUrl: `https://kite.trade/connect/login?api_key=${k}&v=3` })
})

app.get('/api/zerodha/callback', async (req, res) => {
  const { request_token, status } = req.query
  if (status !== 'success' || !request_token)
    return res.status(400).send('<p>Login failed or cancelled. Close this window.</p>')

  const checksum = crypto.createHash('sha256')
    .update(process.env.ZERODHA_API_KEY + request_token + process.env.ZERODHA_API_SECRET)
    .digest('hex')

  try {
    const r = await fetch('https://api.kite.trade/session/token', {
      method : 'POST',
      headers: { 'X-Kite-Version':'3', 'Content-Type':'application/x-www-form-urlencoded' },
      body   : new URLSearchParams({ api_key: process.env.ZERODHA_API_KEY, request_token, checksum }),
    })
    const payload = await r.json()
    if (!r.ok) throw new Error(payload.message)

    const { access_token, user_id, user_name } = payload.data
    saveSession({ access_token, user_id, user_name, created_at: new Date().toISOString() })
    const safe = escapeHtml(user_name || user_id)
    res.send(`<!DOCTYPE html><html><head><title>Connected</title></head>
<body style="font-family:system-ui;background:#0f1117;color:#e0e0e0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<p>Connected as <strong>${safe}</strong>. Closing…</p>
<script>try{window.opener&&window.opener.postMessage({type:'ZERODHA_CONNECTED',userName:'${safe}'},'*')}catch(e){}setTimeout(()=>window.close(),1200)</script>
</body></html>`)
  } catch (err) {
    console.error('[callback]', err.message)
    res.status(500).send(`<p>Auth failed: ${escapeHtml(err.message)}</p>`)
  }
})

app.get('/api/zerodha/status', (req, res) => {
  const s = loadSession()
  s?.access_token
    ? res.json({ connected:true, userName:s.user_name, userId:s.user_id, createdAt:s.created_at })
    : res.json({ connected:false })
})

app.post('/api/zerodha/logout', (req, res) => {
  try { fs.unlinkSync(SESSION_FILE) } catch {}
  res.json({ ok:true })
})

// ── Signal tracking (no auto-trading) ──────────────────────────────

app.get('/api/signals', (req, res) => {
  let signals = readJson(SIGNALS_FILE, [])
  const { symbol, status } = req.query
  if (symbol) signals = signals.filter(s => s.symbol === symbol)
  if (status) signals = signals.filter(s => s.status === status)
  res.json({ signals: signals.slice(-100) })
})

app.post('/api/signals', (req, res) => {
  const { signal } = req.body
  if (!signal?.id) return res.status(400).json({ error: 'signal.id required' })
  const signals = readJson(SIGNALS_FILE, [])
  signals.push({ ...signal, savedAt: new Date().toISOString() })
  writeJson(SIGNALS_FILE, signals)
  res.json({ ok:true, id:signal.id })
})

app.patch('/api/signals/:id', (req, res) => {
  const signals = readJson(SIGNALS_FILE, [])
  const idx = signals.findIndex(s => s.id === req.params.id)
  if (idx === -1) return res.status(404).json({ error: 'Signal not found' })
  signals[idx] = { ...signals[idx], ...req.body, updatedAt: new Date().toISOString() }
  writeJson(SIGNALS_FILE, signals)
  res.json({ ok:true, signal: signals[idx] })
})

let _instrTokens = null
const delay = ms => new Promise(r => setTimeout(r, ms))

// ── Rule toggles ─────────────────────────────────────────────────────
// r1: MA20 vs MA55 trend structure
// r2: Last 2 candles on correct side of MA20 + recovery ban
// r3: Body violation ban (2+ consecutive bodies on wrong side) — default OFF
// r4: Last-4-close ban — default OFF
// r5: Close beyond opening candle body
// r6: Price movement threshold (≥1.4% from prev close or ≥1% from open + 2-candle momentum)
// r7: CPR breakout — close must be above cprTop (bull) or below cprBottom (bear) — default OFF
// r8: 2 consecutive green candles with higher closes (bull only) — default OFF
// r9: 2 consecutive red candles with lower closes (bear only) — default OFF
// r10: >1% difference from previous day's closing — default OFF
const DEFAULT_RULES = { r1: true, r2: true, r3: false, r4: false, r5: true, r6: true, r7: false, r8: false, r9: false, r10: false }

function parseRules(query) {
  const bool = (key, def) => query[key] === undefined ? def : (query[key] !== '0' && query[key] !== 'false')
  return {
    r1:  bool('r1',  DEFAULT_RULES.r1),
    r2:  bool('r2',  DEFAULT_RULES.r2),
    r3:  bool('r3',  DEFAULT_RULES.r3),
    r4:  bool('r4',  DEFAULT_RULES.r4),
    r5:  bool('r5',  DEFAULT_RULES.r5),
    r6:  bool('r6',  DEFAULT_RULES.r6),
    r7:  bool('r7',  DEFAULT_RULES.r7),
    r8:  bool('r8',  DEFAULT_RULES.r8),
    r9:  bool('r9',  DEFAULT_RULES.r9),
    r10: bool('r10', DEFAULT_RULES.r10),
  }
}

// ── NIFTY50 live data ────────────────────────────────────────────────

const NIFTY50_SYMBOLS = [
  'ADANIENT','ADANIPORTS','APOLLOHOSP','ASIANPAINT','AXISBANK',
  'BAJAJ-AUTO','BAJFINANCE','BAJAJFINSV','BEL','BHARTIARTL',
  'CIPLA','COALINDIA','ITC','DRREDDY',
  'EICHERMOT','GRASIM','HCLTECH','HDFCBANK','HDFCLIFE',
  'HEROMOTOCO','HINDALCO','HINDUNILVR','ICICIBANK','INDUSINDBK',
  'INFY','JSWSTEEL','KOTAKBANK','LT','M&M',
  'MARUTI','NESTLEIND','NTPC','ONGC','POWERGRID',
  'RELIANCE','SBILIFE','SBIN','SHRIRAMFIN','SUNPHARMA',
  'TATACONSUM','TMPV','TATASTEEL','TCS','TECHM',
  'TITAN','TRENT','ULTRACEMCO','WIPRO','ZOMATO','ETERNAL','MAXHEALTH','INDIGO'
]

// NSE F&O lot sizes — used for 15-min ATM option P&L simulation in daily-report.
// These match current NSE contract specs; update when NSE revises them.
const LOT_SIZES = {
  'ADANIENT':275,'ADANIPORTS':750,'APOLLOHOSP':125,'ASIANPAINT':200,
  'AXISBANK':1200,'BAJAJ-AUTO':250,'BAJFINANCE':125,'BAJAJFINSV':500,
  'BEL':3500,'BHARTIARTL':1850,'CIPLA':650,'COALINDIA':4200,
  'ITC':3200,'DRREDDY':125,'EICHERMOT':175,'GRASIM':475,
  'HCLTECH':700,'HDFCBANK':550,'HDFCLIFE':1100,'HEROMOTOCO':300,
  'HINDALCO':2150,'HINDUNILVR':300,'ICICIBANK':1375,'INDUSINDBK':500,
  'INFY':400,'JSWSTEEL':1350,'KOTAKBANK':400,'LT':375,
  'M&M':700,'MARUTI':100,'NESTLEIND':40,'NTPC':8250,
  'ONGC':3850,'POWERGRID':5000,'RELIANCE':500,'SBILIFE':750,
  'SBIN':1500,'SHRIRAMFIN':300,'SUNPHARMA':700,'TATACONSUM':1000,
  'TMPV':2750,'TATASTEEL':5500,'TCS':175,'TECHM':600,
  'TITAN':375,'TRENT':375,'ULTRACEMCO':100,'WIPRO':3000,
  'ZOMATO':8625,'ETERNAL':2000,'MAXHEALTH':500,'INDIGO':300,
}

let _quotesCache   = { data: null, at: null }
let _maSignalCache = {}  // keyed by symbol
let _ma1mCache     = {}  // keyed by symbol; 1-min MA proximity cache

async function getInstrumentTokens() {
  if (_instrTokens) return _instrTokens
  const res = await fetch('https://api.kite.trade/instruments/NSE', { headers: kiteHeaders() })
  const csv = await res.text()
  const lines = csv.trim().split('\n')
  const h = lines[0].split(',')
  const ti = h.indexOf('instrument_token')
  const si = h.indexOf('tradingsymbol')
  const yi = h.indexOf('instrument_type')
  const map = {}
  for (const line of lines.slice(1)) {
    const p = line.split(',')
    if (p[yi] === 'EQ') map[p[si]] = parseInt(p[ti])
  }
  _instrTokens = map
  return map
}


// ── Helpers: MA signal computation ──────────────────────────────────

// ── Candle pattern helpers ───────────────────────────────────────────
// candle format: [ts, open, high, low, close, vol]
// >3 higher-high green candles; up to 2 consecutive small red candles allowed as interruption
function detectHHPattern(candles) {
  let greenCount = 0, lastHigh = -Infinity, lastGreenBody = 0, redStreak = 0
  for (const c of candles) {
    const body    = Math.abs(c[4] - c[1])
    const isGreen = c[4] > c[1]
    if (isGreen) {
      if (c[2] > lastHigh) {
        greenCount++; lastHigh = c[2]; lastGreenBody = body; redStreak = 0
      } else {
        // green but not a new high — restart the chain from this candle
        greenCount = 1; lastHigh = c[2]; lastGreenBody = body; redStreak = 0
      }
    } else {
      if (greenCount === 0) continue
      if (redStreak >= 2 || body > 3 * lastGreenBody) {
        greenCount = 0; lastHigh = -Infinity; lastGreenBody = 0; redStreak = 0
      } else { redStreak++ }
    }
  }
  return greenCount > 3
}

// >3 lower-low red candles; up to 2 consecutive small green candles allowed as interruption
function detectLLPattern(candles) {
  let redCount = 0, lastLow = Infinity, lastRedBody = 0, greenStreak = 0
  for (const c of candles) {
    const body  = Math.abs(c[4] - c[1])
    const isRed = c[4] < c[1]
    if (isRed) {
      if (c[3] < lastLow) {
        redCount++; lastLow = c[3]; lastRedBody = body; greenStreak = 0
      } else {
        redCount = 1; lastLow = c[3]; lastRedBody = body; greenStreak = 0
      }
    } else {
      if (redCount === 0) continue
      if (greenStreak >= 2 || body > 3 * lastRedBody) {
        redCount = 0; lastLow = Infinity; lastRedBody = 0; greenStreak = 0
      } else { greenStreak++ }
    }
  }
  return redCount > 3
}

// Detects intraday pullbacks from today's 5-min candle sequence.
// Bull pullback: after 1 green candle, trigger on a red candle OR a green with lower high
//   than the previous green → resolved only when a candle closes above the high of the
//   last candle before the pullback started, or trend is cancelled.
// Bear pullback: mirror logic using red candles and lows.
function detectPullback(todayCandles, todayMas, openingBodyMax = null, openingBodyMin = null) {
  const n = todayCandles.length
  if (n < 2) return {
    bullPullback: false, bearPullback: false,
    bullPullbackHigh: null, bearPullbackLow: null,
    bullPullbackAllowed: true, bearPullbackAllowed: true,
    bullBuySignal: false, bearBuySignal: false,
    lastCompletedBullGap: null, lastCompletedBearGap: null,
  }

  // ── Bullish pullback ──────────────────────────────────────────────
  // Pullback starts: red candle OR green candle whose close < previous green's close.
  // BUY fires when:
  //   (1) green candle closes above trigger's open (red trigger) or close (green trigger), OR
  //   (2) 2+ consecutive green HH candles form and the second's close is inside the
  //       trigger candle's body (between its open and close).
  let bullPullback = false
  let bullPullbackHigh = null        // trigger BUY level shown in UI
  let bullPullbackAllowed = true
  let lastCompletedBullGap = null
  let bullBuySignal = false
  {
    let seenGreen = false, lastGreenClose = -Infinity
    let inPullback = false
    let pbTrigOpen = 0, pbTrigClose = 0, pbTrigIsRed = false
    let redBelowMaStreak = 0
    let minCloseGap = null, minWickGap = null
    let pbPrevGreenHigh = -Infinity, pbConsecGreenHH = 0
    let buyActive = false
    let bodyMaxCrossed = openingBodyMax === null  // true from start if no level given
    let pbStartedPostCross = false

    for (let i = 0; i < n; i++) {
      const c    = todayCandles[i]
      const ma20 = todayMas[i]?.ma20
      const open = c[1], high = c[2], low = c[3], close = c[4]
      const isGreen = close > open
      const isRed   = close < open

      if (!bodyMaxCrossed && close > openingBodyMax) bodyMaxCrossed = true

      if (!inPullback) {
        if (seenGreen) {
          const trigger = isRed || (isGreen && close < lastGreenClose)
          if (trigger) {
            inPullback       = true
            pbStartedPostCross = bodyMaxCrossed
            pbTrigOpen       = open; pbTrigClose = close; pbTrigIsRed = isRed
            redBelowMaStreak = (isRed && ma20 && high < ma20) ? 1 : 0
            pbPrevGreenHigh  = -Infinity; pbConsecGreenHH = 0
            buyActive        = false
            if (ma20 != null) { minCloseGap = close - ma20; minWickGap = low - ma20 }
          } else if (isGreen) {
            lastGreenClose = close
          } else {
            seenGreen = false; lastGreenClose = -Infinity
          }
        } else {
          if (isGreen) { seenGreen = true; lastGreenClose = close }
        }
      } else {
        if (ma20 != null) {
          const cg = close - ma20, wg = low - ma20
          if (minCloseGap == null || cg < minCloseGap) minCloseGap = cg
          if (minWickGap  == null || wg < minWickGap)  minWickGap  = wg
        }

        // Cancel 1: closed 0.2% below MA20
        if (ma20 && close < ma20 * 0.998) {
          inPullback = false; seenGreen = false; lastGreenClose = -Infinity
          pbTrigOpen = 0; pbTrigClose = 0; pbTrigIsRed = false
          redBelowMaStreak = 0; minCloseGap = null; minWickGap = null
          pbPrevGreenHigh = -Infinity; pbConsecGreenHH = 0; buyActive = false
          continue
        }
        // Cancel 2: 3+ red candles fully below MA20
        if (isRed && ma20 && high < ma20) {
          if (++redBelowMaStreak > 2) {
            inPullback = false; seenGreen = false; lastGreenClose = -Infinity
            pbTrigOpen = 0; pbTrigClose = 0; pbTrigIsRed = false
            redBelowMaStreak = 0; minCloseGap = null; minWickGap = null
            pbPrevGreenHigh = -Infinity; pbConsecGreenHH = 0; buyActive = false
            continue
          }
        } else { redBelowMaStreak = 0 }

        // Track consecutive green HH candles during pullback
        if (isGreen) {
          pbConsecGreenHH = (pbPrevGreenHigh > -Infinity && high > pbPrevGreenHigh)
            ? pbConsecGreenHH + 1 : 1
          pbPrevGreenHigh = high
        } else {
          pbConsecGreenHH = 0; pbPrevGreenHigh = -Infinity
        }

        // BUY conditions
        const buyLevel = pbTrigIsRed ? pbTrigOpen : pbTrigClose
        const cond1    = isGreen && close > buyLevel
        const trigMin  = Math.min(pbTrigOpen, pbTrigClose)
        const trigMax  = Math.max(pbTrigOpen, pbTrigClose)
        const cond2    = isGreen && pbConsecGreenHH >= 2 && close > trigMin && close < trigMax

        if (cond1 || cond2) {
          if (minCloseGap != null) lastCompletedBullGap = minCloseGap
          if (pbStartedPostCross) buyActive = true
          inPullback = false; seenGreen = true; lastGreenClose = close
          pbTrigOpen = 0; pbTrigClose = 0; pbTrigIsRed = false
          redBelowMaStreak = 0; minCloseGap = null; minWickGap = null
          pbPrevGreenHigh = -Infinity; pbConsecGreenHH = 0; pbStartedPostCross = false
        }
      }
    }

    bullPullback     = inPullback
    bullPullbackHigh = inPullback
      ? parseFloat((pbTrigIsRed ? pbTrigOpen : pbTrigClose).toFixed(2))
      : null
    bullBuySignal    = buyActive && !inPullback

    if (inPullback) {
      bullPullbackAllowed = lastCompletedBullGap == null
        || (minWickGap != null && minWickGap <= lastCompletedBullGap * 1.10)
    }
  }

  // ── Bearish pullback (mirror) ─────────────────────────────────────
  // Pullback starts: green candle OR red candle whose close > previous red's close.
  // SELL fires when:
  //   (1) red candle closes below trigger's open (green trigger) or close (red trigger), OR
  //   (2) 2+ consecutive red LL candles form and the second's close is inside the
  //       trigger candle's body (between its open and close).
  let bearPullback = false
  let bearPullbackLow = null         // trigger SELL level shown in UI
  let bearPullbackAllowed = true
  let lastCompletedBearGap = null
  let bearBuySignal = false
  {
    let seenRed = false, lastRedClose = Infinity
    let inPullback = false
    let pbTrigOpen = 0, pbTrigClose = 0, pbTrigIsGreen = false
    let greenAboveMaStreak = 0
    let minCloseGap = null, minWickGap = null
    let pbPrevRedLow = Infinity, pbConsecRedLL = 0
    let buyActive = false
    let bodyMinCrossed = openingBodyMin === null  // true from start if no level given
    let pbStartedPostCross = false

    for (let i = 0; i < n; i++) {
      const c    = todayCandles[i]
      const ma20 = todayMas[i]?.ma20
      const open = c[1], high = c[2], low = c[3], close = c[4]
      const isGreen = close > open
      const isRed   = close < open

      if (!bodyMinCrossed && close < openingBodyMin) bodyMinCrossed = true

      if (!inPullback) {
        if (seenRed) {
          const trigger = isGreen || (isRed && close > lastRedClose)
          if (trigger) {
            inPullback         = true
            pbStartedPostCross = bodyMinCrossed
            pbTrigOpen         = open; pbTrigClose = close; pbTrigIsGreen = isGreen
            greenAboveMaStreak = (isGreen && ma20 && low > ma20) ? 1 : 0
            pbPrevRedLow       = Infinity; pbConsecRedLL = 0
            buyActive          = false
            if (ma20 != null) { minCloseGap = ma20 - close; minWickGap = ma20 - high }
          } else if (isRed) {
            lastRedClose = close
          } else {
            seenRed = false; lastRedClose = Infinity
          }
        } else {
          if (isRed) { seenRed = true; lastRedClose = close }
        }
      } else {
        if (ma20 != null) {
          const cg = ma20 - close, wg = ma20 - high
          if (minCloseGap == null || cg < minCloseGap) minCloseGap = cg
          if (minWickGap  == null || wg < minWickGap)  minWickGap  = wg
        }

        // Cancel 1: closed 0.2% above MA20
        if (ma20 && close > ma20 * 1.002) {
          inPullback = false; seenRed = false; lastRedClose = Infinity
          pbTrigOpen = 0; pbTrigClose = 0; pbTrigIsGreen = false
          greenAboveMaStreak = 0; minCloseGap = null; minWickGap = null
          pbPrevRedLow = Infinity; pbConsecRedLL = 0; buyActive = false
          continue
        }
        // Cancel 2: 3+ green candles fully above MA20
        if (isGreen && ma20 && low > ma20) {
          if (++greenAboveMaStreak > 2) {
            inPullback = false; seenRed = false; lastRedClose = Infinity
            pbTrigOpen = 0; pbTrigClose = 0; pbTrigIsGreen = false
            greenAboveMaStreak = 0; minCloseGap = null; minWickGap = null
            pbPrevRedLow = Infinity; pbConsecRedLL = 0; buyActive = false
            continue
          }
        } else { greenAboveMaStreak = 0 }

        // Track consecutive red LL candles during pullback
        if (isRed) {
          pbConsecRedLL = (pbPrevRedLow < Infinity && low < pbPrevRedLow)
            ? pbConsecRedLL + 1 : 1
          pbPrevRedLow = low
        } else {
          pbConsecRedLL = 0; pbPrevRedLow = Infinity
        }

        // SELL conditions
        const sellLevel = pbTrigIsGreen ? pbTrigOpen : pbTrigClose
        const cond1     = isRed && close < sellLevel
        const trigMin   = Math.min(pbTrigOpen, pbTrigClose)
        const trigMax   = Math.max(pbTrigOpen, pbTrigClose)
        const cond2     = isRed && pbConsecRedLL >= 2 && close > trigMin && close < trigMax

        if (cond1 || cond2) {
          if (minCloseGap != null) lastCompletedBearGap = minCloseGap
          if (pbStartedPostCross) buyActive = true
          inPullback = false; seenRed = true; lastRedClose = close
          pbTrigOpen = 0; pbTrigClose = 0; pbTrigIsGreen = false
          greenAboveMaStreak = 0; minCloseGap = null; minWickGap = null
          pbPrevRedLow = Infinity; pbConsecRedLL = 0; pbStartedPostCross = false
        }
      }
    }

    bearPullback    = inPullback
    bearPullbackLow = inPullback
      ? parseFloat((pbTrigIsGreen ? pbTrigOpen : pbTrigClose).toFixed(2))
      : null
    bearBuySignal   = buyActive && !inPullback

    if (inPullback) {
      bearPullbackAllowed = lastCompletedBearGap == null
        || (minWickGap != null && minWickGap <= lastCompletedBearGap * 1.10)
    }
  }

  return {
    bullPullback, bearPullback,
    bullPullbackHigh, bearPullbackLow,
    bullPullbackAllowed, bearPullbackAllowed,
    bullBuySignal, bearBuySignal,
    lastCompletedBullGap: lastCompletedBullGap != null ? parseFloat(lastCompletedBullGap.toFixed(2)) : null,
    lastCompletedBearGap: lastCompletedBearGap != null ? parseFloat(lastCompletedBearGap.toFixed(2)) : null,
  }
}

// ── Stock timeline reconstruction (for Analyzer tab) ─────────────────
// Replays all of today's candles to reconstruct watchlist entries,
// pullbacks, and BUY signal opportunities with timestamps.
function reconstructTradingTimeline(allCandles, rules = DEFAULT_RULES) {
  if (!allCandles || allCandles.length < 2) return null
  const lastTs   = allCandles[allCandles.length - 1][0]
  const todayStr = lastTs.split('T')[0]
  const todayStart = allCandles.findIndex(c => c[0].startsWith(todayStr))
  if (todayStart < 0 || todayStart >= allCandles.length - 1) return null

  const fmtIST = ts => new Date(ts).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  })

  const closes = allCandles.map(c => c[4])
  const mas = closes.map((_, i) => {
    const w20 = closes.slice(Math.max(0, i - 19), i + 1)
    const w55 = closes.slice(Math.max(0, i - 54), i + 1)
    return {
      ma20: w20.length >= 20 ? w20.reduce((s, v) => s + v, 0) / 20 : null,
      ma55: w55.length >= 55 ? w55.reduce((s, v) => s + v, 0) / 55 : null,
    }
  })

  let cumTPV = 0, cumVol = 0
  const vwaps = allCandles.map((c, i) => {
    if (i < todayStart) return c[4]
    const vol = c[5] || 0
    cumTPV += ((c[2] + c[3] + c[4]) / 3) * vol
    cumVol += vol
    return cumVol > 0 ? cumTPV / cumVol : c[4]
  })

  const oc = allCandles[todayStart]
  const openingHigh = oc[2], openingLow = oc[3], openingOpen = oc[1], openingClose = oc[4]
  const prevDayClose = todayStart > 0 ? allCandles[todayStart - 1][4] : null

  // Central Pivot Range (CPR) — computed from previous trading day's full session
  let cprTop = null, cprBottom = null
  if (todayStart > 0) {
    const prevEnd     = todayStart - 1
    const prevDateStr = allCandles[prevEnd][0].split('T')[0]
    const prevStart   = allCandles.findIndex(c => c[0].startsWith(prevDateStr))
    if (prevStart >= 0) {
      let prevHigh = -Infinity, prevLow = Infinity
      for (let i = prevStart; i <= prevEnd; i++) {
        if (allCandles[i][2] > prevHigh) prevHigh = allCandles[i][2]
        if (allCandles[i][3] < prevLow)  prevLow  = allCandles[i][3]
      }
      const prevClose = allCandles[prevEnd][4]
      const pp = (prevHigh + prevLow + prevClose) / 3
      const bc = (prevHigh + prevLow) / 2
      const tc = 2 * pp - bc
      cprTop    = Math.max(tc, bc)
      cprBottom = Math.min(tc, bc)
    }
  }

  const events = []
  let watchlistTrend = null

  // Bull pullback state
  let bSeenGreen = false, bLastGreenClose = -Infinity
  let bInPb = false, bTrigOpen = 0, bTrigClose = 0, bTrigIsRed = false
  let bRedStreak = 0
  let bLastCompGap = null, bMinCloseGap = null, bMinWickGap = null, bBuySignaled = false
  let bPrevGreenHigh = -Infinity, bConsecGreenHH = 0
  let bPbInWatchlist = false   // pullback started while stock was in watchlist

  // Bear pullback state (mirror)
  let rSeenRed = false, rLastRedClose = Infinity
  let rInPb = false, rTrigOpen = 0, rTrigClose = 0, rTrigIsGreen = false
  let rGreenStreak = 0
  let rLastCompGap = null, rMinCloseGap = null, rMinWickGap = null, rBuySignaled = false
  let rPrevRedLow = Infinity, rConsecRedLL = 0
  let rPbInWatchlist = false   // pullback started while stock was in watchlist

  let prevClose = null
  let bullBodyViolated = false, bearBodyViolated = false
  let bullBodyStreak = 0, bearBodyStreak = 0

  // bull2/bear2 recovery ban: after a single-candle close-violation followed by
  // 2+ candle recovery, any body crossing within the next 1 hour permanently bans.
  let bull2Ban = false, bull2BadStreak = 0, bull2GoodStreak = 0
  let bull2InRecovery = false, bull2WindowEnd = 0, bull2Established = false
  let bear2Ban = false, bear2BadStreak = 0, bear2GoodStreak = 0
  let bear2InRecovery = false, bear2WindowEnd = 0, bear2Established = false

  // Last-4-close ban state
  let bull4Ban = false, bull4AwaitDayHigh = false, bull4AwaitSteady = false
  let bull4SteadyCount = 0, bull4DayHigh = -Infinity, bull4PrevClose = null
  let bear4Ban = false, bear4AwaitDayLow = false, bear4AwaitSteady = false
  let bear4SteadyCount = 0, bear4DayLow = Infinity, bear4PrevClose = null

  for (let j = todayStart; j < allCandles.length; j++) {
    const [ts, open, high, low, close] = allCandles[j]
    const ma20 = mas[j].ma20, ma55 = mas[j].ma55, vwap = vwaps[j]
    const isGreen = close > open, isRed = close < open
    const tl = fmtIST(ts)

    // 2+ consecutive candle bodies crossing opposite side permanently disqualifies
    if (ma20) {
      if (open < ma20 && close < ma20) { if (++bullBodyStreak >= 2) bullBodyViolated = true }
      else bullBodyStreak = 0
      if (open > ma20 && close > ma20) { if (++bearBodyStreak >= 2) bearBodyViolated = true }
      else bearBodyStreak = 0
    }

    // Last-4-close ban tracking
    {
      const prevDH = bull4DayHigh; bull4DayHigh = Math.max(bull4DayHigh, high)
      if (!bull4Ban) {
        if (j - todayStart >= 4) {
          let max4 = -Infinity
          for (let k = Math.max(todayStart, j - 4); k < j; k++)
            if (allCandles[k][4] > max4) max4 = allCandles[k][4]
          if (close <= max4) { bull4Ban = true; bull4AwaitDayHigh = true; bull4AwaitSteady = false; bull4SteadyCount = 0 }
        }
      } else if (bull4AwaitDayHigh) {
        if (prevDH > -Infinity && high > prevDH) { bull4AwaitDayHigh = false; bull4AwaitSteady = true; bull4SteadyCount = 0 }
      } else if (bull4AwaitSteady) {
        if (bull4PrevClose !== null && close > bull4PrevClose) {
          if (++bull4SteadyCount >= 4) { bull4Ban = false; bull4AwaitDayHigh = false; bull4AwaitSteady = false; bull4SteadyCount = 0 }
        } else { bull4SteadyCount = 0 }
      }
      bull4PrevClose = close
    }
    {
      const prevDL = bear4DayLow; bear4DayLow = Math.min(bear4DayLow, low)
      if (!bear4Ban) {
        if (j - todayStart >= 4) {
          let min4 = Infinity
          for (let k = Math.max(todayStart, j - 4); k < j; k++)
            if (allCandles[k][4] < min4) min4 = allCandles[k][4]
          if (close >= min4) { bear4Ban = true; bear4AwaitDayLow = true; bear4AwaitSteady = false; bear4SteadyCount = 0 }
        }
      } else if (bear4AwaitDayLow) {
        if (prevDL < Infinity && low < prevDL) { bear4AwaitDayLow = false; bear4AwaitSteady = true; bear4SteadyCount = 0 }
      } else if (bear4AwaitSteady) {
        if (bear4PrevClose !== null && close < bear4PrevClose) {
          if (++bear4SteadyCount >= 4) { bear4Ban = false; bear4AwaitDayLow = false; bear4AwaitSteady = false; bear4SteadyCount = 0 }
        } else { bear4SteadyCount = 0 }
      }
      bear4PrevClose = close
    }

    // bull2 recovery ban tracking
    if (!bull2Ban && ma20) {
      const tsMs     = new Date(ts).getTime()
      const bodyAbove = open > ma20 && close > ma20
      // Establish once 2 consecutive closes above MA20 have been seen
      if (!bull2Established && close > ma20 && j > todayStart) {
        const prevM = mas[j - 1].ma20
        if (prevM != null && allCandles[j - 1][4] > prevM) bull2Established = true
      }
      if (bull2InRecovery) {
        if (tsMs >= bull2WindowEnd) {
          bull2InRecovery = false
        } else if (!bodyAbove) {
          bull2Ban = true; bull2InRecovery = false
        }
      }
      if (!bull2Ban && bull2Established) {
        if (close > ma20) {
          if (bull2BadStreak === 1) {
            if (bodyAbove) {
              bull2GoodStreak++
              if (bull2GoodStreak >= 2 && !bull2InRecovery) {
                bull2InRecovery = true; bull2WindowEnd = tsMs + 3_600_000
                bull2BadStreak = 0; bull2GoodStreak = 0
              }
            } else { bull2BadStreak = 0; bull2GoodStreak = 0 }
          } else { bull2BadStreak = 0; bull2GoodStreak = 0 }
        } else {
          if (bull2BadStreak === 1) bull2GoodStreak = 0
          bull2BadStreak++; bull2GoodStreak = 0
        }
      }
    }

    // bear2 recovery ban tracking (mirror)
    if (!bear2Ban && ma20) {
      const tsMs      = new Date(ts).getTime()
      const bodyBelow = open < ma20 && close < ma20
      // Establish once 2 consecutive closes below MA20 have been seen
      if (!bear2Established && close < ma20 && j > todayStart) {
        const prevM = mas[j - 1].ma20
        if (prevM != null && allCandles[j - 1][4] < prevM) bear2Established = true
      }
      if (bear2InRecovery) {
        if (tsMs >= bear2WindowEnd) {
          bear2InRecovery = false
        } else if (!bodyBelow) {
          bear2Ban = true; bear2InRecovery = false
        }
      }
      if (!bear2Ban && bear2Established) {
        if (close < ma20) {
          if (bear2BadStreak === 1) {
            if (bodyBelow) {
              bear2GoodStreak++
              if (bear2GoodStreak >= 2 && !bear2InRecovery) {
                bear2InRecovery = true; bear2WindowEnd = tsMs + 3_600_000
                bear2BadStreak = 0; bear2GoodStreak = 0
              }
            } else { bear2BadStreak = 0; bear2GoodStreak = 0 }
          } else { bear2BadStreak = 0; bear2GoodStreak = 0 }
        } else {
          if (bear2BadStreak === 1) bear2GoodStreak = 0
          bear2BadStreak++; bear2GoodStreak = 0
        }
      }
    }

    // Last 2 candles (current + previous) must close on the same side of MA20
    const prev1Close = j > todayStart ? allCandles[j - 1][4] : null
    const prev1Ma20  = j > todayStart ? mas[j - 1].ma20 : null
    const bull2 = ma20 != null && close > ma20 && prev1Ma20 != null && prev1Close != null && prev1Close > prev1Ma20
    const bear2 = ma20 != null && close < ma20 && prev1Ma20 != null && prev1Close != null && prev1Close < prev1Ma20

    const bullAboveCPR = cprTop    != null && close > cprTop
    const bearBelowCPR = cprBottom != null && close < cprBottom

    // >1.4% change from previous day close
    const bullUp1_5 = prevDayClose != null && close > prevDayClose * 1.014
    const bearDn1_5 = prevDayClose != null && close < prevDayClose * 0.986

    // Alternate path: ≥1% from opening price + 2 consecutive same-color HH+HL (bull) or LL+LH (bear) candles
    const bullUp1_0 = openingOpen != null && close > openingOpen * 1.010
    const bearDn1_0 = openingOpen != null && close < openingOpen * 0.990
    const bull2Mom = j - todayStart >= 1
      && allCandles[j-1][4] > allCandles[j-1][1] && close > open
      && close > allCandles[j-1][4] && open > allCandles[j-1][1]
    const bear2Mom = j - todayStart >= 1
      && allCandles[j-1][4] < allCandles[j-1][1] && close < open
      && close < allCandles[j-1][4] && open < allCandles[j-1][1]

    // r8: 2 consecutive 5-min green candles with higher closing prices
    const bullGreenGreen = j - todayStart >= 1
      && allCandles[j-1][4] > allCandles[j-1][1]
      && close > open
      && close > allCandles[j-1][4]

    // r9: 2 consecutive 5-min red candles with lower closing prices
    const bearRedRed = j - todayStart >= 1
      && allCandles[j-1][4] < allCandles[j-1][1]
      && close < open
      && close < allCandles[j-1][4]

    // r10: >1% difference from previous day's closing
    const bullUp1pct = prevDayClose != null && close > prevDayClose * 1.01
    const bearDn1pct = prevDayClose != null && close < prevDayClose * 0.99

    // VWAP not used for watchlist qualification
    const isClearBull = !!(ma20 && ma55
      && (!rules.r1  || ma20 > ma55)
      && (!rules.r2  || (bull2 && !bull2Ban))
      && (!rules.r3  || !bullBodyViolated)
      && (!rules.r4  || !bull4Ban)
      && (!rules.r5  || close > Math.max(openingOpen, openingClose))
      && (!rules.r6  || (bullUp1_5 || (bullUp1_0 && bull2Mom)))
      && (!rules.r7  || bullAboveCPR)
      && (!rules.r8  || tl >= '09:30' || bullGreenGreen)
      && (!rules.r10 || tl >= '09:30' || bullUp1pct)
    )
    const isClearBear = !!(ma20 && ma55
      && (!rules.r1  || ma20 < ma55)
      && (!rules.r2  || (bear2 && !bear2Ban))
      && (!rules.r3  || !bearBodyViolated)
      && (!rules.r4  || !bear4Ban)
      && (!rules.r5  || close < Math.min(openingOpen, openingClose))
      && (!rules.r6  || (bearDn1_5 || (bearDn1_0 && bear2Mom)))
      && (!rules.r7  || bearBelowCPR)
      && (!rules.r9  || tl >= '09:30' || bearRedRed)
      && (!rules.r10 || tl >= '09:30' || bearDn1pct)
    )

    const bullExitReasons = () => {
      const r = []
      if (rules.r1 && !(ma20 && ma55 && ma20 > ma55)) r.push('MA20 crossed below MA55')
      if (rules.r2 && bull2Ban) r.push('permanently excluded — candle body crossed MA20 during 1-hour recovery window')
      else if (rules.r2 && !bull2) r.push('last 2 candles no longer both closing above MA20')
      if (rules.r4 && bull4Ban) r.push('close did not exceed highest close of last 4 candles — awaiting new day\'s high then 4-candle steady increment to re-enter')
      if (rules.r6 && !bullUp1_5 && !(bullUp1_0 && bull2Mom)) r.push('price movement below threshold (not up ≥1.4% from prev close, and ≥1% from open + 2-candle momentum not met)')
      if (rules.r5 && !(close > Math.max(openingOpen, openingClose))) r.push('close fell below opening candle body')
      if (rules.r3 && bullBodyViolated) r.push('2 consecutive candle bodies (open or close) crossed below MA20')
      if (rules.r7 && !bullAboveCPR) r.push(`close below CPR top (₹${cprTop?.toFixed(2)}) — not above Central Pivot Range`)
      if (rules.r8  && tl < '09:30' && !bullGreenGreen) r.push('last 2 candles are not both green with rising closes (pre-9:30 AM)')
      if (rules.r10 && tl < '09:30' && !bullUp1pct) r.push('price not more than 1% above previous day\'s close (pre-9:30 AM)')
      return r
    }
    const bearExitReasons = () => {
      const r = []
      if (rules.r1 && !(ma20 && ma55 && ma20 < ma55)) r.push('MA20 crossed above MA55')
      if (rules.r2 && bear2Ban) r.push('permanently excluded — candle body crossed MA20 during 1-hour recovery window')
      else if (rules.r2 && !bear2) r.push('last 2 candles no longer both closing below MA20')
      if (rules.r4 && bear4Ban) r.push('close did not fall below lowest close of last 4 candles — awaiting new day\'s low then 4-candle steady decrement to re-enter')
      if (rules.r6 && !bearDn1_5 && !(bearDn1_0 && bear2Mom)) r.push('price movement above threshold (not down ≥1.4% from prev close, and ≥1% from open + 2-candle momentum not met)')
      if (rules.r5 && !(close < Math.min(openingOpen, openingClose))) r.push('close rose above opening candle body')
      if (rules.r3 && bearBodyViolated) r.push('2 consecutive candle bodies (open or close) crossed above MA20')
      if (rules.r7 && !bearBelowCPR) r.push(`close above CPR bottom (₹${cprBottom?.toFixed(2)}) — not below Central Pivot Range`)
      if (rules.r9  && tl < '09:30' && !bearRedRed) r.push('last 2 candles are not both red with falling closes (pre-9:30 AM)')
      if (rules.r10 && tl < '09:30' && !bearDn1pct) r.push('price not more than 1% below previous day\'s close (pre-9:30 AM)')
      return r
    }

    if (isClearBull && watchlistTrend !== 'bullish') {
      if (watchlistTrend === 'bearish') events.push({ type: 'watchlist_exit', time: tl, trend: 'bearish', reasons: bearExitReasons() })
      watchlistTrend = 'bullish'
      events.push({ type: 'watchlist_entry', time: tl, trend: 'bullish' })
    } else if (isClearBear && watchlistTrend !== 'bearish') {
      if (watchlistTrend === 'bullish') events.push({ type: 'watchlist_exit', time: tl, trend: 'bullish', reasons: bullExitReasons() })
      watchlistTrend = 'bearish'
      events.push({ type: 'watchlist_entry', time: tl, trend: 'bearish' })
    } else if (!isClearBull && watchlistTrend === 'bullish') {
      events.push({ type: 'watchlist_exit', time: tl, trend: 'bullish', reasons: bullExitReasons() })
      watchlistTrend = null
    } else if (!isClearBear && watchlistTrend === 'bearish') {
      events.push({ type: 'watchlist_exit', time: tl, trend: 'bearish', reasons: bearExitReasons() })
      watchlistTrend = null
    }

    // ── Bull pullback ────────────────────────────────────────────────
    if (!bInPb) {
      if (bSeenGreen) {
        const trigger = isRed || (isGreen && close < bLastGreenClose)
        if (trigger) {
          bInPb = true
          bPbInWatchlist = (watchlistTrend === 'bullish')
          bTrigOpen = open; bTrigClose = close; bTrigIsRed = isRed
          bRedStreak = (isRed && ma20 && high < ma20) ? 1 : 0
          bBuySignaled = false; bPrevGreenHigh = -Infinity; bConsecGreenHH = 0
          bMinCloseGap = ma20 != null ? close - ma20 : null
          bMinWickGap  = ma20 != null ? low   - ma20 : null
          events.push({ type: 'pullback_start', time: tl, trend: 'bullish' })
        } else if (isGreen) { bLastGreenClose = close }
        else { bSeenGreen = false; bLastGreenClose = -Infinity }
      } else if (isGreen) { bSeenGreen = true; bLastGreenClose = close }
    } else {
      if (ma20 != null) {
        const cg = close - ma20, wg = low - ma20
        if (bMinCloseGap == null || cg < bMinCloseGap) bMinCloseGap = cg
        if (bMinWickGap  == null || wg < bMinWickGap)  bMinWickGap  = wg
      }

      // Track consecutive green HH candles during pullback
      if (isGreen) {
        bConsecGreenHH = (bPrevGreenHigh > -Infinity && high > bPrevGreenHigh) ? bConsecGreenHH + 1 : 1
        bPrevGreenHigh = high
      } else { bConsecGreenHH = 0; bPrevGreenHigh = -Infinity }

      // BUY signal check (fires once per pullback, only if pullback started while in watchlist)
      if (watchlistTrend === 'bullish' && !bBuySignaled && bPbInWatchlist) {
        const bBuyLevel = bTrigIsRed ? bTrigOpen : bTrigClose
        const bTrigMin  = Math.min(bTrigOpen, bTrigClose), bTrigMax = Math.max(bTrigOpen, bTrigClose)
        const bCond1    = isGreen && close > bBuyLevel
        const bCond2    = isGreen && bConsecGreenHH >= 2 && close > bTrigMin && close < bTrigMax
        if (bCond1 || bCond2) {
          bBuySignaled = true
          events.push({ type: 'buy_signal', time: tl, trend: 'bullish', level: parseFloat(bBuyLevel.toFixed(2)) })
        }
      }

      // Cancel 1
      if (ma20 && close < ma20 * 0.998) {
        if (bMinCloseGap != null) bLastCompGap = bMinCloseGap
        bInPb = false; bPbInWatchlist = false; bSeenGreen = false; bLastGreenClose = -Infinity
        bTrigOpen = 0; bTrigClose = 0; bTrigIsRed = false
        bRedStreak = 0; bMinCloseGap = null; bMinWickGap = null
        bPrevGreenHigh = -Infinity; bConsecGreenHH = 0
        events.push({ type: 'pullback_end', time: tl, trend: 'bullish', reason: 'cancelled — closed below 20MA' })
        prevClose = close; continue
      }
      // Cancel 2
      if (isRed && ma20 && high < ma20) {
        if (++bRedStreak > 2) {
          if (bMinCloseGap != null) bLastCompGap = bMinCloseGap
          bInPb = false; bPbInWatchlist = false; bSeenGreen = false; bLastGreenClose = -Infinity
          bTrigOpen = 0; bTrigClose = 0; bTrigIsRed = false
          bRedStreak = 0; bMinCloseGap = null; bMinWickGap = null
          bPrevGreenHigh = -Infinity; bConsecGreenHH = 0
          events.push({ type: 'pullback_end', time: tl, trend: 'bullish', reason: 'cancelled — 3+ red candles below 20MA' })
          prevClose = close; continue
        }
      } else { bRedStreak = 0 }

      // Resolve: same conditions as BUY signal
      const bBuyLevel = bTrigIsRed ? bTrigOpen : bTrigClose
      const bTrigMin  = Math.min(bTrigOpen, bTrigClose), bTrigMax = Math.max(bTrigOpen, bTrigClose)
      if ((isGreen && close > bBuyLevel) ||
          (isGreen && bConsecGreenHH >= 2 && close > bTrigMin && close < bTrigMax)) {
        if (bMinCloseGap != null) bLastCompGap = bMinCloseGap
        bInPb = false; bPbInWatchlist = false; bSeenGreen = true; bLastGreenClose = close
        bTrigOpen = 0; bTrigClose = 0; bTrigIsRed = false
        bRedStreak = 0; bMinCloseGap = null; bMinWickGap = null
        bPrevGreenHigh = -Infinity; bConsecGreenHH = 0
        events.push({ type: 'pullback_end', time: tl, trend: 'bullish', reason: 'resolved' })
      }
    }

    // ── Bear pullback (mirror) ───────────────────────────────────────
    if (!rInPb) {
      if (rSeenRed) {
        const trigger = isGreen || (isRed && close > rLastRedClose)
        if (trigger) {
          rInPb = true
          rPbInWatchlist = (watchlistTrend === 'bearish')
          rTrigOpen = open; rTrigClose = close; rTrigIsGreen = isGreen
          rGreenStreak = (isGreen && ma20 && low > ma20) ? 1 : 0
          rBuySignaled = false; rPrevRedLow = Infinity; rConsecRedLL = 0
          rMinCloseGap = ma20 != null ? ma20 - close : null
          rMinWickGap  = ma20 != null ? ma20 - high  : null
          events.push({ type: 'pullback_start', time: tl, trend: 'bearish' })
        } else if (isRed) { rLastRedClose = close }
        else { rSeenRed = false; rLastRedClose = Infinity }
      } else if (isRed) { rSeenRed = true; rLastRedClose = close }
    } else {
      if (ma20 != null) {
        const cg = ma20 - close, wg = ma20 - high
        if (rMinCloseGap == null || cg < rMinCloseGap) rMinCloseGap = cg
        if (rMinWickGap  == null || wg < rMinWickGap)  rMinWickGap  = wg
      }

      // Track consecutive red LL candles during pullback
      if (isRed) {
        rConsecRedLL = (rPrevRedLow < Infinity && low < rPrevRedLow) ? rConsecRedLL + 1 : 1
        rPrevRedLow = low
      } else { rConsecRedLL = 0; rPrevRedLow = Infinity }

      // SELL signal check (fires once per pullback, only if pullback started while in watchlist)
      if (watchlistTrend === 'bearish' && !rBuySignaled && rPbInWatchlist) {
        const rSellLevel = rTrigIsGreen ? rTrigOpen : rTrigClose
        const rTrigMin   = Math.min(rTrigOpen, rTrigClose), rTrigMax = Math.max(rTrigOpen, rTrigClose)
        const rCond1     = isRed && close < rSellLevel
        const rCond2     = isRed && rConsecRedLL >= 2 && close > rTrigMin && close < rTrigMax
        if (rCond1 || rCond2) {
          rBuySignaled = true
          events.push({ type: 'buy_signal', time: tl, trend: 'bearish', level: parseFloat(rSellLevel.toFixed(2)) })
        }
      }

      // Cancel 1
      if (ma20 && close > ma20 * 1.002) {
        if (rMinCloseGap != null) rLastCompGap = rMinCloseGap
        rInPb = false; rPbInWatchlist = false; rSeenRed = false; rLastRedClose = Infinity
        rTrigOpen = 0; rTrigClose = 0; rTrigIsGreen = false
        rGreenStreak = 0; rMinCloseGap = null; rMinWickGap = null
        rPrevRedLow = Infinity; rConsecRedLL = 0
        events.push({ type: 'pullback_end', time: tl, trend: 'bearish', reason: 'cancelled — closed above 20MA' })
        prevClose = close; continue
      }
      // Cancel 2
      if (isGreen && ma20 && low > ma20) {
        if (++rGreenStreak > 2) {
          if (rMinCloseGap != null) rLastCompGap = rMinCloseGap
          rInPb = false; rPbInWatchlist = false; rSeenRed = false; rLastRedClose = Infinity
          rTrigOpen = 0; rTrigClose = 0; rTrigIsGreen = false
          rGreenStreak = 0; rMinCloseGap = null; rMinWickGap = null
          rPrevRedLow = Infinity; rConsecRedLL = 0
          events.push({ type: 'pullback_end', time: tl, trend: 'bearish', reason: 'cancelled — 3+ green candles above 20MA' })
          prevClose = close; continue
        }
      } else { rGreenStreak = 0 }

      // Resolve: same conditions as SELL signal
      const rSellLevel = rTrigIsGreen ? rTrigOpen : rTrigClose
      const rTrigMin   = Math.min(rTrigOpen, rTrigClose), rTrigMax = Math.max(rTrigOpen, rTrigClose)
      if ((isRed && close < rSellLevel) ||
          (isRed && rConsecRedLL >= 2 && close > rTrigMin && close < rTrigMax)) {
        if (rMinCloseGap != null) rLastCompGap = rMinCloseGap
        rInPb = false; rPbInWatchlist = false; rSeenRed = true; rLastRedClose = close
        rTrigOpen = 0; rTrigClose = 0; rTrigIsGreen = false
        rGreenStreak = 0; rMinCloseGap = null; rMinWickGap = null
        rPrevRedLow = Infinity; rConsecRedLL = 0
        events.push({ type: 'pullback_end', time: tl, trend: 'bearish', reason: 'resolved' })
      }
    }

    prevClose = close
  }

  // Capture final MA values to determine structural trend direction
  const lastMas = mas[allCandles.length - 1] || {}
  const finalMa20 = lastMas.ma20 ?? null
  const finalMa55 = lastMas.ma55 ?? null

  // If the stock never entered the watchlist, record why it failed on the last candle
  const neverEntered = !events.some(e => e.type === 'watchlist_entry')
  let neverEnteredReasons = null
  if (neverEntered && allCandles.length > todayStart) {
    const j = allCandles.length - 1
    const [lastTs, lastOpen,, , lastClose] = allCandles[j]
    const lastTl = fmtIST(lastTs)
    const lastMa20 = finalMa20, lastMa55 = finalMa55
    const lastPrev1Close = j > todayStart ? allCandles[j - 1][4] : null
    const lastPrev1Ma20  = j > todayStart ? mas[j - 1].ma20 : null
    const lastBear2 = lastMa20 != null && lastClose < lastMa20 && lastPrev1Ma20 != null && lastPrev1Close != null && lastPrev1Close < lastPrev1Ma20
    const lastBull2 = lastMa20 != null && lastClose > lastMa20 && lastPrev1Ma20 != null && lastPrev1Close != null && lastPrev1Close > lastPrev1Ma20
    const prevDayClose = todayStart > 0 ? allCandles[todayStart - 1][4] : null
    const lastBearDn1_5 = prevDayClose != null && lastClose < prevDayClose * 0.986
    const lastBullUp1_5 = prevDayClose != null && lastClose > prevDayClose * 1.014
    const lastBearDn1_0 = openingOpen != null && lastClose < openingOpen * 0.990
    const lastBullUp1_0 = openingOpen != null && lastClose > openingOpen * 1.010
    const lastPrev1Open = j > todayStart ? allCandles[j - 1][1] : null
    const lastBear2Mom = lastPrev1Close != null && lastPrev1Open != null
      && lastPrev1Close < lastPrev1Open && lastClose < lastOpen
      && lastClose < lastPrev1Close && lastOpen < lastPrev1Open
    const lastBull2Mom = lastPrev1Close != null && lastPrev1Open != null
      && lastPrev1Close > lastPrev1Open && lastClose > lastOpen
      && lastClose > lastPrev1Close && lastOpen > lastPrev1Open
    const lastBullGreenGreen = lastPrev1Close != null && lastPrev1Open != null
      && lastPrev1Close > lastPrev1Open && lastClose > lastOpen && lastClose > lastPrev1Close
    const lastBearRedRed = lastPrev1Close != null && lastPrev1Open != null
      && lastPrev1Close < lastPrev1Open && lastClose < lastOpen && lastClose < lastPrev1Close
    const lastBullUp1pct = prevDayClose != null && lastClose > prevDayClose * 1.01
    const lastBearDn1pct = prevDayClose != null && lastClose < prevDayClose * 0.99

    if (finalMa20 != null && finalMa55 != null && finalMa20 < finalMa55) {
      // Stock was structurally bearish — report bear failure reasons
      const r = []
      if (bear2Ban) r.push('permanently excluded — candle body crossed MA20 during 1-hour recovery window')
      else if (!lastBear2) r.push('last 2 candles did not both close below MA20')
      if (bear4Ban) r.push('close did not fall below lowest close of last 4 candles')
      if (!lastBearDn1_5 && !(lastBearDn1_0 && lastBear2Mom)) r.push('price not down ≥1.4% from prev close, and ≥1% from opening price + 2-candle momentum not met')
      if (!(lastClose < Math.min(openingOpen, openingClose))) r.push(`close (₹${lastClose}) did not fall below opening candle body floor (₹${Math.min(openingOpen, openingClose)})`)
      if (bearBodyViolated) r.push('2+ consecutive candle bodies crossed above MA20 — permanently excluded')
      if (rules.r7  && cprBottom != null && !(lastClose < cprBottom)) r.push(`close (₹${lastClose}) did not fall below CPR bottom (₹${cprBottom.toFixed(2)})`)
      if (rules.r9  && lastTl < '09:30' && !lastBearRedRed) r.push('last 2 candles are not both red with falling closes (pre-9:30 AM)')
      if (rules.r10 && lastTl < '09:30' && !lastBearDn1pct) r.push('price not more than 1% below previous day\'s close (pre-9:30 AM)')
      neverEnteredReasons = r
    } else if (finalMa20 != null && finalMa55 != null && finalMa20 > finalMa55) {
      const r = []
      if (bull2Ban) r.push('permanently excluded — candle body crossed MA20 during 1-hour recovery window')
      else if (!lastBull2) r.push('last 2 candles did not both close above MA20')
      if (bull4Ban) r.push('close did not exceed highest close of last 4 candles')
      if (!lastBullUp1_5 && !(lastBullUp1_0 && lastBull2Mom)) r.push('price not up ≥1.4% from prev close, and ≥1% from opening price + 2-candle momentum not met')
      if (!(lastClose > Math.max(openingOpen, openingClose))) r.push(`close (₹${lastClose}) did not rise above opening candle body ceiling (₹${Math.max(openingOpen, openingClose)})`)
      if (bullBodyViolated) r.push('2+ consecutive candle bodies crossed below MA20 — permanently excluded')
      if (rules.r7  && cprTop != null && !(lastClose > cprTop)) r.push(`close (₹${lastClose}) did not rise above CPR top (₹${cprTop.toFixed(2)})`)
      if (rules.r8  && lastTl < '09:30' && !lastBullGreenGreen) r.push('last 2 candles are not both green with rising closes (pre-9:30 AM)')
      if (rules.r10 && lastTl < '09:30' && !lastBullUp1pct) r.push('price not more than 1% above previous day\'s close (pre-9:30 AM)')
      neverEnteredReasons = r
    }
  }

  return { date: todayStr, events, openingOpen, openingHigh, openingLow, finalMa20, finalMa55, neverEnteredReasons }
}

// Returns true if any today's 5-min candle has volume ≥ 2× the historical average
// for the same time slot (HH:MM) across past days in the candles array.
function computeRvolSpike(candles, todayStart) {
  if (todayStart <= 0) return false
  const slotVols = {}
  for (let i = 0; i < todayStart; i++) {
    const slot = candles[i][0].substring(11, 16)  // 'HH:MM' from IST timestamp
    if (!slotVols[slot]) slotVols[slot] = []
    slotVols[slot].push(candles[i][5] || 0)
  }
  for (let i = todayStart; i < candles.length; i++) {
    const slot = candles[i][0].substring(11, 16)
    const vol  = candles[i][5] || 0
    const vols = slotVols[slot]
    if (!vols?.length) continue
    const avg = vols.reduce((a, b) => a + b, 0) / vols.length
    if (avg > 0 && vol / avg >= 2) return true
  }
  return false
}

function computeMaSignal(candles, rules = DEFAULT_RULES) {
  const empty = {
    ma20: null, ma55: null, vwap: null, vwapBelowMa55: null,
    vwapRising: false, vwapFalling: false,
    signalColor: null, lastTouchTime: null, lastTouchColor: null,
    trend: 'neutral', volumeUp: false, hhPattern: false, llPattern: false,
    aboveMa20: null, clearBullTrend: false, clearBearTrend: false, ma20Crosses: 0,
    bullPullback: false, bearPullback: false,
    bullPullbackHigh: null, bearPullbackLow: null, lastClose: null,
    bullPullbackAllowed: true, bearPullbackAllowed: true,
    lastCompletedBullGap: null, lastCompletedBearGap: null,
    openingOpen: null,
  }
  if (!candles || candles.length < 20) return empty

  // candles: [timestamp, open, high, low, close, volume]
  const closes = candles.map(c => c[4])

  const mas = closes.map((_, i) => {
    const w20 = closes.slice(Math.max(0, i - 19), i + 1)
    const w55 = closes.slice(Math.max(0, i - 54), i + 1)
    return {
      ma20: w20.length >= 20 ? w20.reduce((a, b) => a + b, 0) / 20 : null,
      ma55: w55.length >= 55 ? w55.reduce((a, b) => a + b, 0) / 55 : null,
    }
  })

  // VWAP resets daily — find where today's session starts and accumulate from there
  const lastDate   = candles[candles.length - 1][0].split('T')[0]
  const todayStart = candles.findIndex(c => c[0].startsWith(lastDate))
  let cumTPV = 0, cumVol = 0
  const vwapArr = candles.map((c, i) => {
    if (i < todayStart) return c[4]  // pre-today: fill with close (unused in final VWAP)
    const vol = c[5] || 0
    cumTPV += ((c[2] + c[3] + c[4]) / 3) * vol
    cumVol += vol
    return cumVol > 0 ? cumTPV / cumVol : c[4]
  })
  const currentVwap = vwapArr[vwapArr.length - 1]
  const prevVwapIdx = vwapArr.length - 2
  const prevVwap    = prevVwapIdx >= todayStart ? vwapArr[prevVwapIdx] : null
  const vwapRising  = prevVwap != null && currentVwap > prevVwap
  const vwapFalling = prevVwap != null && currentVwap < prevVwap

  // 20MA touch → signal from next candle
  let signalColor    = null
  let lastTouchTime  = null
  let lastTouchColor = null
  for (let i = candles.length - 2; i >= 0; i--) {
    const { ma20 } = mas[i]
    if (!ma20) continue
    const high = candles[i][2], low = candles[i][3]
    if (low <= ma20 && ma20 <= high) {
      lastTouchTime = candles[i][0]
      const nClose = candles[i + 1]?.[4]
      const nMas   = mas[i + 1]
      if (nClose !== undefined && nMas?.ma20) {
        const refMa55 = nMas.ma55 ?? nMas.ma20
        if (nClose > nMas.ma20 && nClose > refMa55)      { signalColor = 'green'; lastTouchColor = 'green' }
        else if (nClose < nMas.ma20 && nClose < refMa55) { signalColor = 'red';   lastTouchColor = 'red'   }
      }
      break
    }
  }

  // 55MA touch — most recent candle whose range overlaps ma55
  let last55TouchTime = null
  for (let i = candles.length - 2; i >= 0; i--) {
    const { ma55 } = mas[i]
    if (!ma55) continue
    const high = candles[i][2], low = candles[i][3]
    if (low <= ma55 && ma55 <= high) {
      last55TouchTime = candles[i][0]
      break
    }
  }

  // Trend: bullish if last 8 closes all ≥ 20MA; bearish if last 8 closes all ≤ 20MA
  // Scan today's candles: find the longest run of consecutive candles fully on the wrong side.
  // A brief 1–2 candle dip that recovers is noise; 3+ consecutive is a real trend break.
  let maxBelowRun = 0, curBelowRun = 0
  let maxAboveRun = 0, curAboveRun = 0
  for (let i = todayStart; i < candles.length; i++) {
    const ma = mas[i].ma20
    if (!ma) continue
    const high = candles[i][2], low = candles[i][3]
    if (high < ma) { curBelowRun++; curAboveRun = 0 }        // fully below
    else if (low > ma) { curAboveRun++; curBelowRun = 0 }    // fully above
    else { curBelowRun = 0; curAboveRun = 0 }                 // touching — reset both
    if (curBelowRun > maxBelowRun) maxBelowRun = curBelowRun
    if (curAboveRun > maxAboveRun) maxAboveRun = curAboveRun
  }
  // Disqualify only if 3+ consecutive candles (~15 min) went fully to the wrong side
  const badBelowToday = maxBelowRun >= 3
  const badAboveToday = maxAboveRun >= 3

  // Trend: last 4 candles from today must all be on the correct side (touching OK)
  //        AND no sustained excursion (3+ candles) to the opposite side today
  let trend = 'neutral'
  const TREND_N = 4
  const recentWithMa = []
  for (let i = candles.length - 1; i >= todayStart && recentWithMa.length < TREND_N; i--) {
    if (mas[i].ma20 !== null) recentWithMa.unshift({ high: candles[i][2], low: candles[i][3], ma20: mas[i].ma20 })
  }
  if (recentWithMa.length >= TREND_N) {
    if (recentWithMa.every(c => c.high >= c.ma20) && !badBelowToday) trend = 'bullish'
    else if (recentWithMa.every(c => c.low <= c.ma20) && !badAboveToday) trend = 'bearish'
  }

  // Volume surge
  const cn = candles.length
  const curVol2  = candles[cn - 1][5] || 0
  const prevVol2 = candles[cn - 2]?.[5] || 0
  const volumeUp  = prevVol2 > 0 && curVol2 >= prevVol2 * 1.10
  const rvolSpike = computeRvolSpike(candles, todayStart)

  const latest = mas[mas.length - 1]
  const vwapBelowMa55 = latest.ma55 ? currentVwap < latest.ma55 : null

  const hhPattern = detectHHPattern(candles)
  const llPattern = hhPattern ? false : detectLLPattern(candles)

  const lastClose = candles[candles.length - 1][4]
  const aboveMa20 = latest.ma20 !== null ? (lastClose >= latest.ma20) : null

  // Count definitive trend-direction changes today (whipsaw filter).
  // A side change only registers when the stock stays fully on the new side for
  // 3+ consecutive candles — matching the same noise threshold used in trend detection.
  // Candles touching the MA are skipped (treated as neutral).
  let ma20Crosses = 0
  let crossSide   = null  // last confirmed side (after 3+ run)
  let pendingSide = null  // candidate new side
  let pendingRun  = 0     // consecutive candles on pendingSide
  for (let i = todayStart; i < candles.length; i++) {
    const ma = mas[i].ma20
    if (!ma) continue
    const high = candles[i][2], low = candles[i][3]
    let side
    if (low > ma)       side = 1   // fully above
    else if (high < ma) side = -1  // fully below
    else { pendingSide = null; pendingRun = 0; continue } // touching — reset pending

    if (side === pendingSide) {
      pendingRun++
    } else {
      pendingSide = side
      pendingRun  = 1
    }

    if (pendingRun >= 3) {
      if (crossSide !== null && side !== crossSide) ma20Crosses++
      crossSide   = side
      pendingSide = null
      pendingRun  = 0
    }
  }

  // Opening candle of today (first 5-min bar) — used for first-candle body filter
  const openingCandle = todayStart < candles.length ? candles[todayStart] : null
  const openingHigh   = openingCandle ? openingCandle[2] : null
  const openingLow    = openingCandle ? openingCandle[3] : null
  const openingOpen   = openingCandle ? openingCandle[1] : null
  const openingClose  = openingCandle ? openingCandle[4] : null

  // Body violation: 2+ consecutive candles whose open OR close crosses to the wrong
  // side of MA20 permanently disqualifies for the rest of the day (wicks ignored;
  // a single crossing candle is tolerated).
  let bullBodyViolation = false, bearBodyViolation = false
  let bullBodyStreak = 0, bearBodyStreak = 0
  for (let i = todayStart; i < candles.length; i++) {
    const ma = mas[i].ma20
    if (!ma) continue
    const open = candles[i][1], close = candles[i][4]
    if (open < ma && close < ma) { if (++bullBodyStreak >= 2) bullBodyViolation = true }
    else bullBodyStreak = 0
    if (open > ma && close > ma) { if (++bearBodyStreak >= 2) bearBodyViolation = true }
    else bearBodyStreak = 0
  }

  // bull2/bear2 recovery ban: after a 1-candle breach + 2-candle recovery,
  // any body crossing within the next 1 hour permanently excludes for the day.
  let bull2PermanentBan = false
  {
    let badStreak = 0, goodStreak = 0, inRecovery = false, windowEnd = 0, established = false
    for (let i = todayStart; i < candles.length; i++) {
      if (bull2PermanentBan) break
      const ma = mas[i].ma20
      if (!ma) continue
      const open = candles[i][1], close = candles[i][4]
      const tsMs = new Date(candles[i][0]).getTime()
      const bodyAbove = open > ma && close > ma
      if (!established && close > ma && i > todayStart) {
        const prevMa = mas[i - 1].ma20
        if (prevMa != null && candles[i - 1][4] > prevMa) established = true
      }
      if (inRecovery) {
        if (tsMs >= windowEnd) { inRecovery = false }
        else if (!bodyAbove) { bull2PermanentBan = true; break }
      }
      if (!bull2PermanentBan && established) {
        if (close > ma) {
          if (badStreak === 1) {
            if (bodyAbove) {
              goodStreak++
              if (goodStreak >= 2 && !inRecovery) {
                inRecovery = true; windowEnd = tsMs + 3_600_000
                badStreak = 0; goodStreak = 0
              }
            } else { badStreak = 0; goodStreak = 0 }
          } else { badStreak = 0; goodStreak = 0 }
        } else {
          if (badStreak === 1) goodStreak = 0
          badStreak++; goodStreak = 0
        }
      }
    }
  }

  let bear2PermanentBan = false
  {
    let badStreak = 0, goodStreak = 0, inRecovery = false, windowEnd = 0, established = false
    for (let i = todayStart; i < candles.length; i++) {
      if (bear2PermanentBan) break
      const ma = mas[i].ma20
      if (!ma) continue
      const open = candles[i][1], close = candles[i][4]
      const tsMs = new Date(candles[i][0]).getTime()
      const bodyBelow = open < ma && close < ma
      if (!established && close < ma && i > todayStart) {
        const prevMa = mas[i - 1].ma20
        if (prevMa != null && candles[i - 1][4] < prevMa) established = true
      }
      if (inRecovery) {
        if (tsMs >= windowEnd) { inRecovery = false }
        else if (!bodyBelow) { bear2PermanentBan = true; break }
      }
      if (!bear2PermanentBan && established) {
        if (close < ma) {
          if (badStreak === 1) {
            if (bodyBelow) {
              goodStreak++
              if (goodStreak >= 2 && !inRecovery) {
                inRecovery = true; windowEnd = tsMs + 3_600_000
                badStreak = 0; goodStreak = 0
              }
            } else { badStreak = 0; goodStreak = 0 }
          } else { badStreak = 0; goodStreak = 0 }
        } else {
          if (badStreak === 1) goodStreak = 0
          badStreak++; goodStreak = 0
        }
      }
    }
  }

  // Last-4-close rule: close must exceed max (bull) / be below min (bear) of last 4 closes.
  // After violation, re-entry requires making a new day's high/low then 4 consecutive
  // candles with steady increment/decrement in closes.
  let bull4Ban = false
  {
    let awaitDayHigh = false, awaitSteady = false, steadyCount = 0
    let dayHigh = -Infinity, prevCl = null
    for (let i = todayStart; i < candles.length; i++) {
      const cl = candles[i][4], hi = candles[i][2]
      const prevDH = dayHigh; dayHigh = Math.max(dayHigh, hi)
      if (!bull4Ban) {
        if (i - todayStart >= 4) {
          let max4 = -Infinity
          for (let k = Math.max(todayStart, i - 4); k < i; k++)
            if (candles[k][4] > max4) max4 = candles[k][4]
          if (cl <= max4) { bull4Ban = true; awaitDayHigh = true; awaitSteady = false; steadyCount = 0 }
        }
      } else if (awaitDayHigh) {
        if (prevDH > -Infinity && hi > prevDH) { awaitDayHigh = false; awaitSteady = true; steadyCount = 0 }
      } else if (awaitSteady) {
        if (prevCl !== null && cl > prevCl) {
          if (++steadyCount >= 4) { bull4Ban = false; awaitDayHigh = false; awaitSteady = false; steadyCount = 0 }
        } else { steadyCount = 0 }
      }
      prevCl = cl
    }
  }

  let bear4Ban = false
  {
    let awaitDayLow = false, awaitSteady = false, steadyCount = 0
    let dayLow = Infinity, prevCl = null
    for (let i = todayStart; i < candles.length; i++) {
      const cl = candles[i][4], lo = candles[i][3]
      const prevDL = dayLow; dayLow = Math.min(dayLow, lo)
      if (!bear4Ban) {
        if (i - todayStart >= 4) {
          let min4 = Infinity
          for (let k = Math.max(todayStart, i - 4); k < i; k++)
            if (candles[k][4] < min4) min4 = candles[k][4]
          if (cl >= min4) { bear4Ban = true; awaitDayLow = true; awaitSteady = false; steadyCount = 0 }
        }
      } else if (awaitDayLow) {
        if (prevDL < Infinity && lo < prevDL) { awaitDayLow = false; awaitSteady = true; steadyCount = 0 }
      } else if (awaitSteady) {
        if (prevCl !== null && cl < prevCl) {
          if (++steadyCount >= 4) { bear4Ban = false; awaitDayLow = false; awaitSteady = false; steadyCount = 0 }
        } else { steadyCount = 0 }
      }
      prevCl = cl
    }
  }

  // Last 2 candles must close above MA20 (bull) / below MA20 (bear)
  const n = candles.length
  const bull2 = n - todayStart >= 2
    && mas[n - 2].ma20 != null && candles[n - 2][4] > mas[n - 2].ma20
    && mas[n - 1].ma20 != null && candles[n - 1][4] > mas[n - 1].ma20
  const bear2 = n - todayStart >= 2
    && mas[n - 2].ma20 != null && candles[n - 2][4] < mas[n - 2].ma20
    && mas[n - 1].ma20 != null && candles[n - 1][4] < mas[n - 1].ma20

  // >1.4% change from previous day close
  const prevDayClose = todayStart > 0 ? candles[todayStart - 1][4] : null
  const bullUp1_5 = prevDayClose != null && lastClose > prevDayClose * 1.014
  const bearDn1_5 = prevDayClose != null && lastClose < prevDayClose * 0.986

  // Alternate path: ≥1% from opening price + 2 consecutive same-color HH+HL (bull) or LL+LH (bear) candles
  const bullUp1_0 = openingOpen != null && lastClose > openingOpen * 1.010
  const bearDn1_0 = openingOpen != null && lastClose < openingOpen * 0.990
  const bull2Momentum = n - todayStart >= 2
    && candles[n-2][4] > candles[n-2][1] && candles[n-1][4] > candles[n-1][1]
    && candles[n-1][4] > candles[n-2][4] && candles[n-1][1] > candles[n-2][1]
  const bear2Momentum = n - todayStart >= 2
    && candles[n-2][4] < candles[n-2][1] && candles[n-1][4] < candles[n-1][1]
    && candles[n-1][4] < candles[n-2][4] && candles[n-1][1] < candles[n-2][1]

  // Central Pivot Range (CPR) — computed from previous trading day's full session
  let cprTop = null, cprBottom = null
  if (todayStart > 0) {
    const prevEnd     = todayStart - 1
    const prevDateStr = candles[prevEnd][0].split('T')[0]
    const prevStart   = candles.findIndex(c => c[0].startsWith(prevDateStr))
    if (prevStart >= 0) {
      let prevHigh = -Infinity, prevLow = Infinity
      for (let i = prevStart; i <= prevEnd; i++) {
        if (candles[i][2] > prevHigh) prevHigh = candles[i][2]
        if (candles[i][3] < prevLow)  prevLow  = candles[i][3]
      }
      const prevClose = candles[prevEnd][4]
      const pp = (prevHigh + prevLow + prevClose) / 3
      const bc = (prevHigh + prevLow) / 2
      const tc = 2 * pp - bc
      cprTop    = Math.max(tc, bc)
      cprBottom = Math.min(tc, bc)
    }
  }
  const bullAboveCPR = cprTop    != null && lastClose > cprTop
  const bearBelowCPR = cprBottom != null && lastClose < cprBottom

  // VWAP not used for watchlist qualification
  const clearBullTrend = latest.ma20 !== null && latest.ma55 !== null
    && (!rules.r1 || latest.ma20 > latest.ma55)
    && (!rules.r2 || (bull2 && !bull2PermanentBan))
    && (!rules.r3 || !bullBodyViolation)
    && (!rules.r4 || !bull4Ban)
    && (!rules.r5 || (openingOpen !== null && openingClose !== null && lastClose > Math.max(openingOpen, openingClose)))
    && (!rules.r6 || (bullUp1_5 || (bullUp1_0 && bull2Momentum)))
    && (!rules.r7 || bullAboveCPR)
  const clearBearTrend = latest.ma20 !== null && latest.ma55 !== null
    && (!rules.r1 || latest.ma20 < latest.ma55)
    && (!rules.r2 || (bear2 && !bear2PermanentBan))
    && (!rules.r3 || !bearBodyViolation)
    && (!rules.r4 || !bear4Ban)
    && (!rules.r5 || (openingOpen !== null && openingClose !== null && lastClose < Math.min(openingOpen, openingClose)))
    && (!rules.r6 || (bearDn1_5 || (bearDn1_0 && bear2Momentum)))
    && (!rules.r7 || bearBelowCPR)

  const todayCandles = candles.slice(todayStart)
  const todayMasArr  = mas.slice(todayStart)
  const openingBodyMax = openingOpen !== null && openingClose !== null ? Math.max(openingOpen, openingClose) : null
  const openingBodyMin = openingOpen !== null && openingClose !== null ? Math.min(openingOpen, openingClose) : null
  const {
    bullPullback, bearPullback, bullPullbackHigh, bearPullbackLow,
    bullPullbackAllowed, bearPullbackAllowed,
    bullBuySignal, bearBuySignal,
    lastCompletedBullGap, lastCompletedBearGap,
  } = detectPullback(todayCandles, todayMasArr, openingBodyMax, openingBodyMin)

  return {
    ma20: latest.ma20 ? parseFloat(latest.ma20.toFixed(2)) : null,
    ma55: latest.ma55 ? parseFloat(latest.ma55.toFixed(2)) : null,
    vwap: parseFloat(currentVwap.toFixed(2)),
    vwapBelowMa55, vwapRising, vwapFalling,
    signalColor, lastTouchTime, lastTouchColor, last55TouchTime,
    trend, volumeUp, rvolSpike, hhPattern, llPattern, aboveMa20,
    clearBullTrend, clearBearTrend, ma20Crosses,
    bullPullback, bearPullback, bullPullbackHigh, bearPullbackLow,
    bullPullbackAllowed, bearPullbackAllowed,
    bullBuySignal, bearBuySignal,
    lastCompletedBullGap, lastCompletedBearGap,
    openingHigh: openingHigh != null ? parseFloat(openingHigh.toFixed(2)) : null,
    openingLow:  openingLow  != null ? parseFloat(openingLow.toFixed(2))  : null,
    openingOpen: openingOpen != null ? parseFloat(openingOpen.toFixed(2)) : null,
    lastClose: parseFloat(candles[candles.length - 1][4].toFixed(2)),
  }
}

// ── GET /api/nifty50/quotes ─────────────────────────────────────────
// Live quotes for all 50 NIFTY50 stocks. Cache: 30 s.

app.get('/api/nifty50/quotes', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, stocks: [] })
  if (_quotesCache.data && Date.now() - _quotesCache.at < 1_000)
    return res.json({ connected: true, stocks: _quotesCache.data })

  try {
    const query = NIFTY50_SYMBOLS.map(s => `i=${encodeURIComponent(`NSE:${s}`)}`).join('&')
    const resp  = await kiteGet(`/quote?${query}`)
    const raw   = resp.data || {}

    const stocks = NIFTY50_SYMBOLS.map(sym => {
      const q = raw[`NSE:${sym}`]
      if (!q) return null
      const prevClose = q.ohlc.close
      const open      = q.ohlc.open
      const ltp       = q.last_price
      const pctChange = prevClose > 0 ? parseFloat(((ltp  - prevClose) / prevClose * 100).toFixed(2)) : 0
      const openPct   = prevClose > 0 ? parseFloat(((open - prevClose) / prevClose * 100).toFixed(2)) : 0
      return { symbol: sym, ltp, open, prevClose, pctChange, openPct }
    }).filter(Boolean)

    // When market is closed Kite returns LTP = prevClose → all pctChange = 0.
    // Use _yfPriceCache (warmed by warmKitePriceCache) for real last-session change data.
    if (stocks.length > 0 && stocks.every(s => s.pctChange === 0)) {
      let hits = 0
      for (const s of stocks) {
        const yfc = _yfPriceCache[s.symbol]
        if (yfc) {
          s.ltp      = yfc.ltp
          s.prevClose = yfc.prevClose
          s.pctChange = yfc.pctChange
          // Recalculate openPct: Kite sets ohlc.close = today's close after market, breaking the gap calc
          s.openPct  = yfc.prevClose > 0
            ? parseFloat(((s.open - yfc.prevClose) / yfc.prevClose * 100).toFixed(2))
            : 0
          hits++
        }
      }
      // If cache cold, warm it in background so next refresh picks up real data
      if (hits < stocks.length / 2) {
        const cold = stocks.filter(s => !_yfPriceCache[s.symbol]).map(s => s.symbol)
        setImmediate(() => warmKitePriceCache(cold))
        console.log(`[quotes] warming Kite price cache for ${cold.length} symbols (market closed)`)
      } else if (hits > 0) {
        console.log(`[quotes] applied Kite price cache to ${hits} symbols`)
      }
    }

    _quotesCache = { data: stocks, at: Date.now() }
    res.json({ connected: true, stocks })
  } catch (err) {
    console.error('[quotes]', err.message)
    if (_quotesCache.data) return res.json({ connected: true, stocks: _quotesCache.data, stale: true })
    res.status(500).json({ error: err.message })
  }
})

// Returns the most recent weekday date string (YYYY-MM-DD) — skips Sat/Sun
function lastTradingDay() {
  const d   = new Date()
  const day = d.getDay()   // 0 = Sun, 6 = Sat
  if (day === 0) d.setDate(d.getDate() - 2)
  if (day === 6) d.setDate(d.getDate() - 1)
  return d.toISOString().split('T')[0]
}

// Price cache used as fallback when Kite shows 0 change (market closed)
// Populated by warmKitePriceCache using Kite day candles
let _yfPriceCache = {}  // sym → { ltp, prevClose, pctChange }

const NIFTY_INDEX_TOKEN = 256265  // NSE:NIFTY 50 index

// Fetch 5-min candles from Kite Historical API.
// targetDate (YYYY-MM-DD) defaults to the last trading day.
async function fetchCandlesKite(symbol, targetDate = null) {
  const isNifty = symbol === 'NIFTY' || symbol === 'NIFTY50'
  let token
  if (isNifty) {
    token = NIFTY_INDEX_TOKEN
  } else {
    const tokens = await getInstrumentTokens()
    token = tokens[symbol]
    if (!token) throw new Error(`No instrument token for ${symbol}`)
  }
  const tradingDay = targetDate || lastTradingDay()
  // Kite intraday endpoints require datetime strings, not just dates
  const from = new Date(new Date(tradingDay).getTime() - 60 * 86400000).toISOString().split('T')[0]
  const res = await kiteGet(`/instruments/historical/${token}/5minute?from=${from}+09:00:00&to=${tradingDay}+15:30:00`)
  const rawCandles = res.data?.candles
  if (!rawCandles?.length) throw new Error(`No Kite 5m candle data for ${symbol}`)
  console.log(`[candles] ${symbol}: ${rawCandles.length} candles from ${rawCandles[0][0]} to ${rawCandles[rawCandles.length-1][0]}`)
  // Kite format: [isoDate, open, high, low, close, volume] — same indices as before
  return rawCandles.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
}

// Fetch 1-min candles for today only (used for MA proximity check).
async function fetchCandlesKite1Min(symbol) {
  const isNifty = symbol === 'NIFTY' || symbol === 'NIFTY50'
  let token
  if (isNifty) {
    token = NIFTY_INDEX_TOKEN
  } else {
    const tokens = await getInstrumentTokens()
    token = tokens[symbol]
    if (!token) throw new Error(`No instrument token for ${symbol}`)
  }
  const tradingDay = lastTradingDay()
  const res = await kiteGet(`/instruments/historical/${token}/minute?from=${tradingDay}+09:00:00&to=${tradingDay}+15:30:00`)
  const rawCandles = res.data?.candles
  if (!rawCandles?.length) throw new Error(`No Kite 1m candle data for ${symbol}`)
  return rawCandles.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
}

// Warm price cache using Kite day candles so pctChange is correct when market is closed.
// Fetches last 2 day candles per symbol → real Friday close vs Thursday close.
async function warmKitePriceCache(symbols) {
  const tokens = await getInstrumentTokens()
  const to   = lastTradingDay()
  const from = new Date(Date.now() - 5 * 86400000).toISOString().split('T')[0]
  for (const sym of symbols) {
    const token = tokens[sym]
    if (!token) continue
    try {
      const res     = await kiteGet(`/instruments/historical/${token}/day?from=${from}&to=${to}`)
      const candles = res.data?.candles
      if (!candles || candles.length < 2) continue
      const prevClose = candles[candles.length - 2][4]
      const ltp       = candles[candles.length - 1][4]
      _yfPriceCache[sym] = { ltp, prevClose, pctChange: parseFloat(((ltp - prevClose) / prevClose * 100).toFixed(2)) }
    } catch (e) { console.error(`[price-cache] ${sym}:`, e.message) }
    await delay(200)
  }
  _quotesCache.at = 0
  console.log(`[price-cache] warmed Kite day price cache for ${symbols.length} symbols`)
}

// ── GET /api/nifty50/ma-signals?symbols=SYM1,SYM2 ──────────────────
// 5-min candle data + 20MA / 55MA signal computation. Cache: 5 min.

app.get('/api/nifty50/ma-signals', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, signals: {} })

  const symbolList = (req.query.symbols || '').split(',').filter(Boolean).slice(0, 10)
  if (!symbolList.length) return res.json({ connected: true, signals: {} })

  const sessionDate = lastTradingDay()   // use Friday on Sat/Sun
  const rules       = parseRules(req.query)
  const rulesKey    = `${+rules.r1}${+rules.r2}${+rules.r3}${+rules.r4}${+rules.r5}${+rules.r6}`
  const signals     = {}

  for (const sym of symbolList) {
    const cacheKey = `${sym}_${sessionDate}_${rulesKey}`
    const cached   = _maSignalCache[cacheKey]
    if (cached && Date.now() - cached.at < 60_000) {
      signals[sym] = cached.data
      continue
    }
    try {
      const candles = await fetchCandlesKite(sym)
      const result  = computeMaSignal(candles, rules)
      _maSignalCache[cacheKey] = { data: result, at: Date.now() }
      signals[sym] = result
    } catch (e) {
      console.error(`[ma-signals] ${sym}:`, e.message)
      signals[sym] = null
    }
    await delay(300)
  }

  res.json({ connected: true, signals })
})

// ── GET /api/nifty50/ma-1min?symbols=SYM1,SYM2 ──────────────────────
// 1-min candle 20MA & 55MA for proximity alert (within 0.25%). Cache: 60s.
app.get('/api/nifty50/ma-1min', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, signals: {} })
  const symbolList = (req.query.symbols || '').split(',').filter(Boolean).slice(0, 15)
  if (!symbolList.length) return res.json({ connected: true, signals: {} })

  const signals = {}
  for (const sym of symbolList) {
    const cached = _ma1mCache[sym]
    if (cached && Date.now() - cached.at < 60_000) {
      signals[sym] = cached.data
      continue
    }
    try {
      const candles = await fetchCandlesKite1Min(sym)
      const closes  = candles.map(c => c[4])
      const n       = closes.length
      const w20     = closes.slice(Math.max(0, n - 20))
      const w55     = closes.slice(Math.max(0, n - 55))
      const ma20    = w20.length >= 20 ? parseFloat((w20.reduce((a, b) => a + b, 0) / 20).toFixed(2)) : null
      const ma55    = w55.length >= 55 ? parseFloat((w55.reduce((a, b) => a + b, 0) / 55).toFixed(2)) : null
      const result  = { ma20, ma55 }
      _ma1mCache[sym] = { data: result, at: Date.now() }
      signals[sym] = result
    } catch (e) {
      console.error(`[ma-1min] ${sym}:`, e.message)
      signals[sym] = null
    }
    await delay(150)
  }
  res.json({ connected: true, signals })
})

// ── NFO instruments (options chain) ─────────────────────────────────
let _nfoCache = { data: null, at: null }

async function getNfoInstruments() {
  if (_nfoCache.data && Date.now() - _nfoCache.at < 60 * 60_000) return _nfoCache.data
  const res = await fetch('https://api.kite.trade/instruments/NFO', { headers: kiteHeaders() })
  const csv = await res.text()
  const lines = csv.trim().split('\n')
  const h = lines[0].split(',')
  const fi = n => h.indexOf(n)
  const cols = { token: fi('instrument_token'), sym: fi('tradingsymbol'), name: fi('name'), expiry: fi('expiry'), strike: fi('strike'), type: fi('instrument_type'), lot: fi('lot_size') }
  const unq = s => (s || '').replace(/^"|"$/g, '').trim()  // strip CSV quotes
  const out = []
  let archiveChanged = false
  for (const line of lines.slice(1)) {
    const p = line.split(',')
    const t = unq(p[cols.type])
    if (t !== 'CE' && t !== 'PE') continue
    const name          = unq(p[cols.name])
    const tradingsymbol = unq(p[cols.sym])
    const expiry        = unq(p[cols.expiry])
    const strike        = parseFloat(p[cols.strike])
    const token         = parseInt(p[cols.token])
    out.push({ token, tradingsymbol, name, expiry, strike, type: t, lotSize: parseInt(p[cols.lot]) || 1 })
    // Archive NIFTY option tokens so they remain available after expiry
    if (name === 'NIFTY' && token && tradingsymbol && !_nfoArchive[tradingsymbol]) {
      _nfoArchive[tradingsymbol] = { token, expiry, strike, type: t }
      archiveChanged = true
    }
  }
  if (archiveChanged) {
    try { fs.writeFileSync(NFO_ARCHIVE_FILE, JSON.stringify(_nfoArchive)) } catch {}
  }
  _nfoCache = { data: out, at: Date.now() }
  return out
}

function buildOptionsInfo(instruments, underlying, ltp) {
  const now = new Date()
  const allOpts = instruments.filter(i => i.name === underlying && new Date(i.expiry) >= now)
  const ceOpts  = allOpts.filter(i => i.type === 'CE')
  if (!ceOpts.length) return null
  const nearestExpiry = [...new Set(ceOpts.map(i => i.expiry))].sort()[0]
  const expCe = ceOpts.filter(i => i.expiry === nearestExpiry)
  const expPe = allOpts.filter(i => i.type === 'PE' && i.expiry === nearestExpiry)
  const strikes = [...new Set(expCe.map(i => i.strike))].sort((a, b) => a - b)
  if (!strikes.length) return null
  const atm = strikes.reduce((p, c) => Math.abs(c - ltp) < Math.abs(p - ltp) ? c : p)
  const idx = strikes.indexOf(atm)
  const si  = idx < strikes.length - 1 ? strikes[idx + 1] - atm : idx > 0 ? atm - strikes[idx - 1] : 50
  const otm1CeStrike = atm + si
  const otm1PeStrike = atm - si
  return {
    expiry: nearestExpiry, atm, otm1: otm1CeStrike, otm2: atm + si * 2,
    lotSize: expCe[0].lotSize,
    atmTradingsymbol:    expCe.find(i => i.strike === atm)?.tradingsymbol,
    otm1CeStrike, otm1CeTradingsymbol: expCe.find(i => i.strike === otm1CeStrike)?.tradingsymbol,
    otm1PeStrike, otm1PeTradingsymbol: expPe.find(i => i.strike === otm1PeStrike)?.tradingsymbol,
  }
}

// ── POST /api/orders/place ───────────────────────────────────────────
app.post('/api/orders/place', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  const { tradingsymbol, exchange = 'NFO', transaction_type, quantity, product = 'NRML' } = req.body
  if (!tradingsymbol || !transaction_type || !quantity)
    return res.status(400).json({ error: 'tradingsymbol, transaction_type and quantity are required' })
  try {
    const limitPrice = await protectedLimitPrice(exchange, tradingsymbol, transaction_type)
    const params = {
      tradingsymbol, exchange, transaction_type,
      quantity: String(quantity),
      order_type: limitPrice != null ? 'LIMIT' : 'MARKET',
      product,
      validity: 'DAY',
    }
    if (limitPrice != null) params.price = String(limitPrice)
    const resp = await fetch('https://api.kite.trade/orders/regular', {
      method: 'POST',
      headers: { ...kiteHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    })
    const data = await resp.json()
    if (!resp.ok) return res.status(resp.status).json({ error: data.message || `Order failed (${resp.status})` })
    bustFundsCache()
    bustDayActivityCache()
    res.json({ connected: true, orderId: data.data?.order_id })
  } catch (e) {
    console.error('[orders/place]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── POST /api/orders/manage-sl ──────────────────────────────────────
// Cancel the previous SL order (if any) then place a new SL-M order.
// This gives the position real server-side stop-loss protection in Zerodha
// that survives browser close / network drops.
app.post('/api/orders/manage-sl', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  const { tradingsymbol, exchange = 'NFO', quantity, trigger_price, cancel_order_id } = req.body
  if (!tradingsymbol || !quantity || trigger_price == null)
    return res.status(400).json({ error: 'tradingsymbol, quantity and trigger_price are required' })

  if (cancel_order_id) {
    try {
      await fetch(`https://api.kite.trade/orders/regular/${cancel_order_id}`, {
        method: 'DELETE', headers: kiteHeaders(),
      })
    } catch {}  // ignore — already triggered or cancelled
  }

  try {
    const body = new URLSearchParams({
      tradingsymbol, exchange,
      transaction_type: 'SELL',
      quantity: String(quantity),
      order_type: 'SL-M',
      trigger_price: String(trigger_price),
      product: 'NRML',
      validity: 'DAY',
    })
    const resp = await fetch('https://api.kite.trade/orders/regular', {
      method: 'POST',
      headers: { ...kiteHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    const data = await resp.json()
    if (!resp.ok) return res.status(resp.status).json({ error: data.message || 'SL order failed' })
    bustDayActivityCache()
    res.json({ connected: true, orderId: data.data?.order_id })
  } catch (e) {
    console.error('[manage-sl]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── POST /api/orders/cancel ──────────────────────────────────────────
// Cancel a specific order by ID (used to clean up SL orders on trade close).
app.post('/api/orders/cancel', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  const { order_id } = req.body
  if (!order_id) return res.status(400).json({ error: 'order_id required' })
  try {
    const resp = await fetch(`https://api.kite.trade/orders/regular/${order_id}`, {
      method: 'DELETE', headers: kiteHeaders(),
    })
    const data = await resp.json()
    bustDayActivityCache()
    res.json({ connected: true, cancelled: resp.ok, message: data?.message })
  } catch (e) {
    console.error('[cancel]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── POST /api/orders/sell-with-cancel ────────────────────────────────
// Cancels any open orders for the symbol first, then places a MARKET SELL
app.post('/api/orders/sell-with-cancel', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  const { tradingsymbol, exchange = 'NFO', quantity, product = 'NRML' } = req.body
  if (!tradingsymbol || !quantity)
    return res.status(400).json({ error: 'tradingsymbol and quantity are required' })

  // Step 1: cancel any OPEN / TRIGGER PENDING orders for this symbol
  try {
    const ordData = await kiteGet('/orders')
    const toCancel = (ordData.data ?? []).filter(o =>
      o.tradingsymbol === tradingsymbol &&
      ['OPEN', 'TRIGGER PENDING', 'AMO REQ RECEIVED'].includes(o.status)
    )
    await Promise.allSettled(toCancel.map(o =>
      fetch(`https://api.kite.trade/orders/${o.variety || 'regular'}/${o.order_id}`, {
        method: 'DELETE',
        headers: kiteHeaders(),
      })
    ))
  } catch (e) {
    console.warn('[sell-with-cancel] cancel step:', e.message)
  }

  // Step 2: protected LIMIT SELL (falls back to MARKET if quote lookup fails)
  try {
    const limitPrice = await protectedLimitPrice(exchange, tradingsymbol, 'SELL')
    const params = {
      tradingsymbol, exchange, transaction_type: 'SELL',
      quantity: String(quantity),
      order_type: limitPrice != null ? 'LIMIT' : 'MARKET',
      product, validity: 'DAY',
    }
    if (limitPrice != null) params.price = String(limitPrice)
    const resp = await fetch('https://api.kite.trade/orders/regular', {
      method: 'POST',
      headers: { ...kiteHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    })
    const data = await resp.json()
    if (!resp.ok) return res.status(resp.status).json({ error: data.message || `Sell failed (${resp.status})` })
    bustFundsCache()
    bustDayActivityCache()
    res.json({ connected: true, orderId: data.data?.order_id })
  } catch (e) {
    console.error('[sell-with-cancel]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── GET /api/zerodha/day-activity ───────────────────────────────────
let _dayActivityCache = { data: null, at: null }
const DAY_ACTIVITY_TTL = 2_000

function bustDayActivityCache() { _dayActivityCache.at = 0 }

app.get('/api/zerodha/day-activity', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, positions: [], orders: [] })
  const force = req.query.force === '1'
  if (!force && _dayActivityCache.data && Date.now() - _dayActivityCache.at < DAY_ACTIVITY_TTL)
    return res.json({ connected: true, ..._dayActivityCache.data })
  try {
    const [posData, ordData] = await Promise.all([
      kiteGet('/portfolio/positions'),
      kiteGet('/orders'),
    ])
    const positions = (posData.data?.day ?? [])
      .filter(p => p.day_buy_quantity > 0 || p.day_sell_quantity > 0)
    const orders = (ordData.data ?? [])
      .filter(o => !['CANCELLED'].includes(o.status) || o.filled_quantity > 0)
    _dayActivityCache = { data: { positions, orders }, at: Date.now() }
    res.json({ connected: true, positions, orders })
  } catch (err) {
    console.error('[day-activity]', err.message)
    if (_dayActivityCache.data) return res.json({ connected: true, ..._dayActivityCache.data, stale: true })
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/nifty50/watchlist-options?symbols=SYM1,SYM2 ─────────────
// Returns first OTM CE and PE strike + live premium for each symbol.
let _wlOptCache = {}
const WL_OPT_TTL = 1_000

app.get('/api/nifty50/watchlist-options', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, options: {} })
  const symbolList = (req.query.symbols || '').split(',').filter(Boolean).slice(0, 25)
  if (!symbolList.length) return res.json({ connected: true, options: {} })

  let nfo
  try { nfo = await getNfoInstruments() }
  catch (e) { return res.json({ connected: true, options: {}, nfoError: e.message }) }

  const stockLtpMap = Object.fromEntries((_quotesCache.data || []).map(s => [s.symbol, s.ltp]))
  const options     = {}
  const needPremium = []

  for (const sym of symbolList) {
    const cacheKey = `wl_${sym}`
    if (_wlOptCache[cacheKey] && Date.now() - _wlOptCache[cacheKey].at < WL_OPT_TTL) {
      options[sym] = _wlOptCache[cacheKey].data; continue
    }
    const ltp = stockLtpMap[sym] || 0
    if (!ltp) { options[sym] = null; continue }
    const info = buildOptionsInfo(nfo, sym, ltp)
    if (!info) { options[sym] = null; continue }
    options[sym] = {
      expiry: info.expiry, lotSize: info.lotSize,
      otm1CeStrike: info.otm1CeStrike, otm1CeTradingsymbol: info.otm1CeTradingsymbol, otm1CePremium: null,
      otm1PeStrike: info.otm1PeStrike, otm1PeTradingsymbol: info.otm1PeTradingsymbol, otm1PePremium: null,
    }
    if (info.otm1CeTradingsymbol) needPremium.push({ sym, ts: info.otm1CeTradingsymbol, field: 'otm1CePremium' })
    if (info.otm1PeTradingsymbol) needPremium.push({ sym, ts: info.otm1PeTradingsymbol, field: 'otm1PePremium' })
  }

  if (needPremium.length) {
    try {
      const q     = needPremium.map(x => `i=${encodeURIComponent(`NFO:${x.ts}`)}`).join('&')
      const pResp = await kiteGet(`/quote?${q}`)
      for (const { sym, ts, field } of needPremium) {
        const p = pResp.data?.[`NFO:${ts}`]?.last_price ?? null
        if (options[sym]) options[sym][field] = p
      }
    } catch (e) { console.error('[watchlist-options]', e.message) }
  }

  for (const sym of symbolList) {
    if (options[sym]) _wlOptCache[`wl_${sym}`] = { data: options[sym], at: Date.now() }
  }
  res.json({ connected: true, options })
})

// ── GET /api/user/funds ──────────────────────────────────────────────
let _fundsCache = { data: null, at: null }
const FUNDS_TTL = 2_000

function bustFundsCache() { _fundsCache.at = 0 }

app.get('/api/user/funds', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, funds: null })
  const force = req.query.force === '1'
  if (!force && _fundsCache.data && Date.now() - _fundsCache.at < FUNDS_TTL)
    return res.json({ connected: true, ..._fundsCache.data })
  try {
    const data       = await kiteGet('/user/margins')
    const eq         = data.data?.equity
    const available  = eq?.available  || {}
    const utilised   = eq?.utilised   || {}
    // live_balance is the intraday-updated cash; cash is only the opening balance
    const cash       = parseFloat(available.live_balance || available.cash || 0)
    const collateral = parseFloat(available.collateral   || 0)
    const funds      = parseFloat((cash + collateral).toFixed(2))
    const utilized   = parseFloat((utilised.debits        || 0).toFixed(2))
    const net        = parseFloat((eq?.net                || 0).toFixed(2))
    _fundsCache = { data: { funds, cash, collateral, utilized, net }, at: Date.now() }
    res.json({ connected: true, funds, cash, collateral, utilized, net })
  } catch (err) {
    console.error('[funds]', err.message)
    if (_fundsCache.data) return res.json({ connected: true, ..._fundsCache.data, stale: true })
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/performance/fno-pnl?start=YYYY-MM-DD&end=YYYY-MM-DD ─────
// F&O P&L for a date range, sourced from two places:
//   • Zerodha Console /api/reports/pnl/equity/ — historical closed trades
//     (uses enctoken = base64(user_id:access_token), Console's auth format)
//   • Kite /portfolio/positions — today's live NFO positions (Console lags
//     on open/same-day trades, so live API always wins for today)
app.get('/api/performance/fno-pnl', async (req, res) => {
  const { start, end } = req.query
  if (!start || !end) return res.status(400).json({ error: 'start and end required' })

  const session = loadSession()
  if (!session?.access_token || !session?.user_id)
    return res.json({ connected: false })

  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)

  // enctoken = base64(user_id:access_token) — used by Console / Kite web
  const enctoken = Buffer.from(`${session.user_id}:${session.access_token}`).toString('base64')

  const consoleHeaders = {
    'Authorization' : `enctoken ${enctoken}`,
    'Content-Type'  : 'application/json',
    'User-Agent'    : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Referer'       : 'https://console.zerodha.com/reports/pnl',
  }

  const days = {}          // keyed by YYYY-MM-DD
  let consoleError  = null
  let todayPositions = []

  const [consoleFetch, posFetch] = await Promise.allSettled([
    fetch(
      `https://console.zerodha.com/api/reports/pnl/equity/?from_date=${start}&to_date=${end}`,
      { headers: consoleHeaders }
    ).then(r => r.json()),
    kiteGet('/portfolio/positions'),
  ])

  // ── Console historical closed-trade P&L ──────────────────────────────
  if (consoleFetch.status === 'fulfilled') {
    const cd = consoleFetch.value
    if (cd.status === 'success') {
      for (const t of cd.data?.result ?? []) {
        if (t.exchange !== 'NFO') continue          // F&O segment only

        const rawDate = t.trade_date || t.sell_date || t.date || ''
        const date    = rawDate.slice(0, 10)
        if (!date || date < start || date > end) continue

        if (!days[date]) days[date] = { date, pnl: 0, payin: 0, noTrades: false }

        // realized_pnl is the primary field; fall back to sell−buy
        const pnl  = t.realized_pnl ?? t.pnl ?? ((t.sell_value ?? 0) - (t.buy_value ?? 0))
        days[date].pnl   += Number(pnl)          || 0
        days[date].payin += Number(t.buy_value)  || 0  // premium paid for bought options
      }
    } else {
      consoleError = cd.message || cd.error || 'Console API returned a non-success status'
    }
  } else {
    consoleError = consoleFetch.reason?.message || 'Failed to reach Zerodha Console'
  }

  // ── Today's live F&O positions (always overrides Console for today) ──
  if (posFetch.status === 'fulfilled' && today >= start && today <= end) {
    const fnoPos = (posFetch.value.data?.day ?? [])
      .filter(p => p.exchange === 'NFO' &&
                   (p.day_buy_quantity > 0 || p.day_sell_quantity > 0))

    days[today] = {
      date:     today,
      pnl:      Math.round(fnoPos.reduce((s, p) => s + (p.pnl || 0), 0)),
      payin:    Math.round(fnoPos.filter(p => p.day_buy_quantity > 0)
                               .reduce((s, p) => s + (p.day_buy_value || 0), 0)),
      noTrades: fnoPos.length === 0,
      isLive:   true,
    }
    todayPositions = fnoPos.map(p => ({
      symbol:    p.tradingsymbol,
      product:   p.product,
      buyQty:    p.day_buy_quantity  || 0,
      sellQty:   p.day_sell_quantity || 0,
      buyValue:  Math.round(p.day_buy_value  || 0),
      sellValue: Math.round(p.day_sell_value || 0),
      pnl:       Math.round(p.pnl            || 0),
    }))
  }

  const daysList = Object.values(days)
    .map(d => ({ ...d, pnl: Math.round(d.pnl), payin: Math.round(d.payin) }))
    .sort((a, b) => a.date.localeCompare(b.date))

  res.json({
    connected:      true,
    days:           daysList,
    today,
    todayPositions,
    consoleError,
    hasConsoleData: !consoleError && daysList.some(d => !d.isLive),
  })
})

// ── GET /api/nifty50/nifty-quote ────────────────────────────────────
let _niftyQuoteCache = { data: null, at: null }

app.get('/api/nifty50/nifty-quote', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, nifty: null })
  if (_niftyQuoteCache.data && Date.now() - _niftyQuoteCache.at < 1_000)
    return res.json({ connected: true, nifty: _niftyQuoteCache.data })
  try {
    const resp = await kiteGet('/quote?i=NSE%3ANIFTY%2050')
    const q    = resp.data?.['NSE:NIFTY 50']
    if (!q) return res.json({ connected: true, nifty: null })
    const prevClose = q.ohlc.close
    const ltp       = q.last_price
    const nifty = { symbol: 'NIFTY', ltp, prevClose, open: q.ohlc.open, pctChange: prevClose > 0 ? parseFloat(((ltp - prevClose) / prevClose * 100).toFixed(2)) : 0 }
    _niftyQuoteCache = { data: nifty, at: Date.now() }
    res.json({ connected: true, nifty })
  } catch (err) {
    console.error('[nifty-quote]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/nifty50/nifty-ema20 ─────────────────────────────────────
// 20-period EMA of NIFTY 5-min close prices. Cache: 60 s.
let _niftyEmaCache = { data: null, at: 0 }

app.get('/api/nifty50/nifty-ema20', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, ema20: null })
  if (_niftyEmaCache.data !== null && Date.now() - _niftyEmaCache.at < 60_000)
    return res.json({ connected: true, ..._niftyEmaCache.data })
  try {
    const candles = await fetchCandlesKite('NIFTY')
    const closes  = candles.map(c => c[4])
    if (closes.length < 20) return res.json({ connected: true, ema20: null })
    const k = 2 / 21
    let ema = closes.slice(0, 20).reduce((a, b) => a + b, 0) / 20
    for (let i = 20; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k)
    const result = { ema20: parseFloat(ema.toFixed(2)) }
    _niftyEmaCache = { data: result, at: Date.now() }
    res.json({ connected: true, ...result })
  } catch (err) {
    console.error('[nifty-ema20]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/nifty50/opening-range ──────────────────────────────────
// High/low of NIFTY 5-min candles from 09:15 to 10:15 IST today.
// Returns once all candles are available (safe to call from 10:20 AM).
// Cache: 5 min (range is fixed once the window closes).
let _orCache = { data: null, at: 0, date: '' }

app.get('/api/nifty50/opening-range', async (req, res) => {
  if (!getAccessToken()) return res.json({ error: 'Not connected to Zerodha' })
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  if (_orCache.date === today && _orCache.data && Date.now() - _orCache.at < 5 * 60_000)
    return res.json(_orCache.data)
  try {
    const raw   = await fetchCandlesKite('NIFTY', today)
    const range = raw
      .filter(c => c[0].startsWith(today))
      .filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t <= '10:15' })
    if (range.length < 12)
      return res.json({ error: 'Opening range not yet complete — try after 10:20 AM' })
    const high = parseFloat(Math.max(...range.map(c => c[2])).toFixed(2))
    const low  = parseFloat(Math.min(...range.map(c => c[3])).toFixed(2))
    const data = { high, low, candleCount: range.length }
    _orCache = { data, at: Date.now(), date: today }
    res.json(data)
  } catch (err) {
    console.error('[opening-range]', err.message)
    res.json({ error: err.message })
  }
})

// ── GET /api/nifty/sr-options?levels=24500,24600 ─────────────────────
// For each NIFTY level, returns 1-OTM CE and PE strike + live premium.
// Cache: 5 s (premiums change frequently).
let _srOptionsCache = {}

app.get('/api/nifty/sr-options', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, options: {} })
  const levels = (req.query.levels || '').split(',').map(parseFloat).filter(n => n > 0)
  if (!levels.length) return res.json({ connected: true, options: {} })

  const cacheKey = [...levels].sort().join(',')
  const cached   = _srOptionsCache[cacheKey]
  if (cached && Date.now() - cached.at < 5_000)
    return res.json({ connected: true, options: cached.data })

  try {
    const nfo     = await getNfoInstruments()
    const options = {}
    const toFetch = []

    for (const level of levels) {
      const info = buildOptionsInfo(nfo, 'NIFTY', level)
      if (!info) { options[level] = null; continue }
      options[level] = {
        expiry:               info.expiry,
        lotSize:              info.lotSize,
        otm1CeStrike:         info.otm1CeStrike,
        otm1CeTradingsymbol:  info.otm1CeTradingsymbol,
        otm1PeStrike:         info.otm1PeStrike,
        otm1PeTradingsymbol:  info.otm1PeTradingsymbol,
        otm1CePremium:        null,
        otm1PePremium:        null,
      }
      if (info.otm1CeTradingsymbol) toFetch.push({ level, ts: info.otm1CeTradingsymbol, side: 'ce' })
      if (info.otm1PeTradingsymbol) toFetch.push({ level, ts: info.otm1PeTradingsymbol, side: 'pe' })
    }

    if (toFetch.length) {
      const q    = toFetch.map(x => `i=${encodeURIComponent(`NFO:${x.ts}`)}`).join('&')
      const resp = await kiteGet(`/quote?${q}`)
      for (const { level, ts, side } of toFetch) {
        const premium = resp.data?.[`NFO:${ts}`]?.last_price ?? null
        if (options[level]) {
          if (side === 'ce') options[level].otm1CePremium = premium
          else               options[level].otm1PePremium = premium
        }
      }
    }

    _srOptionsCache[cacheKey] = { data: options, at: Date.now() }
    res.json({ connected: true, options })
  } catch (err) {
    console.error('[sr-options]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ── NIFTY S/R Backtest simulation helpers ────────────────────────────
// Option price model: estimated as OPT_PCT of NIFTY price (1-OTM typical).
// Delta model: DELTA constant for 1-OTM CE/PE.
const BT_OPT_PCT  = 0.006   // 0.6% of NIFTY price → estimated 1-OTM premium
const BT_DELTA    = 0.35    // approximate delta for 1-OTM
const BT_LOT_SIZE = 25      // NIFTY lot size
const BT_SL_FACT  = 0.96    // stop loss at 96% of entry option price
const BT_TP_FACT  = 1.10    // take profit at 110%
const BT_MAX_SL     = 3       // max stop losses per day
const BT_MAX_TRADES = 3       // max total trades per day

function btOptPrice(niftyPrice) {
  return parseFloat((niftyPrice * BT_OPT_PCT).toFixed(2))
}

function btStrike(levelVal, dir) {
  const step = 50
  return dir === 'CE'
    ? Math.ceil((levelVal + 1) / step) * step        // 1 strike OTM above
    : Math.floor((levelVal - 1) / step) * step       // 1 strike OTM below
}

// Returns the adverse option price from a candle's extreme (for SL check)
// and the favourable option price (for TP check)
function btCandleExtremes(dir, entryNifty, entryOpt, c) {
  const nAdverse = dir === 'CE' ? c.low  : c.high
  const nFavour  = dir === 'CE' ? c.high : c.low
  const optAdverse = entryOpt + BT_DELTA * (dir === 'CE' ? nAdverse - entryNifty : entryNifty - nAdverse)
  const optFavour  = entryOpt + BT_DELTA * (dir === 'CE' ? nFavour  - entryNifty : entryNifty - nFavour)
  return { optAdverse, optFavour }
}

function btExitNifty(dir, entryNifty, entryOpt, exitOpt) {
  const delta = (exitOpt - entryOpt) / BT_DELTA
  return parseFloat((entryNifty + (dir === 'CE' ? delta : -delta)).toFixed(2))
}

// Core simulation — single pass through candles.
// wrongDirectionFirst: true for Scenario B (first trade is opposite of S/R signal)
// reverseOnSl: true for Scenario B (reverse after first SL hit)
function runBacktest(candles, levels, funds, wrongDirectionFirst, reverseOnSl) {
  const trades     = []
  let   slCount    = 0
  let   tradeCount = 0
  let   active     = null  // current open trade
  const usedAt     = {}    // levelVal → candle index of last exit (cooldown)

  for (let i = 0; i < candles.length; i++) {

    const c = candles[i]

    // ── Check exits for active trade ──────────────────────────────
    if (active) {
      const { dir, entryNifty, entryOpt, slOpt, tpOpt, levelVal, levelType, numLots, isReverse } = active
      const { optAdverse, optFavour } = btCandleExtremes(dir, entryNifty, entryOpt, c)

      let exitReason = null, exitOpt = null, exitNifty = null

      // SL check (adverse extreme first — most conservative)
      if (optAdverse <= slOpt) {
        exitReason = 'Stop Loss'
        exitOpt    = slOpt
        exitNifty  = btExitNifty(dir, entryNifty, entryOpt, slOpt)
        slCount++
      }
      // TP: 10% option gain
      else if (optFavour >= tpOpt) {
        exitReason = 'Target (10%)'
        exitOpt    = tpOpt
        exitNifty  = btExitNifty(dir, entryNifty, entryOpt, tpOpt)
      }
      // TP: nearest other S/R level in trade direction
      else {
        // Find nearest opposite-type (or any) level in direction of trade
        const candidates = levels
          .filter(l => l.value !== levelVal)
          .filter(l => dir === 'CE' ? l.value > entryNifty : l.value < entryNifty)
          .sort((a, b) => dir === 'CE' ? a.value - b.value : b.value - a.value)
        for (const tgt of candidates) {
          const reached = dir === 'CE' ? c.high >= tgt.value - 5 : c.low <= tgt.value + 5
          if (reached) {
            exitReason = `Level ${tgt.value}`
            exitNifty  = tgt.value
            exitOpt    = parseFloat((entryOpt + BT_DELTA * Math.abs(exitNifty - entryNifty)).toFixed(2))
            break
          }
        }
      }

      // Last candle: force close
      if (!exitReason && i === candles.length - 1) {
        exitReason = 'Market Close'
        exitNifty  = c.close
        exitOpt    = parseFloat((entryOpt + BT_DELTA * (dir === 'CE' ? c.close - entryNifty : entryNifty - c.close)).toFixed(2))
      }

      if (exitReason) {
        const pnlPerUnit = parseFloat((exitOpt - entryOpt).toFixed(2))
        const pnlRs      = Math.round(pnlPerUnit * numLots * BT_LOT_SIZE)
        trades.push({
          ...active,
          exitTime:   c.time,
          exitNifty:  parseFloat(exitNifty.toFixed(2)),
          exitOpt:    parseFloat(exitOpt.toFixed(2)),
          exitReason,
          pnlPerUnit,
          pnlPct: parseFloat((pnlPerUnit / entryOpt * 100).toFixed(1)),
          pnlRs,
          isSlHit: exitReason === 'Stop Loss',
        })

        // Reversal: Scenario B, first trade hit SL, hasn't reversed yet, budgets remain
        if (exitReason === 'Stop Loss' && reverseOnSl && !isReverse && slCount < BT_MAX_SL && tradeCount < BT_MAX_TRADES) {
          const revCandle   = candles[Math.min(i + 1, candles.length - 1)]
          const revDir      = dir === 'CE' ? 'PE' : 'CE'
          const revEntry    = revCandle.open
          const revEntryOpt = btOptPrice(revEntry)
          tradeCount++
          active = {
            touchTime:  active.touchTime,
            touchNifty: active.touchNifty,
            levelVal,
            levelType,
            dir:        revDir,
            strike:     btStrike(levelVal, revDir),
            entryTime:  revCandle.time,
            entryNifty: parseFloat(revEntry.toFixed(2)),
            entryOpt:   revEntryOpt,
            slOpt:      parseFloat((revEntryOpt * BT_SL_FACT).toFixed(2)),
            tpOpt:      parseFloat((revEntryOpt * BT_TP_FACT).toFixed(2)),
            numLots,
            isReverse:  true,
          }
        } else {
          usedAt[levelVal] = i   // prevent immediate re-entry on same candle
          active = null
        }
      }
    }

    // ── Look for a new touch (only if daily budgets allow) ───────
    if (!active && slCount < BT_MAX_SL && tradeCount < BT_MAX_TRADES) {
      for (const lvl of levels) {
        if ((usedAt[lvl.value] ?? -99) >= i) continue  // same or adjacent candle cooldown
        const touched = c.high >= lvl.value - 5 && c.low <= lvl.value + 5
        if (!touched) continue

        const correctDir = lvl.type === 'support' ? 'CE' : 'PE'
        const dir = wrongDirectionFirst ? (correctDir === 'CE' ? 'PE' : 'CE') : correctDir

        const nextC     = candles[Math.min(i + 1, candles.length - 1)]
        const entryN    = nextC.open
        const entryOpt  = btOptPrice(entryN)
        const numLots   = Math.max(1, Math.floor(funds / (entryOpt * BT_LOT_SIZE)))

        tradeCount++
        active = {
          touchTime:  c.time,
          touchNifty: parseFloat(((c.high + c.low) / 2).toFixed(2)),
          levelVal:   lvl.value,
          levelType:  lvl.type,
          dir,
          strike:     btStrike(lvl.value, dir),
          entryTime:  nextC.time,
          entryNifty: parseFloat(entryN.toFixed(2)),
          entryOpt,
          slOpt:      parseFloat((entryOpt * BT_SL_FACT).toFixed(2)),
          tpOpt:      parseFloat((entryOpt * BT_TP_FACT).toFixed(2)),
          numLots,
          isReverse:  false,
        }
        break   // one active trade at a time
      }
    }
  }

  const totalPnlRs  = trades.reduce((s, t) => s + (t.pnlRs || 0), 0)
  const totalSlHits = trades.filter(t => t.isSlHit).length
  return {
    trades,
    totalTrades: trades.length,
    totalSlHits,
    totalPnlRs,
    totalPnlPct: parseFloat((totalPnlRs / Math.max(funds, 1) * 100).toFixed(2)),
  }
}

// ── GET /api/backtest/nifty ──────────────────────────────────────────
// Query: date=YYYY-MM-DD, levels=24500:support,24600:resistance, funds=100000
app.get('/api/backtest/nifty', async (req, res) => {
  if (!getAccessToken()) return res.json({ error: 'Not connected to Zerodha — log in first.' })

  const { date, levels: lp, funds: fp } = req.query
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return res.json({ error: 'Invalid date — use YYYY-MM-DD' })

  const levels = (lp || '').split(',').map(s => {
    const [v, t] = s.split(':')
    return { value: parseFloat(v), type: (t || 'support').toLowerCase() }
  }).filter(l => !isNaN(l.value) && l.value > 0 && ['support','resistance'].includes(l.type))

  if (!levels.length) return res.json({ error: 'No valid levels provided' })

  const funds = Math.max(1, parseFloat(fp) || 100000)

  try {
    const rawCandles = await fetchCandlesKite('NIFTY', date)
    // Filter to only the requested trading day's candles
    const candles = rawCandles
      .filter(c => c[0].startsWith(date))
      .map(c => ({ time: c[0].slice(11, 16), open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] }))

    if (!candles.length) return res.json({ error: `No NIFTY data found for ${date} — may be a holiday or weekend.` })

    const scenarioA = runBacktest(candles, levels, funds, false, false)
    const scenarioB = runBacktest(candles, levels, funds, true,  true)

    res.json({ date, levels, candles: candles.map(c => ({ t: c.time, o: c.open, h: c.high, l: c.low, c: c.close })), scenarioA, scenarioB })
  } catch (err) {
    console.error('[backtest/nifty]', err.message)
    res.json({ error: err.message })
  }
})

// ── GET /api/options/info?symbols=SYM1,SYM2&funds=AMOUNT ────────────
// Returns ATM/OTM strikes, lot size, ATM premium, lots for 30%/70% of funds.
let _optInfoCache = {}
const OPT_INFO_TTL = 2 * 60_000  // 2 min (premiums change often)

app.get('/api/options/info', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false, info: {} })
  const symbolList = (req.query.symbols || '').split(',').filter(Boolean).slice(0, 11) // 10 stocks + NIFTY
  const funds = parseFloat(req.query.funds) || 0
  if (!symbolList.length) return res.json({ connected: true, info: {} })

  let nfo
  try { nfo = await getNfoInstruments() }
  catch (e) { return res.json({ connected: true, info: {}, nfoError: e.message }) }

  // Use cached stock quotes; fetch missing LTPs on demand if cache is cold
  const cachedStocks = _quotesCache.data || []
  const stockLtpMap  = Object.fromEntries(cachedStocks.map(s => [s.symbol, s.ltp]))

  if (symbolList.includes('NIFTY')) {
    let niftyLtp = _niftyQuoteCache.data?.ltp || 0
    if (!niftyLtp) {
      try {
        const nr = await kiteGet('/quote?i=NSE%3ANIFTY%2050')
        niftyLtp = nr.data?.['NSE:NIFTY 50']?.last_price || 0
        if (niftyLtp) _niftyQuoteCache = { data: { ltp: niftyLtp }, at: Date.now() }
      } catch {}
    }
    stockLtpMap['NIFTY'] = niftyLtp
  }

  // Fetch LTPs for any stock symbols missing from cache
  const missingStocks = symbolList.filter(s => s !== 'NIFTY' && !stockLtpMap[s])
  if (missingStocks.length) {
    try {
      const q = missingStocks.map(s => `i=${encodeURIComponent(`NSE:${s}`)}`).join('&')
      const qr = await kiteGet(`/quote?${q}`)
      for (const s of missingStocks) {
        const ltp = qr.data?.[`NSE:${s}`]?.last_price || 0
        if (ltp) stockLtpMap[s] = ltp
      }
    } catch {}
  }

  const info = {}
  const needPremium = []  // {sym, tradingsymbol}

  for (const sym of symbolList) {
    const cacheKey = `${sym}_${lastTradingDay()}`
    const cached   = _optInfoCache[cacheKey]
    if (cached && Date.now() - cached.at < OPT_INFO_TTL) { info[sym] = cached.data; continue }

    const ltp       = stockLtpMap[sym] || 0
    const underlying = sym === 'NIFTY' ? 'NIFTY' : sym
    const optInfo   = buildOptionsInfo(nfo, underlying, ltp)
    if (!optInfo) { info[sym] = null; continue }

    info[sym] = { ltp, ...optInfo, atmPremium: null, lots30: null, lots70: null }
    if (optInfo.atmTradingsymbol) needPremium.push({ sym, ts: optInfo.atmTradingsymbol })
  }

  // Batch fetch ATM premiums
  if (needPremium.length && funds > 0) {
    try {
      const q2    = needPremium.map(x => `i=${encodeURIComponent(`NFO:${x.ts}`)}`).join('&')
      const pResp = await kiteGet(`/quote?${q2}`)
      for (const { sym, ts } of needPremium) {
        const premium = pResp.data?.[`NFO:${ts}`]?.last_price || 0
        if (info[sym] && premium > 0) {
          const costPerLot = premium * info[sym].lotSize
          info[sym].atmPremium = premium
          info[sym].lots30 = costPerLot > 0 ? Math.floor(funds * 0.30 / costPerLot) : 0
          info[sym].lots70 = costPerLot > 0 ? Math.floor(funds * 0.70 / costPerLot) : 0
        }
      }
    } catch (e) { console.error('[options/info] premium:', e.message) }
  }

  // Cache results
  for (const sym of symbolList) {
    if (info[sym]) _optInfoCache[`${sym}_${lastTradingDay()}`] = { data: info[sym], at: Date.now() }
  }

  res.json({ connected: true, info })
})

// ── GET /api/analyze-stock/:symbol?date=YYYY-MM-DD ───────────────────
// Replays a specific day's candles for a NIFTY50 stock, reconstructs the
// watchlist / pullback / BUY timeline, then asks Claude to narrate it.
// date defaults to the last trading day when omitted.

app.get('/api/analyze-stock/:symbol', async (req, res) => {
  const { symbol } = req.params
  const { date }   = req.query   // optional YYYY-MM-DD

  if (symbol !== 'NIFTY' && !NIFTY50_SYMBOLS.includes(symbol))
    return res.status(400).json({ error: 'Symbol not in NIFTY 50 list' })
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return res.status(400).json({ error: 'Invalid date — use YYYY-MM-DD' })

  try {
    const rules    = parseRules(req.query)
    const candles  = await fetchCandlesKite(symbol, date || null)
    const timeline = reconstructTradingTimeline(candles, rules)
    if (!timeline) return res.json({ symbol, error: `No intraday data available for ${symbol} on ${date || 'the last trading day'}.` })

    const { date: tradeDate, events, openingOpen, openingHigh, openingLow, finalMa20, finalMa55, neverEnteredReasons } = timeline

    // Build event description for Claude
    const enteredWatchlist = events.some(e => e.type === 'watchlist_entry')

    // Determine structural trend from MA20 vs MA55 at end of day
    const dominantTrend = finalMa20 != null && finalMa55 != null
      ? (finalMa20 > finalMa55 ? 'bullish' : 'bearish')
      : 'neutral'

    const eventLines = events.map(e => {
      if (e.type === 'watchlist_entry') return `${e.time}: Entered watchlist (${e.trend})`
      if (e.type === 'watchlist_exit')  return `${e.time}: Exited watchlist (${e.trend} conditions lost${e.reasons?.length ? ' — ' + e.reasons.join('; ') : ''})`
      if (e.type === 'pullback_start')  return `${e.time}: ${e.trend === 'bullish' ? 'Bullish' : 'Bearish'} pullback started`
      if (e.type === 'pullback_end')    return `${e.time}: Pullback ${e.reason}`
      if (e.type === 'buy_signal')      return `${e.time}: BUY signal — price broke ${e.trend === 'bullish' ? 'above' : 'below'} pullback level ₹${e.level}`
      return `${e.time}: ${e.type}`
    }).join('\n')

    const prompt = `You are helping an intraday trader review the day's activity for NSE:${symbol} on ${tradeDate}.

Opening context (9:15 AM IST):
  Opening price: ₹${openingOpen}
  Opening range: High ₹${openingHigh} / Low ₹${openingLow}

Strategy summary:
  • Watchlist entry (bullish): MA20 > MA55; last 2 candles close above MA20 (a single candle closing below is tolerated — if followed by 2+ consecutive candles with BOTH open and close above MA20 the stock recovers, but if any candle body crosses below MA20 within the next 1 hour after recovery the stock is permanently excluded for the day); if 2 or more consecutive candles have their open OR close below MA20 at any point during the day, the stock is permanently excluded (wicks ignored; one crossing candle is tolerated); the current close must exceed the highest closing price of the last 4 candles — if it does not, the stock exits the watchlist and can only re-enter after making a new day's high followed by 4 consecutive candles each closing higher than the previous; close above the opening candle's body (max of opening open/close); price up ≥1.4% from prev day close OR up ≥1% with the last 3 five-minute candles all green and each successive candle having a higher close AND higher open than the previous one.
  • Watchlist entry (bearish): mirror — MA20 < MA55; last 2 candles close below MA20 (same 1-candle tolerance and recovery rule); if 2+ consecutive candles have their open OR close above MA20, permanently excluded; the current close must be below the lowest closing price of the last 4 candles — if not, exits and can only re-enter after making a new day's low followed by 4 consecutive candles each closing lower than the previous; close below the opening candle's body (min of opening open/close); price down ≥1.4% from prev day close OR down ≥1% with 3 consecutive red candles each having a lower close AND lower open than the previous one.
  • Pullback (bullish): starts when a red candle forms after a green candle, or a green candle closes below the previous green candle's close. Cancelled if a candle closes 0.2%+ below MA20, or 3+ consecutive red candles stay fully below MA20.
  • Pullback (bearish): mirror — starts when a green candle forms after a red, or a red candle closes above the previous red candle's close. Cancelled if a candle closes 0.2%+ above MA20, or 3+ consecutive green candles stay fully above MA20.
  • BUY signal (bullish): fires when (1) a green candle closes above the trigger candle's open (if the trigger was red) or above the trigger candle's close (if the trigger was green), OR (2) two consecutive green candles with higher highs form and the second candle's close falls inside the trigger candle's body (between its open and close).
  • BUY signal (bearish): mirror — fires when (1) a red candle closes below the trigger candle's open (green trigger) or below the trigger candle's close (red trigger), OR (2) two consecutive red candles with lower lows and the second closes inside the trigger candle's body.

Stock trend direction today: ${dominantTrend} (based on MA20 vs MA55 at end of session).
Watchlist status: ${enteredWatchlist
  ? 'Stock entered the watchlist at least once today.'
  : `Stock NEVER entered the watchlist today. Failing conditions at end of session: ${neverEnteredReasons?.length ? neverEnteredReasons.join('; ') : 'unknown'}.`}

Today's timeline (all times IST):
${eventLines || '  No qualifying events detected.'}

IMPORTANT:
- Base your narrative strictly on the timeline events above — do NOT infer or guess anything not present in the events.
- The stock trend direction is ${dominantTrend}. Write your entire narrative from that perspective. Do NOT mention or analyse the opposite direction.
- If there is no watchlist_entry event, state clearly the stock never qualified — do not suggest it may have been on the watchlist.
- "Cancelled due to closes below MA20" means a bearish pullback was cancelled (price moved too far below MA20 in the wrong direction for a bearish setup). Do not describe this as bearish weakness or a bullish failure.

Write a concise trading narrative (4–6 sentences) covering:
1. Whether the stock entered the ${dominantTrend} watchlist and when, OR that it never qualified.
2. The number and quality of ${dominantTrend} pullbacks detected.
3. When BUY/SELL signal opportunities arose and at what levels, or that none occurred.
Keep it factual and clear — this is a post-session review.`

    const msg = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 600,
      messages: [{ role: 'user', content: prompt }],
    })

    const analysis   = msg.content[0]?.text ?? ''
    const rvolStart  = candles.findIndex(c => c[0].startsWith(tradeDate))
    const rvolSpike  = computeRvolSpike(candles, rvolStart)
    return res.json({ symbol, date: tradeDate, events, analysis, rvolSpike })
  } catch (err) {
    console.error('[analyze-stock]', err.message)
    return res.status(500).json({ error: err.message })
  }
})

// ── GET /api/daily-report ────────────────────────────────────────────
// Scans all NIFTY 50 stocks for the most recent trading day.
// Returns stocks that both entered the watchlist AND fired a BUY signal.

app.get('/api/daily-report', async (req, res) => {
  const results = []
  let reportDate = null
  const BATCH = 3
  const rules      = parseRules(req.query)
  const targetDate = req.query.date || null   // YYYY-MM-DD; null → latest trading day

  for (let i = 0; i < NIFTY50_SYMBOLS.length; i += BATCH) {
    const batch = NIFTY50_SYMBOLS.slice(i, i + BATCH)
    const settled = await Promise.allSettled(
      batch.map(async symbol => {
        const candles  = await fetchCandlesKite(symbol, targetDate)
        const timeline = reconstructTradingTimeline(candles, rules)
        if (!timeline) return null

        const entryEvents = timeline.events.filter(e => e.type === 'watchlist_entry')
        const buyEvents   = timeline.events.filter(e => e.type === 'buy_signal')
        if (entryEvents.length === 0 || buyEvents.length === 0) return null

        const lastDate  = candles[candles.length - 1][0].split('T')[0]
        const rvolSpike = computeRvolSpike(candles, candles.findIndex(c => c[0].startsWith(lastDate)))

        // 15-min ATM option simulation — computed for every buy event so the
        // frontend can pick the right one based on the active time-slot filter.
        const sim15Map = {}
        {
          const lotSize = LOT_SIZES[symbol] || 500
          for (const event of buyEvents) {
            const buyIdx = candles.findIndex(
              c => c[0].startsWith(lastDate) && c[0].substring(11, 16) === event.time
            )
            const exitIdx = buyIdx + 3
            if (buyIdx < 0 || exitIdx >= candles.length || !candles[exitIdx][0].startsWith(lastDate)) continue
            const entryPrice = parseFloat(candles[buyIdx][4].toFixed(2))
            const exitPrice  = parseFloat(candles[exitIdx][4].toFixed(2))
            const stockMove  = parseFloat((exitPrice - entryPrice).toFixed(2))
            const direction  = event.trend === 'bullish' ? 'CE' : 'PE'
            const dirMult    = direction === 'CE' ? 1 : -1
            const estPremium = entryPrice * 0.02
            const lots       = Math.max(1, Math.floor(100000 / (estPremium * lotSize)))
            const investment = Math.round(lots * estPremium * lotSize)
            const pnl        = Math.round(dirMult * stockMove * 0.5 * lots * lotSize)
            sim15Map[event.time] = { entryPrice, exitPrice, stockMove, direction, lotSize, lots, investment, pnl }
          }
        }
        const sim15 = sim15Map[buyEvents[0].time] ?? null  // first buy signal (shown in table column)

        if (!reportDate) reportDate = timeline.date
        return { symbol, date: timeline.date, trend: entryEvents[0].trend, entryEvents, buyEvents, rvolSpike, sim15, sim15Map }
      })
    )
    for (const r of settled) {
      if (r.status === 'fulfilled' && r.value != null) results.push(r.value)
    }
    if (i + BATCH < NIFTY50_SYMBOLS.length) await new Promise(r => setTimeout(r, 300))
  }

  results.sort((a, b) => {
    // bullish first, then alphabetical
    if (a.trend !== b.trend) return a.trend === 'bullish' ? -1 : 1
    return a.symbol.localeCompare(b.symbol)
  })

  res.json({ stocks: results, date: reportDate })
})

// ── GET /api/strategy-nifty?date=YYYY-MM-DD ─────────────────────────
// Backtests the NIFTY 20MA-touch strategy for a given date.
// ── NIFTY Live Strategy — server-side state ─────────────────────────
// Persists within the process for the current trading day.
// Stores the buy premium recorded the first time each trade is detected.
let _niftyLiveState = { date: null, knownIds: new Set(), details: {} }
// details: touchTime → { optSymbol, buyPremium, lots, units, investment }

// ── GET /api/nifty-strategy-live ─────────────────────────────────────
// Runs the Strategy NIFTY signal logic on today's closed candles,
// records buy premiums for newly-detected trades, and returns live P&L
// using real option LTP from Kite quotes.
app.get('/api/nifty-strategy-live', async (req, res) => {
  if (!getAccessToken()) return res.json({ error: 'Not connected' })

  const today = lastTradingDay()
  if (_niftyLiveState.date !== today)
    _niftyLiveState = { date: today, knownIds: new Set(), details: {} }

  try {
    const candles    = await fetchCandlesKite('NIFTY')
    const todayStart = candles.findIndex(c => c[0].startsWith(today))
    if (todayStart < 0) return res.json({ date: today, trades: [], cpr: null, pendingSignal: null })

    // Exclude the last candle — it may still be open
    const closed = candles.slice(0, candles.length - 1)

    const closes = candles.map(c => c[4])
    const mas20  = closes.map((_, i) =>
      i < 19 ? null : closes.slice(i - 19, i + 1).reduce((a, b) => a + b, 0) / 20
    )

    // CPR from previous trading day
    let cprLow = null, cprHigh = null
    if (todayStart > 0) {
      const prevDate = candles[todayStart - 1][0].split('T')[0]
      const pd       = candles.slice(0, todayStart).filter(c => c[0].startsWith(prevDate))
      if (pd.length) {
        const pdh = Math.max(...pd.map(c => c[2]))
        const pdl = Math.min(...pd.map(c => c[3]))
        const pdc = pd[pd.length - 1][4]
        const pp  = (pdh + pdl + pdc) / 3
        const bc  = (pdh + pdl) / 2
        const tc  = 2 * pp - bc
        cprLow  = parseFloat(Math.min(bc, tc).toFixed(2))
        cprHigh = parseFloat(Math.max(bc, tc).toFixed(2))
      }
    }

    const UNITS  = 390
    const CUTOFF = '14:40'
    const fmtIST = ts => new Date(ts).toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
    })

    const detected = []
    let pendingSignal = null

    for (let i = todayStart; i < closed.length; i++) {

      const ma20 = mas20[i]
      if (!ma20) continue

      const timeI = fmtIST(closed[i][0])
      if (timeI > CUTOFF) break

      const high = closed[i][2], low = closed[i][3]
      if (!(low <= ma20 && ma20 <= high)) continue
      if (cprLow !== null && ma20 >= cprLow && ma20 <= cprHigh) continue

      const slLevel = parseFloat(ma20.toFixed(2))

      // Touch confirmed but not enough closed candles for direction yet
      if (i + 2 >= closed.length) {
        pendingSignal = {
          touchTime: timeI,
          touchMa20: slLevel,
          waitingFor: (closed.length - i - 1) === 0 ? 'c1' : 'c2',
        }
        break
      }

      const c1 = closed[i + 1], c2 = closed[i + 2]
      const ma1 = mas20[i + 1],  ma2 = mas20[i + 2]
      if (!ma1 || !ma2) continue
      if (fmtIST(c2[0]) >= '14:55') { i += 2; continue }

      let direction = null
      if      (c1[4] > ma1 && c2[4] > ma2) direction = 'CE'
      else if (c1[4] < ma1 && c2[4] < ma2) direction = 'PE'
      else { i += 2; continue }

      const entryNifty = parseFloat(c2[4].toFixed(2))
      const atmStrike  = Math.round(entryNifty / 50) * 50
      if (direction === 'CE' && slLevel >= entryNifty) { i += 2; continue }
      if (direction === 'PE' && slLevel <= entryNifty) { i += 2; continue }

      detected.push({
        tradeId:    timeI,
        touchTime:  timeI,
        c2Time:     fmtIST(c2[0]),
        direction,
        entryNifty,
        slLevel,
        atmStrike,
        isAfterNoon: timeI >= '12:00',
        units: UNITS, lots: 6,
      })
      i += 2
    }

    // Find nearest-expiry NIFTY option symbols
    const instruments  = await getNfoInstruments().catch(() => [])
    const now          = new Date()
    const niftyOpts    = instruments.filter(i => i.name === 'NIFTY' && new Date(i.expiry) >= now)
    const nearestExpiry = [...new Set(niftyOpts.map(i => i.expiry))].sort()[0] ?? null

    // Collect all option symbols we need to quote in one batch
    const optSymMap = {}
    for (const t of detected) {
      const sym = niftyOpts.find(i =>
        i.expiry === nearestExpiry && i.strike === t.atmStrike && i.type === t.direction
      )?.tradingsymbol ?? _niftyLiveState.details[t.tradeId]?.optSymbol ?? null
      optSymMap[t.tradeId] = sym
    }

    // Single batch quote request
    const toQuote = [...new Set(Object.values(optSymMap).filter(Boolean))]
    let optQuotes = {}
    if (toQuote.length) {
      try {
        const q    = toQuote.map(s => `i=${encodeURIComponent(`NFO:${s}`)}`).join('&')
        const resp = await kiteGet(`/quote?${q}`)
        optQuotes  = resp.data || {}
      } catch {}
    }

    // Build enriched trade objects, recording buy premium on first detection
    const tradesOut = []
    for (const t of detected) {
      const optSym  = optSymMap[t.tradeId]
      const ltp     = optSym ? (optQuotes[`NFO:${optSym}`]?.last_price ?? null) : null
      const isNew   = !_niftyLiveState.knownIds.has(t.tradeId)

      if (isNew && optSym && ltp != null) {
        _niftyLiveState.details[t.tradeId] = {
          optSymbol:  optSym,
          buyPremium: ltp,
          lots:       6,
          units:      UNITS,
          investment: Math.round(ltp * UNITS),
        }
        _niftyLiveState.knownIds.add(t.tradeId)
      }

      const det = _niftyLiveState.details[t.tradeId]
      let pnl = null, pnlPct = null
      if (det?.buyPremium > 0 && ltp != null) {
        pnl    = Math.round((ltp - det.buyPremium) * UNITS)
        pnlPct = parseFloat(((ltp - det.buyPremium) / det.buyPremium * 100).toFixed(2))
      }

      tradesOut.push({
        ...t,
        isNew,
        optSymbol:  det?.optSymbol  ?? optSym,
        buyPremium: det?.buyPremium ?? null,
        currentLTP: ltp,
        investment: det?.investment ?? null,
        pnl,
        pnlPct,
      })
    }

    res.json({ date: today, cpr: cprLow !== null ? { low: cprLow, high: cprHigh } : null, nearestExpiry, trades: tradesOut, pendingSignal })
  } catch (e) {
    console.error('[nifty-strategy-live]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── Backtests the NIFTY 20MA-touch strategy for a given date.
// Finds every 5-min candle that touches the 20MA, checks whether the next
// two candles confirm a direction (both above → CE, both below → PE),
// then simulates a 390-unit (6 lots × 65) ATM option trade with SL at
// the 20MA value of the touch candle. Tracks until SL hit or 3:00 PM.

app.get('/api/strategy-nifty', async (req, res) => {
  if (!getAccessToken()) return res.json({ error: 'Zerodha not connected — log in first' })

  const targetDate = req.query.date || lastTradingDay()

  try {
    const candles = await fetchCandlesKite('NIFTY', targetDate)
    if (!candles?.length) return res.json({ error: 'No NIFTY candle data available' })

    const todayStart = candles.findIndex(c => c[0].startsWith(targetDate))
    if (todayStart < 0) return res.json({ error: `No intraday data for ${targetDate}` })

    // CPR (Central Pivot Range) computed from the previous trading day's candles
    let cprLow = null, cprHigh = null
    if (todayStart > 0) {
      const prevDate = candles[todayStart - 1][0].split('T')[0]
      const pd = candles.slice(0, todayStart).filter(c => c[0].startsWith(prevDate))
      if (pd.length) {
        const pdh = Math.max(...pd.map(c => c[2]))
        const pdl = Math.min(...pd.map(c => c[3]))
        const pdc = pd[pd.length - 1][4]
        const pp  = (pdh + pdl + pdc) / 3
        const bc  = (pdh + pdl) / 2
        const tc  = 2 * pp - bc
        cprLow  = parseFloat(Math.min(bc, tc).toFixed(2))
        cprHigh = parseFloat(Math.max(bc, tc).toFixed(2))
      }
    }

    const closes = candles.map(c => c[4])
    const mas20  = closes.map((_, i) => {
      if (i < 19) return null
      return closes.slice(i - 19, i + 1).reduce((a, b) => a + b, 0) / 20
    })

    const fmtIST = ts => new Date(ts).toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
    })

    const UNITS  = 390   // 6 lots × 65 units
    const DELTA  = 0.5   // ATM option delta approximation
    const CUTOFF = '14:40'  // latest touch time (need 2 confirmation + 1 tracking candle)

    const trades = []

    for (let i = todayStart; i < candles.length - 2; i++) {

      const ma20 = mas20[i]
      if (!ma20) continue

      const timeI = fmtIST(candles[i][0])
      if (timeI > CUTOFF) break

      const high = candles[i][2], low = candles[i][3]
      if (!(low <= ma20 && ma20 <= high)) continue  // no touch

      // Skip if 20MA is inside today's CPR — conflicted zone
      if (cprLow !== null && ma20 >= cprLow && ma20 <= cprHigh) continue

      if (i + 3 >= candles.length) continue

      const c1  = candles[i + 1], c2  = candles[i + 2]
      const ma1 = mas20[i + 1],   ma2 = mas20[i + 2]
      if (!ma1 || !ma2) continue

      // Need c2 to close before 2:55 PM so there's at least one tracking candle
      if (fmtIST(c2[0]) >= '14:55') { i += 2; continue }

      let direction = null
      if      (c1[4] > ma1 && c2[4] > ma2) direction = 'CE'
      else if (c1[4] < ma1 && c2[4] < ma2) direction = 'PE'
      else { i += 2; continue }  // mixed — skip

      const entryNifty  = parseFloat(c2[4].toFixed(2))
      const slLevel     = parseFloat(ma20.toFixed(2))
      const atmStrike   = Math.round(entryNifty / 50) * 50
      const isAfterNoon = timeI >= '12:00'

      // Sanity: entry must be on the correct side of SL
      if (direction === 'CE' && slLevel >= entryNifty) { i += 2; continue }
      if (direction === 'PE' && slLevel <= entryNifty) { i += 2; continue }

      // Track from i+3 to 3:00 PM
      // After-noon rule: no SL — ride to peak profit before 3 PM
      let maxFavPts = 0, maxFavJ = -1
      let slHit = false, slTime = null
      let exitNifty = null, exitTime = null

      for (let j = i + 3; j < candles.length; j++) {
        const tj    = fmtIST(candles[j][0])
        const jHigh = candles[j][2]
        const jLow  = candles[j][3]

        if (tj >= '15:00') {
          if (isAfterNoon && maxFavJ >= 0) {
            exitNifty = direction === 'CE'
              ? parseFloat((entryNifty + maxFavPts).toFixed(2))
              : parseFloat((entryNifty - maxFavPts).toFixed(2))
            exitTime = fmtIST(candles[maxFavJ][0])
          } else {
            exitNifty = parseFloat(candles[j - 1][4].toFixed(2))
            exitTime  = fmtIST(candles[j - 1][0])
          }
          break
        }

        if (direction === 'CE') {
          const fav = jHigh - entryNifty
          if (fav > maxFavPts) { maxFavPts = fav; maxFavJ = j }
          if (!isAfterNoon && jLow <= slLevel) {
            slHit = true; slTime = tj
            exitNifty = slLevel; exitTime = tj; break
          }
        } else {
          const fav = entryNifty - jLow
          if (fav > maxFavPts) { maxFavPts = fav; maxFavJ = j }
          if (!isAfterNoon && jHigh >= slLevel) {
            slHit = true; slTime = tj
            exitNifty = slLevel; exitTime = tj; break
          }
        }

        if (j === candles.length - 1) {
          if (isAfterNoon && maxFavJ >= 0) {
            exitNifty = direction === 'CE'
              ? parseFloat((entryNifty + maxFavPts).toFixed(2))
              : parseFloat((entryNifty - maxFavPts).toFixed(2))
            exitTime = fmtIST(candles[maxFavJ][0])
          } else {
            exitNifty = parseFloat(candles[j][4].toFixed(2))
            exitTime  = tj
          }
        }
      }

      if (exitNifty === null) { i += 2; continue }

      const exitMove = direction === 'CE' ? exitNifty - entryNifty : entryNifty - exitNifty
      const pnl      = Math.round(exitMove   * DELTA * UNITS)
      const maxPnl   = Math.round(maxFavPts  * DELTA * UNITS)

      trades.push({
        touchTime:    timeI,
        touchMa20:    slLevel,
        slLevel,
        c1Time:       fmtIST(c1[0]),
        c2Time:       fmtIST(c2[0]),
        entryNifty,
        direction,
        atmStrike,
        exitNifty,
        exitTime,
        niftyMove:    parseFloat(exitMove.toFixed(2)),
        maxNiftyPts:  parseFloat(maxFavPts.toFixed(2)),
        pnl,
        maxPnl,
        slHit,
        slTime,
        isAfterNoon,
        units: UNITS,
        lots:  6,
      })

      i += 2  // skip signal candles to avoid re-triggering
    }

    res.json({ date: targetDate, trades, cpr: cprLow !== null ? { low: cprLow, high: cprHigh } : null })

  } catch (e) {
    console.error('[strategy-nifty]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── GET /api/strategy-nifty-month?year=2025&month=2 ──────────────────
// Backtests the NIFTY 20MA-touch strategy for an entire calendar month.
// Exit rules applied to estimated ATM option premium (2% of NIFTY, delta≈0.5):
//   • Hard SL:     -3% of buy premium
//   • Trailing:    if profit >8% for ≥10 min → SL moves to +3% above buy premium
//   • Trailing:    if profit >10%            → SL moves to +5% above buy premium
//   • Target:      profit >25%              → immediate exit
//   • Time:        3:00 PM IST              → close regardless
//   • Daily limit: no more trades once day loss hits ₹5,000
app.get('/api/strategy-nifty-month', async (req, res) => {
  if (!getAccessToken()) return res.json({ error: 'Zerodha not connected — log in first' })

  const year     = parseInt(req.query.year)
  const month    = parseInt(req.query.month)
  const strategy = parseInt(req.query.strategy) || 1  // 1 = standard, 2 = breakeven-after-5min
  if (!year || !month || month < 1 || month > 12)
    return res.status(400).json({ error: 'year and month (1–12) are required' })

  const firstDay = new Date(year, month - 1, 1)
  const lastDay  = new Date(year, month, 0)
  const firstStr = firstDay.toISOString().split('T')[0]
  const lastStr  = lastDay.toISOString().split('T')[0]
  // 20 days of pre-history so 20MA is fully warm on the first day of the month
  const preFrom  = new Date(firstDay.getTime() - 20 * 86400000).toISOString().split('T')[0]

  try {
    const resp = await kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${preFrom}+09:00:00&to=${lastStr}+15:30:00`
    )
    const rawCandles = resp.data?.candles
    if (!rawCandles?.length)
      return res.json({ error: 'No NIFTY candle data for the selected period' })

    const candles = rawCandles.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
    const closes  = candles.map(c => c[4])
    const mas20   = closes.map((_, i) =>
      i < 19 ? null : closes.slice(i - 19, i + 1).reduce((a, b) => a + b, 0) / 20
    )

    const fmtIST = ts => new Date(ts).toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
    })

    const tradingDays = [...new Set(
      candles.map(c => c[0].split('T')[0]).filter(d => d >= firstStr && d <= lastStr)
    )].sort()

    const UNITS = 390, DELTA = 0.5, CUTOFF = '14:40'
    const dayResults = []

    for (const dayStr of tradingDays) {
      const dayStart = candles.findIndex(c => c[0].startsWith(dayStr))
      if (dayStart < 0) continue

      // CPR from previous trading day
      let cprLow = null, cprHigh = null
      if (dayStart > 0) {
        const prevDate  = candles[dayStart - 1][0].split('T')[0]
        const prevStart = candles.findIndex(c => c[0].startsWith(prevDate))
        const prevEnd   = dayStart - 1
        if (prevStart >= 0) {
          let pdh = -Infinity, pdl = Infinity
          for (let k = prevStart; k <= prevEnd; k++) {
            if (candles[k][2] > pdh) pdh = candles[k][2]
            if (candles[k][3] < pdl) pdl = candles[k][3]
          }
          const pdc = candles[prevEnd][4]
          const pp  = (pdh + pdl + pdc) / 3
          const bc  = (pdh + pdl) / 2
          const tc  = 2 * pp - bc
          cprLow  = parseFloat(Math.min(bc, tc).toFixed(2))
          cprHigh = parseFloat(Math.max(bc, tc).toFixed(2))
        }
      }

      const trades = []
      let dayPnlSoFar = 0  // running P&L for the day; stop trading if loss hits -5000
      const DAILY_LOSS_LIMIT = -5000

      for (let i = dayStart; i < candles.length - 2; i++) {
        if (!candles[i][0].startsWith(dayStr)) break
        if (dayPnlSoFar <= DAILY_LOSS_LIMIT) break  // daily loss limit hit — no more trades

        const ma20 = mas20[i]
        if (!ma20) continue

        const timeI = fmtIST(candles[i][0])
        if (timeI > CUTOFF) break

        const high = candles[i][2], low = candles[i][3]
        if (!(low <= ma20 && ma20 <= high)) continue
        if (cprLow !== null && ma20 >= cprLow && ma20 <= cprHigh) continue

        const c1 = candles[i + 1], c2 = candles[i + 2]
        if (!c1?.[0].startsWith(dayStr) || !c2?.[0].startsWith(dayStr)) continue
        const ma1 = mas20[i + 1], ma2 = mas20[i + 2]
        if (!ma1 || !ma2) continue
        if (fmtIST(c2[0]) >= '14:55') { i += 2; continue }

        let direction = null
        if      (c1[4] > ma1 && c2[4] > ma2) direction = 'CE'
        else if (c1[4] < ma1 && c2[4] < ma2) direction = 'PE'
        else { i += 2; continue }

        const entryNifty = parseFloat(c2[4].toFixed(2))
        const slLevel    = parseFloat(ma20.toFixed(2))
        if (direction === 'CE' && slLevel >= entryNifty) { i += 2; continue }
        if (direction === 'PE' && slLevel <= entryNifty) { i += 2; continue }

        // Estimated ATM premium: 2% of NIFTY (delta ≈ 0.5 used throughout)
        const buyPremium = parseFloat((entryNifty * 0.02).toFixed(2))
        const niftySL3   = (buyPremium * 0.03) / DELTA  // 3% SL → NIFTY pts
        const niftyT8    = (buyPremium * 0.08) / DELTA  // 8% gain trigger
        const niftyT10   = (buyPremium * 0.10) / DELTA  // 10% gain trigger
        const niftyT25   = (buyPremium * 0.25) / DELTA  // 25% immediate exit
        const niftySL3up = (buyPremium * 0.03) / DELTA  // trailing SL at +3% (after 8%)
        const niftySL5up = (buyPremium * 0.05) / DELTA  // trailing SL at +5% (after 10%)

        let exitNifty = null, exitTime = null, slHit = false, exitReason = 'eod'
        let maxFavPts = 0, slTier = 'initial', first8PctCandle = null
        let currentSL = direction === 'CE' ? entryNifty - niftySL3 : entryNifty + niftySL3

        for (let j = i + 3; j < candles.length; j++) {
          if (!candles[j][0].startsWith(dayStr)) {
            exitNifty = candles[j - 1][4]; exitTime = fmtIST(candles[j - 1][0])
            exitReason = 'eod'; break
          }
          const tj   = fmtIST(candles[j][0])
          const jH   = candles[j][2], jL = candles[j][3], jC = candles[j][4]

          if (tj >= '15:00') {
            exitNifty = candles[j][1]; exitTime = tj; exitReason = 'time_exit'; break
          }

          const niftyFav = direction === 'CE' ? jC - entryNifty : entryNifty - jC
          const niftyFavH = direction === 'CE' ? jH - entryNifty : entryNifty - jL
          if (niftyFavH > maxFavPts) maxFavPts = niftyFavH

          // 25% target — immediate exit at that NIFTY level
          if (niftyFavH >= niftyT25) {
            exitNifty  = direction === 'CE' ? entryNifty + niftyT25 : entryNifty - niftyT25
            exitTime   = tj; exitReason = 'target_25pct'; break
          }

          // 10% gain → SL to +5%
          if (niftyFav >= niftyT10 && slTier !== '5pct') {
            slTier = '5pct'
            currentSL = direction === 'CE' ? entryNifty + niftySL5up : entryNifty - niftySL5up
          }

          // 8% gain for 10+ min (2 candles) → SL to +3%
          if (niftyFav >= niftyT8) {
            if (first8PctCandle === null) first8PctCandle = j
            if ((slTier === 'initial' || slTier === 'breakeven') && j - first8PctCandle >= 2) {
              slTier = '3pct'
              currentSL = direction === 'CE' ? entryNifty + niftySL3up : entryNifty - niftySL3up
            }
          } else if (slTier === 'initial') {
            first8PctCandle = null
          }

          // SL check (intracandle using high/low)
          if (direction === 'CE' && jL <= currentSL) {
            slHit = true; exitNifty = currentSL; exitTime = tj
            exitReason = slTier === 'initial' ? 'sl_3pct' : slTier === 'breakeven' ? 'sl_breakeven' : 'trailing_sl'; break
          }
          if (direction === 'PE' && jH >= currentSL) {
            slHit = true; exitNifty = currentSL; exitTime = tj
            exitReason = slTier === 'initial' ? 'sl_3pct' : slTier === 'breakeven' ? 'sl_breakeven' : 'trailing_sl'; break
          }

          // Strategy 2: at close of 1st tracking candle (5 min after entry), if in profit → SL to breakeven
          if (strategy === 2 && j === i + 3 && slTier === 'initial') {
            const inProfit = direction === 'CE' ? jC > entryNifty : jC < entryNifty
            if (inProfit) { slTier = 'breakeven'; currentSL = entryNifty }
          }

          if (j === candles.length - 1 || !candles[j + 1][0].startsWith(dayStr)) {
            exitNifty = jC; exitTime = tj; exitReason = 'eod'; break
          }
        }

        if (exitNifty === null) { i += 2; continue }

        const exitMove   = direction === 'CE' ? exitNifty - entryNifty : entryNifty - exitNifty
        const premiumPnl = parseFloat((exitMove * DELTA).toFixed(2))
        const pct        = parseFloat((premiumPnl / buyPremium * 100).toFixed(2))
        const pnl        = Math.round(premiumPnl * UNITS)

        trades.push({
          touchTime: timeI, c1Time: fmtIST(c1[0]), c2Time: fmtIST(c2[0]),
          direction, entryNifty, slLevel, buyPremium,
          exitNifty: parseFloat(exitNifty.toFixed(2)), exitTime,
          niftyMove:   parseFloat(exitMove.toFixed(2)),
          maxNiftyPts: parseFloat(maxFavPts.toFixed(2)),
          premiumPnl, pct, pnl, slHit, exitReason, slTier,
        })
        dayPnlSoFar += pnl  // accumulate day P&L; loop checks limit at top
        i += 2
      }

      const dayOfWeek  = new Date(dayStr + 'T12:00:00').getDay()
      const netPnl     = trades.reduce((s, t) => s + t.pnl, 0)
      dayResults.push({
        date: dayStr,
        dayOfWeek:    ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][dayOfWeek],
        dayOfWeekNum: dayOfWeek,
        totalTrades:  trades.length,
        profitable:   trades.filter(t => t.pnl > 0).length,
        lossCount:    trades.filter(t => t.pnl < 0).length,
        netPnl,
        isSuccess:    netPnl > 0,
        trades,
        cpr: cprLow !== null ? { low: cprLow, high: cprHigh } : null,
      })
    }

    // Day-of-week breakdown (Mon–Fri)
    const DOW = ['Monday','Tuesday','Wednesday','Thursday','Friday']
    const dowStats = {}
    for (let d = 1; d <= 5; d++) {
      const days = dayResults.filter(r => r.dayOfWeekNum === d)
      const won  = days.filter(r => r.isSuccess).length
      dowStats[DOW[d - 1]] = {
        total:  days.length,
        won,
        lost:   days.length - won,
        pct:    days.length > 0 ? parseFloat((won / days.length * 100).toFixed(1)) : null,
        netPnl: days.reduce((s, r) => s + r.netPnl, 0),
      }
    }

    const allTrades = dayResults.flatMap(d => d.trades)
    res.json({
      year, month,
      monthName:    new Date(year, month - 1, 1).toLocaleString('en-US', { month: 'long' }),
      totalDays:    dayResults.length,
      successDays:  dayResults.filter(d => d.isSuccess).length,
      totalTrades:  allTrades.length,
      profitTrades: allTrades.filter(t => t.pnl > 0).length,
      lossTrades:   allTrades.filter(t => t.pnl < 0).length,
      totalPnl:     allTrades.reduce((s, t) => s + t.pnl, 0),
      dowStats,
      days: dayResults,
    })
  } catch (e) {
    console.error('[strategy-nifty-month]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── GET /api/options/nifty-intraday ──────────────────────────────────
// Returns NIFTY 50 index 5-min candles for any past date.
// Used by the theoretical options pricer — no option token required.
app.get('/api/options/nifty-intraday', async (req, res) => {
  const { date } = req.query
  if (!date) return res.json({ error: 'date is required (YYYY-MM-DD)' })
  if (!getAccessToken()) return res.json({ connected: false, error: 'Zerodha not connected — log in first' })
  try {
    const from = `${date} 09:15:00`
    const to   = `${date} 15:30:00`
    const r    = await kiteGet(`/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${from}&to=${to}`)
    const candles = (r.data?.candles || []).map(c => ({
      time: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5],
    }))
    if (!candles.length)
      return res.json({ error: `No NIFTY data for ${date}. The market may have been closed on that day.` })
    res.json({ date, candles })
  } catch (e) {
    console.error('[nifty-intraday]', e.message)
    res.json({ error: e.message })
  }
})

// ── GET /api/nifty-chart ─────────────────────────────────────────────
// Returns NIFTY 5-min candles for a selected date + next day's first 2h,
// plus CPR levels and top 2 S/R (1 from prev day, 1 from past 10 days).
let _niftyChartCache = {}

app.get('/api/nifty-chart', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })

  try {
    const r2 = v => parseFloat(v.toFixed(2))

    // ── Determine target date (IST) ────────────────────────────────
    const istNow2   = new Date(Date.now() + 330 * 60000)
    const todayIST  = istNow2.toISOString().slice(0, 10)
    const istMins   = istNow2.getUTCHours() * 60 + istNow2.getUTCMinutes()
    const afterClose = istMins >= 930   // 15:30 IST

    let targetDate = req.query.date || null
    if (!targetDate) {
      const day = istNow2.getUTCDay()
      targetDate = (day !== 0 && day !== 6 && afterClose) ? todayIST : lastTradingDay()
    }

    // ── Cache check ────────────────────────────────────────────────
    const cached = _niftyChartCache[targetDate]
    const ttl    = (targetDate === todayIST && !afterClose) ? 60_000 : 600_000
    if (cached && Date.now() - cached.at < ttl) return res.json(cached.data)

    // ── Fetch candles: 62 days before target + 5 days after ────────
    const targetMs = new Date(targetDate).getTime()
    const fromDate = new Date(targetMs - 62 * 86400000).toISOString().slice(0, 10)
    const toDate   = new Date(targetMs + 5  * 86400000).toISOString().slice(0, 10)

    const kiteRes = await kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+09:00:00&to=${toDate}+15:30:00`
    )
    const rawC = kiteRes.data?.candles
    if (!rawC?.length) return res.json({ connected: true, error: 'No NIFTY candle data available' })

    const allCandles = rawC.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
    const allDates   = [...new Set(allCandles.map(c => c[0].slice(0, 10)))].sort()

    // ── Resolve actual target (closest available date <= requested) ─
    const eligible  = allDates.filter(d => d <= targetDate)
    if (!eligible.length) return res.json({ connected: true, error: 'No data for selected date' })
    const actual    = eligible[eligible.length - 1]
    const actualIdx = allDates.indexOf(actual)

    // ── Slice candles by date ──────────────────────────────────────
    const todayCandles = allCandles.filter(c => c[0].startsWith(actual))

    const nextDate       = actualIdx + 1 < allDates.length ? allDates[actualIdx + 1] : null
    const nextDayCandles = nextDate
      ? allCandles.filter(c => c[0].startsWith(nextDate)).slice(0, 24)
      : []

    const prevDate  = actualIdx > 0 ? allDates[actualIdx - 1] : null
    const prevDayC  = prevDate ? allCandles.filter(c => c[0].startsWith(prevDate)) : []

    // ── CPR from previous day ─────────────────────────────────────
    let cpr = null
    if (prevDayC.length) {
      const hi = Math.max(...prevDayC.map(c => c[2]))
      const lo = Math.min(...prevDayC.map(c => c[3]))
      const cl = prevDayC[prevDayC.length - 1][4]
      const pp = (hi + lo + cl) / 3
      const bc = (hi + lo) / 2
      const tc = 2 * pp - bc
      cpr = {
        pivot:  r2(pp),
        bc:     r2(bc),
        tc:     r2(tc),
        top:    r2(Math.max(tc, bc)),
        bottom: r2(Math.min(tc, bc)),
      }
    }

    // ── Previous day S/R ─────────────────────────────────────────
    const prevDayHigh  = prevDayC.length ? r2(Math.max(...prevDayC.map(c => c[2]))) : null
    const prevDayLow   = prevDayC.length ? r2(Math.min(...prevDayC.map(c => c[3]))) : null
    const prevDayClose = prevDayC.length ? r2(prevDayC[prevDayC.length - 1][4]) : null

    // ── 10-day swing S/R (excludes prev day + target day) ────────
    const tenStart = Math.max(0, actualIdx - 11)
    const tenEnd   = Math.max(0, actualIdx - 1)
    const tenDates = allDates.slice(tenStart, tenEnd)
    const tenC     = allCandles.filter(c => tenDates.some(d => c[0].startsWith(d)))

    const refPrice = prevDayClose ?? (todayCandles[0]?.[1] ?? 0)
    const SWING    = 3
    const swingR   = [], swingS = []

    for (let i = SWING; i < tenC.length - SWING; i++) {
      const hi = tenC[i][2], lo = tenC[i][3]
      let isH = true, isL = true
      for (let k = 1; k <= SWING; k++) {
        if (tenC[i-k][2] >= hi || tenC[i+k][2] >= hi) isH = false
        if (tenC[i-k][3] <= lo || tenC[i+k][3] <= lo) isL = false
      }
      if (isH && hi > refPrice) swingR.push(hi)
      if (isL && lo < refPrice) swingS.push(lo)
    }

    const clusterLvls = (arr, tol = 0.004) => {
      if (!arr.length) return []
      const s = [...arr].sort((a, b) => a - b)
      const g = [{ sum: s[0], n: 1 }]
      for (let i = 1; i < s.length; i++) {
        const last = g[g.length - 1]
        const avg  = last.sum / last.n
        if ((s[i] - avg) / avg < tol) { last.sum += s[i]; last.n++ }
        else g.push({ sum: s[i], n: 1 })
      }
      return g.map(x => ({ price: x.sum / x.n, count: x.n })).sort((a, b) => b.count - a.count)
    }

    const rcl = clusterLvls(swingR)
    const scl = clusterLvls(swingS)
    const FAR = 0.003  // must be >0.3% away from prev day level to count as distinct

    const tenDayResistance = rcl.find(c =>
      !prevDayHigh || Math.abs(c.price - prevDayHigh) / prevDayHigh > FAR
    )
    const tenDaySupport = scl.find(c =>
      !prevDayLow || Math.abs(c.price - prevDayLow) / prevDayLow > FAR
    )

    const data = {
      connected:        true,
      date:             actual,
      availableDates:   allDates.filter(d => d <= todayIST).reverse().slice(0, 60),
      todayCandles,
      nextDayCandles,
      nextDate,
      cpr,
      prevDayHigh,
      prevDayLow,
      prevDayClose,
      tenDayResistance: tenDayResistance ? r2(tenDayResistance.price) : null,
      tenDaySupport:    tenDaySupport    ? r2(tenDaySupport.price)    : null,
    }
    _niftyChartCache[actual] = { data, at: Date.now() }
    return res.json(data)
  } catch (err) {
    console.error('[nifty-chart]', err.message)
    return res.status(500).json({ connected: true, error: err.message })
  }
})

// ── Round Number Strategy ─────────────────────────────────────────────

// Standard normal CDF (Abramowitz & Stegun 26.2.17, max error < 7.5e-8)
function rnsNormalCDF(x) {
  const neg = x < 0
  const ax  = Math.abs(x)
  const t   = 1 / (1 + 0.2316419 * ax)
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  const val  = 1 - poly * Math.exp(-0.5 * ax * ax) / Math.sqrt(2 * Math.PI)
  return neg ? 1 - val : val
}

// Black-Scholes option price; returns at least ₹0.05 (tick floor)
function rnsBSPrice(S, K, T, r, sigma, type) {
  if (T <= 1e-8) return Math.max(0.05, type === 'call' ? S - K : K - S)
  const sqrtT = Math.sqrt(T)
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT)
  const d2 = d1 - sigma * sqrtT
  const pv  = Math.exp(-r * T)
  const price = type === 'call'
    ? S * rnsNormalCDF(d1) - K * pv * rnsNormalCDF(d2)
    : K * pv * rnsNormalCDF(-d2) - S * rnsNormalCDF(-d1)
  return Math.max(0.05, price)
}

// NIFTY weekly expiry = current Thursday (or next if already past)
function rnsWeeklyExpiry(dateStr) {
  const d   = new Date(dateStr + 'T00:00:00')
  const day = d.getDay()                         // 0=Sun … 4=Thu
  d.setDate(d.getDate() + ((4 - day + 7) % 7))
  return d.toISOString().split('T')[0]
}

// Time-to-expiry in years; min = 5 min (1 candle)
function rnsTTE(tradingDate, hmm, expiryDate) {
  const candleMs = new Date(`${tradingDate}T${hmm}:00+05:30`).getTime()
  const expiryMs = new Date(`${expiryDate}T15:30:00+05:30`).getTime()
  return Math.max(5 / (365 * 24 * 60), (expiryMs - candleMs) / (365 * 24 * 3600 * 1000))
}

// ATM strike for NIFTY (50-pt intervals)
function rnsATM(spot) { return Math.round(spot / 50) * 50 }

// Tuesday (or nearest prior trading day) = weekly expiry day for this strategy
function rnsExpiryDaySet(tradingDates) {
  const tdSet = new Set(tradingDates)
  const expirySet = new Set()
  const processedWeeks = new Set()

  for (const d of tradingDates) {
    const dt = new Date(d + 'T00:00:00')
    const dow = dt.getDay()
    const isoDay = dow === 0 ? 6 : dow - 1   // Mon=0 … Sun=6
    const monday = new Date(dt)
    monday.setDate(dt.getDate() - isoDay)
    const mondayStr = monday.toISOString().split('T')[0]
    if (processedWeeks.has(mondayStr)) continue
    processedWeeks.add(mondayStr)

    const tuesday = new Date(monday)
    tuesday.setDate(monday.getDate() + 1)
    const tuesdayStr = tuesday.toISOString().split('T')[0]

    if (tdSet.has(tuesdayStr)) {
      expirySet.add(tuesdayStr)
    } else {
      // Tuesday is a holiday — use the nearest prior trading day
      for (let back = 1; back <= 4; back++) {
        const prev = new Date(tuesday)
        prev.setDate(tuesday.getDate() - back)
        const prevStr = prev.toISOString().split('T')[0]
        if (tdSet.has(prevStr)) { expirySet.add(prevStr); break }
      }
    }
  }

  return expirySet
}

// Maps every trading date to its actual weekly expiry date and flags which dates ARE expiry days.
// Pre-Sep-2025: Thursday-based. Sep-2025+: Tuesday, or nearest prior trading day if Tuesday is a holiday.
function buildWeeklyExpiryMeta(allDates) {
  const tdSet = new Set(allDates)
  const isExpirySet = new Set()
  const expiryDateMap = new Map()
  const processedWeeks = new Set()
  const weekToExpiry = new Map()   // mondayStr → actual expiry date for that week

  for (const d of allDates) {
    if (d < '2025-09-01') continue
    const [y, mo, dy] = d.split('-').map(Number)
    const dt = new Date(Date.UTC(y, mo - 1, dy))
    const isoDay = dt.getUTCDay() === 0 ? 6 : dt.getUTCDay() - 1
    const monday = new Date(dt)
    monday.setUTCDate(dt.getUTCDate() - isoDay)
    const mondayStr = monday.toISOString().slice(0, 10)
    if (processedWeeks.has(mondayStr)) continue
    processedWeeks.add(mondayStr)

    const tuesday = new Date(monday)
    tuesday.setUTCDate(monday.getUTCDate() + 1)
    const tuesdayStr = tuesday.toISOString().slice(0, 10)

    let expiryDate = null
    if (tdSet.has(tuesdayStr)) {
      expiryDate = tuesdayStr
    } else {
      for (let back = 1; back <= 4; back++) {
        const prev = new Date(tuesday)
        prev.setUTCDate(tuesday.getUTCDate() - back)
        const prevStr = prev.toISOString().slice(0, 10)
        if (tdSet.has(prevStr)) { expiryDate = prevStr; break }
      }
    }
    if (expiryDate) {
      weekToExpiry.set(mondayStr, expiryDate)
      isExpirySet.add(expiryDate)
    }
  }

  for (const d of allDates) {
    if (d < '2025-09-01') {
      const [y, mo, dy] = d.split('-').map(Number)
      const dt = new Date(Date.UTC(y, mo - 1, dy))
      if (dt.getUTCDay() === 4) isExpirySet.add(d)
      expiryDateMap.set(d, optExpiry(d))
      continue
    }
    // Sep-2025+: find the Tuesday that ENDS this date's expiry cycle.
    // "Next Tuesday" (same day if already Tuesday) gives the correct cycle boundary —
    // Wednesday/Thursday/Friday correctly point to the FOLLOWING Tuesday, not the
    // already-passed one from the same ISO week (which caused near-zero T and ~1500 lots).
    const [y, mo, dy] = d.split('-').map(Number)
    const dt = new Date(Date.UTC(y, mo - 1, dy))
    const tueDiff = (2 - dt.getUTCDay() + 7) % 7   // 0 if already Tuesday
    const nomTue = new Date(dt)
    nomTue.setUTCDate(dt.getUTCDate() + tueDiff)
    const nomTueStr = nomTue.toISOString().slice(0, 10)
    // Monday of that Tuesday is the key in weekToExpiry (handles holiday override)
    const cycleMon = new Date(nomTue)
    cycleMon.setUTCDate(nomTue.getUTCDate() - 1)
    const cycleMonStr = cycleMon.toISOString().slice(0, 10)
    expiryDateMap.set(d, weekToExpiry.get(cycleMonStr) ?? nomTueStr)
  }

  return { isExpirySet, expiryDateMap }
}

// All round numbers (×100) within touchDist points of a candle's range
function rnsTouched(high, low, touchDist = 10) {
  const first = Math.ceil((low - touchDist) / 100) * 100
  const out   = []
  for (let r = first; r <= high + touchDist; r += 100) out.push(r)
  return out
}

const RNS_RF    = 0.065   // Indian risk-free rate
const RNS_SIGMA = 0.15    // NIFTY annualised IV
const RNS_LOT           = 65   // NIFTY lot size
const RNS_MAX_ORDER_LOTS = 27   // Zerodha single-order limit for NIFTY (27 × 65 = 1755 qty)

// Simulate one trading day and return all straddle/strangle trades
function runRoundNumberDay(dayCandlesRaw, dateStr, trailEnabled = true, slPct = 0.10, fundPerLeg = 100000, isExpiryDay = false, bookAt15 = false, bookPct = 0.15, niftyExit = false, niftyExitNE = false, immediateEntry = true, otmStrikes = 1, candleMinutes = 5, touchDist = 10, pnlCaps = false) {
  const expiry = rnsWeeklyExpiry(dateStr)

  // On expiry days SL is always 20 %, regardless of the user's selection
  const effectiveSlPct = isExpiryDay ? 0.20 : slPct

  let slHitsBeforeNoon = 0   // per-leg SL hits for trades before 12:00 (max 6 = 3 pairs × 2 legs)
  let slHitsAfterNoon  = 0   // per-leg SL hits for trades after  12:00 (max 2 = 1 pair  × 2 legs)
  let tradesBefore     = 0   // pairs initiated before 12:00
  let tradesAfter      = 0   // pairs initiated after  12:00
  const cooldown   = new Map()  // level → last candle index
  const trades     = []

  let dayHighSoFar = dayCandlesRaw.length > 0 ? dayCandlesRaw[0][2] : 0
  let dayLowSoFar  = dayCandlesRaw.length > 0 ? dayCandlesRaw[0][3] : 999999

  // Start from index 1 (exclude first candle's open; include its close)
  for (let i = 1; i < dayCandlesRaw.length; i++) {
    const [ts, open, high, low, close] = dayCandlesRaw[i]
    const hmm = ts.slice(11, 16)
    if (hmm > '15:15') break   // square off handled below; stop at 15:15
    dayHighSoFar = Math.max(dayHighSoFar, high)
    dayLowSoFar  = Math.min(dayLowSoFar, low)
    const T   = rnsTTE(dateStr, hmm, expiry)

    // ── 1. Update all active trades ──────────────────────────────────
    for (const trade of trades) {
      for (const leg of [trade.ce, trade.pe]) {
        if (leg.closed) continue

        const isCall    = leg.type === 'CE'
        const advNifty  = isCall ? low  : high   // worst NIFTY for this leg
        const favNifty  = isCall ? high : low    // best  NIFTY for this leg
        const bsType    = isCall ? 'call' : 'put'

        const advPrice  = rnsBSPrice(advNifty, leg.strike, T, RNS_RF, RNS_SIGMA, bsType)
        const favPrice  = rnsBSPrice(favNifty, leg.strike, T, RNS_RF, RNS_SIGMA, bsType)
        const gainFrac  = (favPrice - leg.entry) / leg.entry

        // Expiry + NIFTY exit: raise floor progressively from +70% onward (before SL check)
        if (niftyExit && isExpiryDay) {
          if (gainFrac >= 1.50) {
            const milestone = Math.floor(gainFrac / 0.50) * 0.50
            const newSl = parseFloat((leg.entry * (1 + milestone - 0.50)).toFixed(2))
            if (newSl > leg.sl) { leg.sl = newSl; leg.slState = 6 }
          } else if (gainFrac >= 1.00 && leg.slState < 5) {
            leg.sl = parseFloat((leg.entry * 1.50).toFixed(2)); leg.slState = 5
          } else if (gainFrac >= 0.70 && leg.slState < 4) {
            leg.sl = parseFloat((leg.entry * 1.40).toFixed(2)); leg.slState = 4
          }
        }

        // Stop loss / floor exit
        if (advPrice <= leg.sl) {
          leg.exitPrice  = parseFloat(leg.sl.toFixed(2))
          leg.exitTime   = hmm
          leg.exitNifty  = parseFloat(advNifty.toFixed(2))
          leg.exitReason = 'Stop Loss'
          leg.closed     = true
          leg.pnl        = Math.round((leg.sl - leg.entry) * leg.lots * RNS_LOT)
          // Count per leg, split by the time window in which the trade was entered
          if (trade.isBeforeNoon) slHitsBeforeNoon++; else slHitsAfterNoon++
          continue
        }

        // Book full profit at N% on non-expiry days (numeric bookPct only; smart target handled below)
        if (bookAt15 && !isExpiryDay && typeof bookPct === 'number' && gainFrac >= bookPct) {
          leg.exitPrice  = parseFloat(favPrice.toFixed(2))
          leg.exitTime   = hmm
          leg.exitNifty  = parseFloat(favNifty.toFixed(2))
          leg.exitReason = 'Take Profit'
          leg.closed     = true
          leg.pnl        = Math.round((favPrice - leg.entry) * leg.lots * RNS_LOT)
          continue
        }

        // NIFTY-based exit on expiry days — OTM-strike-dependent threshold + level
        if (niftyExit && isExpiryDay) {
          const threshold = otmStrikes === 1 ? 0.15 : otmStrikes === 2 ? 0.25 : 0.50
          if (!leg.niftyExitArmed && gainFrac > threshold) leg.niftyExitArmed = true
          if (leg.niftyExitArmed) {
            // 1 or 2 OTM: exit when NIFTY crosses back through the touch level
            // 3 OTM: exit when NIFTY comes within 15 pts of the touch level
            const exitLevel = otmStrikes <= 2
              ? leg.touchLevel
              : (isCall ? leg.touchLevel + 15 : leg.touchLevel - 15)
            const breached = otmStrikes <= 2
              ? (isCall ? low <= leg.touchLevel     : high >= leg.touchLevel)
              : (isCall ? low <= leg.touchLevel + 15 : high >= leg.touchLevel - 15)
            if (breached) {
              const ep = rnsBSPrice(exitLevel, leg.strike, T, RNS_RF, RNS_SIGMA, bsType)
              leg.exitPrice  = parseFloat(ep.toFixed(2))
              leg.exitTime   = hmm
              leg.exitNifty  = exitLevel
              leg.exitReason = 'NIFTY Exit'
              leg.closed     = true
              leg.pnl        = Math.round((ep - leg.entry) * leg.lots * RNS_LOT)
              if (trade.isBeforeNoon) slHitsBeforeNoon++; else slHitsAfterNoon++
              continue
            }
          }
        }

        if (isExpiryDay) {
          if (!niftyExit) {
            // Standard expiry: +10% → BE, +70% → lock at +35%
            if (gainFrac >= 0.70 && leg.slState < 3) {
              leg.sl      = parseFloat((leg.entry * 1.35).toFixed(2))
              leg.slState = 3
            } else if (gainFrac >= 0.10 && leg.slState < 1) {
              leg.sl      = parseFloat(leg.entry.toFixed(2))  // breakeven
              leg.slState = 1
            }
          }
          // niftyExit milestones handled before SL check above
        } else {
          // Non-expiry logic

          // Smart target profit exits (niftyExitNE + bookAt15 + smart bookPct)
          if (niftyExitNE && bookAt15 && (bookPct === 'roundNum' || bookPct === 'dayHL')) {
            // Snap option price on first entry into T1's 10-pt zone
            const nearT1 = isCall ? high >= leg.t1Level - 10 : low <= leg.t1Level + 10
            if (!leg.nearZoneSnap && nearT1) {
              const snapNifty = isCall ? leg.t1Level - 10 : leg.t1Level + 10
              leg.nearZoneSnap = parseFloat(rnsBSPrice(snapNifty, leg.strike, T, RNS_RF, RNS_SIGMA, bsType).toFixed(2))
            }

            // Track T1 crossing
            if (isCall ? high >= leg.t1Level : low <= leg.t1Level) leg.t1Crossed = true

            // T2 near-zone: immediate exit (best-case profit target)
            if (leg.t1Crossed && (isCall ? high >= leg.t2Level - 10 : low <= leg.t2Level + 10)) {
              const exitNifty = isCall ? leg.t2Level - 10 : leg.t2Level + 10
              const ep        = rnsBSPrice(exitNifty, leg.strike, T, RNS_RF, RNS_SIGMA, bsType)
              leg.exitPrice   = parseFloat(ep.toFixed(2))
              leg.exitTime    = hmm
              leg.exitNifty   = exitNifty
              leg.exitReason  = 'Take Profit'
              leg.closed      = true
              leg.pnl         = Math.round((ep - leg.entry) * leg.lots * RNS_LOT)
              continue
            }

            // Reversal floor: exit when option falls back to the near-zone snap (pre or post T1)
            if (leg.nearZoneSnap && advPrice <= leg.nearZoneSnap) {
              leg.exitPrice  = parseFloat(leg.nearZoneSnap.toFixed(2))
              leg.exitTime   = hmm
              leg.exitNifty  = parseFloat(advNifty.toFixed(2))
              leg.exitReason = 'Take Profit'
              leg.closed     = true
              leg.pnl        = Math.round((leg.nearZoneSnap - leg.entry) * leg.lots * RNS_LOT)
              continue
            }
          }

          // Wrong-way NIFTY exit: active when niftyExitNE OR bookAt15 is enabled
          if (niftyExitNE || bookAt15) {
            const exitLevel = isCall ? leg.touchLevel - 15 : leg.touchLevel + 15
            const breached  = isCall ? low <= exitLevel : high >= exitLevel
            if (breached) {
              const ep       = rnsBSPrice(exitLevel, leg.strike, T, RNS_RF, RNS_SIGMA, bsType)
              leg.exitPrice  = parseFloat(ep.toFixed(2))
              leg.exitTime   = hmm
              leg.exitNifty  = exitLevel
              leg.exitReason = 'NIFTY Exit'
              leg.closed     = true
              leg.pnl        = Math.round((ep - leg.entry) * leg.lots * RNS_LOT)
              if (trade.isBeforeNoon) slHitsBeforeNoon++; else slHitsAfterNoon++
              continue
            }
          }

          // Standard SL ratchet: only for standard mode (no NIFTY exit, no bookAt15)
          if (!niftyExitNE && !bookAt15) {
            if (trailEnabled && gainFrac >= 0.25 && leg.slState < 2) {
              leg.sl      = parseFloat((leg.entry * 1.15).toFixed(2))
              leg.slState = 2
            } else if (gainFrac >= 0.10 && leg.slState < 1) {
              leg.sl      = parseFloat(leg.entry.toFixed(2))  // breakeven
              leg.slState = 1
            }
          }
        }

        // 50 % profit booking at next round number — skipped on expiry days and when take-profit is enabled
        if (!isExpiryDay && !bookAt15 && !leg.halfBooked && leg.lots >= 2) {
          const target  = isCall ? leg.touchLevel + 100 : leg.touchLevel - 100
          const reached = isCall ? high >= target : low <= target
          if (reached) {
            const tgtPrice   = rnsBSPrice(target, leg.strike, T, RNS_RF, RNS_SIGMA, bsType)
            const bookLots   = Math.floor(leg.lots / 2)
            leg.halfBookPnl  = Math.round((tgtPrice - leg.entry) * bookLots * RNS_LOT)
            leg.halfBookTime  = hmm
            leg.halfBookNifty = target
            leg.halfBookPrice = parseFloat(tgtPrice.toFixed(2))
            leg.halfBooked    = true
            leg.lots          = leg.lots - bookLots  // remaining lots stay in trade
          }
        }
      }
    }

    // ── 2. New round number touches (if daily limits allow) ──────────
    const hasOpenTrade = trades.some(t => !t.ce.closed || !t.pe.closed)
    if (!hasOpenTrade) {
      const rounds = rnsTouched(high, low, touchDist)
      for (const level of rounds) {
        const lastUsed      = cooldown.get(level) ?? -99
        const cooldownBars  = Math.round(25 / candleMinutes)   // 25-min cooldown in candle units
        if (i - lastUsed < cooldownBars) continue

        if (hmm < '09:20') continue    // no new entries before 9:20 AM
        if (hmm >= '14:30') continue   // no new entries after 2:30 PM

        const isBeforeNoon = hmm < '12:00'
        // Before noon: max 3 pairs and max 6 leg-SL hits (3 pairs × 2 legs)
        if (isBeforeNoon  && (tradesBefore >= 3 || slHitsBeforeNoon >= 6)) continue
        // After noon:  max 1 pair  and max 2 leg-SL hits (1 pair  × 2 legs)
        if (!isBeforeNoon && (tradesAfter  >= 1 || slHitsAfterNoon  >= 2)) continue

        // P&L-based daily caps (non-expiry only, when enabled)
        if (pnlCaps && !isExpiryDay) {
          const dayRealizedPnl = trades.reduce((s, t) => {
            s += (t.ce.pnl || 0) + (t.ce.halfBookPnl || 0)
            s += (t.pe.pnl || 0) + (t.pe.halfBookPnl || 0)
            return s
          }, 0)
          const totalCapital = fundPerLeg * 2
          if (dayRealizedPnl >= totalCapital * 0.30) continue                          // 30%+ profit → done for the day
          if (isBeforeNoon && dayRealizedPnl <= -(totalCapital * 0.15)) continue       // 15%+ AM loss → no new trades before noon
        }

        cooldown.set(level, i)

        // Immediate: enter at current candle close; Candle-close: enter at next candle open
        let eNifty, eHmm
        if (immediateEntry) {
          eNifty = close
          eHmm   = hmm
        } else {
          const nextC = dayCandlesRaw[Math.min(i + 1, dayCandlesRaw.length - 1)]
          eNifty = nextC[1]
          eHmm   = nextC[0].slice(11, 16)
        }
        const eT = rnsTTE(dateStr, eHmm, expiry)
        const atmStrike  = rnsATM(eNifty)
        const otmDelta   = isExpiryDay ? otmStrikes * 50 : 0
        const ceStrike   = atmStrike + otmDelta
        const peStrike   = atmStrike - otmDelta

        const ceEntry = rnsBSPrice(eNifty, ceStrike, eT, RNS_RF, RNS_SIGMA, 'call')
        const peEntry = rnsBSPrice(eNifty, peStrike, eT, RNS_RF, RNS_SIGMA, 'put')
        const ceLots  = Math.max(1, Math.floor(fundPerLeg / (ceEntry * RNS_LOT)))
        const peLots  = Math.max(1, Math.floor(fundPerLeg / (peEntry * RNS_LOT)))

        // Smart target levels: T1 (nearer) and T2 (farther) for each leg
        const smartMode = bookAt15 && !isExpiryDay && (bookPct === 'roundNum' || bookPct === 'dayHL')
        let ce_t1 = level + 100, ce_t2 = level + 100   // default: only round-number target
        let pe_t1 = level - 100, pe_t2 = level - 100
        if (smartMode) {
          if (dayHighSoFar > eNifty + 5) {
            if (dayHighSoFar < level + 100) { ce_t1 = dayHighSoFar; ce_t2 = level + 100 }
            else                            { ce_t1 = level + 100;  ce_t2 = dayHighSoFar }
          }
          if (dayLowSoFar < eNifty - 5) {
            if (dayLowSoFar > level - 100) { pe_t1 = dayLowSoFar; pe_t2 = level - 100 }
            else                           { pe_t1 = level - 100;  pe_t2 = dayLowSoFar }
          }
        }

        trades.push({
          touchTime:  hmm,
          touchLevel: level,
          touchNifty: parseFloat(((high + low) / 2).toFixed(2)),
          entryTime:  eHmm,
          entryNifty: parseFloat(eNifty.toFixed(2)),
          strike:     atmStrike,
          isStrangle: isExpiryDay,
          isBeforeNoon,
          isNiftyExit:   niftyExit   && isExpiryDay,
          isNiftyExitNE: niftyExitNE && !isExpiryDay && !bookAt15,
          isBookAt15NE:  !isExpiryDay && bookAt15,
          expiry,
          ce: {
            type: 'CE', strike: ceStrike, touchLevel: level,
            entry: parseFloat(ceEntry.toFixed(2)),
            sl:    (!isExpiryDay && bookAt15)      ? parseFloat((ceEntry * 0.90).toFixed(2))
                 : (niftyExitNE && !isExpiryDay)  ? 0.01
                 : (niftyExit   && isExpiryDay)   ? parseFloat((ceEntry * 0.70).toFixed(2))
                 : parseFloat((ceEntry * (1 - effectiveSlPct)).toFixed(2)),
            lots: ceLots, initialLots: ceLots,
            slState: 0, niftyExitArmed: false, halfBooked: false, halfBookPnl: 0,
            t1Level: ce_t1, t2Level: ce_t2, nearZoneSnap: null, t1Crossed: false,
            closed: false, pnl: 0,
          },
          pe: {
            type: 'PE', strike: peStrike, touchLevel: level,
            entry: parseFloat(peEntry.toFixed(2)),
            sl:    (!isExpiryDay && bookAt15)      ? parseFloat((peEntry * 0.90).toFixed(2))
                 : (niftyExitNE && !isExpiryDay)  ? 0.01
                 : (niftyExit   && isExpiryDay)   ? parseFloat((peEntry * 0.70).toFixed(2))
                 : parseFloat((peEntry * (1 - effectiveSlPct)).toFixed(2)),
            lots: peLots, initialLots: peLots,
            slState: 0, niftyExitArmed: false, halfBooked: false, halfBookPnl: 0,
            t1Level: pe_t1, t2Level: pe_t2, nearZoneSnap: null, t1Crossed: false,
            closed: false, pnl: 0,
          },
        })

        if (isBeforeNoon) tradesBefore++; else tradesAfter++
        break   // one new straddle per candle
      }
    }
  }

  // ── Force-close all unclosed legs at 15:15 ───────────────────────
  const lastC      = [...dayCandlesRaw].reverse().find(c => c[0].slice(11, 16) <= '15:15') || dayCandlesRaw[dayCandlesRaw.length - 1]
  const closeHmm   = lastC[0].slice(11, 16)
  const closeT     = rnsTTE(dateStr, closeHmm, expiry)
  const closeSpot  = lastC[4]

  for (const trade of trades) {
    for (const leg of [trade.ce, trade.pe]) {
      if (!leg.closed) {
        const fcBsType  = leg.type === 'CE' ? 'call' : 'put'
        const ep        = rnsBSPrice(closeSpot, leg.strike, closeT, RNS_RF, RNS_SIGMA, fcBsType)
        const smartFloor = bookAt15 && !isExpiryDay && (bookPct === 'roundNum' || bookPct === 'dayHL') && leg.nearZoneSnap
          ? leg.nearZoneSnap : 0
        leg.exitPrice  = parseFloat(Math.max(ep, smartFloor).toFixed(2))
        leg.exitTime   = '15:15'
        leg.exitNifty  = parseFloat(closeSpot.toFixed(2))
        leg.exitReason = 'Market Close'
        leg.closed     = true
        leg.pnl        = Math.round((leg.exitPrice - leg.entry) * leg.lots * RNS_LOT)
      }
      leg.totalPnl = (leg.pnl || 0) + (leg.halfBookPnl || 0)
    }
    trade.totalPnl = trade.ce.totalPnl + trade.pe.totalPnl
  }

  return {
    date: dateStr, trades, isExpiryDay,
    totalPnl:    trades.reduce((s, t) => s + (t.totalPnl || 0), 0),
    slHits: slHitsBeforeNoon + slHitsAfterNoon,
    slHitsBeforeNoon, slHitsAfterNoon,
    tradesBefore, tradesAfter,
  }
}

// Fetch NIFTY candles for up to N months.
// interval: 'minute' (1-min, ≤60-day chunks) or '5minute' (≤55-day chunks)
async function fetchNiftyMonths(endDateStr, numMonths, interval = '5minute') {
  const CHUNK      = interval === 'minute' ? 55 : 55   // both well within Zerodha per-request limits
  const totalDays  = numMonths * 32 + 5
  let allCandles   = []
  let chunkTo      = new Date(endDateStr + 'T15:30:00+05:30')
  let remaining    = totalDays

  while (remaining > 0) {
    const days      = Math.min(remaining, CHUNK)
    const chunkFrom = new Date(chunkTo.getTime() - days * 86400000)
    const fromStr   = chunkFrom.toISOString().split('T')[0]
    const toStr     = chunkTo.toISOString().split('T')[0]
    const res       = await kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/${interval}?from=${fromStr}+09:00:00&to=${toStr}+15:30:00`
    )
    const batch = (res.data?.candles || []).map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
    allCandles = [...batch, ...allCandles]
    chunkTo    = new Date(chunkFrom.getTime() - 86400000)
    remaining -= days + 1
  }

  const seen = new Set()
  return allCandles
    .filter(c => { if (seen.has(c[0])) return false; seen.add(c[0]); return true })
    .sort((a, b) => a[0] < b[0] ? -1 : 1)
}

// GET /api/backtest/round-numbers?endDate=YYYY-MM-DD&months=1|2|3&trail=1|0
app.get('/api/backtest/round-numbers', async (req, res) => {
  if (!getAccessToken()) return res.json({ error: 'Not connected to Zerodha — log in first.' })

  const { endDate, months: mParam, trail: trailParam, sl: slParam, capital: capParam, b15: b15Param, ne: neParam, nene: neneParam } = req.query
  if (!endDate || !/^\d{4}-\d{2}-\d{2}$/.test(endDate))
    return res.json({ error: 'Invalid endDate — use YYYY-MM-DD' })

  const numMonths    = Math.max(1, Math.min(12, parseInt(mParam) || 1))
  const trailEnabled = trailParam !== '0'
  const bookAt15     = b15Param === '1'
  const niftyExit    = neParam   === '1'
  const niftyExitNE  = neneParam === '1'
  const slPct        = [0.05, 0.08, 0.10].includes(parseFloat(slParam)) ? parseFloat(slParam) : 0.10
  const bookPct      = ['roundNum', 'dayHL'].includes(req.query.bp) ? req.query.bp
    : ([0.15, 0.20, 0.25].includes(parseFloat(req.query.bp)) ? parseFloat(req.query.bp) : 0.15)
  const immediateEntry = req.query.ie !== '0'
  const otmStrikes   = [1, 2, 3].includes(parseInt(req.query.otm)) ? parseInt(req.query.otm) : 1
  const touchDist    = Math.max(0, Math.min(10, parseInt(req.query.td) || 10))
  const fundPerLeg   = [20000, 30000, 50000, 75000, 100000, 150000, 200000].includes(parseInt(capParam)) ? parseInt(capParam) : 100000
  const pnlCaps      = req.query.pnlCaps === '1'

  // Use 1-min candles for immediate mode (finest granularity Zerodha offers)
  const candleInterval = immediateEntry ? 'minute' : '5minute'
  const candleMinutes  = immediateEntry ? 1 : 5

  try {
    const rawCandles = await fetchNiftyMonths(endDate, numMonths, candleInterval)
    if (!rawCandles.length)
      return res.json({ error: 'No NIFTY data — check Zerodha connection.' })

    // Group by IST trading date
    const byDate = {}
    for (const c of rawCandles) {
      const d = c[0].split('T')[0]
      if (d > endDate) continue
      if (!byDate[d]) byDate[d] = []
      byDate[d].push(c)
    }

    const tradingDates = Object.keys(byDate)
      .filter(d => byDate[d].length >= 10)
      .sort()

    // Simulate strategy for each trading day
    const expirySet  = rnsExpiryDaySet(tradingDates)
    const dayResults = tradingDates.map(d => runRoundNumberDay(byDate[d], d, trailEnabled, slPct, fundPerLeg, expirySet.has(d), bookAt15, bookPct, niftyExit, niftyExitNE, immediateEntry, otmStrikes, candleMinutes, touchDist, pnlCaps))

    // Group by month
    const monthMap = {}
    for (const dr of dayResults) {
      const mon = dr.date.slice(0, 7)
      if (!monthMap[mon]) monthMap[mon] = { month: mon, days: [], totalPnl: 0, totalSlHits: 0, totalTrades: 0 }
      monthMap[mon].days.push(dr)
      monthMap[mon].totalPnl    += dr.totalPnl
      monthMap[mon].totalSlHits += dr.slHits
      monthMap[mon].totalTrades += dr.trades.length
    }

    const months = Object.values(monthMap).sort((a, b) => a.month < b.month ? -1 : 1)
    res.json({ endDate, numMonths, months })
  } catch (err) {
    console.error('[backtest/round-numbers]', err.message)
    res.json({ error: err.message })
  }
})


// ═══════════════════════════════════════════════════════════════════════
// PrevHighLow Strategy — backtest
// ═══════════════════════════════════════════════════════════════════════

// ── Black-Scholes pricer (European options, NIFTY style) ─────────────
function normCDF(x) {
  if (x < -8) return 0
  if (x >  8) return 1
  // Abramowitz & Stegun rational approximation (error < 7.5e-8)
  const sign = x >= 0 ? 1 : -1
  const z    = Math.abs(x)
  const k    = 1 / (1 + 0.2316419 * z)
  const poly = k * (0.319381530 + k * (-0.356563782 + k * (1.781477937 + k * (-1.821255978 + k * 1.330274429))))
  const pdf  = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)
  const cdf  = 1 - pdf * poly
  return sign === 1 ? cdf : 1 - cdf
}

function bsPremium(type, S, K, T, r = 0.065, sigma = 0.15) {
  if (T <= 0) return type === 'CE' ? Math.max(0, S - K) : Math.max(0, K - S)
  const d1  = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T))
  const d2  = d1 - sigma * Math.sqrt(T)
  if (type === 'CE') return Math.max(0, S * normCDF(d1)  - K * Math.exp(-r * T) * normCDF(d2))
  return Math.max(0,                  K * Math.exp(-r * T) * normCDF(-d2) - S * normCDF(-d1))
}

// ── Helpers ───────────────────────────────────────────────────────────
function roundToStrike(price) { return Math.round(price / 50) * 50 }

// Next Thursday from a YYYY-MM-DD string (same day if already Thursday)
function nextThursdayFrom(dateStr) {
  const d    = new Date(dateStr + 'T00:00:00+05:30')
  const diff = (4 - d.getDay() + 7) % 7   // 0 if Thursday
  d.setDate(d.getDate() + diff)
  return d
}

function daysToExpiry(tradeDateStr) {
  const trade  = new Date(tradeDateStr + 'T09:15:00+05:30')
  const expiry = nextThursdayFrom(tradeDateStr)
  expiry.setHours(15, 30, 0, 0)            // 3:30 PM IST expiry
  return Math.max(0.5 / 365, (expiry - trade) / (1000 * 60 * 60 * 24 * 365))
}

// ── Per-trade simulation (uses daily OHLC, BS premiums) ───────────────
// type      : 'CE' or 'PE'
// entryNifty: NIFTY level at which the trigger fired (= prevHigh or prevLow)
// today     : { high, low, close }
// sl1Pct    : first SL % (10 for first trade, 15 for reversal)
// Returns   : { pnlRs, pnlPct, entryPremium, exitPremium, exitReason, slHit }
function runTrade(type, entryNifty, K, today, T, sl1Pct) {
  const entry = bsPremium(type, entryNifty, K, T)
  if (entry < 0.5) {
    // Deep OTM — effectively zero, skip
    return { pnlRs: 0, pnlPct: 0, entryPremium: entry, exitPremium: entry, exitReason: 'Premium too low to trade', slHit: false }
  }

  const Tclose = Math.max(0, T - 1 / 365)   // approximate T at 2:30 PM same day

  // For PE: worst = NIFTY at day's high (PE loses); best = NIFTY at day's low (PE gains)
  // For CE: worst = NIFTY at day's low  (CE loses); best = NIFTY at day's high (CE gains)
  const worstNifty = type === 'PE' ? today.high  : today.low
  const bestNifty  = type === 'PE' ? today.low   : today.high

  const worstP = bsPremium(type, worstNifty, K, Tclose)
  const bestP  = bsPremium(type, bestNifty,  K, Tclose)
  const closeP = bsPremium(type, today.close, K, Tclose)

  const worstPct = (worstP - entry) / entry * 100
  const bestPct  = (bestP  - entry) / entry * 100
  const closePct = (closeP - entry) / entry * 100

  // SL check: if worst-case premium dropped by >= sl1Pct, assume SL was hit
  if (worstPct <= -sl1Pct) {
    const exitPremium = entry * (1 - sl1Pct / 100)
    return {
      pnlPct:       -sl1Pct,
      entryPremium: entry,
      exitPremium,
      exitReason:   `Stoploss triggered at −${sl1Pct}%`,
      slHit:        true,
    }
  }

  // Target checks: 50% → full exit; 25%+ → half exit, rest at close
  if (bestPct >= 50) {
    return {
      pnlPct:       50,
      entryPremium: entry,
      exitPremium:  entry * 1.50,
      exitReason:   '50% profit target — full exit',
      slHit:        false,
    }
  }

  if (bestPct >= 25) {
    // Sell half at 25%, trailing SL to entry+10% for rest, exit rest at close
    // Effective combined pnl: 25%×50% + closePct×50%
    const combined = 25 * 0.5 + closePct * 0.5
    const trailSL  = entry * 1.10
    const restExitP = Math.max(trailSL, closeP)  // trail protects downside
    const restPct   = (restExitP - entry) / entry * 100
    const finalPct  = 25 * 0.5 + restPct * 0.5
    return {
      pnlPct:       finalPct,
      entryPremium: entry,
      exitPremium:  entry * (1 + finalPct / 100),
      exitReason:   `25% hit → sold half; rest exited at 2:30 PM (trail SL ≥+10%)`,
      slHit:        false,
    }
  }

  return {
    pnlPct:       closePct,
    entryPremium: entry,
    exitPremium:  closeP,
    exitReason:   'Exited at 2:30 PM',
    slHit:        false,
  }
}

const NIFTY_LOT = 65  // current lot size

// ── Main backtest endpoint ────────────────────────────────────────────
// GET /api/prevhl/backtest?start=YYYY-MM-DD&end=YYYY-MM-DD
app.get('/api/prevhl/backtest', async (req, res) => {
  const { start, end } = req.query
  if (!start || !end) return res.status(400).json({ error: 'start and end required' })

  if (!getAccessToken()) return res.json({ connected: false })

  try {
    // Fetch daily OHLC: one extra day before 'start' to get previous-day H/L for first trading day
    const fromD  = new Date(start + 'T00:00:00+05:30')
    fromD.setDate(fromD.getDate() - 5)                          // -5 covers weekends + holidays
    const fromStr = fromD.toISOString().slice(0, 10)

    const raw    = await kiteGet(
      `/instruments/historical/256265/day?from=${fromStr}%2009:15:00&to=${end}%2015:30:00&continuous=0&oi=0`
    )
    const candles = raw.data?.candles ?? []
    // candle: [timestamp, open, high, low, close, volume]
    const daily = candles.map(c => ({
      date:  new Date(c[0]).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),  // YYYY-MM-DD IST
      open:  c[1], high: c[2], low: c[3], close: c[4],
    }))

    const results = []

    for (let i = 1; i < daily.length; i++) {
      const today = daily[i]
      const prev  = daily[i - 1]

      if (today.date < start || today.date > end) continue

      const prevHigh = prev.high
      const prevLow  = prev.low
      const touchH   = today.high  >= prevHigh
      const touchL   = today.low   <= prevLow

      if (!touchH && !touchL) {
        results.push({ date: today.date, noTrade: true, prevHigh, prevLow,
          niftyHigh: today.high, niftyLow: today.low, niftyClose: today.close })
        continue
      }

      const T = daysToExpiry(today.date)
      const trades = []

      if (touchH) {
        // Touched prev HIGH → enter PUT (3 OTM below prevHigh)
        const strike = roundToStrike(prevHigh) - 150
        const result1 = runTrade('PE', prevHigh, strike, today, T, 10)

        let reversal = null
        if (result1.slHit) {
          // SL on PUT → reverse with CALL (3 OTM above prevHigh)
          const revStrike = roundToStrike(prevHigh) + 150
          reversal = runTrade('CE', prevHigh, revStrike, today, T, 15)
        }

        const totalPnlRs = Math.round(
          result1.pnlPct / 100 * result1.entryPremium * NIFTY_LOT +
          (reversal ? reversal.pnlPct / 100 * reversal.entryPremium * NIFTY_LOT : 0)
        )

        trades.push({
          trigger:     'HIGH',
          type:        'PE',
          niftyEntry:  prevHigh,
          strike,
          expiry:      nextThursdayFrom(today.date).toISOString().slice(0, 10),
          entryPremium: Math.round(result1.entryPremium * 100) / 100,
          exitPremium:  Math.round(result1.exitPremium  * 100) / 100,
          pnlPct:      Math.round(result1.pnlPct * 10) / 10,
          pnlRs:       Math.round(result1.pnlPct / 100 * result1.entryPremium * NIFTY_LOT),
          exitReason:  result1.exitReason,
          reversal:    reversal ? {
            type:         'CE',
            strike:       roundToStrike(prevHigh) + 150,
            entryPremium: Math.round(reversal.entryPremium * 100) / 100,
            exitPremium:  Math.round(reversal.exitPremium  * 100) / 100,
            pnlPct:      Math.round(reversal.pnlPct * 10) / 10,
            pnlRs:       Math.round(reversal.pnlPct / 100 * reversal.entryPremium * NIFTY_LOT),
            exitReason:  reversal.exitReason,
            slHit:       reversal.slHit,
          } : null,
          totalPnlRs,
        })
      }

      if (touchL) {
        // Touched prev LOW → enter CALL (3 OTM above prevLow)
        const strike = roundToStrike(prevLow) + 150
        const result1 = runTrade('CE', prevLow, strike, today, T, 10)

        let reversal = null
        if (result1.slHit) {
          // SL on CALL → reverse with PUT (3 OTM below prevLow)
          const revStrike = roundToStrike(prevLow) - 150
          reversal = runTrade('PE', prevLow, revStrike, today, T, 15)
        }

        const totalPnlRs = Math.round(
          result1.pnlPct / 100 * result1.entryPremium * NIFTY_LOT +
          (reversal ? reversal.pnlPct / 100 * reversal.entryPremium * NIFTY_LOT : 0)
        )

        trades.push({
          trigger:     'LOW',
          type:        'CE',
          niftyEntry:  prevLow,
          strike,
          expiry:      nextThursdayFrom(today.date).toISOString().slice(0, 10),
          entryPremium: Math.round(result1.entryPremium * 100) / 100,
          exitPremium:  Math.round(result1.exitPremium  * 100) / 100,
          pnlPct:      Math.round(result1.pnlPct * 10) / 10,
          pnlRs:       Math.round(result1.pnlPct / 100 * result1.entryPremium * NIFTY_LOT),
          exitReason:  result1.exitReason,
          reversal:    reversal ? {
            type:         'PE',
            strike:       roundToStrike(prevLow) - 150,
            entryPremium: Math.round(reversal.entryPremium * 100) / 100,
            exitPremium:  Math.round(reversal.exitPremium  * 100) / 100,
            pnlPct:      Math.round(reversal.pnlPct * 10) / 10,
            pnlRs:       Math.round(reversal.pnlPct / 100 * reversal.entryPremium * NIFTY_LOT),
            exitReason:  reversal.exitReason,
            slHit:       reversal.slHit,
          } : null,
          totalPnlRs,
        })
      }

      const dayTotal = trades.reduce((s, t) => s + t.totalPnlRs, 0)
      results.push({
        date:       today.date,
        noTrade:    false,
        prevHigh,
        prevLow,
        niftyOpen:  today.open,
        niftyHigh:  today.high,
        niftyLow:   today.low,
        niftyClose: today.close,
        touchedHigh: touchH,
        touchedLow:  touchL,
        trades,
        dayTotalPnlRs: dayTotal,
      })
    }

    const netPnl = results.reduce((s, r) => s + (r.dayTotalPnlRs ?? 0), 0)
    const tradingDays = results.filter(r => !r.noTrade).length
    const winDays  = results.filter(r => !r.noTrade && r.dayTotalPnlRs > 0).length
    const lossDays = results.filter(r => !r.noTrade && r.dayTotalPnlRs < 0).length

    res.json({ connected: true, results, netPnl, tradingDays, winDays, lossDays, lotSize: NIFTY_LOT })
  } catch (err) {
    console.error('[prevhl/backtest]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ── Analysis: PDH/PDL touch analysis ─────────────────────────────────
let _pdhlCache = {}

function calcAvgOppositeBefore(touches) {
  if (touches.length < 2) return null
  let maxPts = 0, maxIdx = 0
  for (let i = 0; i < touches.length; i++) {
    if (touches[i].points > maxPts) { maxPts = touches[i].points; maxIdx = i }
  }
  if (maxIdx === 0) return null
  const winDir = touches[maxIdx].direction
  const oppPts = touches.slice(0, maxIdx).filter(t => t.direction !== winDir).map(t => t.points)
  if (!oppPts.length) return null
  return Math.round(oppPts.reduce((a, b) => a + b, 0) / oppPts.length)
}

function anTrackMove(dayCandles, touchIdx, refLevel, endIdx = dayCandles.length) {
  let maxUp = 0, maxDown = 0
  for (let i = touchIdx + 1; i < endIdx; i++) {
    const hi = dayCandles[i][2], lo = dayCandles[i][3], cl = dayCandles[i][4]
    if (hi - refLevel > maxUp)   maxUp   = hi - refLevel
    if (refLevel - lo > maxDown) maxDown = refLevel - lo
    // Significant reversal: after 50+ pt move, price retraces 50%+ from peak
    if (maxUp > maxDown && maxUp >= 50) {
      if (maxUp - Math.max(0, cl - refLevel) >= maxUp * 0.5) break
    } else if (maxDown >= maxUp && maxDown >= 50) {
      if (maxDown - Math.max(0, refLevel - cl) >= maxDown * 0.5) break
    }
  }
  const up  = Math.round(Math.max(0, maxUp))
  const dn  = Math.round(Math.max(0, maxDown))
  const dir = up >= dn ? 'UP' : 'DOWN'
  const pts = Math.max(up, dn)
  const cat = pts < 50 ? '<50' : pts < 100 ? '50-100' : pts < 150 ? '100-150' : '>150'
  return { direction: dir, points: pts, category: cat, upPoints: up, downPoints: dn }
}

app.get('/api/analysis/pdhl', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })
  const { start, end } = req.query
  if (!start || !end || start > end)
    return res.status(400).json({ error: 'valid start and end dates required' })

  const cacheKey = `${start}_${end}_v3`
  const cached   = _pdhlCache[cacheKey]
  if (cached && Date.now() - cached.at < 600_000) return res.json(cached.data)

  try {
    const r2 = v => parseFloat(v.toFixed(2))
    const PDH_BUFFER = 5

    const fromMs   = new Date(start).getTime() - 7 * 86400000
    const fromDate = new Date(fromMs).toISOString().slice(0, 10)

    const kiteRes = await kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+09:00:00&to=${end}+15:30:00`
    )
    const rawC = kiteRes.data?.candles
    if (!rawC?.length) return res.json({ connected: true, error: 'No NIFTY candle data available' })

    const allCandles = rawC.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
    const allDates   = [...new Set(allCandles.map(c => c[0].slice(0, 10)))].sort()
    const tradingDates = allDates.filter(d => d >= start && d <= end)
    const { isExpirySet: pdhlExpirySet } = buildWeeklyExpiryMeta(allDates)

    const results = []
    for (const date of tradingDates) {
      const dayIdx  = allDates.indexOf(date)
      const prevDate = dayIdx > 0 ? allDates[dayIdx - 1] : null
      if (!prevDate) continue

      const dayCandles  = allCandles.filter(c => c[0].startsWith(date))
      const prevCandles = allCandles.filter(c => c[0].startsWith(prevDate))
      if (!dayCandles.length || !prevCandles.length) continue

      const pdh = r2(Math.max(...prevCandles.map(c => c[2])))
      const pdl = r2(Math.min(...prevCandles.map(c => c[3])))

      const first3      = dayCandles.slice(0, 3)
      const first15High = r2(Math.max(...first3.map(c => c[2])))
      const first15Low  = r2(Math.min(...first3.map(c => c[3])))

      const candleTouches = (c, level) =>
        c[3] <= level + PDH_BUFFER && c[2] >= level - PDH_BUFFER

      const findTouches = (candles, level) => {
        // Pass 1: collect touch indices
        const touchIndices = []; let lastIdx = -99
        for (let i = 0; i < candles.length; i++) {
          if (i - lastIdx < 3) continue
          if (candleTouches(candles[i], level)) { touchIndices.push(i); lastIdx = i }
        }
        // Pass 2: measure move for each touch only until the next touch of the same level
        return touchIndices.map((ti, k) => {
          const endIdx = k + 1 < touchIndices.length ? touchIndices[k + 1] : candles.length
          return { time: candles[ti][0].slice(11, 16), ...anTrackMove(candles, ti, level, endIdx) }
        })
      }

      const pdhTouches = findTouches(dayCandles, pdh)
      const pdlTouches = findTouches(dayCandles, pdl)

      let rangeBreak = null
      for (let i = 3; i < dayCandles.length; i++) {
        const cl = dayCandles[i][4]
        if (cl > first15High) {
          rangeBreak = {
            direction: 'UP', time: dayCandles[i][0].slice(11, 16),
            breakLevel: first15High, ...anTrackMove(dayCandles, i, first15High),
          }
          break
        }
        if (cl < first15Low) {
          rangeBreak = {
            direction: 'DOWN', time: dayCandles[i][0].slice(11, 16),
            breakLevel: first15Low, ...anTrackMove(dayCandles, i, first15Low),
          }
          break
        }
      }

      const isExpiryDay = pdhlExpirySet.has(date)

      const pdhOpp = calcAvgOppositeBefore(pdhTouches)
      const pdlOpp = calcAvgOppositeBefore(pdlTouches)
      const oppVals = [pdhOpp, pdlOpp].filter(v => v != null)
      const avgOppBefore = oppVals.length
        ? Math.round(oppVals.reduce((a, b) => a + b, 0) / oppVals.length)
        : null

      results.push({ date, pdh, pdl, pdhTouches, pdlTouches, first15High, first15Low, rangeBreak, isExpiryDay, avgOppBefore })
    }

    const data = { connected: true, results }
    const todayIST = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
    if (end < todayIST) _pdhlCache[cacheKey] = { data, at: Date.now() }
    return res.json(data)
  } catch (err) {
    console.error('[analysis/pdhl]', err.message)
    return res.status(500).json({ connected: true, error: err.message })
  }
})

// ── Analysis: PDH/PDL Options P&L Simulation ─────────────────────────
let _optPnlCache = {}

const OPT_SL    = 20      // nifty pts → SL / trade reversal
const OPT_LOT   = 65      // current NIFTY lot size
const OPT_CAP   = 50000   // Rs capital per trade
const OPT_IV    = 0.15    // 15 % implied volatility
const OPT_RF    = 0.065   // 6.5 % risk-free rate
const OPT_BUF   = 5       // touch buffer (same as PDHL analysis)
const OPT_TTRIG = 160     // pts move to activate trail SL
const OPT_TSL   = 150     // locked-in pts once trail activates
const OPT_SI    = 50      // NIFTY strike interval
const OPT_FREEZE = 1755   // Zerodha single-order freeze qty for NIFTY options (27 lots × 65)

// ── Historical options data (parquet) ─────────────────────────────────
const HIST_DATA_DIR = path.join(__dirname, 'src', 'historicaldata')

function historicalLotSize(dateStr) {
  if (dateStr >= '2025-12-31') return 65
  if (dateStr >= '2025-12-24') return 25
  if (dateStr >= '2024-12-27') return 75
  if (dateStr >= '2024-04-26') return 25
  return 50
}

let _histFileIndex = null
function getHistFileIndex() {
  if (_histFileIndex) return _histFileIndex
  _histFileIndex = new Map()
  function scan(dir) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) { scan(path.join(dir, e.name)); continue }
      const m = e.name.match(/^NIFTY_OPT_1min_(\d{4}-\d{2}-\d{2})_exp(\d{4}-\d{2}-\d{2})\.parquet$/)
      if (!m) continue
      if (!_histFileIndex.has(m[1])) _histFileIndex.set(m[1], new Map())
      _histFileIndex.get(m[1]).set(m[2], path.join(dir, e.name))
    }
  }
  scan(HIST_DATA_DIR)
  return _histFileIndex
}

async function loadHistPremiums(dayExpList) {
  return new Promise((resolve, reject) => {
    const py = spawn('python', [path.join(__dirname, 'parquet_reader.py')], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = ''
    const timer = setTimeout(() => { py.kill(); reject(new Error('parquet reader timed out after 60s')) }, 60000)
    py.stdout.on('data', d => { out += d })
    py.stderr.on('data', d => { err += d })
    py.on('close', code => {
      clearTimeout(timer)
      if (code !== 0 && code !== null) return reject(new Error(`parquet_reader.py exited ${code}: ${err}`))
      try { resolve(JSON.parse(out)) } catch (e) { reject(new Error(`parquet JSON parse: ${e.message}`)) }
    })
    py.stdin.write(JSON.stringify(dayExpList))
    py.stdin.end()
  })
}

function optExpiry(dateStr) {
  // Parse the date parts directly as UTC to avoid local-timezone skew.
  // Node.js typically runs in UTC; if we used new Date(str+'T00:00:00+05:30')
  // and then called getDay()/getDate() we'd get the UTC date (5.5 h behind IST),
  // returning the wrong day for dates that fall near UTC midnight.
  const [y, m, d] = dateStr.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  const tgt  = dateStr < '2025-09-01' ? 4 : 2   // Thu before Sep-25, Tue after
  const diff = (tgt - date.getUTCDay() + 7) % 7
  date.setUTCDate(date.getUTCDate() + diff)
  return date.toISOString().slice(0, 10)
}

function optT(dateStr, timeStr, expiryDate = null) {
  const exp  = expiryDate ?? optExpiry(dateStr)
  const now  = new Date(`${dateStr}T${timeStr}:00+05:30`).getTime()
  const end  = new Date(`${exp}T15:30:00+05:30`).getTime()
  return Math.max(5 / (365 * 24 * 60), (end - now) / (365 * 24 * 60 * 60 * 1e3))
}

// N-OTM strike: CE rounds up then adds (N-1) steps; PE rounds down then subtracts (N-1) steps
// otm=0 → ATM (nearest strike regardless of type)
function otmK(spot, type, otm = 0) {
  if (otm === 0) return Math.round(spot / OPT_SI) * OPT_SI
  const base = type === 'CE'
    ? Math.ceil((spot + 0.01)  / OPT_SI) * OPT_SI
    : Math.floor((spot - 0.01) / OPT_SI) * OPT_SI
  return type === 'CE' ? base + (otm - 1) * OPT_SI : base - (otm - 1) * OPT_SI
}

// Capital multiplier for reducing-capital mode based on cumulative SL count.
function capMultiplier(slCount) {
  if (slCount <= 2) return 1.0
  if (slCount <= 4) return 0.8
  return 0.5
}

// Simulate one full day of trading under the PDH/PDL touch strategy.
// Returns null if neither PDH nor PDL is ever touched.
function optSimDay(dayCandles, pdh, pdl, date, capital = OPT_CAP, slType = 'index', otm = 1, lossMode = 1, applyOnExpiry = false, isExpiryDay = false, expiryDate = null, premFn = null, lotSize = OPT_LOT, reducingCapital = false, fixedLots = null, firstCandleException = false) {
  // FCE: check if first 5-min candle crosses PDH or PDL (overrides regular touch detection)
  let si = -1, stype = null, sspot = 0, slevel = 0, isNearHigh = true, isFceEntry = false
  if (firstCandleException && dayCandles.length > 0) {
    const [, , fcH, fcL] = dayCandles[0]
    // Candle must span the PDH/PDL level (fcL <= PDH <= fcH) — gap-opens that skip past the level
    // entirely (fcL > PDH or fcH < PDL) are not a touch.
    if (fcH >= pdh && fcL <= pdh) { si = 0; stype = 'CE'; sspot = pdh; slevel = pdh; isNearHigh = true;  isFceEntry = true }
    else if (fcL <= pdl && fcH >= pdl) { si = 0; stype = 'PE'; sspot = pdl; slevel = pdl; isNearHigh = false; isFceEntry = true }
  }
  // Regular touch detection: candle-close based, touch required
  // A candle "touches" PDH when its range spans the level: low <= PDH <= high.
  // Gap-up candles that open entirely above PDH (low > PDH) are excluded.
  //   touch PDH + close >= PDH → CE;  touch PDH + close < PDH → PE  (SL anchor = PDH)
  //   touch PDL + close <= PDL → PE;  touch PDL + close > PDL → CE  (SL anchor = PDL)
  if (si < 0) {
    for (let i = 0; i < dayCandles.length; i++) {
      const [, , h, l, c] = dayCandles[i]
      const touchedPDH = h >= pdh && l <= pdh
      const touchedPDL = h >= pdl && l <= pdl
      if (touchedPDH) { si = i; stype = c >= pdh ? 'CE' : 'PE'; sspot = c; slevel = pdh; isNearHigh = true;  break }
      if (touchedPDL) { si = i; stype = c <= pdl ? 'PE' : 'CE'; sspot = c; slevel = pdl; isNearHigh = false; break }
    }
  }
  if (si < 0) return null
  const getP = premFn ?? ((t, s, k, T, _tm) => bsPremium(t, s, k, T, OPT_RF, OPT_IV))

  // Scenario rules:
  //  Trade 1: entry at PDH/PDL (sspot), SL = sspot ± OPT_SL (index) OR 15% prem drop (pct)
  //  On SL hit (at a loss): immediately enter reverse trade at the SL level.
  //  Each trade's targets and trail are relative to that trade's own entry.
  //  Chain terminates on: target hit / trail SL / EOD / SL exit at profit.
  function scenario(tgtPts, trailTrig, trailSl) {
    const MAX_TRADES = 10
    let total = 0
    const trades = []
    let slCountPre = 0, slCountPost = 0

    // Runs one trade chain from a starting candle index/type/spot/slLevel.
    // slLevel = PDH or PDL; isNearHigh distinguishes which level. Both stay constant throughout
    // the chain — SL is always measured from the original PDH/PDL, not from prior reversal levels.
    // Mutates total, trades, slCountPre, slCountPost via closure.
    function chainFrom(startIdx, startType, startSpot, startSlLevel, startIsNearHigh, fceInit = false) {
      let type = startType, spot = startSpot, slLevel = startSlLevel, isNearHigh = startIsNearHigh, idx = startIdx
      let isFceFirstTrade = fceInit
      for (let _g = 0; _g < MAX_TRADES; _g++) {
        const K      = otmK(spot, type, otm)
        const tin    = dayCandles[idx][0].slice(11, 16)
        if (simLossLimitHit(lossMode, isExpiryDay, applyOnExpiry, slCountPre, slCountPost, simMins(tin))) break
        const T0     = optT(date, tin, expiryDate)
        const ep     = Math.max(0.5, getP(type, spot, K, T0, tin))
        const effCap = reducingCapital ? capital * capMultiplier(slCountPre + slCountPost) : capital
        const lots   = fixedLots != null ? fixedLots : Math.max(1, Math.floor(effCap / (ep * lotSize)))

        // SL — anchored to slLevel (PDH or PDL, fixed throughout the chain).
        // Candle-close based: SL fires when a candle CLOSES past the level threshold.
        // FCE first trade: always index 20 from slLevel (= PDH/PDL since sspot=pdh/pdl for FCE)
        // PDH trades: CE SL = close <= slLevel-slPts; PE SL = close >= slLevel+revPts
        // PDL trades: PE SL = close >= slLevel+slPts; CE SL = close <= slLevel-revPts
        let sl = null, slPrem = null
        if (isFceFirstTrade) {
          sl = type === 'CE' ? slLevel - 20 : slLevel + 20
        } else {
          const slPct = slType.startsWith('pct') ? parseInt(slType.slice(3)) / 100 : null
          const slPts = slPct != null ? null
                      : slType === 'index' ? OPT_SL
                      : /^idx\d+$/.test(slType) ? parseInt(slType.slice(3)) : OPT_SL
          if (slPts != null) {
            const revPts = Math.max(Math.floor(slPts / 2), 1)
            sl = isNearHigh
              ? (type === 'CE' ? slLevel - slPts : slLevel + revPts)
              : (type === 'PE' ? slLevel + slPts : slLevel - revPts)
          }
          slPrem = slPct != null ? ep * (1 - slPct) : null
        }
        const tgt = tgtPts != null ? (type === 'CE' ? spot + tgtPts : spot - tgtPts) : null

        // FCE 50% gain check: if premium peaked ≥50% during first candle, protect at 30%
        let fcGain50 = false
        if (isFceFirstTrade && idx === 0 && dayCandles.length > 0) {
          const fc = dayCandles[0]
          const fcFavSpot = type === 'CE' ? fc[2] : fc[3]
          const fcT = optT(date, '09:20', expiryDate)
          const premFav = Math.max(0.5, getP(type, fcFavSpot, K, fcT, '09:20'))
          if (premFav >= ep * 1.5) fcGain50 = true
        }

        let xspot = null, xprem = null, xi = dayCandles.length - 1
        let why = 'eod', ton = false, tslLvl = null

        for (let i = idx + 1; i < dayCandles.length; i++) {
          const [ts, , hi, lo, c] = dayCandles[i]
          const T    = optT(date, ts.slice(11, 16), expiryDate)
          const tStr = ts.slice(11, 16)

          // FCE protection: if gained ≥50% in first candle, exit at 30% on reversal
          if (fcGain50) {
            const pWorse = getP(type, type === 'CE' ? lo : hi, K, T, tStr)
            if (pWorse < ep * 1.3) {
              xspot = type === 'CE' ? lo : hi; xi = i
              xprem = ep * 1.3; why = 'fce_protect'; break
            }
          }

          if (trailTrig != null && !ton) {
            const trig = type === 'CE' ? spot + trailTrig : spot - trailTrig
            if (type === 'CE' ? hi >= trig : lo <= trig) {
              ton    = true
              tslLvl = type === 'CE' ? spot + trailSl : spot - trailSl
            }
          }

          if (ton) {
            if (type === 'CE' ? lo <= tslLvl : hi >= tslLvl) {
              xspot = tslLvl; xi = i
              xprem = getP(type, xspot, K, T, tStr)
              why   = 'trail'; break
            }
          } else if (sl != null) {
            // Candle-close based SL: exit only when the candle CLOSES past the threshold
            if (type === 'CE' ? c <= sl : c >= sl) {
              xspot = c; xi = i
              xprem = getP(type, c, K, T, tStr)
              why   = 'sl'; break
            }
          } else {
            const wc   = type === 'CE' ? lo : hi
            const pCur = getP(type, wc, K, T, tStr)
            if (pCur <= slPrem) {
              xspot = wc; xi = i; xprem = pCur; why = 'sl'; break
            }
          }

          const tHit = tgt != null && (type === 'CE' ? hi >= tgt : lo <= tgt)
          if (tHit) {
            xspot = tgt; xi = i
            xprem = getP(type, xspot, K, T, tStr)
            why   = 'target'; break
          }
        }

        if (!xprem) {
          const lc = dayCandles[dayCandles.length - 1]
          xspot    = lc[4]; xi = dayCandles.length - 1
          xprem    = getP(type, xspot, K, optT(date, lc[0].slice(11, 16), expiryDate), lc[0].slice(11, 16))
          why      = 'eod'
        }

        const pnl  = Math.round((xprem - ep) * lots * lotSize)
        const tout = dayCandles[xi][0].slice(11, 16)
        total += pnl
        trades.push({
          seq: trades.length + 1,
          type, spot, K, lots,
          ep: +ep.toFixed(2), xprem: +xprem.toFixed(2),
          xspot, pnl, why, tin, tout,
        })
        if (why === 'sl' || why === 'trail') {
          if (simMins(tout) < 750) slCountPre++ ; else slCountPost++
        }

        // Reverse on SL: enter opposite type on the next candle.
        // slLevel and isNearHigh stay fixed (always measured from the original PDH/PDL).
        if (why === 'sl' && xi + 1 < dayCandles.length) {
          type    = type === 'CE' ? 'PE' : 'CE'
          spot    = xspot   // close of SL candle
          idx     = xi + 1
          isFceFirstTrade = false  // FCE protection only applies to the initial FCE trade
        } else break
      }
    }

    // Phase 1: morning chain from first PDH/PDL touch (pass isFceEntry for FCE logic)
    chainFrom(si, stype, sspot, slevel, isNearHigh, isFceEntry)

    // Phase 2 (mode 2 only): morning budget exhausted → find next PDH/PDL touch at/after 12:30
    // In live trading the watchdog continues polling after 12:30; simulation must mirror this.
    const isMode2Active = lossMode === 2 && !(isExpiryDay && !applyOnExpiry)
    if (isMode2Active && slCountPre >= 4) {
      const pmStart = dayCandles.findIndex(c => simMins(c[0].slice(11, 16)) >= 750)
      if (pmStart >= 0) {
        let si2 = -1, type2 = null, spot2 = null
        for (let i = pmStart; i < dayCandles.length; i++) {
          const [, , h, l] = dayCandles[i]
          if (l <= pdh + OPT_BUF && h >= pdh - OPT_BUF) { si2 = i; type2 = 'CE'; spot2 = pdh; break }
          if (l <= pdl + OPT_BUF && h >= pdl - OPT_BUF) { si2 = i; type2 = 'PE'; spot2 = pdl; break }
        }
        if (si2 >= 0) chainFrom(si2, type2, spot2, spot2, type2 === 'CE')
      }
    }

    return { pnl: total, n: trades.length, trades }
  }

  return {
    ft: dayCandles[si][0].slice(11, 16),
    ftype: stype,
    fspot: sspot,
    eod:   scenario(null,    null,       null),
    t50:   scenario(50,      null,       null),
    t100:  scenario(100,     null,       null),
    trail: scenario(null,    OPT_TTRIG,  OPT_TSL),
  }
}

// Simulate one day using the live trading criteria:
//   trigger = candle CLOSE within 21 pts of PDH/PDL
//   CE/PE   = green candle → CE, red → PE
//   trail   = non-expiry: 100/150/200 pts → lock 50/75/120 pts from entry
//             expiry: premium % milestones 100/200/300% → keep 30/50/100%
//   reverse = always on initial SL hit (regardless of P&L)
function optSimDayLive(dayCandles, pdh, pdl, date, capital, slType, isExpiry, otm = 0, lossMode = 1, applyOnExpiry = false, expiryDate = null, premFn = null, lotSize = OPT_LOT, reducingCapital = false, fixedLots = null, firstCandleException = false, dayCandles1m = null, lockProfit = true) {
  const getP = premFn ?? ((t, s, k, T, _tm) => bsPremium(t, s, k, T, OPT_RF, OPT_IV))
  const MAX_TRADES = 10
  const trades = []
  let total = 0, slCountPre = 0, slCountPost = 0

  // Helper: simulate one trade leg from candles starting at idx
  // fceEndStr: if set and isFceLeg, candles past this time return why='fce_handoff' (trade carries over)
  function simLeg(candles, idx, type, spot, isFceLeg, fcSlCount, fceEndStr = null) {
    const K    = otmK(spot, type, otm)
    const tin  = candles[idx][0].slice(11, 16)
    const T0   = optT(date, tin, expiryDate)
    const ep   = Math.max(0.5, getP(type, spot, K, T0, tin))
    const effCap = reducingCapital ? capital * capMultiplier(slCountPre + slCountPost) : capital
    const lots   = fixedLots != null ? fixedLots : Math.max(1, Math.floor(effCap / (ep * lotSize)))

    // SL: FCE legs use 20 pts from entry spot; normal uses slType
    let sl = null, slPrem = null
    if (isFceLeg) {
      sl = type === 'CE' ? spot - 20 : spot + 20
    } else {
      const slPct = slType.startsWith('pct') ? parseInt(slType.slice(3)) / 100 : null
      const slPts = slPct != null ? null : slType === 'index' ? OPT_SL : /^idx\d+$/.test(slType) ? parseInt(slType.slice(3)) : OPT_SL
      sl     = slPts != null ? (type === 'CE' ? spot - slPts : spot + slPts) : null
      slPrem = slPct != null ? ep * (1 - slPct) : null
    }

    let fcPeak20 = false, fcPeak60 = false
    let xspot = null, xprem = null, xi = candles.length - 1, why = 'eod'
    let peakMove = 0, peakProfitPct = 0, peakPremPct = 0, peakCumulPct = -Infinity

    for (let i = idx + 1; i < candles.length; i++) {
      const [ts, , hi, lo] = candles[i]
      const T    = optT(date, ts.slice(11, 16), expiryDate)
      const tStr = ts.slice(11, 16)

      // FCE window end: trade hands off to normal phase
      if (isFceLeg && fceEndStr && tStr >= fceEndStr) {
        const hc = candles[i - 1] ?? candles[idx]
        xspot = hc[4]
        xprem = getP(type, xspot, K, optT(date, hc[0].slice(11,16), expiryDate), hc[0].slice(11,16))
        xi = i - 1; why = 'fce_handoff'; break
      }

      // Track peak premium % and peak cumulative P&L %
      const favPrem2     = getP(type, type === 'CE' ? hi : lo, K, T, tStr)
      const premPct2     = (favPrem2 - ep) / ep
      if (premPct2 > peakPremPct) peakPremPct = premPct2
      const favLivePnl2  = (favPrem2 - ep) * lots * lotSize
      const favCumulPct2 = capital > 0 ? (total + favLivePnl2) / capital : 0
      if (favCumulPct2 > peakCumulPct) peakCumulPct = favCumulPct2

      // Tighten SL to anchor ± 10 once 20% premium gain is reached (non-FCE only)
      if (!isFceLeg && sl != null && peakPremPct >= 0.20) {
        const tightened = type === 'CE' ? spot - 10 : spot + 10
        if (type === 'CE' ? tightened > sl : tightened < sl) sl = tightened
      }

      // FCE gain thresholds (only during FCE leg)
      if (isFceLeg) {
        if (!fcPeak20 && favPrem2 >= ep * 1.20) fcPeak20 = true
        if (!fcPeak60 && favPrem2 >= ep * 1.60) fcPeak60 = true
      }

      // FCE exits: 60% peak → trail to 50%; 20% peak → floor at 5%
      if (isFceLeg) {
        const wcPrem = getP(type, type === 'CE' ? lo : hi, K, T, tStr)
        if (fcPeak60 && wcPrem < ep * 1.50) {
          xspot = type === 'CE' ? lo : hi; xi = i; xprem = ep * 1.50; why = 'fce_trail'; break
        }
        if (fcPeak20 && wcPrem < ep * 1.05) {
          xspot = type === 'CE' ? lo : hi; xi = i; xprem = ep * 1.05; why = 'fce_floor'; break
        }
      }

      // Lock profit: cumulative P&L % based (non-FCE legs only)
      if (!isFceLeg && lockProfit) {
        const lockFloorPct = pdhlLockFloor(peakCumulPct)
        if (lockFloorPct !== null) {
          const wcPrem    = getP(type, type === 'CE' ? lo : hi, K, T, tStr)
          const wcLivePnl = (wcPrem - ep) * lots * lotSize
          if (capital > 0 && (total + wcLivePnl) / capital <= lockFloorPct) {
            xspot = type === 'CE' ? lo : hi; xi = i
            xprem = Math.max(0.01, ep + (lockFloorPct * capital - total) / (lots * lotSize))
            why = 'lock_profit'; break
          }
        }
      }

      const move = type === 'CE' ? hi - spot : spot - lo
      if (move > peakMove) peakMove = move

      if (isExpiry) {
        const bestPrem = getP(type, type === 'CE' ? hi : lo, K, T, tStr)
        if ((bestPrem - ep) / ep > peakProfitPct) peakProfitPct = (bestPrem - ep) / ep
        const minPct = peakProfitPct >= 3.0 ? 1.0 : peakProfitPct >= 2.0 ? 0.5 : peakProfitPct >= 1.0 ? 0.3 : null
        if (minPct !== null) {
          const wcPrem2 = getP(type, type === 'CE' ? lo : hi, K, T, tStr)
          if ((wcPrem2 - ep) / ep < minPct) {
            xspot = type === 'CE' ? lo : hi; xi = i; xprem = wcPrem2; why = 'trail'; break
          }
        }
      } else {
        const lock = peakMove >= 200 ? 120 : peakMove >= 150 ? 75 : peakMove >= 100 ? 50 : 0
        if (lock > 0) {
          const tLvl = type === 'CE' ? spot + lock : spot - lock
          if (type === 'CE' ? lo <= tLvl : hi >= tLvl) {
            xspot = tLvl; xi = i; xprem = getP(type, xspot, K, T, tStr); why = 'trail'; break
          }
        }
      }

      if (sl != null) {
        if (type === 'CE' ? lo <= sl : hi >= sl) {
          xspot = sl; xi = i; xprem = getP(type, xspot, K, T, tStr); why = 'sl'; break
        }
      } else if (slPrem != null) {
        const wc = type === 'CE' ? lo : hi
        const pc = getP(type, wc, K, T, tStr)
        if (pc <= slPrem) { xspot = wc; xi = i; xprem = pc; why = 'sl'; break }
      }
    }

    if (!xprem) {
      const lc = candles[candles.length - 1]
      xspot = lc[4]; xi = candles.length - 1
      xprem = getP(type, xspot, K, optT(date, lc[0].slice(11, 16), expiryDate), lc[0].slice(11, 16))
      why   = 'eod'
    }
    return { K, ep, lots, xspot, xprem, xi, why, tin, fcPeak20, fcPeak60, peakPremPct, peakMove }
  }

  // ── Phase 1: FCE (9:15–9:30 using 1-min candles) ───────────────────
  let fceExitCandle5mIdx = -1   // 5-min candle index to resume normal phase from
  let fceEntryInfo = null       // { ftype, fspot } for result header

  let fceHandoffState = null  // { type, spot, K, ep, lots, fcPeak20, peakPremPct, peakMove } if trade open at 9:20

  if (firstCandleException && dayCandles1m && dayCandles1m.length > 0) {
    // Filter 1-min candles to 9:15–9:20 (first 5 minutes)
    const fceCandles = dayCandles1m.filter(c => {
      const t = c[0].slice(11, 16); return t >= '09:15' && t < '09:20'
    })

    let touchLevel = null, touchSide = null, touchIdx = -1

    // Detect exact touch: candle range must span the PDH/PDL level (hi >= PDH AND lo <= PDH).
    // A gap-open above PDH (lo > PDH) is NOT a touch — price never approached from the other side.
    for (let i = 0; i < fceCandles.length; i++) {
      const [, , hi, lo] = fceCandles[i]
      if (hi >= pdh && lo <= pdh) { touchLevel = pdh; touchSide = 'PDH'; touchIdx = i; break }
      if (lo <= pdl && hi >= pdl) { touchLevel = pdl; touchSide = 'PDL'; touchIdx = i; break }
    }

    if (touchLevel != null) {
      // Direction: first 1-min candle where hi/lo moves 10 pts from touched level (matches live LTP rule)
      let entryIdx = -1, entryType = null
      for (let i = touchIdx; i < fceCandles.length; i++) {
        const [, , hi, lo] = fceCandles[i]
        if (hi >= touchLevel + 10) { entryIdx = i; entryType = 'CE'; break }
        if (lo <= touchLevel - 10) { entryIdx = i; entryType = 'PE'; break }
      }
      if (entryIdx >= 0 && entryType) {
        // Entry at level ± 10 — matches live where entry fires when LTP first reaches level ± 10
        const entrySpot = entryType === 'CE' ? touchLevel + 10 : touchLevel - 10

        fceEntryInfo = { ftype: entryType, fspot: touchLevel, ft: fceCandles[entryIdx][0].slice(11, 16) }

        // Simulate up to 2 FCE trades using all 1-min candles from entryIdx; exits at 9:20
        const allFce1m = dayCandles1m.filter(c => c[0].slice(11, 16) >= fceCandles[entryIdx][0].slice(11, 16))
        let fceSlCount = 0, fType = entryType, fSpot = entrySpot, fIdx = 0
        let fce50ProfitDone = false

        for (let _g = 0; _g < 3; _g++) {  // max 3 iterations = 2 trades (initial + 1 reversal)
          if (fceSlCount >= 2) break       // max 2 FCE trades
          const tin1m = allFce1m[fIdx]?.[0].slice(11, 16) ?? '09:15'
          if (simLossLimitHit(lossMode, isExpiry, applyOnExpiry, slCountPre, slCountPost, simMins(tin1m))) break
          const leg = simLeg(allFce1m, fIdx, fType, fSpot, true, fceSlCount, '09:20')
          const { ep, lots, xspot, xprem, xi, why, tin, K, fcPeak20, peakPremPct, peakMove } = leg

          if (why === 'fce_handoff') {
            // Trade still open at 9:20 — carry over to normal phase
            fceHandoffState = { type: fType, spot: fSpot, K, ep, lots, fcPeak20, peakPremPct, peakMove }
            break
          }

          const pnl = Math.round((xprem - ep) * lots * lotSize)
          total += pnl
          trades.push({
            seq: trades.length + 1, type: fType, spot: fSpot, K, lots,
            ep: +ep.toFixed(2), xprem: +xprem.toFixed(2),
            xspot, pnl, why, tin, tout: allFce1m[xi]?.[0].slice(11, 16) ?? tin,
            isFce: true,
          })
          if (why === 'sl' || why === 'trail') {
            if (simMins(allFce1m[xi]?.[0].slice(11, 16) ?? '') < 750) slCountPre++; else slCountPost++
          }
          // 50% profit rule: any FCE trade that exits with ≥50% premium gain → day done
          if (why !== 'sl' && ep > 0 && (xprem - ep) / ep >= 0.50) {
            fce50ProfitDone = true
          }
          if (why === 'sl') {
            fceSlCount++
            if (fceSlCount >= 2) break  // max 2 FCE trades
            fType = fType === 'CE' ? 'PE' : 'CE'
            fSpot = xspot; fIdx = xi + 1
            if (fIdx >= allFce1m.length) break
          } else break  // fce_trail / fce_floor / eod → FCE chain ends
        }

        // Find which 5-min candle to resume from after FCE chain
        const lastFceTout = fceHandoffState
          ? '09:20'
          : (trades.length > 0 ? trades[trades.length - 1].tout : fceEntryInfo.ft)
        fceExitCandle5mIdx = dayCandles.findIndex(c => c[0].slice(11, 16) > lastFceTout)
        if (fceExitCandle5mIdx < 0) fceExitCandle5mIdx = dayCandles.length

        if (fce50ProfitDone) return { trades, total, slCountPre, slCountPost }  // day done
      }
    }
  }

  // ── Phase 1.5: FCE handoff continuation — trade open at 9:20, switch to normal exit criteria ──
  if (fceHandoffState) {
    const { type: hType, spot: hSpot, K: hK, ep: hEp, lots: hLots, fcPeak20: hFcPeak20, peakMove: hPeakMoveInit } = fceHandoffState
    const hSl = hType === 'CE' ? hSpot - 20 : hSpot + 20
    let hPeakPremPct  = fceHandoffState.peakPremPct  ?? 0
    let hPeakCumulPct = fceHandoffState.peakCumulPct ?? -Infinity
    let hPeakMove     = hPeakMoveInit ?? 0
    let hXspot = null, hXprem = null, hXi = -1, hWhy = 'eod'
    const startIdx = fceExitCandle5mIdx >= 0 ? fceExitCandle5mIdx : 0

    for (let i = startIdx; i < dayCandles.length; i++) {
      const [ts, , hi, lo] = dayCandles[i]
      const T = optT(date, ts.slice(11, 16), expiryDate)
      const tStr = ts.slice(11, 16)

      const favPrem     = getP(hType, hType === 'CE' ? hi : lo, hK, T, tStr)
      const premPct     = (favPrem - hEp) / hEp
      if (premPct > hPeakPremPct) hPeakPremPct = premPct
      const favLivePnl  = (favPrem - hEp) * hLots * lotSize
      const favCumulPct = capital > 0 ? (total + favLivePnl) / capital : 0
      if (favCumulPct > hPeakCumulPct) hPeakCumulPct = favCumulPct

      const move = hType === 'CE' ? hi - hSpot : hSpot - lo
      if (move > hPeakMove) hPeakMove = move

      // FCE carried floor (5%, per-trade premium-based) + main lock (cumulative P&L based)
      const carriedFloor = hFcPeak20 ? 0.05 : null
      const stdFloor     = lockProfit ? pdhlLockFloor(hPeakCumulPct) : null
      const wcPremNeeded = carriedFloor !== null || stdFloor !== null
      if (wcPremNeeded) {
        const wcPrem = getP(hType, hType === 'CE' ? lo : hi, hK, T, tStr)
        if (carriedFloor !== null && wcPrem <= hEp * (1 + carriedFloor)) {
          hXspot = hType === 'CE' ? lo : hi; hXi = i; hXprem = hEp * (1 + carriedFloor); hWhy = 'lock_profit'; break
        }
        if (stdFloor !== null) {
          const wcLivePnl = (wcPrem - hEp) * hLots * lotSize
          if (capital > 0 && (total + wcLivePnl) / capital <= stdFloor) {
            hXspot = hType === 'CE' ? lo : hi; hXi = i
            hXprem = Math.max(0.01, hEp + (stdFloor * capital - total) / (hLots * lotSize))
            hWhy = 'lock_profit'; break
          }
        }
      }

      // Normal trail SL (non-expiry)
      if (!isExpiry) {
        const lock = hPeakMove >= 200 ? 120 : hPeakMove >= 150 ? 75 : hPeakMove >= 100 ? 50 : 0
        if (lock > 0) {
          const tLvl = hType === 'CE' ? hSpot + lock : hSpot - lock
          if ((hType === 'CE' ? lo <= tLvl : hi >= tLvl)) {
            hXspot = tLvl; hXi = i; hXprem = getP(hType, hXspot, hK, T, tStr); hWhy = 'trail'; break
          }
        }
      }

      // 20-pt SL (carried from FCE)
      if (hType === 'CE' ? lo <= hSl : hi >= hSl) {
        hXspot = hSl; hXi = i; hXprem = getP(hType, hXspot, hK, T, tStr); hWhy = 'sl'; break
      }
    }

    if (!hXprem) {
      const lc = dayCandles[dayCandles.length - 1]
      hXspot = lc[4]; hXprem = getP(hType, hXspot, hK, optT(date, lc[0].slice(11,16), expiryDate), lc[0].slice(11,16))
      hWhy = 'eod'
    }
    const hPnl = Math.round((hXprem - hEp) * hLots * lotSize)
    total += hPnl
    const hTout = hXi >= 0 ? dayCandles[hXi]?.[0].slice(11,16) ?? '09:20' : '09:20'
    trades.push({
      seq: trades.length + 1, type: hType, spot: hSpot, K: hK, lots: hLots,
      ep: +hEp.toFixed(2), xprem: +hXprem.toFixed(2),
      xspot: hXspot, pnl: hPnl, why: hWhy, tin: '09:20', tout: hTout,
      isFce: true, fceHandoff: true,
    })
    if (hWhy === 'sl' || hWhy === 'trail') {
      const hMins = simMins(hTout)
      if (hMins < 750) slCountPre++; else slCountPost++
    }
    // Update fceExitCandle5mIdx to after this continuation trade
    if (hXi >= 0) fceExitCandle5mIdx = hXi + 1
  }

  // ── Phase 2: Normal live-mode criteria (from fceExitCandle5mIdx or start) ──
  const normalCandles = fceExitCandle5mIdx >= 0 ? dayCandles.slice(fceExitCandle5mIdx) : dayCandles
  // Normal phase always runs after FCE (SL or fce_floor exits resume normal trading)
  // The fce50ProfitDone case returns early above, so it never reaches here
  const skipNormal = false

  let si = -1, stype = null, sspot = 0
  if (!skipNormal) {
    for (let i = 0; i < normalCandles.length; i++) {
      const [, o, hi, lo, c] = normalCandles[i]
      const nearPDH = hi >= pdh - 2
      const nearPDL = lo <= pdl + 2
      if (nearPDH || nearPDL) {
        stype = c > o ? 'CE' : 'PE'
        sspot = nearPDH ? pdh : pdl
        si    = i; break
      }
    }
  }

  if (si >= 0) {
    let type = stype, spot = sspot, idx = si
    for (let _g = 0; _g < MAX_TRADES; _g++) {
      const tin = normalCandles[idx][0].slice(11, 16)
      if (simLossLimitHit(lossMode, isExpiry, applyOnExpiry, slCountPre, slCountPost, simMins(tin))) break
      const leg = simLeg(normalCandles, idx, type, spot, false, 0)
      const { ep, lots, xspot, xprem, xi, why, K } = leg
      const pnl = Math.round((xprem - ep) * lots * lotSize)
      total += pnl
      trades.push({
        seq: trades.length + 1, type, spot, K, lots,
        ep: +ep.toFixed(2), xprem: +xprem.toFixed(2),
        xspot, pnl, why, tin, tout: normalCandles[xi][0].slice(11, 16),
      })
      if (why === 'sl' || why === 'trail') {
        if (simMins(normalCandles[xi][0].slice(11, 16)) < 750) slCountPre++; else slCountPost++
      }
      if (why === 'sl' && xi + 1 < normalCandles.length) {
        type = type === 'CE' ? 'PE' : 'CE'; spot = xspot; idx = xi + 1
      } else break
    }
  }

  if (trades.length === 0) return null

  // First touch/entry info for display
  const firstTrade = trades[0]
  const ft    = fceEntryInfo?.ft    ?? firstTrade.tin
  const ftype = fceEntryInfo?.ftype ?? firstTrade.type
  const fspot = fceEntryInfo?.fspot ?? firstTrade.spot
  return { ft, ftype, fspot, pnl: total, n: trades.length, trades }
}

// Simulate one day under Target Mode rules:
//   • 30% of capital (rounded down to nearest 5000, min 5000)
//   • FCE always on (requires dayCandles1m)
//   • 2 SL hard stop
//   • Exit when cumulative P&L reaches 10% (non-expiry) or 20% (expiry) of initialCapital
//   • Expiry: 1 lot, initialCapital = 1 × lotSize × entry premium
function optSimDayTargetMode(dayCandles, pdh, pdl, date, capital, slType = 'index', otm = 0, isExpiry = false, expiryDate = null, premFn = null, lotSize = OPT_LOT, dayCandles1m = null, lockProfit = true, tmCapOverride = null) {
  const getP     = premFn ?? ((t, s, k, T) => bsPremium(t, s, k, T, OPT_RF, OPT_IV))
  const tmCap    = tmCapOverride ?? Math.max(5000, Math.floor(capital * 0.30 / 5000) * 5000)
  const tgtPct   = isExpiry ? 0.20 : 0.10
  const MAX_SL   = isExpiry ? 1 : 2

  const trades = []
  let total = 0, slCount = 0
  let initialCapital = null

  function getTmLots(ep) {
    if (isExpiry) return 2
    return Math.max(1, Math.round(tmCap / (ep * lotSize)))
  }

  function captureInitCap(ep, lots) {
    if (initialCapital !== null) return
    initialCapital = isExpiry ? Math.round(lots * lotSize * ep) : tmCap
  }

  // Returns the target-exit premium if achievable this candle, else null
  function checkTmTarget(ep, lots, favPrem) {
    if (initialCapital === null) return null
    const targetRs = initialCapital * tgtPct
    const neededRs = targetRs - total
    if (neededRs <= 0) return ep
    const exitPrem = ep + neededRs / (lots * lotSize)
    return favPrem >= exitPrem ? exitPrem : null
  }

  function simLeg(candles, idx, type, spot, isFceLeg, fceEndStr = null) {
    const K   = otmK(spot, type, otm)
    const tin = candles[idx][0].slice(11, 16)
    const T0  = optT(date, tin, expiryDate)
    const ep  = Math.max(0.5, getP(type, spot, K, T0, tin))
    const lots = getTmLots(ep)
    captureInitCap(ep, lots)

    // FCE legs: SL = entrySpot ± 20 (matches live: slAnchor = entrySpot, so max/min collapses to entry ± 20)
    // Normal legs: SL = max/min(keyLevel ± 20, entrySpot ± 45) — whichever is closer to entry
    let sl
    if (isFceLeg) {
      sl = type === 'CE' ? spot - 20 : spot + 20
    } else {
      const ref = firstTouchedLevel ?? spot
      sl = type === 'CE' ? Math.max(ref - 20, spot - 45) : Math.min(ref + 20, spot + 45)
    }

    let fcPeak20 = false, fcPeak60 = false
    let xspot = null, xprem = null, xi = candles.length - 1, why = 'eod'
    let peakPremPct = 0, peakMove = 0, peakCumulPct = -Infinity

    for (let i = idx + 1; i < candles.length; i++) {
      const [ts, , hi, lo] = candles[i]
      const T    = optT(date, ts.slice(11, 16), expiryDate)
      const tStr = ts.slice(11, 16)

      if (isFceLeg && fceEndStr && tStr >= fceEndStr) {
        const hc = candles[i - 1] ?? candles[idx]
        xspot = hc[4]
        xprem = getP(type, xspot, K, optT(date, hc[0].slice(11, 16), expiryDate), hc[0].slice(11, 16))
        xi = i - 1; why = 'fce_handoff'; break
      }

      const favSpot    = type === 'CE' ? hi : lo
      const favPrem    = getP(type, favSpot, K, T, tStr)
      const premPct    = (favPrem - ep) / ep
      if (premPct > peakPremPct) peakPremPct = premPct
      const refCap     = initialCapital ?? tmCap
      const favLivePnl = (favPrem - ep) * lots * lotSize
      const favCumPct  = refCap > 0 ? (total + favLivePnl) / refCap : 0
      if (favCumPct > peakCumulPct) peakCumulPct = favCumPct

      const tgtPrem = checkTmTarget(ep, lots, favPrem)
      if (tgtPrem !== null) { xspot = favSpot; xi = i; xprem = tgtPrem; why = 'tm_target'; break }

      if (isFceLeg) {
        if (!fcPeak20 && favPrem >= ep * 1.20) fcPeak20 = true
        if (!fcPeak60 && favPrem >= ep * 1.60) fcPeak60 = true
        const wcPrem = getP(type, type === 'CE' ? lo : hi, K, T, tStr)
        if (fcPeak60 && wcPrem < ep * 1.50) { xspot = type === 'CE' ? lo : hi; xi = i; xprem = ep * 1.50; why = 'fce_trail'; break }
        if (fcPeak20 && wcPrem < ep * 1.05) { xspot = type === 'CE' ? lo : hi; xi = i; xprem = ep * 1.05; why = 'fce_floor'; break }
      }

      if (!isFceLeg && lockProfit) {
        const lockFloorPct = pdhlLockFloor(peakCumulPct)
        if (lockFloorPct !== null) {
          const refCap2   = initialCapital ?? tmCap
          const wcPrem    = getP(type, type === 'CE' ? lo : hi, K, T, tStr)
          const wcLivePnl = (wcPrem - ep) * lots * lotSize
          if (refCap2 > 0 && (total + wcLivePnl) / refCap2 <= lockFloorPct) {
            xspot = type === 'CE' ? lo : hi; xi = i
            xprem = Math.max(0.01, ep + (lockFloorPct * refCap2 - total) / (lots * lotSize))
            why = 'lock_profit'; break
          }
        }
      }

      const move = type === 'CE' ? hi - spot : spot - lo
      if (move > peakMove) peakMove = move

      if (!isFceLeg && !isExpiry) {
        const lock = peakMove >= 200 ? 120 : peakMove >= 150 ? 75 : peakMove >= 100 ? 50 : 0
        if (lock > 0) {
          const tLvl = type === 'CE' ? spot + lock : spot - lock
          if (type === 'CE' ? lo <= tLvl : hi >= tLvl) {
            xspot = tLvl; xi = i; xprem = getP(type, xspot, K, T, tStr); why = 'trail'; break
          }
        }
      }

      if (type === 'CE' ? lo <= sl : hi >= sl) { xspot = sl; xi = i; xprem = getP(type, xspot, K, T, tStr); why = 'sl'; break }
    }

    if (!xprem) {
      const lc = candles[candles.length - 1]
      xspot = lc[4]; xi = candles.length - 1
      xprem = getP(type, xspot, K, optT(date, lc[0].slice(11, 16), expiryDate), lc[0].slice(11, 16))
      why = 'eod'
    }
    return { K, ep, lots, xspot, xprem, xi, why, tin, fcPeak20, fcPeak60, peakPremPct, peakMove }
  }

  function earlyReturn() {
    if (trades.length === 0) return null
    const ft0 = trades[0]
    const ic  = initialCapital ?? tmCap
    return {
      ft: fceEntryInfo?.ft ?? ft0.tin, ftype: fceEntryInfo?.ftype ?? ft0.type, fspot: fceEntryInfo?.fspot ?? ft0.spot,
      pnl: total, n: trades.length, trades, initialCapital: ic, targetRs: ic * tgtPct,
    }
  }

  // ── FCE phase ───────────────────────────────────────────────────────
  let firstTouchedLevel  = null  // first PDH/PDL touched — SL anchor for all legs
  let fceExitCandle5mIdx = -1
  let fceEntryInfo       = null
  let fceHandoffState    = null

  if (dayCandles1m && dayCandles1m.length > 0) {
    const fceCandles = dayCandles1m.filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t < '09:20' })
    let touchLevel = null, touchSide = null, touchIdx = -1

    for (let i = 0; i < fceCandles.length; i++) {
      const [, , hi, lo] = fceCandles[i]
      if (hi >= pdh && lo <= pdh) { touchLevel = pdh; touchSide = 'PDH'; touchIdx = i; break }
      if (lo <= pdl && hi >= pdl) { touchLevel = pdl; touchSide = 'PDL'; touchIdx = i; break }
    }
    if (touchLevel != null) {
      // Direction: first 1-min candle where hi/lo moves 10 pts from touched level (matches live LTP rule)
      let entryIdx = -1, entryType = null
      for (let i = touchIdx; i < fceCandles.length; i++) {
        const [, , hi, lo] = fceCandles[i]
        if (hi >= touchLevel + 10) { entryIdx = i; entryType = 'CE'; break }
        if (lo <= touchLevel - 10) { entryIdx = i; entryType = 'PE'; break }
      }

      if (entryIdx >= 0 && entryType) {
        // Entry at level ± 10 — matches live where entry fires when LTP first reaches level ± 10
        const fEntrySpot = entryType === 'CE' ? touchLevel + 10 : touchLevel - 10

        fceEntryInfo = { ftype: entryType, fspot: touchLevel, ft: fceCandles[entryIdx][0].slice(11, 16) }
        firstTouchedLevel = touchLevel
        const allFce1m = dayCandles1m.filter(c => c[0].slice(11, 16) >= fceCandles[entryIdx][0].slice(11, 16))
        let fceSlCount = 0, fType = entryType, fSpot = fEntrySpot, fIdx = 0
        let doneFce = false

        for (let _g = 0; _g < 3; _g++) {
          if (isExpiry ? slCount >= MAX_SL : fceSlCount >= 2) break
          const leg = simLeg(allFce1m, fIdx, fType, fSpot, true, '09:20')
          const { ep, lots, xspot, xprem, xi, why, tin, K, fcPeak20, peakPremPct, peakMove } = leg

          if (why === 'fce_handoff') {
            fceHandoffState = { type: fType, spot: fSpot, K, ep, lots, fcPeak20, peakPremPct, peakMove }
            break
          }

          const pnl = Math.round((xprem - ep) * lots * lotSize)
          total += pnl
          trades.push({
            seq: trades.length + 1, type: fType, spot: fSpot, K, lots,
            ep: +ep.toFixed(2), xprem: +xprem.toFixed(2),
            xspot, pnl, why, tin, tout: allFce1m[xi]?.[0].slice(11, 16) ?? tin, isFce: true,
          })

          if (why === 'tm_target') { doneFce = true; break }
          if (why !== 'sl' && ep > 0 && (xprem - ep) / ep >= 0.50) { doneFce = true; break }
          if (why === 'sl') {
            // On expiry: FCE SL counts toward the shared day budget (1 SL total)
            // Non-expiry: FCE SLs are tracked separately and don't consume normal-phase budget
            if (isExpiry) { slCount++ } else { fceSlCount++ }
            if (isExpiry ? slCount >= MAX_SL : fceSlCount >= 2) break
            fType = fType === 'CE' ? 'PE' : 'CE'; fSpot = xspot; fIdx = xi + 1
            if (fIdx >= allFce1m.length) break
          } else break
        }

        if (doneFce) return earlyReturn()

        const lastFceTout = fceHandoffState
          ? '09:20'
          : (trades.length > 0 ? trades[trades.length - 1].tout : fceEntryInfo.ft)
        fceExitCandle5mIdx = dayCandles.findIndex(c => c[0].slice(11, 16) > lastFceTout)
        if (fceExitCandle5mIdx < 0) fceExitCandle5mIdx = dayCandles.length
      }
    }
  }

  // ── FCE handoff continuation ─────────────────────────────────────────
  let hSlReversal = null  // set when handoff exits with SL → triggers immediate normal-phase reversal
  if (fceHandoffState) {
    const { type: hType, spot: hSpot, K: hK, ep: hEp, lots: hLots, fcPeak20: hFcPeak20, peakMove: hPeakMoveInit } = fceHandoffState
    const hSl = hType === 'CE' ? hSpot - 20 : hSpot + 20
    let hPeakPremPct = fceHandoffState.peakPremPct ?? 0, hPeakCumulPct = fceHandoffState.peakCumulPct ?? -Infinity
    let hPeakMove = hPeakMoveInit ?? 0
    let hXspot = null, hXprem = null, hXi = -1, hWhy = 'eod'
    const startIdx = fceExitCandle5mIdx >= 0 ? fceExitCandle5mIdx : 0

    for (let i = startIdx; i < dayCandles.length; i++) {
      const [ts, , hi, lo] = dayCandles[i]
      const T    = optT(date, ts.slice(11, 16), expiryDate)
      const tStr = ts.slice(11, 16)

      const favSpot    = hType === 'CE' ? hi : lo
      const favPrem    = getP(hType, favSpot, hK, T, tStr)
      const premPct    = (favPrem - hEp) / hEp
      if (premPct > hPeakPremPct) hPeakPremPct = premPct
      const refCap     = initialCapital ?? tmCap
      const favLivePnl = (favPrem - hEp) * hLots * lotSize
      const favCumPct  = refCap > 0 ? (total + favLivePnl) / refCap : 0
      if (favCumPct > hPeakCumulPct) hPeakCumulPct = favCumPct
      const move = hType === 'CE' ? hi - hSpot : hSpot - lo
      if (move > hPeakMove) hPeakMove = move

      const tgtPrem = checkTmTarget(hEp, hLots, favPrem)
      if (tgtPrem !== null) { hXspot = favSpot; hXi = i; hXprem = tgtPrem; hWhy = 'tm_target'; break }

      const carriedFloor = hFcPeak20 ? 0.05 : null
      const stdFloor     = lockProfit ? pdhlLockFloor(hPeakCumulPct) : null
      if (carriedFloor !== null || stdFloor !== null) {
        const wcPrem = getP(hType, hType === 'CE' ? lo : hi, hK, T, tStr)
        if (carriedFloor !== null && wcPrem <= hEp * (1 + carriedFloor)) {
          hXspot = hType === 'CE' ? lo : hi; hXi = i; hXprem = hEp * (1 + carriedFloor); hWhy = 'lock_profit'; break
        }
        if (stdFloor !== null) {
          const wcLivePnl = (wcPrem - hEp) * hLots * lotSize
          if (refCap > 0 && (total + wcLivePnl) / refCap <= stdFloor) {
            hXspot = hType === 'CE' ? lo : hi; hXi = i
            hXprem = Math.max(0.01, hEp + (stdFloor * refCap - total) / (hLots * lotSize))
            hWhy = 'lock_profit'; break
          }
        }
      }

      if (!isExpiry) {
        const lock = hPeakMove >= 200 ? 120 : hPeakMove >= 150 ? 75 : hPeakMove >= 100 ? 50 : 0
        if (lock > 0) {
          const tLvl = hType === 'CE' ? hSpot + lock : hSpot - lock
          if (hType === 'CE' ? lo <= tLvl : hi >= tLvl) {
            hXspot = tLvl; hXi = i; hXprem = getP(hType, hXspot, hK, T, tStr); hWhy = 'trail'; break
          }
        }
      }

      if (hType === 'CE' ? lo <= hSl : hi >= hSl) {
        hXspot = hSl; hXi = i; hXprem = getP(hType, hXspot, hK, T, tStr); hWhy = 'sl'; break
      }
    }

    if (!hXprem) {
      const lc = dayCandles[dayCandles.length - 1]
      hXspot = lc[4]; hXprem = getP(hType, hXspot, hK, optT(date, lc[0].slice(11, 16), expiryDate), lc[0].slice(11, 16))
      hWhy = 'eod'
    }
    const hPnl  = Math.round((hXprem - hEp) * hLots * lotSize)
    total += hPnl
    const hTout = hXi >= 0 ? dayCandles[hXi]?.[0].slice(11, 16) ?? '09:20' : '09:20'
    trades.push({
      seq: trades.length + 1, type: hType, spot: hSpot, K: hK, lots: hLots,
      ep: +hEp.toFixed(2), xprem: +hXprem.toFixed(2),
      xspot: hXspot, pnl: hPnl, why: hWhy, tin: '09:20', tout: hTout,
      isFce: true, fceHandoff: true,
    })
    if (hXi >= 0) fceExitCandle5mIdx = hXi + 1
    if (hWhy === 'sl') {
      if (isExpiry) slCount++  // on expiry: FCE handoff SL counts toward shared day budget
      hSlReversal = { type: hType === 'CE' ? 'PE' : 'CE', spot: hXspot }
    }
    if (hWhy === 'tm_target' || (initialCapital != null && total >= initialCapital * tgtPct)) return earlyReturn()
  }

  // ── Normal live-mode phase ───────────────────────────────────────────
  if (slCount < MAX_SL) {
    const normalCandles = fceExitCandle5mIdx >= 0 ? dayCandles.slice(fceExitCandle5mIdx) : dayCandles
    let si = -1, stype = null, sspot = 0
    if (hSlReversal && normalCandles.length > 0) {
      // Immediate reversal at the FCE handoff SL exit spot — skip PDH/PDL re-detection
      si = 0; stype = hSlReversal.type; sspot = hSlReversal.spot
    } else {
      for (let i = 0; i < normalCandles.length; i++) {
        const [, o, hi, lo, c] = normalCandles[i]
        const nearPDH = hi >= pdh - 2 && lo <= pdh + 2  // candle straddles or is near PDH (excludes gap-up)
        const nearPDL = lo <= pdl + 2 && hi >= pdl - 2  // candle straddles or is near PDL (excludes gap-down)
        if (nearPDH || nearPDL) { stype = c > o ? 'CE' : 'PE'; sspot = nearPDH ? pdh : pdl; si = i; break }
      }
    }
    if (si >= 0 && stype) {
      if (firstTouchedLevel === null) firstTouchedLevel = sspot  // no FCE — set from first normal PDH/PDL touch
      let type = stype, spot = sspot, idx = si
      for (let _g = 0; _g < 10 && slCount < MAX_SL; _g++) {
        const leg = simLeg(normalCandles, idx, type, spot, false)
        const { ep, lots, xspot, xprem, xi, why, K } = leg
        const pnl = Math.round((xprem - ep) * lots * lotSize)
        total += pnl
        trades.push({
          seq: trades.length + 1, type, spot, K, lots,
          ep: +ep.toFixed(2), xprem: +xprem.toFixed(2), xspot, pnl, why,
          tin: normalCandles[idx][0].slice(11, 16), tout: normalCandles[xi][0].slice(11, 16),
        })
        if (why === 'tm_target') break
        if (why === 'sl') { slCount++; if (slCount >= MAX_SL) break; type = type === 'CE' ? 'PE' : 'CE'; spot = xspot; idx = xi + 1; if (idx >= normalCandles.length) break }
        else break
      }
    }
  }

  if (trades.length === 0) return null
  return earlyReturn()
}

async function fetchNifty1mRange(from, to) {
  const candles = []
  let cur = new Date(from + 'T00:00:00Z').getTime()
  const endMs = new Date(to + 'T00:00:00Z').getTime()
  while (cur <= endMs) {
    const chunkEndMs = Math.min(cur + 29 * 86400000, endMs)
    const f = new Date(cur).toISOString().slice(0, 10)
    const t = new Date(chunkEndMs).toISOString().slice(0, 10)
    const r = await kiteGet(`/instruments/historical/${NIFTY_INDEX_TOKEN}/minute?from=${f}+09:00:00&to=${t}+15:30:00`)
    const raw = r.data?.candles ?? []
    candles.push(...raw.map(c => [c[0], c[1], c[2], c[3], c[4]]))
    cur = chunkEndMs + 86400000
  }
  return candles
}

// Simulate one day using instant-placement criteria:
//   touch  = first 1-min candle whose high/low range hits within 3 pts of PDH or PDL
//   entry  = close of the very next 1-min candle ("15 seconds later")
//   type   = CE if next close > touchLevel+10 (breakout), else PE (reversal), and vice-versa for PDL
//   SL     = anchored to touchLevel ± slPts (first trade); subsequent reversals anchor to their entry
function optSimDayInstant(dayCandles1m, pdh, pdl, date, capital = OPT_CAP, slType = 'index', otm = 1, lossMode = 1, applyOnExpiry = false, isExpiryDay = false, expiryDate = null, premFn = null, lotSize = OPT_LOT, reducingCapital = false, fixedLots = null) {
  const TOUCH_BUF = 3   // within 3 pts of PDH/PDL counts as a touch
  const BREAK_PTS = 10  // must exceed level by 10+ pts for breakout direction

  let si = -1, touchType = null, touchLevel = null
  for (let i = 0; i < dayCandles1m.length; i++) {
    const [, , h, l] = dayCandles1m[i]
    if (h >= pdh - TOUCH_BUF && l <= pdh + TOUCH_BUF) { si = i; touchType = 'PDH'; touchLevel = pdh; break }
    if (l <= pdl + TOUCH_BUF && h >= pdl - TOUCH_BUF) { si = i; touchType = 'PDL'; touchLevel = pdl; break }
  }
  if (si < 0 || si + 1 >= dayCandles1m.length) return null

  const getP = premFn ?? ((t, s, k, T, _tm) => bsPremium(t, s, k, T, OPT_RF, OPT_IV))

  const entryCandle = dayCandles1m[si + 1]
  const entryClose  = entryCandle[4]

  let stype
  if (touchType === 'PDH') {
    stype = entryClose > touchLevel + BREAK_PTS ? 'CE' : 'PE'
  } else {
    stype = entryClose < touchLevel - BREAK_PTS ? 'PE' : 'CE'
  }

  function scenario(tgtPts, trailTrig, trailSl) {
    const MAX_TRADES = 10
    let type     = stype
    let spot     = entryClose
    let slAnchor = touchLevel   // first trade: SL from PDH/PDL; reversals: SL from new entry
    let idx      = si + 1
    let total    = 0
    const trades = []
    let slCountPre = 0, slCountPost = 0

    for (let _g = 0; _g < MAX_TRADES; _g++) {
      const K      = otmK(spot, type, otm)
      const tin    = dayCandles1m[idx][0].slice(11, 16)
      if (simLossLimitHit(lossMode, isExpiryDay, applyOnExpiry, slCountPre, slCountPost, simMins(tin))) break
      const T0     = optT(date, tin, expiryDate)
      const ep     = Math.max(0.5, getP(type, spot, K, T0, tin))
      const effCap = reducingCapital ? capital * capMultiplier(slCountPre + slCountPost) : capital
      const lots   = fixedLots != null ? fixedLots : Math.max(1, Math.floor(effCap / (ep * lotSize)))

      const slPct  = slType.startsWith('pct') ? parseInt(slType.slice(3)) / 100 : null
      const slPts  = slPct != null ? null
                   : slType === 'index' ? OPT_SL
                   : /^idx\d+$/.test(slType) ? parseInt(slType.slice(3)) : OPT_SL
      const sl     = slPts != null ? (type === 'CE' ? slAnchor - slPts : slAnchor + slPts) : null
      const slPrem = slPct != null ? ep * (1 - slPct) : null
      const tgt    = tgtPts != null ? (type === 'CE' ? spot + tgtPts : spot - tgtPts) : null

      let xspot = null, xprem = null, xi = dayCandles1m.length - 1
      let why = 'eod', ton = false, tslLvl = null

      for (let i = idx + 1; i < dayCandles1m.length; i++) {
        const [ts, , hi, lo] = dayCandles1m[i]
        const T = optT(date, ts.slice(11, 16), expiryDate)

        if (trailTrig != null && !ton) {
          const trig = type === 'CE' ? spot + trailTrig : spot - trailTrig
          if (type === 'CE' ? hi >= trig : lo <= trig) {
            ton    = true
            tslLvl = type === 'CE' ? spot + trailSl : spot - trailSl
          }
        }
        if (ton) {
          if (type === 'CE' ? lo <= tslLvl : hi >= tslLvl) {
            xspot = tslLvl; xi = i
            xprem = getP(type, xspot, K, T, ts.slice(11, 16))
            why   = 'trail'; break
          }
        } else if (sl != null) {
          if (type === 'CE' ? lo <= sl : hi >= sl) {
            xspot = sl; xi = i
            xprem = getP(type, xspot, K, T, ts.slice(11, 16))
            why   = 'sl'; break
          }
        } else if (slPrem != null) {
          const wc   = type === 'CE' ? lo : hi
          const pCur = getP(type, wc, K, T, ts.slice(11, 16))
          if (pCur <= slPrem) { xspot = wc; xi = i; xprem = pCur; why = 'sl'; break }
        }

        if (tgt != null && (type === 'CE' ? hi >= tgt : lo <= tgt)) {
          xspot = tgt; xi = i
          xprem = getP(type, xspot, K, T, ts.slice(11, 16))
          why   = 'target'; break
        }
      }

      if (!xprem) {
        const lc = dayCandles1m[dayCandles1m.length - 1]
        xspot    = lc[4]; xi = dayCandles1m.length - 1
        xprem    = getP(type, xspot, K, optT(date, lc[0].slice(11, 16), expiryDate), lc[0].slice(11, 16))
        why      = 'eod'
      }

      const pnl  = Math.round((xprem - ep) * lots * lotSize)
      const tout = dayCandles1m[xi][0].slice(11, 16)
      total += pnl
      trades.push({
        seq: trades.length + 1, type, spot, K, lots,
        ep: +ep.toFixed(2), xprem: +xprem.toFixed(2),
        xspot, pnl, why, tin, tout,
      })
      if (why === 'sl' || why === 'trail') {
        if (simMins(tout) < 750) slCountPre++ ; else slCountPost++
      }

      if (why === 'sl' && xi + 1 < dayCandles1m.length) {
        type     = type === 'CE' ? 'PE' : 'CE'
        spot     = xspot
        slAnchor = xspot   // reversal anchors SL to its own entry
        idx      = xi + 1
      } else break
    }

    return { pnl: total, n: trades.length, trades }
  }

  return {
    ft:    entryCandle[0].slice(11, 16),
    ftype: stype,
    fspot: parseFloat(entryClose.toFixed(2)),
    eod:   scenario(null,    null,      null),
    t50:   scenario(50,      null,      null),
    t100:  scenario(100,     null,      null),
    trail: scenario(null,    OPT_TTRIG, OPT_TSL),
  }
}

// Classify a trading day: 'gap' | 'range' | 'pdhl' | 'none'
function classifyDayType(dayCandles, pdh, pdl) {
  if (!dayCandles.length || pdh == null || pdl == null) return 'none'
  const open = dayCandles[0][1]
  let gapSide = null
  if      (open > pdh * 1.0025) gapSide = 'up'
  else if (open < pdl * 0.9975) gapSide = 'down'
  if (gapSide) {
    const orC = dayCandles.filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t < '09:30' })
    if (orC.length >= 3) {
      let valid = true
      for (const c of orC) {
        if (gapSide === 'up'   && c[3] <= pdh * 1.001) { valid = false; break }
        if (gapSide === 'down' && c[2] >= pdl * 0.999) { valid = false; break }
      }
      if (valid) return 'gap'
    }
  }
  const fhc = dayCandles.filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t < '10:15' })
  if (fhc.length >= 10 && fhc.every(c => c[2] <= pdh && c[3] >= pdl)) return 'range'
  if (dayCandles.some(c => (c[2] >= pdh && c[3] <= pdh) || (c[2] >= pdl && c[3] <= pdl))) return 'pdhl'
  return 'none'
}

// Simulate one day of Gap & Go trading using 5-min candles.
// Returns { pnl, n, trades } or null if no gap condition is met.
function optSimDayGapGo(dayCandles, pdh, pdl, date, capital, otm = 0, expiryDate = null, premFn = null, lotSize = OPT_LOT, fixedLots = null) {
  const getP = premFn ?? ((t, s, k, T) => bsPremium(t, s, k, T, OPT_RF, OPT_IV))

  // Phase 1: gap detection — use first candle open vs PDH/PDL
  if (!dayCandles.length) return null
  const open = dayCandles[0][1]
  let gapSide = null
  if      (open > pdh * 1.0025) gapSide = 'up'
  else if (open < pdl * 0.9975) gapSide = 'down'
  if (!gapSide) return null

  // Phase 2: gap persistence — first 3 candles (9:15, 9:20, 9:25) must stay > 0.1% from PDH/PDL
  const orCandles = dayCandles.filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t < '09:30' })
  if (orCandles.length < 3) return null
  for (const c of orCandles) {
    if (gapSide === 'up'   && c[3] <= pdh * 1.001) return null
    if (gapSide === 'down' && c[2] >= pdl * 0.999) return null
  }

  // Phase 3: OR levels
  const orHigh = parseFloat(Math.max(...orCandles.map(c => c[2])).toFixed(2))
  const orLow  = parseFloat(Math.min(...orCandles.map(c => c[3])).toFixed(2))

  const postOrCandles = dayCandles.filter(c => c[0].slice(11, 16) >= '09:30')
  const trades = []
  let tradeCount = 0, exitCount = 0, slExitCount = 0, dayDone = false, reverseNow = null, cumulPnl = 0

  const openTrade = (type, entrySpot, slLevel, candleIdx) => {
    const tStr  = postOrCandles[candleIdx][0].slice(11, 16)
    const K     = otmK(entrySpot, type, otm)
    const T     = optT(date, tStr, expiryDate)
    const ep    = Math.max(0.5, getP(type, entrySpot, K, T, tStr))
    const lots  = fixedLots != null ? fixedLots : Math.max(1, Math.floor(capital / (ep * lotSize)))
    trades.push({ type, entrySpot, entryPremium: ep, slLevel, strike: K, lots, peakMove: 0, peakCumulPct: -Infinity, entryTime: tStr, exitIdx: null })
    tradeCount++
  }

  const closeTrade = (reason, exitSpot, candleIdx, overridePrem = null) => {
    const t    = trades[trades.length - 1]
    const tStr = postOrCandles[candleIdx][0].slice(11, 16)
    const T    = optT(date, tStr, expiryDate)
    const xp   = overridePrem != null ? Math.max(0.01, overridePrem) : Math.max(0.01, getP(t.type, exitSpot, t.strike, T, tStr))
    const pnl  = Math.round((xp - t.entryPremium) * t.lots * lotSize)
    t.exitIdx = candleIdx; t.exitSpot = exitSpot; t.exitTime = tStr
    t.exitPremium = xp; t.pnl = pnl; t.exitReason = reason
    exitCount++
    if (reason === 'sl') slExitCount++
    cumulPnl += pnl
    if (reason === 'lock_profit' || slExitCount >= 4) { dayDone = true }
    else { reverseNow = { type: t.type === 'CE' ? 'PE' : 'CE' } }
  }

  for (let i = 0; i < postOrCandles.length && !dayDone; i++) {
    const [ts, co, hi, lo, cc] = postOrCandles[i]

    // Check active trade exit first
    const active = trades.length > 0 && trades[trades.length - 1].exitIdx === null
    if (active) {
      const t    = trades[trades.length - 1]
      const tStr = postOrCandles[i][0].slice(11, 16)
      const T    = optT(date, tStr, expiryDate)

      const candlePeak   = t.type === 'CE' ? hi - t.entrySpot : t.entrySpot - lo
      if (candlePeak > t.peakMove) t.peakMove = candlePeak
      const bestSpot     = t.type === 'CE' ? hi : lo
      const bestPrem     = Math.max(0.01, getP(t.type, bestSpot, t.strike, T, tStr))
      const bestLivePnl  = (bestPrem - t.entryPremium) * t.lots * lotSize
      const bestCumulPct = capital > 0 ? (cumulPnl + bestLivePnl) / capital : 0
      if (bestCumulPct > t.peakCumulPct) t.peakCumulPct = bestCumulPct

      const lockFloor   = pdhlIndexLockFloor(t.peakMove)
      const lockLevel   = lockFloor !== null
        ? (t.type === 'CE' ? t.entrySpot + lockFloor : t.entrySpot - lockFloor)
        : null
      const isExpirySim = expiryDate != null && date === expiryDate.slice(0, 10)
      const cumulFloor  = isExpirySim ? pdhlExpiryLockFloor(t.peakCumulPct) : pdhlLockFloor(t.peakCumulPct)

      let exitReason = null, exitSpot = null, exitPremOverride = null
      if (t.type === 'CE') {
        if (lo <= t.slLevel)                            { exitReason = 'sl';          exitSpot = t.slLevel  }
        else if (lockLevel !== null && lo <= lockLevel) { exitReason = 'lock_profit'; exitSpot = lockLevel  }
        else if (cumulFloor !== null) {
          const wcPrem    = Math.max(0.01, getP(t.type, lo, t.strike, T, tStr))
          const wcLivePnl = (wcPrem - t.entryPremium) * t.lots * lotSize
          if (capital > 0 && (cumulPnl + wcLivePnl) / capital <= cumulFloor) {
            exitReason = 'lock_profit'; exitSpot = lo
            exitPremOverride = Math.max(0.01, t.entryPremium + (cumulFloor * capital - cumulPnl) / (t.lots * lotSize))
          }
        }
      } else {
        if (hi >= t.slLevel)                            { exitReason = 'sl';          exitSpot = t.slLevel  }
        else if (lockLevel !== null && hi >= lockLevel) { exitReason = 'lock_profit'; exitSpot = lockLevel  }
        else if (cumulFloor !== null) {
          const wcPrem    = Math.max(0.01, getP(t.type, hi, t.strike, T, tStr))
          const wcLivePnl = (wcPrem - t.entryPremium) * t.lots * lotSize
          if (capital > 0 && (cumulPnl + wcLivePnl) / capital <= cumulFloor) {
            exitReason = 'lock_profit'; exitSpot = hi
            exitPremOverride = Math.max(0.01, t.entryPremium + (cumulFloor * capital - cumulPnl) / (t.lots * lotSize))
          }
        }
      }
      if (exitReason) { closeTrade(exitReason, exitSpot, i, exitPremOverride); continue }
    }

    if (dayDone) break

    // Entry logic
    if (reverseNow) {
      const revType = reverseNow.type
      reverseNow = null
      const revSl = revType === 'CE' ? orHigh - 20 : orLow + 20
      openTrade(revType, co, revSl, i)
    } else if (tradeCount === 0) {
      let entryType = null, slLevel = null
      if      (cc > orHigh)                        { entryType = 'CE'; slLevel = orHigh - 20 }
      else if (cc < orLow)                         { entryType = 'PE'; slLevel = orLow  + 20 }
      else if (hi >= orHigh && cc < orHigh)        { entryType = 'PE'; slLevel = orHigh + 20 }
      else if (lo <= orLow  && cc > orLow)         { entryType = 'CE'; slLevel = orLow  - 20 }
      if (entryType) openTrade(entryType, cc, slLevel, i)
    }
  }

  // Close any open trade at end of day
  if (trades.length > 0 && trades[trades.length - 1].exitIdx === null) {
    const t    = trades[trades.length - 1]
    const last = postOrCandles[postOrCandles.length - 1]
    const tStr = last[0].slice(11, 16)
    const T    = optT(date, tStr, expiryDate)
    const xp   = Math.max(0.01, getP(t.type, last[4], t.strike, T, tStr))
    const pnl  = Math.round((xp - t.entryPremium) * t.lots * lotSize)
    t.exitIdx = postOrCandles.length - 1; t.exitSpot = last[4]; t.exitTime = tStr
    t.exitPremium = xp; t.pnl = pnl; t.exitReason = 'eod'
  }

  const totalPnl = trades.reduce((s, t) => s + (t.pnl ?? 0), 0)
  return { pnl: totalPnl, n: trades.length, trades, gapSide, orHigh, orLow }
}

// Simulate one day of Range Day trading (after 10:15, entry on PDH/PDL or opening range H/L).
// Returns { pnl, n, trades, rdHigh, rdLow } or null if not a range day.
function optSimDayRange(dayCandles, pdh, pdl, date, capital, otm = 0, expiryDate = null, premFn = null, lotSize = OPT_LOT, fixedLots = null) {
  const getP = premFn ?? ((t, s, k, T) => bsPremium(t, s, k, T, OPT_RF, OPT_IV))
  const fhc = dayCandles.filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t < '10:15' })
  if (fhc.length < 10 || fhc.some(c => c[2] > pdh || c[3] < pdl)) return null

  // Opening range: high/low of first three 5-min candles (9:15–9:30)
  const orC    = dayCandles.filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t < '09:30' })
  if (orC.length < 3) return null
  const orHigh = parseFloat(Math.max(...orC.map(c => c[2])).toFixed(2))
  const orLow  = parseFloat(Math.min(...orC.map(c => c[3])).toFixed(2))

  const tdc    = dayCandles.filter(c => c[0].slice(11, 16) >= '10:15')
  if (!tdc.length) return null

  const trades = []
  let tradeCount = 0, exitCount = 0, slExitCount = 0, dayDone = false, reverseNow = null, cumulPnl = 0
  const MAX_HARD_SL = 2

  const openTrade = (type, entrySpot, slLevel, anchorLevel, candleIdx) => {
    const tStr = tdc[candleIdx][0].slice(11, 16)
    const K    = otmK(entrySpot, type, otm)
    const T    = optT(date, tStr, expiryDate)
    const ep   = Math.max(0.5, getP(type, entrySpot, K, T, tStr))
    const lots = fixedLots != null ? fixedLots : Math.max(1, Math.floor(capital / (ep * lotSize)))
    trades.push({ type, entrySpot, entryPremium: ep, slLevel, anchorLevel, strike: K, lots, peakMove: 0, peakCumulPct: -Infinity, entryTime: tStr, exitIdx: null })
    tradeCount++
  }

  const closeTrade = (reason, exitSpot, candleIdx, overridePrem = null) => {
    const t    = trades[trades.length - 1]
    const tStr = tdc[candleIdx][0].slice(11, 16)
    const T    = optT(date, tStr, expiryDate)
    const xp   = overridePrem != null ? Math.max(0.01, overridePrem) : Math.max(0.01, getP(t.type, exitSpot, t.strike, T, tStr))
    const pnl  = Math.round((xp - t.entryPremium) * t.lots * lotSize)
    t.exitIdx = candleIdx; t.exitSpot = exitSpot; t.exitTime = tStr
    t.exitPremium = xp; t.pnl = pnl; t.exitReason = reason
    exitCount++
    if (reason === 'sl') slExitCount++
    cumulPnl += pnl
    if (reason === 'lock_profit' || slExitCount >= MAX_HARD_SL) { dayDone = true }
    else { reverseNow = { type: t.type === 'CE' ? 'PE' : 'CE', anchorLevel: t.anchorLevel } }
  }

  for (let i = 0; i < tdc.length && !dayDone; i++) {
    const [ts, co, hi, lo, cc] = tdc[i]

    const active = trades.length > 0 && trades[trades.length - 1].exitIdx === null
    if (active) {
      const t    = trades[trades.length - 1]
      const tStr = tdc[i][0].slice(11, 16)
      const T    = optT(date, tStr, expiryDate)

      const candlePeak   = t.type === 'CE' ? hi - t.entrySpot : t.entrySpot - lo
      if (candlePeak > t.peakMove) t.peakMove = candlePeak
      const bestSpot     = t.type === 'CE' ? hi : lo
      const bestPrem     = Math.max(0.01, getP(t.type, bestSpot, t.strike, T, tStr))
      const bestLivePnl  = (bestPrem - t.entryPremium) * t.lots * lotSize
      const bestCumulPct = capital > 0 ? (cumulPnl + bestLivePnl) / capital : 0
      if (bestCumulPct > t.peakCumulPct) t.peakCumulPct = bestCumulPct

      const lockFloor   = pdhlIndexLockFloor(t.peakMove)
      const lockLevel   = lockFloor !== null
        ? (t.type === 'CE' ? t.entrySpot + lockFloor : t.entrySpot - lockFloor)
        : null
      const isExpirySim = expiryDate != null && date === expiryDate.slice(0, 10)
      const cumulFloor  = isExpirySim ? pdhlExpiryLockFloor(t.peakCumulPct) : pdhlLockFloor(t.peakCumulPct)

      let exitReason = null, exitSpot = null, exitPremOverride = null
      if (t.type === 'CE') {
        if (lo <= t.slLevel)                            { exitReason = 'sl';          exitSpot = t.slLevel  }
        else if (lockLevel !== null && lo <= lockLevel) { exitReason = 'lock_profit'; exitSpot = lockLevel  }
        else if (cumulFloor !== null) {
          const wcPrem    = Math.max(0.01, getP(t.type, lo, t.strike, T, tStr))
          const wcLivePnl = (wcPrem - t.entryPremium) * t.lots * lotSize
          if (capital > 0 && (cumulPnl + wcLivePnl) / capital <= cumulFloor) {
            exitReason = 'lock_profit'; exitSpot = lo
            exitPremOverride = Math.max(0.01, t.entryPremium + (cumulFloor * capital - cumulPnl) / (t.lots * lotSize))
          }
        }
      } else {
        if (hi >= t.slLevel)                            { exitReason = 'sl';          exitSpot = t.slLevel  }
        else if (lockLevel !== null && hi >= lockLevel) { exitReason = 'lock_profit'; exitSpot = lockLevel  }
        else if (cumulFloor !== null) {
          const wcPrem    = Math.max(0.01, getP(t.type, hi, t.strike, T, tStr))
          const wcLivePnl = (wcPrem - t.entryPremium) * t.lots * lotSize
          if (capital > 0 && (cumulPnl + wcLivePnl) / capital <= cumulFloor) {
            exitReason = 'lock_profit'; exitSpot = hi
            exitPremOverride = Math.max(0.01, t.entryPremium + (cumulFloor * capital - cumulPnl) / (t.lots * lotSize))
          }
        }
      }
      if (exitReason) { closeTrade(exitReason, exitSpot, i, exitPremOverride); continue }
    }

    if (dayDone) break

    if (reverseNow) {
      const { type: revType, anchorLevel } = reverseNow
      reverseNow = null
      const revSl = revType === 'CE' ? anchorLevel - 20 : anchorLevel + 20
      openTrade(revType, co, revSl, anchorLevel, i)
    } else if (tradeCount === 0) {
      let entryType = null, slLevel = null, anchorLevel = null
      if      (hi >= pdh)    { entryType = cc >= pdh    ? 'CE' : 'PE'; slLevel = cc >= pdh    ? pdh    - 20 : pdh    + 20; anchorLevel = pdh    }
      else if (lo <= pdl)    { entryType = cc <= pdl    ? 'PE' : 'CE'; slLevel = cc <= pdl    ? pdl    + 20 : pdl    - 20; anchorLevel = pdl    }
      else if (hi >= orHigh) { entryType = cc >= orHigh ? 'CE' : 'PE'; slLevel = cc >= orHigh ? orHigh - 20 : orHigh + 20; anchorLevel = orHigh }
      else if (lo <= orLow)  { entryType = cc <= orLow  ? 'PE' : 'CE'; slLevel = cc <= orLow  ? orLow  + 20 : orLow  - 20; anchorLevel = orLow  }
      if (entryType) openTrade(entryType, cc, slLevel, anchorLevel, i)
    }
  }

  if (trades.length > 0 && trades[trades.length - 1].exitIdx === null) {
    const t    = trades[trades.length - 1]
    const last = tdc[tdc.length - 1]
    const tStr = last[0].slice(11, 16)
    const T    = optT(date, tStr, expiryDate)
    const xp   = Math.max(0.01, getP(t.type, last[4], t.strike, T, tStr))
    const pnl  = Math.round((xp - t.entryPremium) * t.lots * lotSize)
    t.exitIdx = tdc.length - 1; t.exitSpot = last[4]; t.exitTime = tStr
    t.exitPremium = xp; t.pnl = pnl; t.exitReason = 'eod'
  }

  const totalPnl = trades.reduce((s, t) => s + (t.pnl ?? 0), 0)
  return { pnl: totalPnl, n: trades.length, trades, rdHigh: orHigh, rdLow: orLow }
}

app.get('/api/analysis/pdhl-options', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })
  const { start, end, capital: capQ, lots: lotsQ, sltype: sltQ, livemode, otm: otmQ, instantmode, reducingcapital, firstcandleexception, lockprofit, targetmode } = req.query
  if (!start || !end || start > end)
    return res.status(400).json({ error: 'valid start and end dates required' })

  const lotsN   = parseInt(lotsQ)
  const fixedLots = (Number.isInteger(lotsN) && lotsN >= 1 && lotsN <= 15) ? lotsN : null
  const capital = fixedLots != null
    ? OPT_CAP  // capital only used for internal loss-limit estimates; not for lot sizing
    : (Number(capQ) >= 2000 && Number(capQ) % 2000 === 0 ? Number(capQ) : OPT_CAP)
  const validSl          = ['index', 'idx25', 'idx30', 'idx35', 'pct15', 'pct20', 'pct25', 'pct30', 'pct35', 'pct40']
  const slType           = validSl.includes(sltQ) ? sltQ : 'index'
  const isTargetMode     = targetmode === '1'
  const isLiveModeBase   = livemode === '1'
  const isLiveMode       = isLiveModeBase || isTargetMode
  const isInstantMode    = instantmode === '1' && !isLiveMode
  const isFirstCandleException = firstcandleexception === '1' && isLiveModeBase
  const isLockProfit     = lockprofit !== '0'   // default ON unless explicitly '0'
  const otm              = [0, 1, 2, 3].includes(Number(otmQ)) ? Number(otmQ) : 0
  const isReducingCapital = reducingcapital === '1'
  const lossMode         = _pdhlLiveState.lossMode      ?? 1
  const applyOnExpiry    = _pdhlLiveState.applyOnExpiry ?? false

  const modeKey = isTargetMode ? 'target' : isLiveModeBase ? 'live' : isInstantMode ? 'inst' : 'def'
  const lotsKey = fixedLots != null ? `l${fixedLots}` : capital
  const ck  = `${start}_${end}_${lotsKey}_${slType}_v15_${modeKey}_otm${otm}_lm${lossMode}_ae${applyOnExpiry ? 1 : 0}_rc${isReducingCapital ? 1 : 0}${isFirstCandleException ? '_fce' : ''}${isLockProfit ? '_lp' : ''}`
  const hit = _optPnlCache[ck]
  if (hit && Date.now() - hit.at < 600_000) return res.json(hit.data)

  try {
    // For target mode: fetch actual available margin and compute tmCap from it
    let tmCapLive = null
    if (isTargetMode) {
      try {
        const fundsData = await kiteGet('/user/margins')
        const eq        = fundsData.data?.equity
        const avail     = eq?.available || {}
        const cash      = parseFloat(avail.live_balance || avail.cash || 0)
        const coll      = parseFloat(avail.collateral   || 0)
        const totalFunds = cash + coll
        if (totalFunds > 0) tmCapLive = Math.max(5000, Math.floor(totalFunds * 0.30 / 5000) * 5000)
      } catch (e) {
        console.error('[pdhl-options] funds fetch failed for target mode, falling back to capital param:', e.message)
      }
    }

    const fromMs   = new Date(start).getTime() - 7 * 86400000
    const fromDate = new Date(fromMs).toISOString().slice(0, 10)

    const kr   = await kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+09:00:00&to=${end}+15:30:00`
    )
    const rawC = kr.data?.candles
    if (!rawC?.length) return res.json({ connected: true, error: 'No NIFTY candle data available' })

    const allC = rawC.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
    const allD = [...new Set(allC.map(c => c[0].slice(0, 10)))].sort()
    const days = allD.filter(d => d >= start && d <= end)
    const r2   = v => parseFloat(v.toFixed(2))
    const { isExpirySet: optSimExpirySet, expiryDateMap: optSimExpiryDateMap } = buildWeeklyExpiryMeta(allD)

    // For instant mode, FCE (live), and target mode: fetch 1-min candles grouped by date
    const dayMap1m = new Map()
    if (isInstantMode || isFirstCandleException || isTargetMode) {
      const raw1m = await fetchNifty1mRange(start, end)
      for (const c of raw1m) {
        const d = c[0].slice(0, 10)
        if (!dayMap1m.has(d)) dayMap1m.set(d, [])
        dayMap1m.get(d).push(c)
      }
    }

    // Historical mode: check if every trading day in the range has a parquet file
    const fileIndex = getHistFileIndex()
    const histCheckList = []
    for (const date of days) {
      const expiry = optSimExpiryDateMap.get(date) ?? optExpiry(date)
      const expMap = fileIndex.get(date)
      const filePath = expMap?.get(expiry)
      if (!filePath) { histCheckList.push(null); continue }
      histCheckList.push({ date, expiry, file: filePath })
    }
    const historicalMode = histCheckList.length > 0 && histCheckList.every(x => x !== null)
    let histPremiums = {}
    if (historicalMode) {
      try {
        histPremiums = await loadHistPremiums(histCheckList)
      } catch (e) {
        console.error('[pdhl-options] parquet load failed, falling back to BS:', e.message)
        histPremiums = {}
      }
    }
    const effectiveHistMode = historicalMode && Object.keys(histPremiums).length > 0

    const results = []
    for (const date of days) {
      const di   = allD.indexOf(date)
      const prev = di > 0 ? allD[di - 1] : null
      if (!prev) continue

      const dc = allC.filter(c => c[0].startsWith(date))
      const pc = allC.filter(c => c[0].startsWith(prev))
      if (!dc.length || !pc.length) continue

      const pdh = r2(Math.max(...pc.map(c => c[2])))
      const pdl = r2(Math.min(...pc.map(c => c[3])))
      const isExpiryDay = optSimExpirySet.has(date)
      const actualExpiry = optSimExpiryDateMap.get(date) ?? optExpiry(date)

      let simPremFn = null
      let simLotSize = OPT_LOT
      if (effectiveHistMode) {
        const lookupKey = `${date}_${actualExpiry}`
        const lookup = histPremiums[lookupKey] ?? {}
        simPremFn = (type, _spot, K, _T, timeStr) => {
          const v = lookup[`${K}_${type}_${timeStr}`]
          return v != null ? v : bsPremium(type, _spot, K, _T, OPT_RF, OPT_IV)
        }
        simLotSize = historicalLotSize(date)
      }

      const ggSim    = optSimDayGapGo(dc, pdh, pdl, date, capital, otm, actualExpiry, simPremFn, simLotSize, fixedLots)
      const ggResult = ggSim ? { pnl: ggSim.pnl, n: ggSim.n, trades: ggSim.trades, gapSide: ggSim.gapSide, orHigh: ggSim.orHigh, orLow: ggSim.orLow } : null

      const dayType  = classifyDayType(dc, pdh, pdl)
      const rdSim    = optSimDayRange(dc, pdh, pdl, date, capital, otm, actualExpiry, simPremFn, simLotSize, fixedLots)
      const rdResult = rdSim ? { pnl: rdSim.pnl, n: rdSim.n, trades: rdSim.trades, rdHigh: rdSim.rdHigh, rdLow: rdSim.rdLow } : null

      if (isTargetMode) {
        const dc1m = dayMap1m.get(date) ?? []
        const sim  = optSimDayTargetMode(dc, pdh, pdl, date, capital, slType, otm, isExpiryDay, actualExpiry, simPremFn, simLotSize, dc1m, isLockProfit, tmCapLive)
        results.push({
          date, pdh, pdl, isExpiryDay, dayType,
          noTrade: !sim,
          ft:    sim?.ft    ?? null,
          ftype: sim?.ftype ?? null,
          fspot: sim?.fspot ?? null,
          live:  sim ? { pnl: sim.pnl, n: sim.n, trades: sim.trades } : null,
          targetMeta: sim ? { initialCapital: sim.initialCapital, targetRs: sim.targetRs } : null,
          gapGo: ggResult, rangeDay: rdResult,
        })
      } else if (isInstantMode) {
        const dc1m = dayMap1m.get(date) ?? []
        const sim  = dc1m.length > 0 ? optSimDayInstant(dc1m, pdh, pdl, date, capital, slType, otm, lossMode, applyOnExpiry, isExpiryDay, actualExpiry, simPremFn, simLotSize, isReducingCapital, fixedLots) : null
        results.push({
          date, pdh, pdl, isExpiryDay, dayType,
          noTrade: !sim,
          ft:    sim?.ft    ?? null,
          ftype: sim?.ftype ?? null,
          fspot: sim?.fspot ?? null,
          eod:   sim ? { pnl: sim.eod.pnl,   n: sim.eod.n,   trades: sim.eod.trades   } : null,
          t50:   sim ? { pnl: sim.t50.pnl,   n: sim.t50.n,   trades: sim.t50.trades   } : null,
          t100:  sim ? { pnl: sim.t100.pnl,  n: sim.t100.n,  trades: sim.t100.trades  } : null,
          trail: sim ? { pnl: sim.trail.pnl, n: sim.trail.n, trades: sim.trail.trades } : null,
          gapGo: ggResult, rangeDay: rdResult,
        })
      } else if (isLiveModeBase) {
        const dc1m = isFirstCandleException ? (dayMap1m.get(date) ?? []) : null
        const sim = optSimDayLive(dc, pdh, pdl, date, capital, slType, isExpiryDay, otm, lossMode, applyOnExpiry, actualExpiry, simPremFn, simLotSize, isReducingCapital, fixedLots, isFirstCandleException, dc1m, isLockProfit)
        results.push({
          date, pdh, pdl, isExpiryDay, dayType,
          noTrade: !sim,
          ft:    sim?.ft    ?? null,
          ftype: sim?.ftype ?? null,
          fspot: sim?.fspot ?? null,
          live:  sim ? { pnl: sim.pnl, n: sim.n, trades: sim.trades } : null,
          gapGo: ggResult, rangeDay: rdResult,
        })
      } else {
        const sim = optSimDay(dc, pdh, pdl, date, capital, slType, otm, lossMode, applyOnExpiry, isExpiryDay, actualExpiry, simPremFn, simLotSize, isReducingCapital, fixedLots, isFirstCandleException)
        results.push({
          date, pdh, pdl, isExpiryDay, dayType,
          noTrade: !sim,
          ft:    sim?.ft    ?? null,
          ftype: sim?.ftype ?? null,
          fspot: sim?.fspot ?? null,
          eod:   sim ? { pnl: sim.eod.pnl,   n: sim.eod.n,   trades: sim.eod.trades   } : null,
          t50:   sim ? { pnl: sim.t50.pnl,   n: sim.t50.n,   trades: sim.t50.trades   } : null,
          t100:  sim ? { pnl: sim.t100.pnl,  n: sim.t100.n,  trades: sim.t100.trades  } : null,
          trail: sim ? { pnl: sim.trail.pnl, n: sim.trail.n, trades: sim.trail.trades } : null,
          gapGo: ggResult, rangeDay: rdResult,
        })
      }
    }

    const td  = results.filter(r => !r.noTrade)
    const avg = arr => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null
    const sum = arr => arr.length ? arr.reduce((a, b) => a + b, 0) : null

    const todayIST = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
    const dataSource = effectiveHistMode ? 'historical' : 'blackscholes'
    const ggDays = results.filter(r => r.gapGo)
    const ggAgg  = {
      tradeDays:    ggDays.length,
      avgGapGo:     avg(ggDays.map(r => r.gapGo.pnl)),
      sumGapGo:     sum(ggDays.map(r => r.gapGo.pnl)),
    }
    const rdDays = results.filter(r => r.rangeDay)
    const rdAgg  = {
      rangeDays:    rdDays.length,
      avgRangeDay:  avg(rdDays.map(r => r.rangeDay.pnl)),
      sumRangeDay:  sum(rdDays.map(r => r.rangeDay.pnl)),
    }
    const data = isLiveMode
      ? {
          connected: true, results, liveMode: true, instantMode: false, targetMode: isTargetMode, tmCap: tmCapLive,
          tradeDays: td.length, totalDays: results.length,
          avgLive: avg(td.map(r => r.live.pnl)),
          sumLive: sum(td.map(r => r.live.pnl)),
          ...ggAgg, ...rdAgg, dataSource,
        }
      : {
          connected: true, results, liveMode: false, instantMode: isInstantMode,
          tradeDays: td.length, totalDays: results.length,
          avgEod:   avg(td.map(r => r.eod.pnl)),
          avgT50:   avg(td.map(r => r.t50.pnl)),
          avgT100:  avg(td.map(r => r.t100.pnl)),
          avgTrail: avg(td.map(r => r.trail.pnl)),
          sumEod:   sum(td.map(r => r.eod.pnl)),
          sumT50:   sum(td.map(r => r.t50.pnl)),
          sumT100:  sum(td.map(r => r.t100.pnl)),
          sumTrail: sum(td.map(r => r.trail.pnl)),
          ...ggAgg, ...rdAgg, dataSource,
        }

    if (end < todayIST) _optPnlCache[ck] = { data, at: Date.now() }
    return res.json(data)
  } catch (err) {
    console.error('[pdhl-options]', err.message)
    return res.status(500).json({ connected: true, error: err.message })
  }
})

// ── Analysis: Chart view ──────────────────────────────────────────────
app.get('/api/analysis/chart', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })
  const { date } = req.query
  if (!date) return res.status(400).json({ error: 'date required' })

  try {
    const r2 = v => parseFloat(v.toFixed(2))

    const fromMs   = new Date(date).getTime() - 7 * 86400000
    const fromDate = new Date(fromMs).toISOString().slice(0, 10)

    const kiteRes = await kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+09:00:00&to=${date}+15:30:00`
    )
    const rawC = kiteRes.data?.candles
    if (!rawC?.length) return res.json({ connected: true, error: 'No NIFTY candle data available' })

    const allCandles = rawC.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
    const allDates   = [...new Set(allCandles.map(c => c[0].slice(0, 10)))].sort()

    const eligible  = allDates.filter(d => d <= date)
    if (!eligible.length) return res.json({ connected: true, error: 'No data for selected date' })

    const actual    = eligible[eligible.length - 1]
    const actualIdx = allDates.indexOf(actual)
    const prevDate  = actualIdx > 0 ? allDates[actualIdx - 1] : null

    const selectedDayCandles = allCandles.filter(c => c[0].startsWith(actual))
    const prevDayCandles     = prevDate ? allCandles.filter(c => c[0].startsWith(prevDate)) : []

    const prevDayHigh = prevDayCandles.length ? r2(Math.max(...prevDayCandles.map(c => c[2]))) : null
    const prevDayLow  = prevDayCandles.length ? r2(Math.min(...prevDayCandles.map(c => c[3]))) : null

    const first3      = selectedDayCandles.slice(0, 3)
    const first15High = first3.length ? r2(Math.max(...first3.map(c => c[2]))) : null
    const first15Low  = first3.length ? r2(Math.min(...first3.map(c => c[3]))) : null

    return res.json({
      connected: true, date: actual, prevDate,
      selectedDayCandles, prevDayCandles,
      prevDayHigh, prevDayLow, first15High, first15Low,
    })
  } catch (err) {
    console.error('[analysis/chart]', err.message)
    return res.status(500).json({ connected: true, error: err.message })
  }
})

// ── Analysis: Calendar view ───────────────────────────────────────────
app.get('/api/analysis/calendar', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })
  const { year, month } = req.query
  if (!year || !month) return res.status(400).json({ error: 'year and month required' })
  const y = parseInt(year), m = parseInt(month)
  if (isNaN(y) || isNaN(m) || m < 1 || m > 12) return res.status(400).json({ error: 'invalid year or month' })

  try {
    const r2 = v => parseFloat(v.toFixed(2))
    const monthStart = `${y}-${String(m).padStart(2, '0')}-01`
    const lastDay    = new Date(y, m, 0).getDate()
    const monthEnd   = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
    const fromMs     = new Date(monthStart).getTime() - 7 * 86400000
    const fromDate   = new Date(fromMs).toISOString().slice(0, 10)

    const kr   = await kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+09:00:00&to=${monthEnd}+15:30:00`
    )
    const rawC = kr.data?.candles
    if (!rawC?.length) return res.json({ connected: true, days: [] })

    const allC   = rawC.map(c => [c[0], c[1], c[2], c[3], c[4], c[5]])
    const allD   = [...new Set(allC.map(c => c[0].slice(0, 10)))].sort()
    const mDays  = allD.filter(d => d >= monthStart && d <= monthEnd)

    const days = []
    for (const date of mDays) {
      const di   = allD.indexOf(date)
      const prev = di > 0 ? allD[di - 1] : null
      if (!prev) continue
      const dc = allC.filter(c => c[0].startsWith(date))
      const pc = allC.filter(c => c[0].startsWith(prev))
      if (!dc.length || !pc.length) continue
      const pdh = r2(Math.max(...pc.map(c => c[2])))
      const pdl = r2(Math.min(...pc.map(c => c[3])))
      const dayType = classifyDayType(dc, pdh, pdl)
      days.push({ date, dayType, pdh, pdl })
    }

    return res.json({ connected: true, days })
  } catch (err) {
    console.error('[analysis/calendar]', err.message)
    return res.status(500).json({ connected: true, error: err.message })
  }
})

// ── PDHL Live Trading ─────────────────────────────────────────────────────

let _pdhlLiveState = {
  date:             null,
  enabled:          false,
  // idle | placing | pending_fill | active | closing | closed | disabled_profit | disabled_loss
  status:           'idle',
  trade:            null,
  dayPnl:           0,
  dayTrades:        0,
  dayProfitBooked:  false,
  lastTrigCandle:   null,   // ISO timestamp of candle that last triggered a trade
  reverseTrigger:   null,   // { type: 'CE'|'PE' } — set after SL hit for immediate opposite-side popup
  pendingTrigger:   null,   // { touchInfo, expiresAt, capital, slType } — server-side countdown
  pdhTouchWindow:   null,   // default mode: { level, side, touchedAt } — 30s direction window
  slCount:          0,      // SL exits with loss this day; at 3 → disabled_loss (all day types)
  tradeHistory:     [],     // completed trades for the current session
  riskRulesEnabled: true,   // when false, daily profit/loss limits are bypassed for manual orders
  lossMode:         2,      // 1=capital%, 2=4SL pre/post 12:30
  applyOnExpiry:    true,   // true = lossMode rules apply on expiry too (else default expiry rule)
  slCountPre:       0,      // SL+trailSL hits before 12:30 IST today
  slCountPost:      0,      // SL+trailSL hits at/after 12:30 IST today
  reducingCapital:  false,  // true = use reducing capital mode (80% after 2 SLs, 50% after 4 SLs)
  firstCandleException: false, // user toggle: watch PDH/PDL every second in 9:15–9:30
  firstTouchedLevel: null,     // 'PDH' | 'PDL' — set on first confirmed touch; locks level for the day
  fceTouched:       null,      // { level, side:'PDH'|'PDL' } — set once LTP reaches exact level
  fceSeenBelowPDH:  false,     // true once LTP was below PDH during FCE window (gap-up guard)
  fceSeenAbovePDL:  false,     // true once LTP was above PDL during FCE window (gap-down guard)
  fceSlCount:       0,         // SL hits so far under FCE
  fceDone:          false,     // true after 9:30 / 3 SL hits / fce_protect exit
  lockProfit:       false,     // auto-enables at 20% premium gain; user can turn off; resets each trade
  indexLockEnabled: false,     // auto-enables at 130 idx pts; user can turn off; resets each trade
  initialCapital:   null,      // capital from the first trade of the day — denominator for 15% profit gate
  waitAnchorReturn: null,      // { level, nearLevel, nearHigh, nearActivated } — after 45-pt SL
  dayHLNearLevel:   null,      // default mode Day H/L: { level, side } — LTP entered 25-pt zone
  // Range day: LTP stayed inside PDH/PDL for the first hour → watch OR/PDH/PDL after 10:15
  rangeDaySeenOutside:  false, // LTP went above PDH or below PDL during 9:15–10:15
  rangeDayConfirmed:    false, // confirmed range day at 10:15 AM
  rangeDayHighLow:      null,  // { dayHigh, dayLow } = opening range (9:15–9:30, first 3 candles)
  rangeDayFirstTrigger: null,  // 'PDH'|'PDL'|'DayHigh'|'DayLow' — exact level that triggered first trade
  dayHLFinalArmed:      false, // set after 3 SLs: watching for Day H/L 4th-and-final trade (all day types)
  dayHLFinalUsed:       false, // 4th trade provision used; day truly done once trade exits
  dayHLFinalNear:       null,  // { side:'high'|'low', level } — LTP entered 20-pt near-zone of DayH/L
  customTriggerLevel:   null,  // user-set NIFTY index level to watch (number | null)
  customTriggerUsed:    false, // true once first trade fires from this level (day lock)
  targetMode:           false, // true = 30% capital, 8%/20% cumulative target, 3-SL hard stop
}
let _pdhlPendingTimer = null  // setTimeout handle for the pending trigger
let _suggestedLotsCache = { lots: 1, ts: 0 }  // cached every 60s to avoid hammering Kite

// ── Gap & Go state ────────────────────────────────────────────────────
// Strategy: gap-up >0.3% or gap-down >0.3% at open. If LTP stays >0.1% from PDH/PDL through
// 9:15-9:30, activate the opening-range (OR) of those three 5-min candles. Then on any 5-min
// candle close above OR_HIGH → CE; below OR_LOW → PE. SL = OR_HIGH-20 / OR_LOW+20. Max 2 exits.
let _gapGoState = {
  date:              null,
  gapSide:           null,    // 'up' | 'down' | null
  gapConfirmed:      false,   // LTP > PDH*1.0025 or < PDL*0.9975
  gapInvalidated:    false,   // LTP came within 0.1% of PDH/PDL during 9:15-9:30
  gapSeenBelowPDH:  false,   // price touched/crossed below PDH before gap-up threshold → no gap
  gapSeenAbovePDL:  false,   // price touched/crossed above PDL before gap-down threshold → no gap
  orHigh:            null,    // max high of 9:15/9:20/9:25 5-min candles
  orLow:             null,    // min low  of 9:15/9:20/9:25 5-min candles
  orActivated:       false,   // true after 9:30 when both conditions pass
  lastCandleTime:    null,    // ISO timestamp of last 5-min candle checked for breakout
  reverseNow:        null,    // { type } — queued immediate reversal after SL exit
  status:            'idle',  // 'idle'|'placing'|'pending_fill'|'active'|'closing'|'done'
  trade:             null,
  tradeCount:        0,
  exitCount:         0,
  slCount:              0,
  peakMove:             0,
  history:              [],
  dayDone:              false,
  initialCap:           null,   // capital of first trade — denominator for 15% profit gate
  indexLockEnabled:     false,  // true once 130 pts NIFTY + 30% premium both met
  lockProfit:           false,  // auto-enables at 20% premium gain; resets each trade
  dayAnchorOrLevel:     null,   // 'high'|'low' — which OR level triggered the first trade (locked for day)
  requireCandleClose:   false,  // set after non-SL exit so next re-entry waits for candle close
}

function gapGoNewDay(today) {
  _gapGoState = {
    date: today,
    gapSide: null, gapConfirmed: false, gapInvalidated: false,
    gapSeenBelowPDH: false, gapSeenAbovePDL: false,
    orHigh: null, orLow: null, orActivated: false, lastCandleTime: null,
    reverseNow: null, status: 'idle', trade: null,
    tradeCount: 0, exitCount: 0, slCount: 0, peakMove: 0, history: [], dayDone: false,
    initialCap: null, indexLockEnabled: false, lockProfit: false,
    dayAnchorOrLevel: null, requireCandleClose: false,
  }
}


async function gapGoPlace(type, niftyLtp, info, slAnchor, isExpiry = false) {
  const { symbol, strike, lots } = info
  if (['placing', 'pending_fill', 'active', 'closing'].includes(_gapGoState.status)) return
  _gapGoState.status = 'placing'
  try {
    const buyLimitPrice = await protectedLimitPrice('NFO', symbol, 'BUY')
    const baseParams = {
      tradingsymbol: symbol, exchange: 'NFO', transaction_type: 'BUY',
      order_type: buyLimitPrice != null ? 'LIMIT' : 'MARKET',
      product: isExpiry ? 'NRML' : 'MIS', validity: 'DAY', tag: 'gapgobot',
      ...(buyLimitPrice != null ? { price: String(buyLimitPrice) } : {}),
    }
    let rem = lots * OPT_LOT
    const chunks = []
    while (rem > 0) { chunks.push(Math.min(rem, OPT_FREEZE)); rem -= OPT_FREEZE }
    for (const qty of chunks) {
      const resp = await fetch('https://api.kite.trade/orders/regular', {
        method: 'POST',
        headers: { ...kiteHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...baseParams, quantity: String(qty) }).toString(),
      })
      const data = await resp.json()
      if (!resp.ok) throw new Error(data.message || 'Order failed')
    }
    const entryPremium = (await pdhlGetOptLtp(symbol)) ?? 0
    _gapGoState.trade = {
      symbol, type, strike, lots, entrySpot: niftyLtp, entryPremium,
      slAnchor, slType: 'index', lotSize: OPT_LOT, source: 'auto',
      openedAt: new Date(Date.now() + 330 * 60000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
    }
    _gapGoState.status = 'pending_fill'
    _gapGoState.peakMove = 0
    _gapGoState.tradeCount++
    _targetLevels.triggered = false  // reset trigger for new trade
    bustFundsCache(); bustDayActivityCache()
    console.log(`[gap-go] placed ${type} ${symbol} lots=${lots} spot=${niftyLtp} anchor=${slAnchor}`)
  } catch (e) {
    console.error('[gap-go] place error:', e.message)
    _gapGoState.status = 'idle'
  }
}

async function gapGoClose(reason, exitPrem, isExpiry = false, actualQty = null) {
  const t = _gapGoState.trade
  if (!t) return
  _gapGoState.status = 'closing'
  const sellQty = actualQty ?? (t.lots * OPT_LOT)
  try {
    await pdhlSellPosition(t.symbol, sellQty, isExpiry)
    const pnl = exitPrem != null ? Math.round((exitPrem - t.entryPremium) * sellQty) : 0
    _gapGoState.exitCount++
    if (reason === 'sl' && pnl < 0) _gapGoState.slCount = (_gapGoState.slCount ?? 0) + 1
    _gapGoState.lockProfit = false  // reset for next trade
    _gapGoState.history.push({
      symbol: t.symbol, type: t.type, lots: t.lots,
      entrySpot: t.entrySpot, entryPremium: t.entryPremium,
      exitPrem, pnl, reason, openedAt: t.openedAt,
      closedAt: new Date(Date.now() + 330 * 60000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
    })
    _gapGoState.trade = null

    // Day-done conditions: 3 loss SLs or cumulative P&L ≥ 15% of initial capital
    const _ggHistPnl  = _gapGoState.history.reduce((s, h) => s + (h.pnl ?? 0), 0)
    const _ggInitCap  = _gapGoState.initialCap ?? 1
    const _ggCumulPct = _ggHistPnl / _ggInitCap
    const profitDone  = _ggCumulPct >= 0.15
    const slDone      = (_gapGoState.slCount ?? 0) >= 3

    if (profitDone || (slDone && _pdhlLiveState.dayHLFinalUsed)) {
      _gapGoState.dayDone = true
      _gapGoState.status  = 'done'
    } else if (slDone && !_pdhlLiveState.dayHLFinalUsed) {
      // 3rd SL in Gap & Go → arm the DayHL 4th-and-final trade; Gap Go itself is done
      _pdhlLiveState.dayHLFinalArmed = true
      _gapGoState.dayDone = true
      _gapGoState.status  = 'done'
    } else if (reason === 'sl' && pnl < 0) {
      // SL with loss → immediate reversal using same day anchor
      const _ggRevAnchor = _gapGoState.dayAnchorOrLevel === 'high' ? _gapGoState.orHigh : _gapGoState.orLow
      _gapGoState.reverseNow = { type: t.type === 'CE' ? 'PE' : 'CE', anchor: _ggRevAnchor }
      _gapGoState.status = 'idle'
    } else {
      // Non-SL exit → candle-close re-entry at same anchor level
      _gapGoState.requireCandleClose = true
      _gapGoState.status = 'idle'
    }

    if (reason === 'target_exit') {
      _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
    }
    console.log(`[gap-go] closed ${t.type} reason=${reason} pnl=${pnl} slCount=${_gapGoState.slCount} cumulPct=${(_ggCumulPct * 100).toFixed(1)}%`)
    bustFundsCache(); bustDayActivityCache()
  } catch (e) {
    console.error('[gap-go] close error:', e.message)
    _gapGoState.status = 'active'
  }
}

// PDH/PDL file cache — populated on startup from pdhl_dayhl.json, updated after 3:35 PM
let _pdhlDayHlSavedDate = null  // tracks which date has already been written today

// Manual target levels — shared across PDH/PDL and Gap & Go.
// targetIndex: exit (or arm targetExit) when NIFTY reaches this level.
// targetExit:  if targetIndex also set, lock floor at this NIFTY level once targetIndex is triggered.
//              if alone, exit immediately when NIFTY reaches this level.
// triggered:   true once targetIndex has been touched in the current trade.
// Auto-clears at 3:45 PM. Resets triggered on each new trade entry.
let _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
let _lastNiftyLtp = null   // last known NIFTY LTP from tick, used to classify targets at set-time

// Direction is stored at target-set time (or at trade entry for pre-set targets) so
// classification never flips when the index crosses through the level mid-tick.
// 'protective': value is adverse to trade direction — fires on <= (CE) or >= (PE).
// 'profit':     value is in winning direction      — fires on >= (CE) or <= (PE).
function checkTargetExit(type, niftyLtp) {
  const { targetIndex, targetExit, targetIndexDir, targetExitDir } = _targetLevels
  if (targetIndex == null && targetExit == null) return null
  const checkOne = (val, dir) => {
    if (val == null) return false
    const isProtective = dir === 'protective'
    // Fallback if dir unknown: infer from current position (should rarely happen)
    const effProtective = dir == null
      ? (type === 'CE' ? val < niftyLtp : val > niftyLtp)
      : isProtective
    return effProtective
      ? (type === 'CE' ? niftyLtp <= val : niftyLtp >= val)
      : (type === 'CE' ? niftyLtp >= val : niftyLtp <= val)
  }
  if (checkOne(targetIndex, targetIndexDir)) return 'target_exit'
  if (checkOne(targetExit,  targetExitDir))  return 'target_exit'
  return null
}

// True when at least one target value was classified as protective at set-time.
function hasProtectiveTarget() {
  if (_targetLevels.targetIndex != null && _targetLevels.targetIndexDir === 'protective') return true
  if (_targetLevels.targetExit  != null && _targetLevels.targetExitDir  === 'protective') return true
  return false
}

// Returns the lock-profit floor as a fraction of initial capital given the peak cumulative P&L fraction
// (dayPnl + livePnl) / initialCapital. Ladder: 20%→0% (break-even), 30%→20%, 45%→30%, 60%→45%, …
function pdhlLockFloor(peakCumulPct) {
  if (peakCumulPct < 0.20) return null
  if (peakCumulPct < 0.30) return 0.00   // 20-29% cumul → lock at break-even
  if (peakCumulPct < 0.45) return 0.20   // 30-44% cumul → lock 20%
  return (Math.floor(peakCumulPct / 0.15) - 1) * 0.15  // 45%→30%, 60%→45%, …
}

// Expiry-day profit lock: milestones double (50%→100%→200%→400%…), lock = previous milestone
// 50% peak → lock 0% (breakeven), 100% → lock 50%, 200% → lock 100%, 400% → lock 200%, …
function pdhlExpiryLockFloor(peakPremPct) {
  if (peakPremPct < 0.5) return null
  let m = 0.5
  while (m * 2 <= peakPremPct) m *= 2
  return m === 0.5 ? 0 : m / 2
}

// Index-based lock: auto-enables at 130 pts. Floor = 90 + floor((peak-100)/15)*10
function pdhlIndexLockFloor(peakMove) {
  if (peakMove < 130) return null
  return 90 + Math.floor((peakMove - 100) / 15) * 10
}

function buildCloseReasonLabel(reason, trade) {
  const slType   = trade?.slType ?? 'index'
  const _nh      = trade?.nearHigh
  const _nl      = trade?.nearLevel
  const nearLvl  = _nl === 'Custom'
    ? 'Custom Level'
    : (_nh != null
      ? (_nh ? 'PDH' : 'PDL')
      : (_nl && _nl !== 'Reverse' ? _nl : 'PDH/PDL'))
  const peakPct = Math.round((trade?.peakPremPct ?? trade?.peakProfitPct ?? 0) * 100)
  const peakMv  = Math.round(trade?.peakMove ?? 0)
  switch (reason) {
    case 'sl': {
      const slPts = { index: 20, idx25: 25, idx30: 30, idx35: 35 }[slType]
      if (slPts) return `SL — ${slPts} pts from ${nearLvl}`
      const slPct = slType.startsWith('pct') ? parseInt(slType.slice(3)) : null
      if (slPct) return `SL — ${slPct}% premium drop`
      return `SL — from ${nearLvl}`
    }
    case 'trail_sl':    return `Trail SL${peakMv > 0 ? ` (peak +${peakMv} pts)` : ''}`
    case 'lock_profit': {
      const floor    = pdhlLockFloor(trade?.peakPremPct ?? trade?.peakProfitPct ?? 0)
      const floorPct = floor != null ? Math.round(floor * 100) : 0
      return `Profit lock — ${floorPct}% floor hit${peakPct > 0 ? ` (peak ${peakPct}%)` : ''}`
    }
    case 'index_lock':  return `Index lock${peakMv > 0 ? ` (peak +${peakMv} pts)` : ''}`
    case 'fce_trail':   return `FCE trail${peakPct > 0 ? ` (peak ${peakPct}%)` : ''}`
    case 'fce_floor':   return 'FCE floor exit'
    case 'target_exit': return 'Target level hit'
    case 'tm_target':   return 'Target P&L reached'
    case 'sync':        return 'Closed via Kite'
    case 'manual':      return 'Manual close'
    default:            return reason ?? 'Closed'
  }
}

function savePdhlDayState() {
  const s = _pdhlLiveState
  if (!s.date) return
  writeJson(PDHL_DAY_STATE_FILE, {
    date:             s.date,
    enabled:          s.enabled,
    riskRulesEnabled: s.riskRulesEnabled,
    lossMode:         s.lossMode,
    applyOnExpiry:    s.applyOnExpiry,
    reducingCapital:  s.reducingCapital,
    dayPnl:           s.dayPnl,
    dayTrades:        s.dayTrades,
    dayProfitBooked:  s.dayProfitBooked,
    initialCapital:   s.initialCapital,
    slCount:          s.slCount ?? 0,
    slCountPre:       s.slCountPre ?? 0,
    slCountPost:      s.slCountPost ?? 0,
    status:           s.status,
    tradeHistory:     s.tradeHistory ?? [],
    firstTouchedLevel: s.firstTouchedLevel ?? null,
    fceSlCount:       s.fceSlCount ?? 0,
    fceDone:          s.fceDone ?? false,
    rangeDaySeenOutside:      s.rangeDaySeenOutside      ?? false,
    rangeDayConfirmed:        s.rangeDayConfirmed        ?? false,
    rangeDayHighLow:          s.rangeDayHighLow          ?? null,
    rangeDayFirstTrigger:     s.rangeDayFirstTrigger     ?? null,
    dayHLFinalArmed:          s.dayHLFinalArmed          ?? false,
    dayHLFinalUsed:           s.dayHLFinalUsed           ?? false,
    customTriggerLevel:       s.customTriggerLevel       ?? null,
    customTriggerUsed:        s.customTriggerUsed        ?? false,
    targetMode:               s.targetMode               ?? false,
  })
}

function pdhlNewDay(today) {
  const { enabled, riskRulesEnabled, lossMode, applyOnExpiry, reducingCapital, targetMode } = _pdhlLiveState
  if (_pdhlPendingTimer) { clearTimeout(_pdhlPendingTimer); _pdhlPendingTimer = null }

  const saved = readJson(PDHL_DAY_STATE_FILE, null)
  if (saved?.date === today) {
    const safeStatus = ['placing', 'pending_fill', 'active', 'closing'].includes(saved.status) ? 'idle' : saved.status
    _pdhlLiveState = {
      date:              today,
      enabled:           saved.enabled          ?? enabled,
      riskRulesEnabled:  saved.riskRulesEnabled  ?? riskRulesEnabled,
      lossMode:          saved.lossMode          ?? lossMode,
      applyOnExpiry:     saved.applyOnExpiry     ?? applyOnExpiry,
      reducingCapital:   saved.reducingCapital   ?? reducingCapital,
      firstCandleException: !!(saved.targetMode),
      lockProfit: false, indexLockEnabled: false,
      initialCapital:    saved.initialCapital    ?? null,
      firstTouchedLevel: saved.firstTouchedLevel ?? null,
      fceTouched: null, fceSeenBelowPDH: false, fceSeenAbovePDL: false,
      fceSlCount:        saved.fceSlCount        ?? 0,
      fceDone:           saved.fceDone           ?? false,
      status:            safeStatus,
      trade:             null,
      dayPnl:            saved.dayPnl            ?? 0,
      dayTrades:         saved.dayTrades         ?? 0,
      dayProfitBooked:   saved.dayProfitBooked   ?? false,
      lastTrigCandle: null, reverseTrigger: null,
      pendingTrigger: null, pdhTouchWindow: null,
      slCount:           saved.slCount           ?? 0,
      tradeHistory:      saved.tradeHistory      ?? [],
      slCountPre:        saved.slCountPre        ?? 0,
      slCountPost:       saved.slCountPost       ?? 0,
      waitAnchorReturn:  null,
      dayHLNearLevel:    null,
      rangeDaySeenOutside:      saved.rangeDaySeenOutside      ?? false,
      rangeDayConfirmed:        saved.rangeDayConfirmed        ?? false,
      rangeDayHighLow:          saved.rangeDayHighLow          ?? null,
      rangeDayFirstTrigger:     saved.rangeDayFirstTrigger     ?? null,
      dayHLFinalArmed:          saved.dayHLFinalArmed          ?? false,
      dayHLFinalUsed:           saved.dayHLFinalUsed           ?? false,
      dayHLFinalNear:           null,
      customTriggerLevel:       saved.customTriggerLevel       ?? null,
      customTriggerUsed:        saved.customTriggerUsed        ?? false,
      targetMode:               saved.targetMode               ?? false,
    }
    console.log(`[pdhl] restored today's state — trades=${_pdhlLiveState.dayTrades} pnl=${_pdhlLiveState.dayPnl} status=${_pdhlLiveState.status}`)
    return
  }

  _pdhlLiveState = {
    date: today, enabled, riskRulesEnabled, lossMode, applyOnExpiry, reducingCapital, targetMode,
    firstCandleException: true, lockProfit: false, indexLockEnabled: false, initialCapital: null,
    firstTouchedLevel: null,
    fceTouched: null, fceSeenBelowPDH: false, fceSeenAbovePDL: false, fceSlCount: 0, fceDone: false,
    status: 'idle', trade: null,
    dayPnl: 0, dayTrades: 0, dayProfitBooked: false,
    lastTrigCandle: null, reverseTrigger: null,
    pendingTrigger: null, pdhTouchWindow: null, slCount: 0,
    tradeHistory: [], slCountPre: 0, slCountPost: 0,
    waitAnchorReturn: null, dayHLNearLevel: null,
    rangeDaySeenOutside: false, rangeDayConfirmed: false, rangeDayHighLow: null,
    rangeDayFirstTrigger: null,
    dayHLFinalArmed: false, dayHLFinalUsed: false, dayHLFinalNear: null,
    customTriggerLevel: null, customTriggerUsed: false,
  }
}

// Returns true if today (YYYY-MM-DD) is the actual weekly expiry day.
// Pre-Sep-2025: Thursday. Sep-2025+: reads nearest NIFTY weekly expiry from instruments;
// falls back to Tuesday DOW check if instruments are unavailable.
async function isLiveExpiryDay(today) {
  if (today < '2025-09-01') {
    return new Date(today + 'T00:00:00').getDay() === 4
  }
  try {
    const instruments = await getNfoInstruments()
    const cutoff = new Date(today + 'T00:00:00+05:30').getTime()
    const niftyOpts = instruments.filter(
      i => i.name === 'NIFTY' && new Date(i.expiry + 'T00:00:00+05:30').getTime() >= cutoff
    )
    const nearestExpiry = [...new Set(niftyOpts.map(i => i.expiry))].sort()[0]
    return nearestExpiry === today
  } catch {
    return new Date(today + 'T00:00:00').getDay() === 2
  }
}

function pdhlSlPts(slType) {
  if (slType === 'index')           return 20
  if (/^idx\d+$/.test(slType))     return parseInt(slType.slice(3))
  return null
}

function pdhlSlPct(slType) {
  if (/^pct\d+$/.test(slType))     return parseInt(slType.slice(3)) / 100
  return null
}

function pdhlSlHit(trade, niftyLtp, currentPrem) {
  const { type, entrySpot, slType, entryPremium, slAnchor, peakPremPct } = trade
  const anchor = slAnchor ?? entrySpot   // instant mode anchors SL to PDH/PDL level
  let pts = pdhlSlPts(slType)
  const pct = pdhlSlPct(slType)
  if (pts != null) {
    if ((peakPremPct ?? 0) >= 0.20) pts = 10  // tighten to 10 pts once 20% gain reached
    const lvl = type === 'CE' ? anchor - pts : anchor + pts
    return type === 'CE' ? niftyLtp <= lvl : niftyLtp >= lvl
  }
  if (pct != null && currentPrem != null) {
    return currentPrem <= entryPremium * (1 - pct)
  }
  return false
}

// Candle-close based SL for default mode.
// PDH trades (nearHigh=true):  CE SL = close <= anchor-20;  PE SL = close >= anchor+10
// PDL trades (nearHigh=false): PE SL = close >= anchor+20;  CE SL = close <= anchor-10
function pdhlSlHitClose(trade, lastClose) {
  if (lastClose == null) return false
  const { type, slAnchor: anchor, nearHigh } = trade
  if (anchor == null || nearHigh == null) return false
  if (nearHigh) {
    const sl = type === 'CE' ? anchor - 20 : anchor + 10
    return type === 'CE' ? lastClose <= sl : lastClose >= sl
  } else {
    const sl = type === 'PE' ? anchor + 20 : anchor - 10
    return type === 'PE' ? lastClose >= sl : lastClose <= sl
  }
}

// LTP-based SL for default mode (all non-FCE trades).
// CE: fires when niftyLtp ≤ max(anchor−20, entrySpot−45)   ← whichever is closer to entry
// PE: fires when niftyLtp ≥ min(anchor+20, entrySpot+45)
// If a profit-target override forces pct15 SL, that takes precedence.
function pdhlSlHitLtp(trade, niftyLtp, currentPrem) {
  const { type, slAnchor, entrySpot, slType, entryPremium } = trade
  if (slType === 'pct15' && entryPremium != null && currentPrem != null)
    return currentPrem <= entryPremium * 0.85
  if (slType === 'entry25') {  // 4th-and-final DayHL trade: fixed 25-pt SL from entry spot
    if (entrySpot == null) return false
    if (type === 'CE') return niftyLtp <= (entrySpot - 25)
    return niftyLtp >= (entrySpot + 25)
  }
  if (entrySpot == null) return false
  const anchor = slAnchor ?? entrySpot   // fall back to entrySpot when no anchor set (e.g. synced manual trades)
  if (type === 'CE') return niftyLtp <= Math.max(anchor - 20, entrySpot - 45)
  return niftyLtp >= Math.min(anchor + 20, entrySpot + 45)
}

// Returns true when the 45-pt entry SL (not the anchor SL) governs — i.e. entry was
// far enough from anchor that entrySpot±45 is CLOSER to entry than anchor∓20.
function pdhlIs45ptSl(trade) {
  const { type, slAnchor: anchor, entrySpot } = trade
  if (anchor == null || entrySpot == null) return false
  if (type === 'CE') return (entrySpot - 45) > (anchor - 20)   // 45-pt level is higher → fires first
  return (entrySpot + 45) < (anchor + 20)                       // 45-pt level is lower  → fires first
}

// Non-expiry trailing SL: lock profit in steps measured from PDH/PDL (entrySpot)
// peakMove 100+ → keep 50 pts from entry level
// peakMove 150+ → keep 75 pts from entry level
// peakMove 200+ → keep 120 pts from entry level
function pdhlTrailLockPts(peakMove) {
  if (peakMove >= 200) return 120
  if (peakMove >= 150) return 75
  if (peakMove >= 100) return 50
  return 0
}
function pdhlTrailSlHitNonExpiry(trade, niftyLtp) {
  const { peakMove = 0, type, entrySpot } = trade
  if (peakMove < OPT_TTRIG) return false
  return type === 'CE' ? niftyLtp <= entrySpot + OPT_TSL : niftyLtp >= entrySpot - OPT_TSL
}

// Expiry trailing SL: lock profit at premium % milestones
// peak 100%+ reached → close if profit falls below 30%
// peak 200%+ reached → close if profit falls below 50%
// peak 300%+ reached → close if profit falls below 100%
function pdhlTrailSlHitExpiry(trade, currentPrem) {
  const peak = trade.peakProfitPct ?? 0
  if (peak < 1.0 || !currentPrem || !trade.entryPremium) return false
  const curPct = (currentPrem - trade.entryPremium) / trade.entryPremium
  const minPct = peak >= 3.0 ? 1.0 : peak >= 2.0 ? 0.5 : 0.3
  return curPct < minPct
}

// Returns true if Kite has a pending SL/SL-M order or active GTT sell for the symbol
function pdhlGetKiteSlInfo(ordR, gttR, symbol) {
  if (ordR?.status === 'fulfilled') {
    const slOrd = (ordR.value.data ?? []).find(o =>
      o.tradingsymbol === symbol &&
      o.transaction_type === 'SELL' &&
      (o.order_type === 'SL' || o.order_type === 'SL-M') &&
      o.status === 'TRIGGER PENDING'
    )
    if (slOrd) return { hasSl: true, type: 'order', triggerPrice: slOrd.trigger_price ?? null, orderId: slOrd.order_id ?? null }
  }
  if (gttR?.status === 'fulfilled') {
    const gtt = (gttR.value.data ?? []).find(g =>
      g.condition?.tradingsymbol === symbol &&
      g.status === 'active' &&
      (g.orders ?? []).some(o => o.transaction_type === 'SELL')
    )
    if (gtt) return { hasSl: true, type: 'gtt', triggerPrice: gtt.condition?.trigger_values?.[0] ?? null, orderId: String(gtt.id ?? '') }
  }
  return { hasSl: false, type: null, triggerPrice: null, orderId: null }
}
function pdhlHasKiteSl(ordR, gttR, symbol) { return pdhlGetKiteSlInfo(ordR, gttR, symbol).hasSl }

function pdhlDayLimitHit(capital, dayPnl, isExpiry) {
  const loss = -dayPnl   // positive = loss amount
  if (loss <= 0) return false
  const maxLoss = isExpiry ? capital : capital * 0.25
  return loss >= maxLoss
}

// Returns true when further trading should be blocked under the selected loss mode.
// istMins = IST hour*60+min (used for mode 2 time split at 12:30).
function pdhlLossModeHit(capital, dayPnl, isExpiry, istMins) {
  if (_pdhlLiveState.targetMode) return false
  const { lossMode, applyOnExpiry, slCountPre, slCountPost } = _pdhlLiveState
  if (lossMode === 1) return pdhlDayLimitHit(capital, dayPnl, isExpiry)
  // On expiry with applyOnExpiry=false, fall back to original expiry rule
  if (isExpiry && !applyOnExpiry) return pdhlDayLimitHit(capital, dayPnl, isExpiry)
  if (lossMode === 2) return istMins < 750 ? slCountPre >= 4 : slCountPost >= 4  // 750 = 12:30
  return false
}

// True only for permanent (rest-of-day) disables — mode 2 pre-12:30 block is temporary.
function pdhlIsPermDisabled(capital, dayPnl, isExpiry, istMins) {
  if (_pdhlLiveState.targetMode) return (_pdhlLiveState.slCount ?? 0) >= (isExpiry ? 1 : 2)
  const { lossMode, applyOnExpiry, slCountPre, slCountPost } = _pdhlLiveState
  if (lossMode === 1) return pdhlDayLimitHit(capital, dayPnl, isExpiry)
  if (isExpiry && !applyOnExpiry) return pdhlDayLimitHit(capital, dayPnl, isExpiry)
  if (lossMode === 2) return istMins >= 750 && slCountPost >= 4
  return false
}

// Pure simulation helper — checks SL-count loss limits without touching _pdhlLiveState.
// entryTimeMins = entry candle HH:MM converted to total minutes (used for mode 2 time split).
function simLossLimitHit(lossMode, isExpiryDay, applyOnExpiry, slCountPre, slCountPost, entryTimeMins) {
  const mode = (isExpiryDay && !applyOnExpiry) ? 1 : lossMode
  if (mode === 1) return false   // no count-based cap in backtest for mode 1
  if (mode === 2) return entryTimeMins < 750 ? slCountPre >= 4 : slCountPost >= 4
  return false
}
function simMins(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m }

async function pdhlSellPosition(tradingsymbol, quantity, isExpiry = false, product = null) {
  try {
    // Cancel any regular pending orders (SL, SL-M, LIMIT) for this symbol
    const ordData = await kiteGet('/orders')
    const toCancel = (ordData.data ?? []).filter(o =>
      o.tradingsymbol === tradingsymbol &&
      ['OPEN', 'TRIGGER PENDING', 'AMO REQ RECEIVED'].includes(o.status)
    )
    // Cancel active GTT triggers for this symbol (separate Kite endpoint)
    const gttData = await kiteGet('/gtt/triggers')
    const gttToCancel = (gttData.data ?? []).filter(g =>
      g.condition?.tradingsymbol === tradingsymbol && g.status === 'active'
    )
    await Promise.allSettled([
      ...toCancel.map(o =>
        fetch(`https://api.kite.trade/orders/${o.variety || 'regular'}/${o.order_id}`, {
          method: 'DELETE', headers: kiteHeaders(),
        })
      ),
      ...gttToCancel.map(g =>
        fetch(`https://api.kite.trade/gtt/triggers/${g.id}`, {
          method: 'DELETE', headers: kiteHeaders(),
        })
      ),
    ])
  } catch {}
  // Split into chunks if qty exceeds freeze limit
  const chunks = []
  let rem = quantity
  while (rem > 0) { chunks.push(Math.min(rem, OPT_FREEZE)); rem -= OPT_FREEZE }

  const sellLimitPrice = await protectedLimitPrice('NFO', tradingsymbol, 'SELL')
  const baseParams = {
    tradingsymbol, exchange: 'NFO', transaction_type: 'SELL',
    order_type: sellLimitPrice != null ? 'LIMIT' : 'MARKET', product: product ?? (isExpiry ? 'NRML' : 'MIS'), validity: 'DAY',
    ...(sellLimitPrice != null ? { price: String(sellLimitPrice) } : {}),
  }
  const orderIds = []
  for (const qty of chunks) {
    const resp = await fetch('https://api.kite.trade/orders/regular', {
      method: 'POST',
      headers: { ...kiteHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...baseParams, quantity: String(qty) }).toString(),
    })
    const data = await resp.json()
    if (!resp.ok) throw new Error(data.message || `Sell failed (${resp.status})`)
    orderIds.push(data.data?.order_id)
  }
  bustFundsCache(); bustDayActivityCache()
  return orderIds[0]
}

async function pdhlGetOptLtp(symbol) {
  try {
    const r = await kiteGet(`/quote?i=${encodeURIComponent(`NFO:${symbol}`)}`)
    return r.data?.[`NFO:${symbol}`]?.last_price ?? null
  } catch { return null }
}

async function pdhlGetOptionInfo(level, type, capital, otm = 1, fixedLots = null) {
  const today  = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const strike = otmK(level, type, otm)
  let instruments
  try { instruments = await getNfoInstruments() } catch { return null }

  // Find nearest actual NIFTY expiry from live instruments — handles holiday-shifted expiries
  const niftyExpiries = [...new Set(
    instruments.filter(i => i.name === 'NIFTY').map(i => i.expiry)
  )].sort()
  const expiry = niftyExpiries.find(e => e >= today) ?? optExpiry(today)

  const inst = instruments.find(i =>
    i.name === 'NIFTY' && i.strike === strike && i.type === type && i.expiry === expiry
  )
  if (!inst) {
    console.warn(`[pdhl] pdhlGetOptionInfo: no instrument — NIFTY ${type} strike=${strike} expiry=${expiry} (today=${today}, expiries available: ${niftyExpiries.slice(0,4).join(',')})`)
    return null
  }
  const prem = await pdhlGetOptLtp(inst.tradingsymbol)
  const lots = fixedLots != null
    ? fixedLots
    : (prem && prem > 0) ? Math.max(1, Math.floor(capital / (prem * OPT_LOT))) : 1
  return { symbol: inst.tradingsymbol, strike, expiry, lots, currentPremium: prem, lotSize: inst.lotSize || OPT_LOT }
}

function pdhlCloseTradeState(pnl, reason, capital, isExpiry, exitSpot = null) {
  const _entryPremOk = (_pdhlLiveState.trade?.entryPremium ?? 0) > 0
  if (_entryPremOk) {
    _pdhlLiveState.dayPnl += pnl ?? 0
  } else {
    console.warn(`[pdhl] Trade exited with entryPremium=0 — P&L update skipped (computed=${pnl}, reason=${reason}). Check LTP fetch at order placement.`)
  }
  _pdhlLiveState.dayTrades += 1

  const istNow   = new Date(Date.now() + 330 * 60000)
  const istMins  = istNow.getUTCHours() * 60 + istNow.getUTCMinutes()
  const closedAt = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })

  // Only count SL exits that actually book a loss — profitable exits (trail above entry) don't penalise the counter
  if ((reason === 'sl' || reason === 'trail_sl') && (pnl ?? 0) < 0) {
    if (istMins < 750) _pdhlLiveState.slCountPre  += 1
    else               _pdhlLiveState.slCountPost += 1
  }
  // In target mode (non-expiry), FCE-originated SLs don't count toward the normal-phase SL limit.
  // On expiry days, all SLs (FCE and normal) count toward the single shared budget.
  const _isFceSl = _pdhlLiveState.targetMode && !isExpiry && (_pdhlLiveState.trade?.fceOriginated ?? false)
  if (reason === 'sl' && (pnl ?? 0) < 0 && !_isFceSl) _pdhlLiveState.slCount = (_pdhlLiveState.slCount ?? 0) + 1

  _pdhlLiveState.lockProfit = false        // reset for next trade
  _pdhlLiveState.indexLockEnabled = false  // reset for next trade

  if (_pdhlLiveState.trade) {
    _pdhlLiveState.tradeHistory.push({
      ..._pdhlLiveState.trade,
      closedPnl:        pnl ?? 0,
      closeReason:      reason,
      closeReasonLabel: buildCloseReasonLabel(reason, _pdhlLiveState.trade),
      closedAt,
      exitSpot:         exitSpot ?? null,
    })
  }

  _pdhlLiveState.trade = { ..._pdhlLiveState.trade, closedPnl: pnl, closeReason: reason }
  // Day is "profit booked" only once cumulative P&L reaches 15% of initial capital; fce_floor exempted.
  // Guard: skip if entryPremium was 0 — the P&L would be computed against a zero entry and is unreliable.
  const _refCap = _pdhlLiveState.initialCapital ?? capital
  const _profitThreshold = _pdhlLiveState.targetMode ? (isExpiry ? 0.20 : 0.10) : 0.15
  if (_entryPremOk && _pdhlLiveState.dayPnl >= _refCap * _profitThreshold && reason !== 'fce_floor') _pdhlLiveState.dayProfitBooked = true

  // If the 4th-and-final DayHL trade is now closing, mark the provision as used before deciding status.
  if (_pdhlLiveState.dayHLFinalArmed) {
    _pdhlLiveState.dayHLFinalArmed = false
    _pdhlLiveState.dayHLFinalUsed  = true
  }

  const permDisabled  = pdhlIsPermDisabled(capital, _pdhlLiveState.dayPnl, isExpiry, istMins)
  const slLimitHit    = (_pdhlLiveState.slCount ?? 0) >= (_pdhlLiveState.targetMode ? (isExpiry ? 1 : 2) : 3)
  if (_pdhlLiveState.dayProfitBooked) {
    _pdhlLiveState.status = 'disabled_profit'
  } else if (_pdhlLiveState.dayHLFinalUsed) {
    // 4th-and-final DayHL trade has exited → day is truly done regardless of day type
    _pdhlLiveState.status = 'disabled_loss'
  } else if (slLimitHit && !permDisabled) {
    // 3rd SL on PDH/PDL/Range day, time still allows → arm the Day H/L 4th trade
    _pdhlLiveState.dayHLFinalArmed = true
    _pdhlLiveState.status          = 'idle'
    _pdhlLiveState.trade           = null
  } else if (permDisabled || slLimitHit) {
    _pdhlLiveState.status = 'disabled_loss'
  } else {
    _pdhlLiveState.status = 'idle'
    _pdhlLiveState.trade  = null
  }
  savePdhlDayState()
}

// Server-side auto-placement — fires when the 5s countdown expires without a cancel
async function pdhlAutoPlace() {
  _pdhlPendingTimer = null
  const pt = _pdhlLiveState.pendingTrigger
  if (!pt) return
  _pdhlLiveState.pendingTrigger = null

  const { capital, slType } = pt
  // Cap capital at initialCapital (never exceed the first trade's amount)
  const rawCapital = Number(capital)
  const tradeCap   = _pdhlLiveState.initialCapital != null
    ? Math.min(rawCapital, _pdhlLiveState.initialCapital)
    : rawCapital

  const blockingStatuses = ['placing', 'pending_fill', 'active', 'closing']
  if (blockingStatuses.includes(_pdhlLiveState.status)) return
  if (!_pdhlLiveState.enabled) return

  const today    = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const isExpiry = await isLiveExpiryDay(today)
  const _apNow   = new Date(Date.now() + 330 * 60000)
  const _apMins  = _apNow.getUTCHours() * 60 + _apNow.getUTCMinutes()
  if (_pdhlLiveState.dayProfitBooked) return
  if ((_pdhlLiveState.slCount ?? 0) >= (_pdhlLiveState.targetMode ? (isExpiry ? 1 : 2) : 3) && !_pdhlLiveState.dayHLFinalArmed) return

  // Resolve symbol, direction, and entry details
  let type, symbol, strike, lots, tradeLots, entrySpot, slAnchor

  {
    const { touchInfo } = pt
    ;({ type, symbol, strike, lots } = touchInfo)
    // Target mode non-expiry: round to nearest lots from 30% capital and actual premium
    if (!pt.fixedLots && _pdhlLiveState.targetMode && !isExpiry && (touchInfo.currentPremium ?? 0) > 0) {
      tradeLots = Math.max(1, Math.round(tradeCap / (touchInfo.currentPremium * OPT_LOT)))
    } else {
      // If capital was capped, scale lots down proportionally (only when not fixedLots)
      tradeLots = (!pt.fixedLots && tradeCap < rawCapital && rawCapital > 0)
        ? Math.max(1, Math.floor(Number(lots) * tradeCap / rawCapital))
        : Number(lots)
    }
    if (isExpiry && _pdhlLiveState.targetMode) tradeLots = 2
    if (touchInfo.isTouchWindow) {
      // Default mode touch window: fetch fresh LTP at execution time for entry and SL anchor
      let freshLtp = null
      try {
        const r = await kiteGet('/quote?i=NSE%3ANIFTY%2050')
        freshLtp = r.data?.['NSE:NIFTY 50']?.last_price ?? null
      } catch {}
      entrySpot = freshLtp ?? touchInfo.niftyLtp
      slAnchor  = freshLtp ?? touchInfo.niftyLtp
      console.log(`[pdhl-autoplace] touch-window: freshLtp=${freshLtp} entrySpot=${entrySpot}`)
    } else {
      entrySpot = touchInfo.level ?? touchInfo.niftyLtp
      slAnchor  = touchInfo.slAnchor ?? undefined
    }
  }

  _pdhlLiveState.status = 'placing'
  try {
    const buyLimitPrice = await protectedLimitPrice('NFO', symbol, 'BUY')
    const baseParams = {
      tradingsymbol: symbol, exchange: 'NFO', transaction_type: 'BUY',
      order_type: buyLimitPrice != null ? 'LIMIT' : 'MARKET', product: isExpiry ? 'NRML' : 'MIS', validity: 'DAY', tag: 'pdhlbot',
      ...(buyLimitPrice != null ? { price: String(buyLimitPrice) } : {}),
    }
    const chunks = []
    let rem = tradeLots * OPT_LOT
    while (rem > 0) { chunks.push(Math.min(rem, OPT_FREEZE)); rem -= OPT_FREEZE }

    const orderIds = []
    for (const qty of chunks) {
      const resp = await fetch('https://api.kite.trade/orders/regular', {
        method: 'POST',
        headers: { ...kiteHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...baseParams, quantity: String(qty) }).toString(),
      })
      const data = await resp.json()
      if (!resp.ok) throw new Error(data.message || 'Order failed')
      orderIds.push(data.data?.order_id)
    }

    const entryPremium = (await pdhlGetOptLtp(symbol)) ?? 0
    _pdhlLiveState.status = 'pending_fill'
    _pdhlLiveState.trade  = {
      symbol, type, strike: Number(strike), lots: tradeLots, slType,
      capital: tradeCap, entrySpot: Number(entrySpot),
      ...(slAnchor != null ? { slAnchor: Number(slAnchor) } : {}),
      ...(pt.touchInfo?.nearHigh  != null ? { nearHigh:  pt.touchInfo.nearHigh  } : {}),
      ...(pt.touchInfo?.nearLevel != null ? { nearLevel: pt.touchInfo.nearLevel } : {}),
      ...(pt.isFce ? { isFirstCandleException: true, fceOriginated: true } : {}),
      entryPremium: parseFloat(entryPremium.toFixed(2)),
      lotSize: OPT_LOT,
      orderId: orderIds[0], source: 'auto',
      peakMove: 0, peakProfitPct: 0,
      kiteManagedSl: false, slGraceUntil: 0,
      openedAt: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
    }
    if (!_pdhlLiveState.initialCapital) {
      _pdhlLiveState.initialCapital = (isExpiry && _pdhlLiveState.targetMode)
        ? Math.round(1 * OPT_LOT * entryPremium)
        : tradeCap
    }
    bustFundsCache(); bustDayActivityCache()
    console.log(`[pdhl-autoplace] ${pt.touchInfo?.isTouchWindow ? 'touch-window' : pt.isFce ? 'fce' : 'candle-close'} ${type} ${symbol} placed (${tradeLots} lots cap=${tradeCap})`)
  } catch (e) {
    console.error('[pdhl-autoplace]', e.message)
    _pdhlLiveState.status = 'idle'
  }
}

// ── GET /api/live/pdhl-state ─────────────────────────────────────────
app.get('/api/live/pdhl-state', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })

  const today    = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const lotsQS   = parseInt(req.query.lots)
  const fixedLots = (Number.isInteger(lotsQS) && lotsQS >= 1 && lotsQS <= 15) ? lotsQS : null
  const _capQS      = Number(req.query.capital)
  const _capQSValid = fixedLots == null && _capQS >= 2000 && _capQS % 2000 === 0
  let capital       = fixedLots != null
    ? fixedLots * OPT_LOT * 100  // rough effective capital for loss-limit checks
    : (_capQSValid ? _capQS : 15000)  // temp; refined below after funds are known
  const slType   = req.query.sltype || 'index'
  const otm      = [0, 1, 2, 3].includes(Number(req.query.otm)) ? Number(req.query.otm) : 0
  const isExpiry = await isLiveExpiryDay(today)

  if (_pdhlLiveState.date !== today) pdhlNewDay(today)
  if (_gapGoState.date !== today) gapGoNewDay(today)

  try {
    const fromDate = new Date(Date.now() + 330 * 60000 - 7 * 86400000).toISOString().slice(0, 10)
    const [candleR, niftyR, fundsR, posR, ordR, gttR] = await Promise.allSettled([
      kiteGet(`/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+09:00:00&to=${today}+15:30:00`),
      kiteGet('/quote?i=NSE%3ANIFTY%2050'),
      kiteGet('/user/margins'),
      kiteGet('/portfolio/positions'),
      kiteGet('/orders'),
      kiteGet('/gtt/triggers'),
    ])

    // PDH / PDL — primary source: file saved after 3:35 PM on the previous trading day.
    // Fallback: derive from yesterday's candles in the API response (used if file is stale/missing).
    let pdh = null, pdl = null
    let todayCandlesAll = []

    if (candleR.status === 'fulfilled') {
      const allC = (candleR.value.data?.candles ?? []).map(c => [c[0], c[1], c[2], c[3], c[4]])
      const allD = [...new Set(allC.map(c => c[0].slice(0, 10)))].sort()
      const ti   = allD.indexOf(today)
      if (ti > 0) {
        const pc = allC.filter(c => c[0].startsWith(allD[ti - 1]))
        if (pc.length) {
          pdh = parseFloat(Math.max(...pc.map(c => c[2])).toFixed(2))
          pdl = parseFloat(Math.min(...pc.map(c => c[3])).toFixed(2))
        }
      }
      todayCandlesAll = allC.filter(c => c[0].startsWith(today))
    }

    // Override with file-stored values (saved after 3:35 PM on the previous day).
    // This guarantees PDH/PDL is available from the first second of the next session —
    // even before the first 5-min candle closes (9:15–9:20 AM) and even after a server restart.
    const storedHL = readJson(PDH_PDL_FILE, null)
    if (storedHL?.date && storedHL.date !== today
        && storedHL.high != null && storedHL.low != null) {
      pdh = storedHL.high
      pdl = storedHL.low
    }

    // After 3:35 PM IST: persist today's H/L as tomorrow's PDH/PDL.
    const _istNowMs = Date.now() + 330 * 60000
    const _istMins  = new Date(_istNowMs).getUTCHours() * 60 + new Date(_istNowMs).getUTCMinutes()
    // Auto-clear manual target levels after 3:45 PM
    if (_istMins >= 945 && (_targetLevels.targetIndex != null || _targetLevels.targetExit != null)) {
      _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
    }

    // Auto-disable FCE at 9:20 AM — FCE window is over; strip the flag from any active trade
    // so it exits under normal default SL rules, not FCE-specific trail/floor/carry logic.
    if (_istMins >= 560 && _pdhlLiveState.firstCandleException) {
      _pdhlLiveState.firstCandleException = false
      _pdhlLiveState.fceDone = true
      if (_pdhlLiveState.trade?.isFirstCandleException) {
        _pdhlLiveState.trade = { ..._pdhlLiveState.trade, isFirstCandleException: false }
      }
    }

    if (_istMins >= 935 && todayCandlesAll.length > 0 && _pdhlDayHlSavedDate !== today) {
      const todayHigh = parseFloat(Math.max(...todayCandlesAll.map(c => c[2])).toFixed(2))
      const todayLow  = parseFloat(Math.min(...todayCandlesAll.map(c => c[3])).toFixed(2))
      try {
        writeJson(PDH_PDL_FILE, {
          date:    today,
          high:    todayHigh,
          low:     todayLow,
          savedAt: new Date(_istNowMs).toISOString(),
        })
        _pdhlDayHlSavedDate = today
        console.log(`[pdhl] Saved Day H/L: high=${todayHigh} low=${todayLow} for ${today}`)
      } catch (e) {
        console.error('[pdhl] Failed to save Day H/L:', e.message)
      }
    }

    const niftyLtp = niftyR.status === 'fulfilled'
      ? niftyR.value.data?.['NSE:NIFTY 50']?.last_price ?? null : null
    if (niftyLtp) _lastNiftyLtp = niftyLtp

    let funds = { cash: 0, collateral: 0, available: 0, total: 0 }
    if (fundsR.status === 'fulfilled') {
      const eq  = fundsR.value.data?.equity
      const avl = eq?.available || {}
      const c   = parseFloat(avl.live_balance || avl.cash || 0)
      const col = parseFloat(avl.collateral || 0)
      funds = {
        cash:      c,
        collateral: col,
        available: parseFloat((c + col).toFixed(2)),   // usable: cash + collateral
        total:     parseFloat((eq?.net || 0).toFixed(2)), // max deployable margin
      }
    }

    // If client sent no valid capital, derive from actual margin based on day type
    if (!_capQSValid && fixedLots == null && funds.total > 0) {
      const _ggActive = !!(_gapGoState.gapConfirmed && !_gapGoState.gapInvalidated)
      const _pct      = isExpiry ? 0.05 : _ggActive ? 0.10 : 0.15
      capital = Math.max(2000, Math.floor(funds.total * _pct / 2000) * 2000)
    }

    // Suggested lots: 15% of total margin ÷ ATM price × lot size, min 1 (cached 60s)
    if (niftyLtp && funds.total > 0 && Date.now() - _suggestedLotsCache.ts > 60000) {
      try {
        const _sgInfo = await pdhlGetOptionInfo(niftyLtp, 'CE', funds.total * 0.15, 0)
        _suggestedLotsCache = { lots: Math.max(1, _sgInfo?.lots ?? 1), ts: Date.now() }
      } catch { /* keep stale value */ }
    }

    const dayPos = posR.status === 'fulfilled'
      ? (posR.value.data?.day ?? []).filter(p => p.tradingsymbol?.startsWith('NIFTY') && p.day_buy_quantity > 0)
      : []

    // Sum P&L across all NIFTY NFO day positions (open + closed) for the live P&L banner
    const kiteDayPnl = posR.status === 'fulfilled'
      ? Math.round((posR.value.data?.day ?? [])
          .filter(p => p.tradingsymbol?.startsWith('NIFTY') && p.exchange === 'NFO' &&
                       (p.day_buy_quantity > 0 || p.day_sell_quantity > 0))
          .reduce((sum, p) => sum + (p.pnl ?? 0), 0))
      : null

    // If kiteDayPnl is a confirmed loss but dayProfitBooked is set (from a bad entryPremium=0 trade),
    // reset it so trading is not blocked on false profit data.
    if (kiteDayPnl != null && kiteDayPnl < 0 && _pdhlLiveState.dayProfitBooked) {
      console.warn(`[pdhl] dayProfitBooked reset: kiteDayPnl=${kiteDayPnl} confirms a loss, not a profit.`)
      _pdhlLiveState.dayProfitBooked = false
      _pdhlLiveState.dayPnl = kiteDayPnl
      if (_pdhlLiveState.status === 'disabled_profit') _pdhlLiveState.status = 'idle'
      savePdhlDayState()
    }

    const pdhlbotSyms  = new Set()
    const gapgobotSyms = new Set()
    if (ordR.status === 'fulfilled') {
      for (const o of ordR.value.data ?? []) {
        if (o.tag === 'pdhlbot'  && o.transaction_type === 'BUY' && o.status === 'COMPLETE')
          pdhlbotSyms.add(o.tradingsymbol)
        if (o.tag === 'gapgobot' && o.transaction_type === 'BUY' && o.status === 'COMPLETE')
          gapgobotSyms.add(o.tradingsymbol)
      }
    }

    // Transition pending_fill → active once Kite confirms the net buy position
    if (_pdhlLiveState.status === 'pending_fill' && _pdhlLiveState.trade) {
      const sym = _pdhlLiveState.trade.symbol
      const pos = dayPos.find(p => p.tradingsymbol === sym)
      const net = pos ? pos.day_buy_quantity - pos.day_sell_quantity : 0
      if (net > 0) {
        _pdhlLiveState.status = 'active'
        const posAvgBuy  = pos?.average_buy_price ?? 0
        const storedPrem = _pdhlLiveState.trade.entryPremium ?? 0
        // prefer fill price from Kite, then stored LTP at placement, then current LTP as last resort
        const fillPrem = posAvgBuy > 0
          ? parseFloat(posAvgBuy.toFixed(2))
          : storedPrem > 0
            ? storedPrem
            : parseFloat((pos?.last_price ?? 0).toFixed(2))
        _pdhlLiveState.trade = { ..._pdhlLiveState.trade, entryPremium: fillPrem }
      }
    }

    // Sync: detect if active pdhlbot trade was closed externally (net qty → 0)
    if (_pdhlLiveState.status === 'active' && _pdhlLiveState.trade) {
      const sym = _pdhlLiveState.trade.symbol
      const pos = dayPos.find(p => p.tradingsymbol === sym)
      const net = pos ? pos.day_buy_quantity - pos.day_sell_quantity : 0
      if (net <= 0) {
        // pos.pnl can be 0 for a just-closed position before Kite updates realised; compute from orders as fallback
        let pnl = Math.round(pos?.realised ?? pos?.pnl ?? 0)
        if (pnl === 0 && ordR.status === 'fulfilled') {
          const syOrds  = (ordR.value.data ?? []).filter(o => o.tradingsymbol === sym && o.exchange === 'NFO' && o.status === 'COMPLETE')
          const syBuys  = syOrds.filter(o => o.transaction_type === 'BUY')
          const sySells = syOrds.filter(o => o.transaction_type === 'SELL')
          if (syBuys.length && sySells.length) {
            const syBQty = syBuys.reduce( (s, o) => s + (o.quantity || 0), 0)
            const sySQty = sySells.reduce((s, o) => s + (o.quantity || 0), 0)
            const syAvgB = syBuys.reduce( (s, o) => s + (o.average_price || 0) * (o.quantity || 0), 0) / (syBQty || 1)
            const syAvgS = sySells.reduce((s, o) => s + (o.average_price || 0) * (o.quantity || 0), 0) / (sySQty || 1)
            pnl = Math.round((syAvgS - syAvgB) * Math.min(syBQty, sySQty))
          }
        }
        // Use capital stored in trade, not the query param
        pdhlCloseTradeState(pnl, 'sync', _pdhlLiveState.trade.capital, isExpiry, niftyLtp)
        // Targets are cleared only if no profit target was just hit; on 'sync' close the user decided the exit
        if (_targetLevels.targetIndex != null || _targetLevels.targetExit != null) {
          _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
        }
      }
    }

    // Detect any open NIFTY position when idle OR when disabled (so an existing Kite position can still be tracked/targeted)
    if (_pdhlLiveState.status === 'idle' || _pdhlLiveState.status === 'disabled_profit' || _pdhlLiveState.status === 'disabled_loss') {
      // Exclude positions managed by the Gap&Go system — those are tracked/closed by their own logic
      const _ggActiveSyms = new Set(
        ['placing', 'pending_fill', 'active', 'closing'].includes(_gapGoState.status) && _gapGoState.trade?.symbol
          ? [_gapGoState.trade.symbol]
          : []
      )
      const openP = dayPos.find(p =>
        (p.day_buy_quantity - p.day_sell_quantity) > 0 &&
        !gapgobotSyms.has(p.tradingsymbol) &&
        !_ggActiveSyms.has(p.tradingsymbol)
      )
      if (openP) {
        const net    = openP.day_buy_quantity - openP.day_sell_quantity
        const mType  = openP.tradingsymbol?.slice(-2)
        const isBot  = pdhlbotSyms.has(openP.tradingsymbol)
        const entryNifty = niftyLtp ?? 0
        const isFarSync  = !isBot && pdh != null && pdl != null &&
          Math.abs(entryNifty - pdh) > 5 && Math.abs(entryNifty - pdl) > 5
        // Post-3-SL manual trades default to 15%-loss SL per spec; target/index fields override via _targetLevels
        const isPostSlManual = !isBot && (_pdhlLiveState.slCount ?? 0) >= 3
        const syncSlType = isBot ? slType : (isPostSlManual || isFarSync) ? (isExpiry ? 'pct50' : 'pct15') : 'index'
        const syncLots    = Math.round(net / OPT_LOT)
        // average_buy_price is 0 for NRML positions carried from a previous day; fall back to average_price (net avg) or last_price
        const syncPremium = parseFloat((openP.average_buy_price || openP.average_price || openP.last_price || 0).toFixed(2))
        const syncCapital = syncLots > 0 && syncPremium > 0
          ? Math.round(syncLots * OPT_LOT * syncPremium)
          : capital
        if (!_pdhlLiveState.initialCapital) _pdhlLiveState.initialCapital = syncCapital
        // Capture the most recent completed buy order ID so kiteClosedTrades won't duplicate this trade
        const syncOrdId = ordR.status === 'fulfilled'
          ? [...(ordR.value.data ?? [])]
              .filter(o => o.tradingsymbol === openP.tradingsymbol && o.transaction_type === 'BUY' && o.status === 'COMPLETE')
              .sort((a, b) => (a.order_timestamp > b.order_timestamp ? -1 : 1))[0]?.order_id ?? null
          : null
        _pdhlLiveState.status = 'active'
        _pdhlLiveState.trade  = {
          symbol: openP.tradingsymbol, type: mType,
          product: openP.product ?? null,
          entrySpot: entryNifty,
          strike: 0, lots: syncLots,
          entryPremium: syncPremium,
          lotSize: OPT_LOT,
          slType: syncSlType, capital: syncCapital, source: isBot ? 'auto' : 'manual',
          peakMove: 0, peakProfitPct: 0,
          kiteManagedSl: false,
          slGraceUntil: isBot ? 0 : Date.now() + 30 * 1000,
          orderId: syncOrdId,
          openedAt: new Date(Date.now() + 330 * 60000)
            .toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
        }
        _targetLevels.triggered = false
        // Re-classify any pre-set target values using the trade entry spot as reference
        if (_targetLevels.targetIndex != null || _targetLevels.targetExit != null) {
          const refLtp = entryNifty
          const dir = (val) => val == null ? null
            : (mType === 'CE' ? (val < refLtp ? 'protective' : 'profit') : (val > refLtp ? 'protective' : 'profit'))
          _targetLevels.targetIndexDir = dir(_targetLevels.targetIndex)
          _targetLevels.targetExitDir  = dir(_targetLevels.targetExit)
        }
      }
    }

    // Live premium — fetch first; livePnl computed after lot-add detection so it uses latest state
    let currentPrem = null, livePnl = null
    if (['active', 'pending_fill'].includes(_pdhlLiveState.status) && _pdhlLiveState.trade?.symbol) {
      currentPrem = await pdhlGetOptLtp(_pdhlLiveState.trade.symbol)
    }

    // Detect manually added lots: if Kite net qty > app-tracked qty, recalculate blended entry
    // and update initialCapital (Option A) so the profit lock ladder re-arms from the new baseline.
    if (_pdhlLiveState.status === 'active' && _pdhlLiveState.trade) {
      const _lt = _pdhlLiveState.trade
      const _lp = dayPos.find(p => p.tradingsymbol === _lt.symbol)
      if (_lp && _lp.average_buy_price > 0) {
        const _kiteNet = _lp.day_buy_quantity - _lp.day_sell_quantity
        const _appQty  = _lt.lots * OPT_LOT
        if (_kiteNet > _appQty) {
          const _blended  = parseFloat(_lp.average_buy_price.toFixed(2))
          const _newCap   = parseFloat((_blended * _kiteNet).toFixed(2))
          const _addedCap = Math.max(0, _newCap - _lt.entryPremium * _appQty)
          _pdhlLiveState.trade = {
            ..._lt,
            lots:         _kiteNet / OPT_LOT,
            entryPremium: _blended,
            capital:      _newCap,
            peakCumulPct: -Infinity,
            peakPremPct:  0,
            peakMove:     0,
            fcPeak20:     false,
            fcPeak60:     false,
          }
          _pdhlLiveState.initialCapital   = (_pdhlLiveState.initialCapital ?? _lt.capital) + _addedCap
          _pdhlLiveState.lockProfit       = false
          _pdhlLiveState.indexLockEnabled = false
          console.log(`[pdhl] lot-add: ${_appQty}→${_kiteNet} qty, blended=₹${_blended}, newInitCap=₹${_pdhlLiveState.initialCapital}`)
        }
      }
    }

    // Compute livePnl now — after lot-add so entryPremium and lots reflect any manual additions
    if (currentPrem != null && _pdhlLiveState.trade) {
      const { lots, entryPremium } = _pdhlLiveState.trade
      livePnl = Math.round((currentPrem - entryPremium) * lots * OPT_LOT)
    }

    // Update peak move, peak profit%, peak premium %, and FCE 50% gain flag
    if (_pdhlLiveState.status === 'active' && _pdhlLiveState.trade && niftyLtp) {
      const t    = _pdhlLiveState.trade
      const move = t.type === 'CE' ? niftyLtp - t.entrySpot : t.entrySpot - niftyLtp
      let updated = false
      const upd  = { ...t }
      if (move > (t.peakMove ?? 0))                { upd.peakMove = move; updated = true }
      if (move >= 130 && (t.peakCumulPct ?? 0) >= 0.30 && !_pdhlLiveState.indexLockEnabled) {
        _pdhlLiveState.indexLockEnabled = true
        _pdhlLiveState.lockProfit = false  // index lock takes sole control; % lock disabled
      }
      if (isExpiry && currentPrem && t.entryPremium) {
        const pct = (currentPrem - t.entryPremium) / t.entryPremium
        if (pct > (t.peakProfitPct ?? 0))          { upd.peakProfitPct = pct; updated = true }
      }
      // Track peak premium % for all modes (used by lock-profit)
      if (currentPrem && t.entryPremium) {
        const premPct = (currentPrem - t.entryPremium) / t.entryPremium
        if (premPct > (t.peakPremPct ?? 0))        { upd.peakPremPct = premPct; updated = true }
        if (!_pdhlLiveState.lockProfit && !_pdhlLiveState.indexLockEnabled && premPct >= 0.20) _pdhlLiveState.lockProfit = true
      }
      // Track peak cumulative P&L % (day closed PnL + live PnL) / initial capital — used by % lock-profit
      if (_pdhlLiveState.initialCapital != null && currentPrem != null && t.entryPremium != null) {
        const _livePnl = Math.round((currentPrem - t.entryPremium) * t.lots * OPT_LOT)
        const _cPct    = ((_pdhlLiveState.dayPnl ?? 0) + _livePnl) / _pdhlLiveState.initialCapital
        if (_cPct > (t.peakCumulPct ?? -Infinity)) { upd.peakCumulPct = _cPct; updated = true }
      }
      // FCE: track 20% and 60% gain thresholds within 9:15–9:20 window
      if (t.isFirstCandleException && currentPrem && t.entryPremium && _istMins < 560) {
        if (!t.fcPeak20 && currentPrem >= t.entryPremium * 1.20) { upd.fcPeak20 = true; updated = true }
        if (!t.fcPeak60 && currentPrem >= t.entryPremium * 1.60) { upd.fcPeak60 = true; updated = true }
      }
      if (updated) _pdhlLiveState.trade = upd
    }

    // Auto-close: FCE 30% protection, initial SL, or trailing SL
    if (_pdhlLiveState.status === 'active' && _pdhlLiveState.trade && niftyLtp) {
      const t = _pdhlLiveState.trade

      // Re-check Kite SL every poll (not just when unset) so cancellations are picked up immediately.
      if (t.source === 'manual') {
        const slInfo = pdhlGetKiteSlInfo(ordR, gttR, t.symbol)
        if (slInfo.hasSl !== t.kiteManagedSl || slInfo.triggerPrice !== t.kiteSlTriggerPrice) {
          _pdhlLiveState.trade = { ...t, kiteManagedSl: slInfo.hasSl, kiteSlTriggerPrice: slInfo.triggerPrice, kiteSlType: slInfo.type, kiteSlOrderId: slInfo.orderId }
        }
      }

      const t2        = _pdhlLiveState.trade
      const isManual  = t2.source === 'manual'
      const kiteSl    = isManual && t2.kiteManagedSl
      const inGrace   = isManual && !kiteSl && Date.now() < (t2.slGraceUntil ?? 0)
      const skipAppSl = kiteSl || inGrace

      // FCE exits within 9:15–9:20 window
      const inFceWindow = t2.isFirstCandleException && _istMins >= 555 && _istMins < 560
      const fceTrailHit = !skipAppSl && inFceWindow && t2.fcPeak60
        && currentPrem != null && t2.entryPremium != null && currentPrem < t2.entryPremium * 1.50
      const fceFloorHit = !skipAppSl && inFceWindow && !fceTrailHit && t2.fcPeak20
        && currentPrem != null && t2.entryPremium != null && currentPrem < t2.entryPremium * 1.05

      // Lock-profit floor: FCE trades after 9:20 carry a 5% per-trade premium floor if 20% peaked
      const fceCarriedFloor = (t2.isFirstCandleException && !inFceWindow && t2.fcPeak20) ? 0.05 : null

      // Cumulative P&L %: (day closed PnL + current live PnL) / initial capital
      const _initCap  = _pdhlLiveState.initialCapital ?? capital
      const _cumulPnl = (_pdhlLiveState.dayPnl ?? 0) + (livePnl ?? 0)
      const _cumulPct = _initCap > 0 ? _cumulPnl / _initCap : 0

      // Day P&L gate: retained only for index lock (cumulative % lock is self-gating via peakCumulPct)
      const _pdhlHasPriorLoss = (_pdhlLiveState.tradeHistory ?? []).some(h => (h.closedPnl ?? 0) < 0)
      const _pdhlLockGate = !_pdhlHasPriorLoss || (
        _pdhlLiveState.initialCapital != null && _cumulPnl >= _pdhlLiveState.initialCapital * 0.20
      )

      // Target-aware SL rules — computed early so lock/index-lock can be suppressed by protective targets.
      // • Protective target active (value adverse to trade direction) → suppress SL, trail SL, lock-profit,
      //   and index-lock entirely; user's target levels are the sole exit authority.
      // • Profit target only (all values in winning direction) → force SL to 15% premium loss,
      //   bypass default-mode candle-close SL; lock-profit still active as a floor.
      const hasAnyTarget       = (_targetLevels.targetIndex != null || _targetLevels.targetExit != null)
      const protectiveTargetOn = hasAnyTarget && hasProtectiveTarget()
      const slTradeRef         = (hasAnyTarget && !protectiveTargetOn) ? { ...t2, slType: 'pct15' } : t2

      // Index-based lock: non-expiry only; suppressed when a protective target is active
      const idxLockFloor = (!isExpiry && _pdhlLiveState.indexLockEnabled) ? pdhlIndexLockFloor(t2.peakMove ?? 0) : null
      const indexLockHit = !fceTrailHit && !fceFloorHit && !skipAppSl && !protectiveTargetOn && _pdhlLockGate && idxLockFloor !== null
        && (t2.type === 'CE' ? niftyLtp <= t2.entrySpot + idxLockFloor : niftyLtp >= t2.entrySpot - idxLockFloor)

      // % lock-profit: ladder now based on cumulative P&L % (day PnL + live PnL) / initial capital.
      // FCE carried floor (5%) is per-trade premium-based and handled separately.
      const shouldLock = !fceTrailHit && !fceFloorHit && !indexLockHit && !skipAppSl && !protectiveTargetOn
        && (_pdhlLiveState.lockProfit || fceCarriedFloor !== null)
      const stdFloor   = shouldLock
        ? (isExpiry ? pdhlExpiryLockFloor(t2.peakCumulPct ?? 0) : pdhlLockFloor(t2.peakCumulPct ?? 0))
        : null
      // FCE carried floor fires on per-trade premium drop; main lock fires on cumulative P&L drop
      const fceCarryHit   = shouldLock && fceCarriedFloor !== null && currentPrem != null && t2.entryPremium != null
        && currentPrem <= t2.entryPremium * (1 + fceCarriedFloor)
      const cumulLockHit  = shouldLock && stdFloor !== null && _cumulPct <= stdFloor
      const lockProfitHit = fceCarryHit || cumulLockHit

      const _lastCandleClose = todayCandlesAll.length > 0 ? todayCandlesAll[todayCandlesAll.length - 1][4] : null

      const slHit = (!fceTrailHit && !fceFloorHit && !lockProfitHit && !indexLockHit && !skipAppSl && !protectiveTargetOn)
        ? pdhlSlHitLtp(slTradeRef, niftyLtp, currentPrem)
        : false
      // On expiry, profit exits are handled entirely by the lock-profit ladder above (no index/trail)
      const trailSlHit = (!fceTrailHit && !fceFloorHit && !lockProfitHit && !indexLockHit && !protectiveTargetOn)
        ? (isExpiry ? false : pdhlTrailSlHitNonExpiry(t2, niftyLtp))
        : false

      // Target levels: now fire unobstructed when protectiveTargetOn (lock-profit and index-lock are suppressed above)
      const targetHit = !fceTrailHit && !fceFloorHit && !lockProfitHit && !indexLockHit
        ? checkTargetExit(t2.type, niftyLtp)
        : null

      // Target Mode: exit when cumulative P&L (day closed + live) reaches 8% (or 20% on expiry) of initial capital
      const _tmTargetHit = (_pdhlLiveState.targetMode && _pdhlLiveState.initialCapital != null
          && t2.entryPremium > 0 && currentPrem != null)
        ? (() => {
            const _tmTargetRs = _pdhlLiveState.initialCapital * (isExpiry ? 0.20 : 0.10)
            const _tmNeededRs = _tmTargetRs - (_pdhlLiveState.dayPnl ?? 0)
            if (_tmNeededRs <= 0) return true
            return currentPrem >= t2.entryPremium + _tmNeededRs / (t2.lots * OPT_LOT)
          })()
        : false

      if (_tmTargetHit || targetHit || fceTrailHit || fceFloorHit || lockProfitHit || indexLockHit || slHit || trailSlHit) {
        const reason = _tmTargetHit ? 'tm_target' : targetHit ? 'target_exit' : fceTrailHit ? 'fce_trail' : fceFloorHit ? 'fce_floor' : lockProfitHit ? 'lock_profit' : indexLockHit ? 'index_lock' : slHit ? 'sl' : 'trail_sl'
        _pdhlLiveState.status = 'closing'
        try {
          const { symbol, lots, capital: tradeCap, type: tradeType, product: tradeProduct } = t2
          const _autoExitPos = dayPos.find(p => p.tradingsymbol === symbol)
          const _autoExitQty = _autoExitPos
            ? Math.max(_autoExitPos.day_buy_quantity - _autoExitPos.day_sell_quantity, lots * OPT_LOT)
            : lots * OPT_LOT
          await pdhlSellPosition(symbol, _autoExitQty, isExpiry, tradeProduct ?? null)
          pdhlCloseTradeState(livePnl ?? 0, reason, tradeCap, isExpiry, niftyLtp)

          // FCE bookkeeping — covers both in-window (isFirstCandleException) and carried-past-09:20 (fceOriginated)
          if (t2.isFirstCandleException || t2.fceOriginated) {
            if (reason === 'fce_trail' || reason === 'fce_floor') {
              _pdhlLiveState.fceDone = true  // gain-based exits end FCE; normal trading resumes
            } else if (reason === 'sl' && (livePnl ?? 0) < 0) {
              _pdhlLiveState.fceSlCount = (_pdhlLiveState.fceSlCount ?? 0) + 1
              // On expiry: 1 FCE SL exhausts the full day budget → end FCE immediately
              // Non-expiry: FCE runs up to 2 SLs before ending
              if (isExpiry || _pdhlLiveState.fceSlCount >= 2) _pdhlLiveState.fceDone = true
            }
            // dayProfitBooked is already set/not-set correctly by pdhlCloseTradeState above
            // (fce_floor is excluded from booking; fce_trail and any positive exit book the day)
          }

          // 15% premium gain exit → day done regardless of cumulative capital %
          // target_exit always books the day (user explicitly reached their target)
          if (!_pdhlLiveState.dayProfitBooked && !_pdhlLiveState.targetMode && currentPrem != null && t2.entryPremium != null && t2.entryPremium > 0 && reason !== 'fce_floor') {
            const exitGainPct = (currentPrem - t2.entryPremium) / t2.entryPremium
            if (reason === 'target_exit' || exitGainPct >= 0.15) {
              _pdhlLiveState.dayProfitBooked = true
              _pdhlLiveState.status = 'disabled_profit'
            }
          }
          // Clear target after trade closes
          if (reason === 'target_exit') {
            _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
          }

          if (reason === 'sl' && _pdhlLiveState.enabled && _pdhlLiveState.status === 'idle'
              && !_pdhlLiveState.dayHLFinalArmed
              && _targetLevels.targetIndex == null && _targetLevels.targetExit == null) {
            const inFceWin = !_pdhlLiveState.fceDone && t2.isFirstCandleException && _istMins < 560
            const revType  = tradeType === 'CE' ? 'PE' : 'CE'

            if (!isManual) {
              if (!inFceWin) {
                // Non-FCE: check whether the 45-pt entry SL or the anchor SL fired.
                // 45-pt exit → no immediate reversal; wait for price to return within 10 pts of anchor.
                // Anchor exit  → price crossed PDH/PDL; immediate reversal at LTP.
                if (pdhlIs45ptSl(t2)) {
                  _pdhlLiveState.waitAnchorReturn = {
                    level:         t2.slAnchor ?? t2.entrySpot,
                    nearLevel:     t2.nearLevel ?? (t2.nearHigh ? 'PDH' : 'PDL'),
                    nearHigh:      t2.nearHigh,
                    nearActivated: false,
                  }
                } else {
                  _pdhlLiveState.reverseTrigger = {
                    type: revType, nearHigh: t2.nearHigh, slAnchor: t2.slAnchor,
                  }
                }
              } else {
                // FCE-window reversal with tightened-SL candle confirmation.
                const isTightened = (t2.peakPremPct ?? 0) >= 0.20
                const anchor = t2.slAnchor ?? t2.entrySpot
                const candleConfirms = !isTightened || _lastCandleClose == null || (
                  tradeType === 'PE' ? _lastCandleClose > anchor : _lastCandleClose < anchor
                )
                if (candleConfirms) {
                  _pdhlLiveState.reverseTrigger = { type: revType, isFce: true }
                }
              }
            }
          }
        } catch (e) {
          console.error('[pdhl-live auto-close]', e.message)
          _pdhlLiveState.status = 'active'
        }
      }
    }

    // ── Gap & Go tick ─────────────────────────────────────────────────
    if (pdh && pdl && niftyLtp && _istMins >= 555 && _istMins < 930) {

      // Phase 1: gap detection every second during 9:15–9:30
      if (_istMins < 570 && !_gapGoState.orActivated && !_gapGoState.gapInvalidated) {
        if (!_gapGoState.gapConfirmed) {
          // Track whether price visited below PDH / above PDL before hitting the gap threshold.
          // If it did, PDH/PDL was touched intraday (FCE scenario) — not a true gap open.
          if (niftyLtp < pdh) _gapGoState.gapSeenBelowPDH = true
          if (niftyLtp > pdl) _gapGoState.gapSeenAbovePDL = true
          if      (niftyLtp > pdh * 1.0025 && !_gapGoState.gapSeenBelowPDH) { _gapGoState.gapConfirmed = true; _gapGoState.gapSide = 'up' }
          else if (niftyLtp < pdl * 0.9975 && !_gapGoState.gapSeenAbovePDL) { _gapGoState.gapConfirmed = true; _gapGoState.gapSide = 'down' }
        }
        if (_gapGoState.gapConfirmed) {
          if (_gapGoState.gapSide === 'up'   && niftyLtp <= pdh * 1.001) _gapGoState.gapInvalidated = true
          if (_gapGoState.gapSide === 'down' && niftyLtp >= pdl * 0.999) _gapGoState.gapInvalidated = true
        }
      }

      // Phase 2: activate opening range on first tick at/after 9:30
      if (_istMins >= 570 && !_gapGoState.orActivated && !_gapGoState.dayDone
          && _gapGoState.gapConfirmed && !_gapGoState.gapInvalidated) {
        const stillValid = (_gapGoState.gapSide === 'up'   && niftyLtp > pdh * 1.001)
                        || (_gapGoState.gapSide === 'down' && niftyLtp < pdl * 0.999)
        if (stillValid) {
          const orC = todayCandlesAll.filter(c => { const t = c[0].slice(11, 16); return t >= '09:15' && t < '09:30' })
          if (orC.length >= 3) {
            _gapGoState.orHigh = parseFloat(Math.max(...orC.map(c => c[2])).toFixed(2))
            _gapGoState.orLow  = parseFloat(Math.min(...orC.map(c => c[3])).toFixed(2))
            _gapGoState.orActivated = true
            console.log(`[gap-go] OR activated gapSide=${_gapGoState.gapSide} orH=${_gapGoState.orHigh} orL=${_gapGoState.orLow}`)
          }
        } else {
          _gapGoState.gapInvalidated = true
          console.log('[gap-go] gap closed by 9:30 — invalidated')
        }
      }

      // Phase 3: pending_fill → active (fill confirmed by Kite position)
      if (_gapGoState.status === 'pending_fill' && _gapGoState.trade) {
        const _ggSym = _gapGoState.trade.symbol
        const _ggPos = dayPos.find(p => p.tradingsymbol === _ggSym)
        const _ggNet = _ggPos ? _ggPos.day_buy_quantity - _ggPos.day_sell_quantity : 0
        if (_ggNet > 0) {
          _gapGoState.status = 'active'
          const _ggFill = parseFloat((_ggPos.average_buy_price || _gapGoState.trade.entryPremium).toFixed(2))
          _gapGoState.trade = { ..._gapGoState.trade, entryPremium: _ggFill }
        } else if (_ggPos && _ggNet <= 0) {
          // Order was placed but position is already flat — bought and immediately sold externally
          _gapGoState.trade = null
          _gapGoState.status = 'idle'
          console.log('[gap-go] pending_fill: position already closed externally — resetting to idle')
        }
      }

      // Phase 3b: active trade externally closed (manual sell on Kite)
      if (_gapGoState.status === 'active' && _gapGoState.trade) {
        const _ggSym = _gapGoState.trade.symbol
        const _ggPos = dayPos.find(p => p.tradingsymbol === _ggSym)
        const _ggNet = _ggPos ? _ggPos.day_buy_quantity - _ggPos.day_sell_quantity : 0
        if (_ggNet <= 0) {
          const _ggPnl = Math.round(_ggPos?.pnl || 0)
          _gapGoState.history.push({ ..._gapGoState.trade, closedPnl: _ggPnl, closeReason: 'manual' })
          _gapGoState.trade  = null
          _gapGoState.dayDone = true
          _gapGoState.status  = 'done'
          console.log(`[gap-go] external close detected — marked done (pnl=${_ggPnl})`)
        }
      }

      // Phase 4: active trade — update peakMove, peakPremPct, check SL and lock-profit exit
      if (_gapGoState.status === 'active' && _gapGoState.trade) {
        const _ggt = _gapGoState.trade
        const _ggMove = _ggt.type === 'CE' ? niftyLtp - _ggt.entrySpot : _ggt.entrySpot - niftyLtp
        if (_ggMove > _gapGoState.peakMove) _gapGoState.peakMove = _ggMove

        const _ggKitePos  = dayPos.find(p => p.tradingsymbol === _ggt.symbol)
        const _ggCurrPnl  = _ggKitePos?.pnl ?? 0
        const _ggCurrPrem = _ggKitePos != null && _ggt.entryPremium != null && _ggt.lots != null
          ? parseFloat((_ggt.entryPremium + _ggCurrPnl / (_ggt.lots * OPT_LOT)).toFixed(2))
          : null

        // Update peakPremPct and peakCumulPct
        const _ggHistPnl  = (_gapGoState.history ?? []).reduce((s, h) => s + (h.pnl ?? 0), 0)
        const _ggCapBase  = _gapGoState.initialCap ?? capital
        const _ggCumulPct = _ggCapBase > 0 ? (_ggHistPnl + _ggCurrPnl) / _ggCapBase : 0
        if (_ggCurrPrem != null && _ggt.entryPremium > 0) {
          const _ggPremPct = (_ggCurrPrem - _ggt.entryPremium) / _ggt.entryPremium
          const _ggUpdates = {}
          if (_ggPremPct > (_ggt.peakPremPct ?? 0)) _ggUpdates.peakPremPct = _ggPremPct
          if (_ggCumulPct > (_ggt.peakCumulPct ?? -Infinity)) _ggUpdates.peakCumulPct = _ggCumulPct
          if (Object.keys(_ggUpdates).length) _gapGoState.trade = { ..._ggt, ..._ggUpdates }
          // Auto-enable lockProfit at 20% per-trade premium gain
          if (!_gapGoState.lockProfit && _ggPremPct >= 0.20) _gapGoState.lockProfit = true
        } else if (_ggCumulPct > (_ggt.peakCumulPct ?? -Infinity)) {
          _gapGoState.trade = { ..._ggt, peakCumulPct: _ggCumulPct }
        }
        const _ggt2 = _gapGoState.trade

        if (_ggMove >= 130 && (_ggt2.peakCumulPct ?? 0) >= 0.30 && !_gapGoState.indexLockEnabled) {
          _gapGoState.indexLockEnabled = true
        }

        // Target exit (highest priority)
        let _ggExit = checkTargetExit(_ggt2.type, niftyLtp)

        // Index lock
        if (!_ggExit && _gapGoState.indexLockEnabled) {
          const _ggIdxFloor = pdhlIndexLockFloor(_gapGoState.peakMove)
          if (_ggIdxFloor !== null) {
            const _ggIdxLevel = _ggt2.type === 'CE' ? _ggt2.entrySpot + _ggIdxFloor : _ggt2.entrySpot - _ggIdxFloor
            if (_ggt2.type === 'CE' && niftyLtp <= _ggIdxLevel) _ggExit = 'lock_profit'
            if (_ggt2.type === 'PE' && niftyLtp >= _ggIdxLevel) _ggExit = 'lock_profit'
          }
        }

        // % lock-profit (cumulative ladder) — same rules as PDH/PDL
        if (!_ggExit && _gapGoState.lockProfit) {
          const _ggCumulFloor = pdhlLockFloor(_ggt2.peakCumulPct ?? 0)
          if (_ggCumulFloor !== null && _ggCumulPct <= _ggCumulFloor) _ggExit = 'lock_profit'
        }

        // SL — unified PDH/PDL-style (anchor ± 20 OR entrySpot ± 45, whichever fires first)
        if (!_ggExit && pdhlSlHitLtp(_ggt2, niftyLtp, _ggCurrPrem)) _ggExit = 'sl'

        if (_ggExit) {
          const _ggExitPrem = await pdhlGetOptLtp(_ggt2.symbol)
          const _ggExitPos  = dayPos.find(p => p.tradingsymbol === _ggt2.symbol)
          const _ggNetQty   = _ggExitPos
            ? Math.max(_ggExitPos.day_buy_quantity - _ggExitPos.day_sell_quantity, _ggt2.lots * OPT_LOT)
            : null
          await gapGoClose(_ggExit, _ggExitPrem, isExpiry, _ggNetQty)
        }
      }

      // Phase 5: entry signals (idle + OR active + day not done)
      // Blocked when custom trigger level is in use for the day.
      if (_gapGoState.orActivated && !_gapGoState.dayDone && _gapGoState.status === 'idle'
          && !_pdhlLiveState.customTriggerUsed) {
        if (_gapGoState.reverseNow) {
          // Immediate reversal after SL exit — no candle-close required; use same day anchor
          const { type: _ggRevType, anchor: _ggRevAnchor } = _gapGoState.reverseNow
          _gapGoState.reverseNow = null
          const _ggRevCap  = Math.max(5000, Math.floor(funds.available * 0.30 / 5000) * 5000)
          const _ggRevInfo = await pdhlGetOptionInfo(niftyLtp, _ggRevType, _ggRevCap, 0)
          if (_ggRevInfo) await gapGoPlace(_ggRevType, niftyLtp, _ggRevInfo, _ggRevAnchor, isExpiry)
        } else if (_gapGoState.tradeCount === 0 || _gapGoState.requireCandleClose) {
          // First entry or candle-close re-entry after non-SL exit
          const _ggCC = todayCandlesAll.filter(c => { const t = c[0].slice(11, 16); return t >= '09:30' })
          if (_ggCC.length > 0) {
            const _ggLast = _ggCC[_ggCC.length - 1]
            if (_ggLast[0] !== _gapGoState.lastCandleTime) {
              _gapGoState.lastCandleTime = _ggLast[0]
              const _ggClose = _ggLast[4]
              const _ggHigh  = _ggLast[2]
              const _ggLow   = _ggLast[3]
              let _ggEntType = null, _ggAnchor = null

              if (_gapGoState.tradeCount === 0) {
                // First trade: check both OR levels for breakout or rejection
                if (_ggClose > _gapGoState.orHigh) {
                  _ggEntType = 'CE'; _ggAnchor = _gapGoState.orHigh
                } else if (_ggClose < _gapGoState.orLow) {
                  _ggEntType = 'PE'; _ggAnchor = _gapGoState.orLow
                } else if (_ggHigh >= _gapGoState.orHigh && _ggClose < _gapGoState.orHigh) {
                  // Rejection from ORH — close below ORH after touching it → PE
                  _ggEntType = 'PE'; _ggAnchor = _gapGoState.orHigh
                } else if (_ggLow <= _gapGoState.orLow && _ggClose > _gapGoState.orLow) {
                  // Rejection from ORL — close above ORL after touching it → CE
                  _ggEntType = 'CE'; _ggAnchor = _gapGoState.orLow
                }
                if (_ggEntType) _gapGoState.dayAnchorOrLevel = _ggAnchor === _gapGoState.orHigh ? 'high' : 'low'
              } else {
                // Re-entry after non-SL exit: watch only the same OR level as the first trade
                const _ggAnchorVal = _gapGoState.dayAnchorOrLevel === 'high' ? _gapGoState.orHigh : _gapGoState.orLow
                if (_gapGoState.dayAnchorOrLevel === 'high') {
                  if (_ggClose > _ggAnchorVal) { _ggEntType = 'CE'; _ggAnchor = _ggAnchorVal }
                  else if (_ggHigh >= _ggAnchorVal && _ggClose < _ggAnchorVal) { _ggEntType = 'PE'; _ggAnchor = _ggAnchorVal }
                } else {
                  if (_ggClose < _ggAnchorVal) { _ggEntType = 'PE'; _ggAnchor = _ggAnchorVal }
                  else if (_ggLow <= _ggAnchorVal && _ggClose > _ggAnchorVal) { _ggEntType = 'CE'; _ggAnchor = _ggAnchorVal }
                }
              }

              if (_ggEntType) {
                _gapGoState.requireCandleClose = false
                const _ggCap  = Math.max(5000, Math.floor(funds.available * 0.30 / 5000) * 5000)
                if (!_gapGoState.initialCap) _gapGoState.initialCap = _ggCap
                const _ggInfo = await pdhlGetOptionInfo(niftyLtp, _ggEntType, _ggCap, 0)
                if (_ggInfo) await gapGoPlace(_ggEntType, niftyLtp, _ggInfo, _ggAnchor, isExpiry)
              }
            }
          }
        }
      }
    }
    // ── End Gap & Go ──────────────────────────────────────────────────

    // Range-day detection (default mode only)
    // Phase 1 (9:15–10:15): track whether LTP ever went outside PDH/PDL range.
    if (!_pdhlLiveState.rangeDayConfirmed
        && !_pdhlLiveState.rangeDaySeenOutside && _istMins >= 555 && _istMins < 615
        && niftyLtp && pdh && pdl) {
      if (niftyLtp > pdh || niftyLtp < pdl) {
        _pdhlLiveState.rangeDaySeenOutside = true
        console.log(`[pdhl] range-day breached: LTP=${niftyLtp} vs PDH=${pdh} PDL=${pdl}`)
      }
    }
    // Phase 2 (at 10:15): confirm range day; store opening range (9:15–9:30, first 3 five-min candles).
    if (!_pdhlLiveState.rangeDayConfirmed
        && !_pdhlLiveState.rangeDaySeenOutside && _istMins >= 615 && pdh && pdl
        && todayCandlesAll.length > 0) {
      const _orCandles = todayCandlesAll.filter(c => {
        const t = c[0].slice(11, 16); return t >= '09:15' && t < '09:30'
      })
      if (_orCandles.length >= 3) {
        const _orHigh = parseFloat(Math.max(..._orCandles.map(c => c[2])).toFixed(2))
        const _orLow  = parseFloat(Math.min(..._orCandles.map(c => c[3])).toFixed(2))
        _pdhlLiveState.rangeDayConfirmed = true
        _pdhlLiveState.rangeDayHighLow   = { dayHigh: _orHigh, dayLow: _orLow }
        console.log(`[pdhl] range-day confirmed at 10:15 — orHigh=${_orHigh} orLow=${_orLow} PDH=${pdh} PDL=${pdl}`)
      }
    }

    // Touch detection — sets server-side pendingTrigger with 5s countdown
    const canLimits = ((_pdhlLiveState.slCount ?? 0) < (_pdhlLiveState.targetMode ? 2 : 3) || _pdhlLiveState.dayHLFinalArmed) && !_pdhlLiveState.dayProfitBooked

    // Queued reversals (reverseTrigger / waitAnchorReturn) may fire even past the daily SL limit
    // so that an already-approved reversal isn't silently dropped when canLimits flips false.
    const hasQueuedReversal = !!_pdhlLiveState.reverseTrigger || !!_pdhlLiveState.waitAnchorReturn

    if (_pdhlLiveState.enabled && _pdhlLiveState.status === 'idle' && (!pdh || !pdl)) {
      console.warn(`[pdhl] AUTO ON but PDH/PDL not set — pdh=${pdh} pdl=${pdl}`)
    }
    if (_pdhlLiveState.enabled && _pdhlLiveState.status === 'idle' && pdh && pdl && !canLimits && !hasQueuedReversal) {
      console.log(`[pdhl] touch detection blocked: dayProfitBooked=${_pdhlLiveState.dayProfitBooked} dayPnl=${_pdhlLiveState.dayPnl} lossMode=${_pdhlLiveState.lossMode}`)
    }

    if (_pdhlLiveState.enabled && _pdhlLiveState.status === 'idle' && pdh && pdl && (canLimits || hasQueuedReversal)
        && !_pdhlLiveState.pendingTrigger
        && !['placing','pending_fill','active','closing'].includes(_gapGoState.status)
        && !(_gapGoState.dayDone && _gapGoState.gapConfirmed && !_gapGoState.gapInvalidated && !_pdhlLiveState.dayHLFinalArmed)) {
      let touchInfo = null
      const customTriggerLevel = _pdhlLiveState.customTriggerLevel

      // Auto-disable FCE after 9:20 IST (first 5 minutes only)
      if (_pdhlLiveState.firstCandleException && !_pdhlLiveState.fceDone && _istMins >= 560) {
        _pdhlLiveState.fceDone   = true
        _pdhlLiveState.fceTouched = null
      }

      // 0. FCE — LTP-based touch+direction detection during 9:15–9:20 (every 1 second)
      // If customTriggerLevel is set, watches that level instead of PDH/PDL.
      // Direction: first 10-pt move from touched level → CE if up, PE if down.
      if (_pdhlLiveState.firstCandleException && !_pdhlLiveState.fceDone
          && _istMins >= 555 && _istMins < 560 && niftyLtp && pdh && pdl) {
        const _fceCustom = customTriggerLevel
        if (!_pdhlLiveState.fceTouched) {
          if (_fceCustom != null) {
            // Custom level: touch when LTP within 2 pts (no gap guard — user chose the level)
            if (Math.abs(niftyLtp - _fceCustom) <= 2)
              _pdhlLiveState.fceTouched = { level: _fceCustom, side: 'Custom' }
          } else {
            // PDH/PDL: approach-from-other-side guard prevents gap-open false triggers
            if (niftyLtp < pdh) _pdhlLiveState.fceSeenBelowPDH = true
            if (niftyLtp > pdl) _pdhlLiveState.fceSeenAbovePDL = true
            if (niftyLtp >= pdh && _pdhlLiveState.fceSeenBelowPDH)
              _pdhlLiveState.fceTouched = { level: pdh, side: 'PDH' }
            else if (niftyLtp <= pdl && _pdhlLiveState.fceSeenAbovePDL)
              _pdhlLiveState.fceTouched = { level: pdl, side: 'PDL' }
          }
        } else if (_pdhlLiveState.fceTouched && !touchInfo) {
          const { level, side } = _pdhlLiveState.fceTouched
          const movedUp = niftyLtp >= level + 10
          const movedDn = niftyLtp <= level - 10
          if (movedUp || movedDn) {
            // Direction: first 10-pt move from touched level (same rule for PDH/PDL/Custom)
            const type = movedUp ? 'CE' : 'PE'
            // FCE uses current LTP as entry spot and SL anchor (not PDH/PDL/Custom).
            // SL = LTP ± 20 pts, detected immediately on every LTP poll (pdhlSlHit, not candle-close).
            const info = await pdhlGetOptionInfo(niftyLtp, type, capital, otm, fixedLots)
            if (info) {
              touchInfo = {
                type, level: niftyLtp, nearLevel: side, candleTime: 'fce',
                isFirstCandleException: true, slAnchor: niftyLtp,
                // nearHigh intentionally omitted — keeps SL as pdhlSlHit (LTP-based, immediate)
                ...info,
              }
              if (!_pdhlLiveState.firstTouchedLevel) _pdhlLiveState.firstTouchedLevel = side
              if (side === 'Custom') _pdhlLiveState.customTriggerUsed = true
              _pdhlLiveState.fceTouched = null  // reset so another touch can trigger after SL reversal
            }
          }
        }
      }

      // 1. Reverse trade after anchor-SL (default mode) — fires immediately at current LTP.
      // SL is LTP-based (pdhlSlHitLtp); reversal enters at the next poll after the SL poll.
      if (!touchInfo && _pdhlLiveState.reverseTrigger && niftyLtp
          && _targetLevels.targetIndex == null && _targetLevels.targetExit == null) {
        const { type, isFce, nearHigh: revNearHigh, slAnchor: revSlAnchor } = _pdhlLiveState.reverseTrigger
        const isDefRev = revNearHigh !== undefined
        const _slCnt   = _pdhlLiveState.slCount ?? 0
        const _effCap = _pdhlLiveState.reducingCapital ? capital * capMultiplier(_slCnt) : capital
        const info = await pdhlGetOptionInfo(niftyLtp, type, _effCap, otm, fixedLots)
        if (info) {
          touchInfo = {
            type, level: niftyLtp,
            nearLevel: isFce ? _pdhlLiveState.fceTouched?.side ?? 'Reverse' : 'Reverse',
            candleClose: null, candleColor: null, candleTime: 'reverse',
            isReverse: true, ...info,
            ...(isFce  ? { isFirstCandleException: true, slAnchor: niftyLtp } : {}),
            ...(isDefRev ? { slAnchor: revSlAnchor, nearHigh: revNearHigh } : {}),
          }
          _pdhlLiveState.reverseTrigger = null
        }
      }

      // 1a. Wait-for-anchor-return (default mode only, after 45-pt SL exit)
      // Phase 1 (LTP): when LTP returns within 10 pts of anchor, set nearActivated.
      // Phase 2 (candle): once nearActivated, fire when a candle CLOSES spanning the anchor level.
      if (!touchInfo && _pdhlLiveState.waitAnchorReturn && niftyLtp
          && _targetLevels.targetIndex == null && _targetLevels.targetExit == null) {
        const war = _pdhlLiveState.waitAnchorReturn
        if (!war.nearActivated && Math.abs(niftyLtp - war.level) <= 10) {
          // Record the last completed candle at the moment LTP enters the zone.
          // Section 1a only fires on candles that CLOSE after this point, enforcing
          // "wait till candle close" per spec (not a stale pre-activation candle).
          const _activationCandle = todayCandlesAll.length > 0
            ? todayCandlesAll[todayCandlesAll.length - 1][0]
            : null
          _pdhlLiveState.waitAnchorReturn = { ...war, nearActivated: true, nearActivatedCandle: _activationCandle }
          console.log(`[pdhl] anchor-return: LTP=${niftyLtp} within 10pts of anchor=${war.level} → nearActivated`)
        }
        const warNow = _pdhlLiveState.waitAnchorReturn
        if (warNow.nearActivated && todayCandlesAll.length > 0) {
          const lastC = todayCandlesAll[todayCandlesAll.length - 1]
          if (lastC && lastC[0] !== _pdhlLiveState.lastTrigCandle
              && lastC[0] > (warNow.nearActivatedCandle ?? '')) {
            const cHigh = lastC[2], cLow = lastC[3], cClose = lastC[4]
            if (cHigh >= warNow.level && cLow <= warNow.level) {
              const type = cClose >= warNow.level ? 'CE' : 'PE'
              const _slCntWAR  = _pdhlLiveState.slCount ?? 0
              const _effCapWAR = _pdhlLiveState.reducingCapital ? capital * capMultiplier(_slCntWAR) : capital
              const info = await pdhlGetOptionInfo(cClose, type, _effCapWAR, otm, fixedLots)
              if (info) {
                touchInfo = {
                  type, level: cClose, nearLevel: warNow.nearLevel, candleClose: cClose, candleTime: lastC[0],
                  slAnchor: warNow.level,
                  nearHigh: warNow.nearHigh,
                  ...info,
                }
                _pdhlLiveState.lastTrigCandle  = lastC[0]
                _pdhlLiveState.waitAnchorReturn = null
                console.log(`[pdhl] anchor-return: anchor=${warNow.level} candle spans → ${type} ${info.symbol}`)
              }
            }
          }
        }
      }

      // 1.6. Day H/L near-zone activation (LTP, sets dayHLNearLevel)
      // When dayHLWait is active and LTP enters within 25 pts of DayHigh or DayLow,
      // record the touched level so section 2 can gate on a candle-close outside the zone.
      if (!touchInfo && _pdhlLiveState.dayHLWait && niftyLtp
          && !_pdhlLiveState.dayHLNearLevel) {
        const { dayHigh, dayLow } = _pdhlLiveState.dayHLWait
        if (niftyLtp >= dayHigh - 25) {
          _pdhlLiveState.dayHLNearLevel = { level: dayHigh, side: 'high' }
          console.log(`[pdhl] dayHL near-zone: LTP=${niftyLtp} within 25pts of DayHigh=${dayHigh}`)
        } else if (niftyLtp <= dayLow + 25) {
          _pdhlLiveState.dayHLNearLevel = { level: dayLow, side: 'low' }
          console.log(`[pdhl] dayHL near-zone: LTP=${niftyLtp} within 25pts of DayLow=${dayLow}`)
        }
      }

      // 1.7. Day H/L final 4th-trade near-zone (20 pts): arms candle-close entry after 3 SLs
      // Once LTP enters 20 pts of today's DayHigh or DayLow, section 2.6 watches for candle close past that level.
      if (!touchInfo && _pdhlLiveState.dayHLFinalArmed && niftyLtp && todayCandlesAll.length > 0
          && !_pdhlLiveState.dayHLFinalNear) {
        const _fDayH = parseFloat(Math.max(...todayCandlesAll.map(c => c[2])).toFixed(2))
        const _fDayL = parseFloat(Math.min(...todayCandlesAll.map(c => c[3])).toFixed(2))
        if (niftyLtp >= _fDayH - 20) {
          _pdhlLiveState.dayHLFinalNear = { side: 'high', level: _fDayH }
          console.log(`[pdhl] dayHLFinal near-zone HIGH: LTP=${niftyLtp} within 20pts of DayHigh=${_fDayH}`)
        } else if (niftyLtp <= _fDayL + 20) {
          _pdhlLiveState.dayHLFinalNear = { side: 'low', level: _fDayL }
          console.log(`[pdhl] dayHLFinal near-zone LOW: LTP=${niftyLtp} within 20pts of DayLow=${_fDayL}`)
        }
      }

      // 2.0. Custom trigger level — user-defined candle-close entry (fires before PDH/PDL/ORH/ORL)
      // Locks the day once triggered; PDH/PDL/range/gap detection blocked while this is active.
      if (!touchInfo && !_pdhlLiveState.waitAnchorReturn
          && customTriggerLevel != null && !_pdhlLiveState.customTriggerUsed
          && !_pdhlLiveState.firstTouchedLevel && _pdhlLiveState.rangeDayFirstTrigger == null
          && _gapGoState.tradeCount === 0
          && todayCandlesAll.length > 0) {
        const lastC = todayCandlesAll[todayCandlesAll.length - 1]
        if (lastC && lastC[0] !== _pdhlLiveState.lastTrigCandle) {
          const cHigh = lastC[2], cLow = lastC[3], cClose = lastC[4]
          const touched = cHigh >= customTriggerLevel && cLow <= customTriggerLevel
          if (touched) {
            const type     = cClose >= customTriggerLevel ? 'CE' : 'PE'
            const _slCntC  = _pdhlLiveState.slCount ?? 0
            const _effCapC = _pdhlLiveState.reducingCapital ? capital * capMultiplier(_slCntC) : capital
            const info = await pdhlGetOptionInfo(cClose, type, _effCapC, otm, fixedLots)
            if (info) {
              touchInfo = {
                type, level: cClose, nearLevel: 'Custom', candleClose: cClose, candleTime: lastC[0],
                slAnchor: customTriggerLevel,
                nearHigh: type === 'CE',
                ...info,
              }
              _pdhlLiveState.lastTrigCandle    = lastC[0]
              _pdhlLiveState.customTriggerUsed = true
              _pdhlLiveState.firstTouchedLevel = 'Custom'
              console.log(`[pdhl] custom-level touch+close: level=${customTriggerLevel} cClose=${cClose} → ${type} ${info.symbol}`)
            }
          }
        }
      }

      // 2. Default mode: candle-close detection (mirrors optSimDay logic)
      // - Skipped when waitAnchorReturn is active (section 1a handles re-entry).
      // - Skipped on range days (section 2.5 handles all range-day entries via ORH/ORL/PDH/PDL).
      // - Blocked when custom trigger level is in use for the day.
      // - Day H/L mode: LTP must first enter the 25-pt near zone (dayHLNearLevel, set in 1.6).
      //   Once in zone: fire when candle close is >25 pts AWAY from the Day H/L level.
      // - Normal PDH/PDL: candle range must span the level; direction from close vs level.
      //   SL anchored to watch level; lock to first-touched level once set.
      if (!touchInfo && !_pdhlLiveState.waitAnchorReturn
          && !_pdhlLiveState.rangeDayConfirmed
          && !_pdhlLiveState.customTriggerUsed
          && todayCandlesAll.length > 0 && pdh && pdl) {
        const lastC = todayCandlesAll[todayCandlesAll.length - 1]

        if (lastC && lastC[0] !== _pdhlLiveState.lastTrigCandle) {
          const _wHL = _pdhlLiveState.dayHLWait

          if (_wHL && !_pdhlLiveState.dayHLNearLevel) {
            // LTP hasn't reached the 25-pt zone yet — no candle trigger
          } else {
            const cHigh = lastC[2], cLow = lastC[3], cClose = lastC[4]
            let type = null, level = null, nearLevel = null, slAnchorLevel = null

            if (_wHL && _pdhlLiveState.dayHLNearLevel) {
              // Day H/L candle-close: fire when close exits the 25-pt zone around the near level
              const { level: zoneLevel, side } = _pdhlLiveState.dayHLNearLevel
              const closeAbove = cClose > zoneLevel + 25
              const closeBelow = cClose < zoneLevel - 25
              if (closeAbove || closeBelow) {
                type          = closeAbove ? 'CE' : 'PE'
                level         = cClose
                nearLevel     = side === 'high' ? 'DayHigh' : 'DayLow'
                slAnchorLevel = zoneLevel
              }
            } else {
              // Normal PDH/PDL candle-span detection
              const touchedHigh = cHigh >= pdh && cLow <= pdh
              const touchedLow  = cLow  <= pdl && cHigh >= pdl
              const _ftl        = _pdhlLiveState.firstTouchedLevel
              const _skipHigh   = touchedHigh && _ftl && _ftl !== 'PDH'
              const _skipLow    = touchedLow  && _ftl && _ftl !== 'PDL'
              if (!_skipHigh && !_skipLow) {
                if      (touchedHigh) { type = cClose >= pdh ? 'CE' : 'PE'; level = cClose; nearLevel = 'PDH'; slAnchorLevel = pdh }
                else if (touchedLow)  { type = cClose <= pdl ? 'PE' : 'CE'; level = cClose; nearLevel = 'PDL'; slAnchorLevel = pdl }
              }
            }

            if (type) {
              const _slCntDef  = _pdhlLiveState.slCount ?? 0
              const _effCapDef = _pdhlLiveState.reducingCapital ? capital * capMultiplier(_slCntDef) : capital
              const info = await pdhlGetOptionInfo(level, type, _effCapDef, otm, fixedLots)
              if (info) {
                touchInfo = {
                  type, level, nearLevel, candleClose: cClose, candleTime: lastC[0],
                  slAnchor: slAnchorLevel,
                  nearHigh: nearLevel === 'PDH' || nearLevel === 'DayHigh',
                  ...(_wHL ? { isDayHL: true } : {}),
                  ...info,
                }
                _pdhlLiveState.lastTrigCandle = lastC[0]
                if (_wHL) {
                  _pdhlLiveState.dayHLWait      = null
                  _pdhlLiveState.dayHLNearLevel = null
                }
                if (!_wHL && !_pdhlLiveState.firstTouchedLevel) _pdhlLiveState.firstTouchedLevel = nearLevel
                console.log(`[pdhl] default touch+close: ${nearLevel}=${slAnchorLevel} cClose=${cClose} → ${type} ${info.symbol}`)
              } else {
                console.warn(`[pdhl] default touch+close: pdhlGetOptionInfo null for ${type} level=${level}`)
              }
            } else if (!_wHL) {
              console.log(`[pdhl] default touch+close: no trigger — cHigh=${cHigh} cLow=${cLow} cClose=${cClose} vs PDH=${pdh} PDL=${pdl}`)
            }
          }
        }
      }

      // 2.5. Range-day candle-close detection (default mode only, after 10:15 AM)
      // After range day confirmed: watch PDH/PDL (priority) OR ORH/ORL for candle-close entry.
      // After first trade fires, only the SAME specific level triggers future entries for the day.
      // Blocked when custom trigger level is in use for the day.
      if (!touchInfo && _pdhlLiveState.rangeDayConfirmed
          && !_pdhlLiveState.waitAnchorReturn
          && !_pdhlLiveState.customTriggerUsed
          && _istMins >= 615 && todayCandlesAll.length > 0) {
        const { dayHigh: orHigh, dayLow: orLow } = _pdhlLiveState.rangeDayHighLow
        const _rdFirstTrig = _pdhlLiveState.rangeDayFirstTrigger  // null | 'PDH'|'PDL'|'DayHigh'|'DayLow'
        const lastC = todayCandlesAll[todayCandlesAll.length - 1]
        if (lastC && lastC[0] !== _pdhlLiveState.lastTrigCandle) {
          const cHigh = lastC[2], cLow = lastC[3], cClose = lastC[4]
          let type = null, level = null, nearLevel = null, slAnchorLevel = null
          // Allow only the first-triggered level on subsequent entries; null means first trade
          if      (cHigh >= pdh    && (!_rdFirstTrig || _rdFirstTrig === 'PDH'))     { type = cClose >= pdh    ? 'CE' : 'PE'; level = cClose; nearLevel = 'PDH';     slAnchorLevel = pdh    }
          else if (cLow  <= pdl    && (!_rdFirstTrig || _rdFirstTrig === 'PDL'))     { type = cClose <= pdl    ? 'PE' : 'CE'; level = cClose; nearLevel = 'PDL';     slAnchorLevel = pdl    }
          else if (cHigh >= orHigh && (!_rdFirstTrig || _rdFirstTrig === 'DayHigh')) { type = cClose >= orHigh ? 'CE' : 'PE'; level = cClose; nearLevel = 'DayHigh'; slAnchorLevel = orHigh }
          else if (cLow  <= orLow  && (!_rdFirstTrig || _rdFirstTrig === 'DayLow'))  { type = cClose <= orLow  ? 'PE' : 'CE'; level = cClose; nearLevel = 'DayLow';  slAnchorLevel = orLow  }
          if (type) {
            const _slCntRD  = _pdhlLiveState.slCount ?? 0
            const _effCapRD = _pdhlLiveState.reducingCapital ? capital * capMultiplier(_slCntRD) : capital
            const info = await pdhlGetOptionInfo(level, type, _effCapRD, otm, fixedLots)
            if (info) {
              touchInfo = {
                type, level, nearLevel, candleClose: cClose, candleTime: lastC[0],
                slAnchor: slAnchorLevel,
                nearHigh: nearLevel === 'DayHigh' || nearLevel === 'PDH',
                isDayHL: true,
                ...info,
              }
              _pdhlLiveState.lastTrigCandle = lastC[0]
              if (!_rdFirstTrig) _pdhlLiveState.rangeDayFirstTrigger = nearLevel
              console.log(`[pdhl] range-day: ${nearLevel}=${slAnchorLevel} cClose=${cClose} → ${type} ${info.symbol}`)
            }
          }
        }
      }

      // 2.6. Day H/L 4th-and-final trade: candle close past today's DayHigh or DayLow
      // Fires after 3 SLs (all day types) once LTP has entered the 20-pt near-zone (section 1.7).
      // SL is placed at entry spot ± 25 points (slType 'entry25'). Day done after this trade exits.
      if (!touchInfo && _pdhlLiveState.dayHLFinalArmed && _pdhlLiveState.dayHLFinalNear
          && todayCandlesAll.length > 0) {
        const lastC = todayCandlesAll[todayCandlesAll.length - 1]
        if (lastC && lastC[0] !== _pdhlLiveState.lastTrigCandle) {
          const { side } = _pdhlLiveState.dayHLFinalNear
          const _fDayH = parseFloat(Math.max(...todayCandlesAll.map(c => c[2])).toFixed(2))
          const _fDayL = parseFloat(Math.min(...todayCandlesAll.map(c => c[3])).toFixed(2))
          const cHigh = lastC[2], cLow = lastC[3], cClose = lastC[4]
          let type = null, nearLevel = null, refLevel = null
          if (side === 'high' && cHigh >= _fDayH && cClose > _fDayH) {
            type = 'CE'; nearLevel = 'DayHigh'; refLevel = _fDayH
          } else if (side === 'low' && cLow <= _fDayL && cClose < _fDayL) {
            type = 'PE'; nearLevel = 'DayLow'; refLevel = _fDayL
          }
          if (type) {
            const info = await pdhlGetOptionInfo(niftyLtp, type, capital, otm, fixedLots)
            if (info) {
              touchInfo = {
                type, level: niftyLtp, nearLevel, candleClose: cClose, candleTime: lastC[0],
                slAnchor: niftyLtp,  // anchor = entry spot → entry25 SL fires at entrySpot±25
                nearHigh: type === 'CE',
                isDayHLFinal: true,
                ...info,
              }
              _pdhlLiveState.lastTrigCandle = lastC[0]
              _pdhlLiveState.dayHLFinalNear = null  // consumed on trigger
              console.log(`[pdhl] dayHLFinal candle: ${nearLevel}=${refLevel} cClose=${cClose} → ${type} ${info.symbol}`)
            }
          }
        }
      }

      // Set pending trigger — FCE and reverses fire immediately (0ms), candle-close entries wait 5s
      if (touchInfo) {
        if (_pdhlPendingTimer) clearTimeout(_pdhlPendingTimer)
        const isFce          = !!touchInfo.isFirstCandleException
        const isTW           = !!touchInfo.isTouchWindow
        const isRev          = !!touchInfo.isReverse
        const isDayHLFinal   = !!touchInfo.isDayHLFinal
        const delay          = (isFce || isTW || isRev) ? 0 : 5000
        const _ptCap = _pdhlLiveState.targetMode
          ? Math.max(5000, Math.floor(funds.available * 0.30 / 5000) * 5000)
          : capital
        _pdhlLiveState.pendingTrigger = {
          touchInfo, capital: _ptCap,
          slType: isDayHLFinal ? 'entry25' : (isFce || isTW) ? 'index' : slType,
          expiresAt: Date.now() + delay, fixedLots: fixedLots ?? null,
          ...(isFce ? { isFce: true } : {}),
        }
        _pdhlPendingTimer = setTimeout(pdhlAutoPlace, delay)
      }
    }

    // Derive completed trades from Kite orders that the server never tracked
    // (covers: trades placed+closed entirely via Kite app, server restarts mid-day, multiple trades in same symbol)
    // Use order-ID dedup (not symbol-level) so a second trade in the same symbol still shows up.
    const serverTrackedOrderIds = new Set([
      ..._pdhlLiveState.tradeHistory.filter(t => t.orderId).map(t => t.orderId),
      ...(_pdhlLiveState.trade?.orderId ? [_pdhlLiveState.trade.orderId] : []),
    ])

    const kiteClosedTrades = []
    if (ordR.status === 'fulfilled') {
      const nfoOrds = (ordR.value.data ?? []).filter(o =>
        o.exchange === 'NFO' &&
        o.tradingsymbol?.startsWith('NIFTY') &&
        (o.tradingsymbol.endsWith('CE') || o.tradingsymbol.endsWith('PE')) &&
        o.status === 'COMPLETE'
      )
      const bySymbol = {}
      for (const o of nfoOrds) {
        if (!bySymbol[o.tradingsymbol]) bySymbol[o.tradingsymbol] = { buys: [], sells: [] }
        if (o.transaction_type === 'BUY')  bySymbol[o.tradingsymbol].buys.push(o)
        if (o.transaction_type === 'SELL') bySymbol[o.tradingsymbol].sells.push(o)
      }
      const fmtOrdTime = ts => {
        if (!ts) return '—'
        try {
          const d = new Date(String(ts).replace(' ', 'T') + '+05:30')
          return d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
        } catch { return '—' }
      }
      for (const [sym, { buys, sells }] of Object.entries(bySymbol)) {
        if (!buys.length || !sells.length)  continue  // still open or exit not found
        // Skip if the buy order was placed/tracked by the server (by order ID — allows multiple trades per symbol)
        if (buys.some(o => serverTrackedOrderIds.has(o.order_id))) continue
        const totalBuyQty  = buys.reduce((s, o) => s + (o.quantity || 0), 0)
        const totalSellQty = sells.reduce((s, o) => s + (o.quantity || 0), 0)
        const avgBuy  = buys.reduce((s, o)  => s + (o.average_price || 0) * (o.quantity || 0), 0) / (totalBuyQty  || 1)
        const avgSell = sells.reduce((s, o) => s + (o.average_price || 0) * (o.quantity || 0), 0) / (totalSellQty || 1)
        const filledQty = Math.min(totalBuyQty, totalSellQty)
        const closedPnl = Math.round((avgSell - avgBuy) * filledQty)
        buys.sort( (a, b) => (a.order_timestamp < b.order_timestamp ? -1 : 1))
        sells.sort((a, b) => (a.order_timestamp > b.order_timestamp ? -1 : 1))
        // Determine close reason: for gapgobot trades look up the Gap&Go history entry
        const isGgBot    = buys.some(o => o.tag === 'gapgobot')
        const ggHistEntry = isGgBot
          ? (_gapGoState.history ?? []).find(h => h.symbol === sym)
          : null
        const closeReason = ggHistEntry
          ? ggHistEntry.reason
          : (isGgBot ? 'gg_auto' : 'manual')
        const closeReasonLabel = ggHistEntry
          ? (ggHistEntry.reason === 'sl'          ? 'Stop Loss'
            : ggHistEntry.reason === 'lock_profit' ? 'Profit lock'
            : ggHistEntry.reason === 'target_exit' ? 'Target hit'
            : (ggHistEntry.reason ?? 'Auto close').replace(/_/g, ' '))
          : (isGgBot ? 'Auto (Gap & Go)' : 'Manual close')
        kiteClosedTrades.push({
          symbol:       sym,
          type:         sym.slice(-2),
          lots:         Math.round(filledQty / OPT_LOT),
          lotSize:      OPT_LOT,
          entryPremium: parseFloat(avgBuy.toFixed(2)),
          openedAt:     fmtOrdTime(buys[0]?.order_timestamp),
          closedPnl,
          closedAt:     fmtOrdTime(sells[0]?.order_timestamp),
          closeReason,
          closeReasonLabel,
          source:    isGgBot ? 'auto' : 'manual',
          _fromKite: true,
        })
      }
      // Sort kite trades oldest-first (by openedAt string — HH:MM sorts correctly within a day)
      kiteClosedTrades.sort((a, b) => (a.openedAt < b.openedAt ? -1 : 1))
    }

    // Merge: kite-derived first (oldest), server-tracked after (also oldest-first push order)
    const mergedHistory = [...kiteClosedTrades, ..._pdhlLiveState.tradeHistory]

    return res.json({
      connected: true, today, pdh, pdl, niftyLtp, funds, isExpiry,
      enabled:    _pdhlLiveState.enabled,
      status:     _pdhlLiveState.status,
      trade:      _pdhlLiveState.trade
        ? { ..._pdhlLiveState.trade, currentPremium: currentPrem, pnl: livePnl }
        : null,
      pendingTrigger: _pdhlLiveState.pendingTrigger
        ? { touchInfo: _pdhlLiveState.pendingTrigger.touchInfo, expiresAt: _pdhlLiveState.pendingTrigger.expiresAt }
        : null,
      dayPnl:           _pdhlLiveState.dayPnl,
      kiteDayPnl:       kiteDayPnl,
      dayTrades:        _pdhlLiveState.dayTrades,
      dayProfitBooked:  _pdhlLiveState.dayProfitBooked,
      initialCapital:   _pdhlLiveState.initialCapital ?? null,
      slCount:          _pdhlLiveState.slCount ?? 0,
      pdhTouchWindow:   _pdhlLiveState.pdhTouchWindow ?? null,
      tradeHistory:     mergedHistory,
      riskRulesEnabled: _pdhlLiveState.riskRulesEnabled,
      lossMode:         _pdhlLiveState.lossMode,
      applyOnExpiry:    _pdhlLiveState.applyOnExpiry,
      slCountPre:       _pdhlLiveState.slCountPre,
      slCountPost:      _pdhlLiveState.slCountPost,
      reducingCapital:      _pdhlLiveState.reducingCapital,
      firstCandleException: _pdhlLiveState.firstCandleException,
      fceSlCount:           _pdhlLiveState.fceSlCount ?? 0,
      fceDone:              _pdhlLiveState.fceDone ?? false,
      lockProfit:           _pdhlLiveState.lockProfit ?? true,
      indexLockEnabled:     _pdhlLiveState.indexLockEnabled ?? false,
      targetMode:           _pdhlLiveState.targetMode ?? false,
      suggestedLots:        _suggestedLotsCache.lots,
      dayHLWait:            _pdhlLiveState.dayHLWait ?? null,
      waitAnchorReturn:     _pdhlLiveState.waitAnchorReturn ?? null,
      dayHLNearLevel:       _pdhlLiveState.dayHLNearLevel ?? null,
      dayHLFinalArmed:      _pdhlLiveState.dayHLFinalArmed ?? false,
      dayHLFinalNear:       _pdhlLiveState.dayHLFinalNear  ?? null,
      dayHLFinalUsed:       _pdhlLiveState.dayHLFinalUsed  ?? false,
      rangeDayConfirmed:    _pdhlLiveState.rangeDayConfirmed ?? false,
      rangeDayHighLow:      _pdhlLiveState.rangeDayHighLow ?? null,
      rangeDaySlCount:      0,
      rangeDayPaused:       false,
      rangeDayResume:       false,
      rangeDayDone:         false,
      gapGo: {
        gapSide:        _gapGoState.gapSide,
        gapConfirmed:   _gapGoState.gapConfirmed,
        gapInvalidated: _gapGoState.gapInvalidated,
        orHigh:         _gapGoState.orHigh,
        orLow:          _gapGoState.orLow,
        orActivated:    _gapGoState.orActivated,
        status:         _gapGoState.status,
        trade:          _gapGoState.trade,
        peakMove:       _gapGoState.peakMove,
        exitCount:      _gapGoState.exitCount,
        slCount:        _gapGoState.slCount,
        dayDone:        _gapGoState.dayDone,
        history:        _gapGoState.history,
      },
      targetLevels: {
        targetIndex: _targetLevels.targetIndex,
        targetExit:  _targetLevels.targetExit,
        triggered:   _targetLevels.triggered,
      },
      customTriggerLevel:  _pdhlLiveState.customTriggerLevel  ?? null,
      customTriggerUsed:   _pdhlLiveState.customTriggerUsed   ?? false,
    })
  } catch (e) {
    console.error('[pdhl-state]', e.message)
    res.status(500).json({ connected: true, error: e.message })
  }
})

// ── POST /api/live/pdhl-enable ───────────────────────────────────────
app.post('/api/live/pdhl-enable', (req, res) => {
  if (req.body.enabled !== undefined) _pdhlLiveState.enabled = !!req.body.enabled
  if (req.body.riskRulesEnabled !== undefined) _pdhlLiveState.riskRulesEnabled = !!req.body.riskRulesEnabled
  if ([1, 2].includes(req.body.lossMode)) _pdhlLiveState.lossMode = req.body.lossMode
  if (req.body.applyOnExpiry !== undefined) _pdhlLiveState.applyOnExpiry = !!req.body.applyOnExpiry
  if (req.body.reducingCapital !== undefined) _pdhlLiveState.reducingCapital = !!req.body.reducingCapital
  if (req.body.firstCandleException !== undefined) {
    // FCE cannot be turned off while target mode is active
    if (!_pdhlLiveState.targetMode || !!req.body.firstCandleException)
      _pdhlLiveState.firstCandleException = !!req.body.firstCandleException
  }
  if (req.body.lockProfit !== undefined) _pdhlLiveState.lockProfit = !!req.body.lockProfit
  if (req.body.indexLockEnabled !== undefined) _pdhlLiveState.indexLockEnabled = !!req.body.indexLockEnabled
  if (req.body.targetMode !== undefined) {
    _pdhlLiveState.targetMode = !!req.body.targetMode
    if (_pdhlLiveState.targetMode) _pdhlLiveState.firstCandleException = true
  }
  res.json({
    ok: true,
    enabled:              _pdhlLiveState.enabled,
    riskRulesEnabled:     _pdhlLiveState.riskRulesEnabled,
    lossMode:             _pdhlLiveState.lossMode,
    applyOnExpiry:        _pdhlLiveState.applyOnExpiry,
    reducingCapital:      _pdhlLiveState.reducingCapital,
    firstCandleException: _pdhlLiveState.firstCandleException,
    lockProfit:           _pdhlLiveState.lockProfit,
    indexLockEnabled:     _pdhlLiveState.indexLockEnabled,
    targetMode:           _pdhlLiveState.targetMode,
  })
})

// ── POST /api/live/pdhl-custom-level ─────────────────────────────────
// Set or clear the custom trigger level.
// Clearing resets all detection state so fresh candle must touch PDH/PDL/ORH/ORL anew.
app.post('/api/live/pdhl-custom-level', (req, res) => {
  const { level } = req.body
  if (level == null || level === '') {
    _pdhlLiveState.customTriggerLevel = null
    _pdhlLiveState.customTriggerUsed  = false
    _pdhlLiveState.lastTrigCandle     = null
    _pdhlLiveState.firstTouchedLevel  = null
    _pdhlLiveState.pdhTouchWindow     = null
    _pdhlLiveState.waitAnchorReturn   = null
    _pdhlLiveState.reverseTrigger     = null
    _pdhlLiveState.pendingTrigger     = null
    if (_pdhlPendingTimer) { clearTimeout(_pdhlPendingTimer); _pdhlPendingTimer = null }
    savePdhlDayState()
    return res.json({ ok: true, customTriggerLevel: null })
  }
  const lvl = Number(level)
  if (!isFinite(lvl) || lvl <= 0) return res.status(400).json({ error: 'Invalid level' })
  _pdhlLiveState.customTriggerLevel = lvl
  savePdhlDayState()
  return res.json({ ok: true, customTriggerLevel: lvl })
})

// ── POST /api/live/target-levels ─────────────────────────────────────
// Set targetIndex and/or targetExit for the current trading day.
app.post('/api/live/target-levels', (req, res) => {
  const { targetIndex, targetExit } = req.body
  const tIdx = targetIndex != null && targetIndex !== '' ? Number(targetIndex) : null
  const tExt = targetExit  != null && targetExit  !== '' ? Number(targetExit)  : null
  const refLtp    = _lastNiftyLtp ?? _pdhlLiveState.trade?.entrySpot ?? null
  const tradeType = _pdhlLiveState.trade?.type ?? null
  const classifyDir = (val) => {
    if (val == null || refLtp == null || tradeType == null) return null
    return tradeType === 'CE' ? (val < refLtp ? 'protective' : 'profit') : (val > refLtp ? 'protective' : 'profit')
  }
  _targetLevels.targetIndex    = tIdx
  _targetLevels.targetExit     = tExt
  _targetLevels.triggered      = false
  _targetLevels.targetIndexDir = classifyDir(tIdx)
  _targetLevels.targetExitDir  = classifyDir(tExt)
  res.json({ ok: true, targetIndex: tIdx, targetExit: tExt })
})

// ── DELETE /api/live/target-levels ───────────────────────────────────
app.delete('/api/live/target-levels', (req, res) => {
  _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
  res.json({ ok: true })
})

// ── POST /api/live/pdhl-cancel-trigger ───────────────────────────────
app.post('/api/live/pdhl-cancel-trigger', (req, res) => {
  if (_pdhlPendingTimer) { clearTimeout(_pdhlPendingTimer); _pdhlPendingTimer = null }
  _pdhlLiveState.pendingTrigger = null
  res.json({ ok: true })
})

// ── GET /api/live/pdhl-day-pnl ──────────────────────────────────────
// Returns today's P&L and initial capital for the P&L banner.
// Always fetches live Kite positions (covers open trades + server restarts).
app.get('/api/live/pdhl-day-pnl', async (req, res) => {
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const initialCapital = _pdhlLiveState.initialCapital ?? null

  if (!getAccessToken()) {
    return res.json({ date: today, dayPnl: null, initialCapital, dayTrades: 0, source: 'disconnected' })
  }

  try {
    const posData   = await kiteGet('/portfolio/positions')
    const dayPos    = posData.data?.day ?? []
    const niftyOpts = dayPos.filter(p =>
      p.tradingsymbol?.startsWith('NIFTY') && p.exchange === 'NFO' &&
      (p.day_buy_quantity > 0 || p.day_sell_quantity > 0)
    )
    const kitePnl   = niftyOpts.reduce((sum, p) => sum + (p.pnl ?? 0), 0)
    return res.json({
      date:           today,
      dayPnl:         Math.round(kitePnl),
      initialCapital,
      dayTrades:      niftyOpts.length,
      source:         'kite',
    })
  } catch (e) {
    // Kite reachable but API error — fall back to server state
    return res.json({
      date:           today,
      dayPnl:         _pdhlLiveState.date === today ? Math.round(_pdhlLiveState.dayPnl) : null,
      initialCapital,
      dayTrades:      _pdhlLiveState.date === today ? (_pdhlLiveState.dayTrades ?? 0) : 0,
      source:         'state',
    })
  }
})

// ── POST /api/live/pdhl-place ────────────────────────────────────────
app.post('/api/live/pdhl-place', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  const { type, symbol, strike, lots, slType, capital, entrySpot, source, pdh, pdl } = req.body
  if (!type || !symbol || !lots) return res.status(400).json({ error: 'type, symbol and lots required' })

  // Block if any in-flight or active trade exists
  const blockingStatuses = ['placing', 'pending_fill', 'active', 'closing']
  if (blockingStatuses.includes(_pdhlLiveState.status))
    return res.status(400).json({ error: `Trade already in progress (${_pdhlLiveState.status})` })

  // Cancel any server-side pending trigger (manual trade takes over)
  if (_pdhlPendingTimer) { clearTimeout(_pdhlPendingTimer); _pdhlPendingTimer = null }
  _pdhlLiveState.pendingTrigger = null

  // Check daily limits before placing (skipped when risk rules are disabled)
  const today    = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const isExpiry = await isLiveExpiryDay(today)
  if (_pdhlLiveState.riskRulesEnabled) {
    const _plNow  = new Date(Date.now() + 330 * 60000)
    const _plMins = _plNow.getUTCHours() * 60 + _plNow.getUTCMinutes()
    if (_pdhlLiveState.dayProfitBooked)
      return res.status(400).json({ error: 'Daily limit: profit already booked today' })
    if (pdhlLossModeHit(Number(capital), _pdhlLiveState.dayPnl, isExpiry, _plMins))
      return res.status(400).json({ error: 'Daily loss limit reached' })
  }

  // 'placing' sentinel prevents a concurrent request from also placing a BUY
  _pdhlLiveState.status = 'placing'

  try {
    const buyLimitPrice = await protectedLimitPrice('NFO', symbol, 'BUY')
    const baseParams = {
      tradingsymbol: symbol, exchange: 'NFO', transaction_type: 'BUY',
      order_type: buyLimitPrice != null ? 'LIMIT' : 'MARKET', product: isExpiry ? 'NRML' : 'MIS', validity: 'DAY', tag: 'pdhlbot',
      ...(buyLimitPrice != null ? { price: String(buyLimitPrice) } : {}),
    }
    // Split into chunks if qty exceeds freeze limit
    const chunks = []
    let rem = lots * OPT_LOT
    while (rem > 0) { chunks.push(Math.min(rem, OPT_FREEZE)); rem -= OPT_FREEZE }

    const orderIds = []
    for (const qty of chunks) {
      const resp = await fetch('https://api.kite.trade/orders/regular', {
        method: 'POST',
        headers: { ...kiteHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...baseParams, quantity: String(qty) }).toString(),
      })
      const data = await resp.json()
      if (!resp.ok) {
        _pdhlLiveState.status = 'idle'
        return res.status(resp.status).json({ error: data.message || 'Order failed' })
      }
      orderIds.push(data.data?.order_id)
    }
    const orderId = orderIds[0]
    const entryPremium = (await pdhlGetOptLtp(symbol)) ?? 0

    // pending_fill: order placed but position not confirmed yet; transitions to 'active' in pdhl-state
    const isManualPlace = (source === 'manual')
    const isFarPlace    = isManualPlace && pdh != null && pdl != null &&
      Math.abs(Number(entrySpot) - Number(pdh)) > 5 && Math.abs(Number(entrySpot) - Number(pdl)) > 5
    const effectiveSlType = isFarPlace ? (isExpiry ? 'pct50' : 'pct15') : slType
    const _tradeCap = _pdhlLiveState.initialCapital != null
      ? Math.min(Number(capital), _pdhlLiveState.initialCapital)
      : Number(capital)

    // Derive anchor info so manual trades get correct SL level and exit labels
    const _ftl    = _pdhlLiveState.firstTouchedLevel   // 'PDH' | 'PDL' | null
    const _pdhNum = pdh != null ? Number(pdh) : null
    const _pdlNum = pdl != null ? Number(pdl) : null
    let _nearHigh, _nearLevel, _slAnchor
    if (_ftl === 'PDH') {
      _nearHigh = true;  _nearLevel = 'PDH'; _slAnchor = _pdhNum
    } else if (_ftl === 'PDL') {
      _nearHigh = false; _nearLevel = 'PDL'; _slAnchor = _pdlNum
    } else if (_pdhNum != null && _pdlNum != null) {
      const _sp = Number(entrySpot)
      _nearHigh  = Math.abs(_sp - _pdhNum) <= Math.abs(_sp - _pdlNum)
      _nearLevel = _nearHigh ? 'PDH' : 'PDL'
      _slAnchor  = _nearHigh ? _pdhNum : _pdlNum
    }

    _pdhlLiveState.status = 'pending_fill'
    _pdhlLiveState.trade  = {
      symbol, type, strike: Number(strike), lots: Number(lots), slType: effectiveSlType,
      capital: _tradeCap, entrySpot: Number(entrySpot),
      entryPremium: parseFloat(entryPremium.toFixed(2)),
      lotSize: OPT_LOT,
      orderId, source: source || 'auto',
      peakMove: 0, peakProfitPct: 0,
      kiteManagedSl: false, slGraceUntil: isManualPlace ? Date.now() + 30 * 1000 : 0,
      openedAt: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
      ...(_nearHigh  !== undefined ? { nearHigh:  _nearHigh  } : {}),
      ...(_nearLevel !== undefined ? { nearLevel: _nearLevel } : {}),
      ...(_slAnchor  != null       ? { slAnchor:  _slAnchor  } : {}),
    }
    if (!_pdhlLiveState.initialCapital) _pdhlLiveState.initialCapital = _tradeCap
    _targetLevels.triggered = false  // reset trigger for new trade

    bustFundsCache(); bustDayActivityCache()
    res.json({ connected: true, orderId, symbol, entryPremium: _pdhlLiveState.trade.entryPremium })
  } catch (e) {
    _pdhlLiveState.status = 'idle'
    console.error('[pdhl-place]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── POST /api/live/pdhl-close ────────────────────────────────────────
app.post('/api/live/pdhl-close', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  if (!_pdhlLiveState.trade) return res.status(400).json({ error: 'No active trade to close' })
  if (_pdhlLiveState.status === 'closing')
    return res.status(400).json({ error: 'Close already in progress' })
  if (!['active', 'pending_fill'].includes(_pdhlLiveState.status))
    return res.status(400).json({ error: 'No active trade to close' })

  const { symbol, lots, entryPremium, capital, product: tradeProduct } = _pdhlLiveState.trade
  const today    = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const isExpiry = await isLiveExpiryDay(today)

  // Fetch current Kite position to sell full qty (includes manually added lots)
  let manualCloseQty     = lots * OPT_LOT
  let manualCloseEntry   = entryPremium
  try {
    const posData = await kiteGet('/portfolio/positions')
    const pos = (posData.data?.day ?? []).find(p => p.tradingsymbol === symbol)
    if (pos) {
      const kiteNet = pos.day_buy_quantity - pos.day_sell_quantity
      if (kiteNet > manualCloseQty) manualCloseQty = kiteNet
      if (pos.average_buy_price > 0) manualCloseEntry = parseFloat(pos.average_buy_price.toFixed(2))
    }
  } catch {}

  // 'closing' sentinel prevents auto-close in concurrent pdhl-state poll from also selling
  _pdhlLiveState.status = 'closing'

  try {
    const orderId   = await pdhlSellPosition(symbol, manualCloseQty, isExpiry, tradeProduct ?? null)
    const [finalPrem, niftyCloseR] = await Promise.all([
      pdhlGetOptLtp(symbol),
      kiteGet('/quote?i=NSE%3ANIFTY%2050').catch(() => null),
    ])
    const finalPnl   = finalPrem != null
      ? Math.round((finalPrem - manualCloseEntry) * manualCloseQty) : 0
    const closeSpot  = niftyCloseR?.data?.['NSE:NIFTY 50']?.last_price ?? null

    pdhlCloseTradeState(finalPnl, 'manual', capital, isExpiry, closeSpot)
    _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
    res.json({ connected: true, orderId, pnl: finalPnl })
  } catch (e) {
    _pdhlLiveState.status = 'active'  // roll back so user can retry
    console.error('[pdhl-close]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── GET /api/live/pdhl-option ─────────────────────────────────────────
// Returns option info for manual trade initiation
app.get('/api/live/pdhl-option', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  const type    = (req.query.type || '').toUpperCase()
  const spot    = parseFloat(req.query.spot)
  const lotsQ   = parseInt(req.query.lots)
  const fixedLots = (Number.isInteger(lotsQ) && lotsQ >= 1 && lotsQ <= 15) ? lotsQ : null
  const _capQO  = Number(req.query.capital)
  const rawCap  = fixedLots != null ? fixedLots * OPT_LOT * 100
                : (_capQO >= 2000 && _capQO % 2000 === 0 ? _capQO : OPT_CAP)
  const _slCntM = _pdhlLiveState.slCountPre + _pdhlLiveState.slCountPost
  const capital = _pdhlLiveState.reducingCapital ? rawCap * capMultiplier(_slCntM) : rawCap
  const otm     = [0, 1, 2, 3].includes(Number(req.query.otm)) ? Number(req.query.otm) : 0
  if (!['CE', 'PE'].includes(type) || isNaN(spot))
    return res.status(400).json({ error: 'type (CE|PE) and spot required' })

  try {
    const info = await pdhlGetOptionInfo(spot, type, capital, otm, fixedLots)
    if (!info) return res.status(404).json({ error: 'Option not found' })
    res.json({ connected: true, type, spot, ...info })
  } catch (e) {
    console.error('[pdhl-option]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── Static files (production build) ─────────────────────────────────
const distDir = path.join(__dirname, 'dist')
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir))
  app.get('/{*path}', (req, res) => res.sendFile(path.join(distDir, 'index.html')))
}

const PORT = process.env.PORT || 3001
app.listen(PORT, () => console.log(`API server → http://localhost:${PORT}`))
