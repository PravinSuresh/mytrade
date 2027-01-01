import {Worker} from 'node:worker_threads'
import {OPT_LOT,bsPremium,roundToStrike,computeTradeCharges,scenarioCharges} from './strategies/optionPricing.js'
import {chartReferences,c6Calendar} from './strategies/c6Chart.js'
import {replayC6,replayContract} from './strategies/c6Replay.js'
import { sessionTrades } from './strategies/sessionTrades.js'
﻿import { validLots, sizeATM } from './strategies/lotSizing.js'
import { targetModeConfig as ch, nearestOption, planPurchase, planLivePurchase, dailyLevels, newDay, since, clock, dateIST, ist } from './strategies/ch.js'
import { controller, entryEnabled, autoChoice, holdMetrics } from './strategies/chExecution.js'
import {defaultStrategy,initialSelection,isF7,isC6,registry,targetDay,chooseStrategy,c6} from './strategies/targetRegistry.js'
import {createC6Loader} from './strategies/c6.js'
import {history as f7History} from './strategies/f7.js'
import {size as f7Size} from './strategies/f7Risk.js'
import dns from 'dns'
dns.setDefaultResultOrder('ipv4first')

import express from 'express'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import * as liveFeed from './liveTicker.js'

const __dirname    = path.dirname(fileURLToPath(import.meta.url))
const SESSION_FILE  = path.join(__dirname, 'zerodha_session.json')
const SIGNALS_FILE  = path.join(__dirname, 'trade_signals.json')
const PDH_PDL_FILE       = path.join(__dirname, 'pdhl_dayhl.json')
const PDHL_DAY_STATE_FILE = path.join(__dirname, 'pdhl_day_state.json')
const TM_DAY_STATE_FILE        = path.join(__dirname, 'tm_day_state.json')
const TM_PAPER_DAY_STATE_FILE  = path.join(__dirname, 'tm_paper_day_state.json')
const LIVE_CONFIG_FILE    = path.join(__dirname, 'live_config.json')
const WEEKLY_STATE_FILE      = path.join(__dirname, 'weekly_state.json')
const NEXT_SESSION_FILE      = path.join(__dirname, 'next_session_levels.json')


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
  if (s?.loggedOut) return null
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

async function kiteGet(path, signal) {
  const headers = kiteHeaders()
  const res = await fetch(`https://api.kite.trade${path}`, {headers,signal})
  const data = await res.json()
  // A delayed response from an old login must never disconnect a newer one.
  if (res.status === 403 && data.error_type === 'TokenException' &&
      getAccessToken() && headers.Authorization === kiteHeaders().Authorization) {
    saveSession({loggedOut:true,expired:true,user_id:loadSession()?.user_id})
    liveFeed.stopTicker()
    console.warn('[kite] Session expired. Sign in again to resume.')
  }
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

async function protectedLimitPrice(exchange, tradingsymbol, transactionType, signal) {
  try {
    const key  = `${exchange}:${tradingsymbol}`
    const d    = await kiteGet(`/quote?i=${encodeURIComponent(key)}`, signal)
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
    const today = dateIST(Date.now())
    const previous = loadSession()
    const owner = (chartState?.trade && chartState.owner) || (autoSaved?.date === today && autoSaved.userId) || previous?.user_id
    if (owner && owner !== user_id && (autoSaved?.date === today && autoSaved.enabled ||
        chartState?.trade || _tmState?.trade || _tmState?.pending || _manualTrades.some(t=>t.state?.trade)))
      return res.status(409).send('Sign in with the same Kite account to resume trading.')
    saveSession({ access_token, user_id, user_name, created_at: new Date().toISOString() })
    startLiveFeed()   // (re)connect the WebSocket price feed with the fresh access token
    retryLevelsAt = 0
    autoDate = undefined
    driveCH()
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
    : res.json({ connected:false, expired:!!s?.expired })
})

app.post('/api/zerodha/logout', (req, res) => {
  // Keep the account identity for same-day resume, never the old credential.
  saveSession({loggedOut:true,user_id:loadSession()?.user_id})
  liveFeed.stopTicker()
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
  const cols = { token: fi('instrument_token'), sym: fi('tradingsymbol'), name: fi('name'), expiry: fi('expiry'), strike: fi('strike'), type: fi('instrument_type'), lot: fi('lot_size'), tick:fi('tick_size') }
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
    out.push({ token, tradingsymbol, name, expiry, strike, type: t, lotSize: parseInt(p[cols.lot]) || 1, contractLot:Number(p[cols.lot]), tickSize:Number(p[cols.tick]) })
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
// Allow existing sell and non-NIFTY actions, never a competing NIFTY option entry.
function guardManual(req,res,next) {
  if (String(req.body.transaction_type).toUpperCase() === 'BUY' && niftyOption(req.body))
    return res.status(409).json({error:'NIFTY entries are managed by Scenario H'})
  next()
}
app.post('/api/orders/place', guardManual, async (req, res) => {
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

// ── GET /api/nifty/candles?interval=1minute|5minute|day&date=YYYY-MM-DD ──────
// Returns raw NIFTY index OHLC candles from Zerodha Historical API.
//   interval : '1minute' (today only), '5minute' (today, ~60d lookback), 'day' (1y)
//   date     : YYYY-MM-DD  — only used for 5minute; defaults to today
// Response: { connected, interval, candles: [[isoDate,o,h,l,c,vol], ...] }
let _niftyCandlesCache = {}   // key → { candles, at }

app.get('/api/nifty/candles', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })
  const interval = (req.query.interval || '5minute').toLowerCase()
  const date     = req.query.date || null
  const cacheKey = `${interval}_${date || 'today'}`
  const ttl      = interval === '1minute' ? 60_000 : interval === 'day' ? 300_000 : 60_000
  const cached   = _niftyCandlesCache[cacheKey]
  if (cached && Date.now() - cached.at < ttl)
    return res.json({ connected: true, interval, candles: cached.candles })
  try {
    let candles
    if (interval === '1minute') {
      const raw = await fetchCandlesKite1Min('NIFTY')
      candles = raw
    } else if (interval === 'day') {
      const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
      const raw   = await fetchNiftyDailyCandles(today)
      candles = raw
    } else {
      const raw = await fetchCandlesKite('NIFTY', date)
      candles = raw
    }
    _niftyCandlesCache[cacheKey] = { candles, at: Date.now() }
    res.json({ connected: true, interval, candles })
  } catch (err) {
    console.error('[nifty/candles]', err.message)
    res.status(500).json({ connected: false, error: err.message })
  }
})

// ── GET /api/nifty/pdh-pdl?lookback=5 ─────────────────────────────────────
// Returns PDH/PDL for the last N trading days using Zerodha daily candles.
// Response: { connected, levels: [{date, high, low, pdh, pdl}, ...] }
app.get('/api/nifty/pdh-pdl', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })
  const lookback = Math.min(60, Math.max(1, parseInt(req.query.lookback) || 10))
  try {
    const today   = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
    const candles = await fetchNiftyDailyCandles(today)
    // candles: [[isoDate, o, h, l, c, vol], ...]  sorted oldest→newest
    const slice   = candles.slice(-(lookback + 1))   // need extra day for PDH/PDL of first
    const levels  = slice.slice(1).map((c, i) => {
      const prev = slice[i]
      return {
        date: c[0].slice(0, 10),
        open: c[1], high: c[2], low: c[3], close: c[4],
        pdh: prev[2], pdl: prev[3],
      }
    })
    res.json({ connected: true, levels })
  } catch (err) {
    console.error('[nifty/pdh-pdl]', err.message)
    res.status(500).json({ connected: false, error: err.message })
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

// NIFTY weekly expiry: Tuesday from Sep-2025 onwards (was Thursday before that)
function rnsWeeklyExpiry(dateStr) {
  const d      = new Date(dateStr + 'T00:00:00')
  const target = dateStr >= '2025-09-01' ? 2 : 4   // 2=Tue, 4=Thu
  const day    = d.getDay()
  d.setDate(d.getDate() + ((target - day + 7) % 7))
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


// ── Helpers ───────────────────────────────────────────────────────────

// Next weekly expiry from a YYYY-MM-DD string (same day if already expiry day).
// Sep-2025+: Tuesday. Pre-Sep-2025: Thursday.
function nextThursdayFrom(dateStr) {
  const d      = new Date(dateStr + 'T00:00:00+05:30')
  const target = dateStr >= '2025-09-01' ? 2 : 4   // 2=Tue, 4=Thu
  const diff   = (target - d.getDay() + 7) % 7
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


const OPT_CAP   = 50000   // Rs capital per trade
const OPT_TTRIG = 160     // pts move to activate trail SL
const OPT_TSL   = 150     // locked-in pts once trail activates
const OPT_SI    = 50      // NIFTY strike interval
const OPT_FREEZE = 1755   // Zerodha single-order freeze qty for NIFTY options (27 lots × 65)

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

function chartContract(date,daily,expiries,state) {
  const contract=replayContract(date,daily,expiries,optExpiry)
  const listed=_nfoCache.data?.find(i=>i.name==='NIFTY' && i.expiry===contract.expiry && i.contractLot>0)
  const lot=listed?.contractLot || (state?.date===date && state.expiryDate===contract.expiry && state.lotSize)
  return {date,contract,lotSize:lot||OPT_LOT,estimatedLot:!lot}
}

function replayMonth(monthly,res) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./strategies/c6Monthly.js',import.meta.url),{workerData:{monthly}})
    const cancel=()=>worker.terminate()
    res.once('close',cancel)
    worker.once('message',resolve)
    worker.once('error',reject)
    worker.once('exit',()=>{
      res.off('close',cancel)
      reject(Error('Replay ended before returning totals'))
    })
  })
}

app.get('/api/analysis/chart', async (req, res) => {
  if (!getAccessToken()) return res.json({ connected: false })
  const { date } = req.query
  if (!date) return res.status(400).json({ error: 'date required' })

  try {
    const fromDate = new Date(Date.parse(date)-30*86400000).toISOString().slice(0,10)
    const response=await kiteGet(`/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+00:00:00&to=${date}+23:59:59`)
    const rows=[...new Map((response.data?.candles??[]).filter(b=>b[0].slice(0,10)<=date &&
      [b[1],b[2],b[3],b[4]].every(Number.isFinite) && b[3]>0 && b[3]<=Math.min(b[1],b[4]) &&
      b[2]>=Math.max(b[1],b[4])).map(b=>[Date.parse(b[0]),b])).values()]
      .sort((a,b)=>Date.parse(a[0])-Date.parse(b[0]))
    const actual=rows.at(-1)?.[0].slice(0,10)
    if (!actual) return res.json({connected:true,error:'No data for selected date'})
    // Historical chart queries must never evict the trading session's daily cache.
    const today=dateIST(Date.now())
    const daily=actual===today?await fetchNiftyDailyCandles(actual):
      (await kiteGet(`/instruments/historical/${NIFTY_INDEX_TOKEN}/day?from=${since(actual)}&to=${actual}`)).data?.candles??[]
    const prevDate=dailyLevels(actual,daily).pdhDate
    const selectedDayCandles=rows.filter(b=>b[0].startsWith(actual))
    const prevDayCandles=rows.filter(b=>b[0].startsWith(prevDate))
    const state=_tmState?.trade || _pdhlLiveState.enabled?_tmState:_tmPaperState
    const {info,...c6Overlay}=chartReferences(actual,daily,prevDayCandles,selectedDayCandles,state)
    if (req.query.live==='1') {
      res.set('Cache-Control','no-store')
      return res.json({connected:true,date:actual,prevDate,selectedDayCandles,prevDayCandles,c6Overlay})
    }
    let replay
    try {
      const expiries=new Set(Object.values(_nfoArchive).map(i=>i.expiry))
      const minutes=await morningBars(actual,'15:30').catch(()=>[])
      replay=replayC6({...chartContract(actual,daily,expiries,state),daily,info,minutes,bars:selectedDayCandles,
        priceOption:bsPremium,charges:scenarioCharges,strikeFor:roundToStrike,fourSL:fourSL()})
    } catch {
      replay={message:'Trade estimates unavailable for this session.',trades:[]}
    }
    return res.json({connected:true,date:actual,prevDate,selectedDayCandles,prevDayCandles,c6Overlay,replay})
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
    const monthStart = `${y}-${String(m).padStart(2, '0')}-01`
    const lastDay    = new Date(y, m, 0).getDate()
    const monthEnd   = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
    const fromMs     = new Date(monthStart).getTime() - 15 * 86400000
    const fromDate   = new Date(fromMs).toISOString().slice(0, 10)

    const today=dateIST(Date.now())
    if (monthStart>today) return res.json({connected:true,days:[],monthly:null})
    const end=monthEnd<today?monthEnd:today
    const fetchBars=(interval,from)=>kiteGet(
      `/instruments/historical/${NIFTY_INDEX_TOKEN}/${interval}?from=${from}+00:00:00&to=${end}+23:59:59`)
      .then(r=>r.data?.candles??[])
    const [bars,daily]=await Promise.all([fetchBars('5minute',fromDate),fetchBars('day',since(monthStart))])
    const days=c6Calendar(daily,bars,monthStart,end)
    if (!days.length) return res.json({connected:true,days,monthly:null})
    const minutes=await fetchBars('minute',monthStart).catch(()=>[])
    if (res.destroyed) return
    const expiries=new Set(Object.values(_nfoArchive).map(i=>i.expiry))
    const state=_tmState?.trade || _pdhlLiveState.enabled?_tmState:_tmPaperState
    const sessions=days.map(({date})=>chartContract(date,daily,expiries,state))
    const monthly=await replayMonth({sessions,daily,bars,minutes,now:Date.now(),fourSL:fourSL()},res).catch(()=>null)
    if (!res.destroyed) return res.json({connected:true,days,monthly})
  } catch (err) {
    console.error('[analysis/calendar]', err.message)
    return res.status(500).json({ connected: true, error: err.message })
  }
})

// ── PDHL Live Trading ─────────────────────────────────────────────────────

let _pdhlLiveState = {
  date:             null,
  enabled: false,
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
  stopAfterFirstLoss:   false, // user toggle: TM bot stops after 1st SL (manual trades still managed)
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
  targetMode: true, // Scenario H
  tm2ndSlCumulPct:        null,   // cumulative P&L % (fraction) at moment 2nd normal-phase SL exits
  tmLossLockFloor:        null,   // active lock floor as fraction of initialCapital (e.g. -0.25); null = not armed
  tmLossLockSlSuppressed: false,  // true = index SL replaced by lock floor check on the final trade
  expiry100pctLocked:   false,  // TM bot: true once current expiry trade's premium hit 100% gain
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

let _atmState = {
  date:               null,
  enabled:            false,
  status:             'idle',   // 'idle'|'placing'|'pending_fill'|'active'|'closing'|'done'
  trade:              null,     // { symbol, type, strike, lots, entrySpot, entryPremium, slLevel, capital, confirmedQty, peakPremPct, openedAt }
  tradeCount:         0,
  tradeHistory:       [],
  dayCapital:         null,     // capital of first trade (used as floor denominator)
  cumulPnl:           0,        // sum of closed trade P&Ls
  floorTriggered:     false,    // true once peak cumul/premium ≥ 20%
  peakCumulPct:       0,        // highest (cumulPnl+livePnl)/dayCapital seen so far
  slFloor:            null,     // current floor in ₹; null until floorTriggered
  firstTradeProfitable: null,   // null→unknown, true/false after first trade closes
  dayDone:            false,
  reverseNow:         null,     // { type } queued after first-trade loss exit
  // ATM-specific gap day detection (0.15% threshold)
  atmGapSide:         null,     // 'up'|'down'|null
  atmGapConfirmed:    false,
  atmGapSeenBelowPDH: false,
  atmGapSeenAbovePDL: false,
  atmOrHigh:          null,
  atmOrLow:           null,
  atmOrReady:         false,    // true after 9:30 (whether gap or not)
  // Touch/entry state
  touchedLevel:       null,
  touchedSide:        null,
  lastCandleTime:     null,
}

let _tmState = newDay(null)
let _tmPaperState = newDay(null)

let _manualTrades     = []    // { symbol, type, netQty, entryPrem, entrySpot, product, mode, slLevel, slPrem, targetPrem, peakFavorableMove, lockedPts, openedAt }
let _manualTradesDate = null
const manualFile = path.join(__dirname,'manual_positions.json')
const manualEngines = new WeakMap()
function saveManual() {
  const trades = _manualTrades.filter(t=>t.state?.trade && (t.state.trade.held || t.state.exit || t.state.pending))
  fs.writeFileSync(manualFile+'.tmp',JSON.stringify({date:_manualTradesDate,trades}))
  fs.renameSync(manualFile+'.tmp',manualFile)
}
function manualEngine(t) {
  if (!manualEngines.has(t)) manualEngines.set(t,makeCH(t.state,false,saveManual))
  return manualEngines.get(t)
}
function manualControlled(t) {
  return t.busy || t.state?.trade?.held || t.state?.exit || t.state?.pending || t.state?.dayDone
}
function manualDay(today) {
  if (_manualTradesDate === today) return
  const saved = fs.existsSync(manualFile) ? JSON.parse(fs.readFileSync(manualFile,'utf8')) : null
  _manualTrades = saved?.date === today ? saved.trades : []
  for (const t of _manualTrades) delete t.busy
  _manualTradesDate = today
}

function atmNewDay(today) {
  _atmState = {
    date: today,
    enabled: _atmState.enabled,
    status: 'idle', trade: null,
    tradeCount: 0, tradeHistory: [], dayCapital: null, cumulPnl: 0,
    floorTriggered: false, peakCumulPct: 0, slFloor: null,
    firstTradeProfitable: null, dayDone: false, reverseNow: null,
    atmGapSide: null, atmGapConfirmed: false,
    atmGapSeenBelowPDH: false, atmGapSeenAbovePDL: false,
    atmOrHigh: null, atmOrLow: null, atmOrReady: false,
    touchedLevel: null, touchedSide: null, lastCandleTime: null,
  }
}

// ── Weekly target tracker ──────────────────────────────────────────────────
function _defaultWeeklyState() {
  return {
    lots:                  1,     // lot size for TM trades this week
    weekStartDate:         null,  // Wednesday ISO date of current week
    weekCumulPnl:          0,     // sum of previous completed days' Kite P&L this week (gross)
    weekChargesAccum:      0,     // accumulated estimated charges for completed trades this week
    todayDate:             null,  // IST date of last kiteDayPnl snapshot
    todayKitePnl:          0,     // today's live Kite P&L (gross from positions)
    expiryEvalDone:        false, // whether expiry-day EOD eval has run this week
    nextWeekLots:          1,     // lots for next week (determined on expiry day)
    firstEvalDone:         false, // true after the first ever expiry eval — lot scaling skipped on inaugural week
    inauguralEvalDone:     false, // true only during the inaugural week after its eval (reset each new week)
    lastKiteMargin:        null,  // last observed live Kite available margin
    lastKiteMarginTime:    null,  // ISO timestamp of last Kite margin observation
    weekProtectionActive:  false, // true when week net P&L <= -(lots×5000); forces 1 lot for rest of week
  }
}

function loadWeeklyState() {
  try {
    if (fs.existsSync(WEEKLY_STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(WEEKLY_STATE_FILE, 'utf8'))
      if (saved.lots == null) {
        console.log('[weekly] migrating old level-based state → lots system, resetting to defaults')
        return _defaultWeeklyState()
      }
      return { ..._defaultWeeklyState(), ...saved }
    }
  } catch (e) { console.error('[weekly] load error:', e.message) }
  return _defaultWeeklyState()
}

function saveWeeklyState() {
  try { writeJson(WEEKLY_STATE_FILE, _weeklyState) }
  catch (e) { console.error('[weekly] save error:', e.message) }
}

// Returns the Monday ISO date for a given IST date string (YYYY-MM-DD)
function getMondayIST(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z')
  const day = d.getDay()                      // 0=Sun … 6=Sat
  d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day))
  return d.toISOString().slice(0, 10)
}

// Returns the Wednesday ISO date that starts the current Wed-Tue expiry week
function getWednesdayIST(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z')
  const day = d.getDay()                      // 0=Sun … 6=Sat; Wed=3
  d.setDate(d.getDate() - ((day - 3 + 7) % 7))
  return d.toISOString().slice(0, 10)
}

let _weeklyState = loadWeeklyState()
let _weeklyMarginSaveTs = 0

// ── Next-session extra + historical levels ────────────────────────────────────
const _NSS_DEFAULTS = { date: null, extraHigh: null, extraLow: null,
  histLevels: null,       // sorted [{level, date}] — old daily H and L outside [ExtraLow, ExtraHigh]
  histFetched: false, histTopLevel: null, histBotLevel: null }
let _nextSessionState = (() => {
  try {
    return fs.existsSync(NEXT_SESSION_FILE)
      ? { ..._NSS_DEFAULTS, ...JSON.parse(fs.readFileSync(NEXT_SESSION_FILE, 'utf8')) }
      : { ..._NSS_DEFAULTS }
  } catch { return { ..._NSS_DEFAULTS } }
})()
function saveNextSessionState() {
  try { writeJson(NEXT_SESSION_FILE, _nextSessionState) }
  catch (e) { console.error('[nextSess] save error:', e.message) }
}

// Cache for NIFTY 50 daily candles (refreshed once per IST day)
let _niftyDailyCandlesCache = { date: null, candles: [] }
async function fetchNiftyDailyCandles(today) {
  const afterClose = clock(Date.now()) >= "16:00"
  if (_niftyDailyCandlesCache.afterClose === afterClose && _niftyDailyCandlesCache.date === today && _niftyDailyCandlesCache.candles.length > 0)
    return _niftyDailyCandlesCache.candles
  const fromDate = since(today)
  const res = await kiteGet(`/instruments/historical/${NIFTY_INDEX_TOKEN}/day?from=${fromDate}&to=${today}`)
  const candles = res.data?.candles ?? []
  _niftyDailyCandlesCache = { date: today, candles, afterClose }
  console.log(`[histLevels] fetched ${candles.length} daily candles (${fromDate} → ${today})`)
  return candles
}

async function atmPlace(type, niftyLtp, isExpiry = false, totalMargin = 0) {
  if (_pdhlLiveState.targetMode || _tmState.trade || !_pdhlLiveState.enabled) return
  if (['placing', 'pending_fill', 'active', 'closing'].includes(_atmState.status)) return
  _atmState.status = 'placing'
  try {
    const rawCap = isExpiry ? totalMargin * 0.15 : totalMargin * 0.30
    const capital = Math.max(5000, Math.round(rawCap / 5000) * 5000)

    const info = await pdhlGetOptionInfo(niftyLtp, type, capital, 0)
    if (!info || !info.symbol) {
      console.warn(`[atm] atmPlace: no option info for type=${type} spot=${niftyLtp}`)
      _atmState.status = 'idle'
      return
    }
    const { symbol, strike, lots } = info
    const buyLimitPrice = await protectedLimitPrice('NFO', symbol, 'BUY')
    const baseParams = {
      tradingsymbol: symbol, exchange: 'NFO', transaction_type: 'BUY',
      order_type: buyLimitPrice != null ? 'LIMIT' : 'MARKET',
      product: isExpiry ? 'NRML' : 'MIS', validity: 'DAY', tag: 'atmbot',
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
      if (!resp.ok) throw new Error(data.message || 'ATM order failed')
    }
    const entryPremium = (await pdhlGetOptLtp(symbol)) ?? 0
    const slPts   = parseFloat((niftyLtp * 0.0018).toFixed(2))
    const slLevel = type === 'CE'
      ? parseFloat((niftyLtp - slPts).toFixed(2))
      : parseFloat((niftyLtp + slPts).toFixed(2))
    _atmState.trade = {
      symbol, type, strike, lots, entrySpot: niftyLtp, entryPremium,
      slLevel, capital, confirmedQty: null, peakPremPct: 0,
      openedAt: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
    }
    if (!_atmState.dayCapital) _atmState.dayCapital = capital
    _atmState.tradeCount++
    _atmState.status = 'pending_fill'
    bustFundsCache(); bustDayActivityCache()
    console.log(`[atm] placed ${type} ${symbol} lots=${lots} spot=${niftyLtp} cap=${capital} expiry=${isExpiry}`)
  } catch (e) {
    console.error('[atm] place error:', e.message)
    _atmState.status = 'idle'
  }
}

async function atmClose(reason, exitPrem, isExpiry = false) {
  const t = _atmState.trade
  if (!t) return
  _atmState.status = 'closing'
  const sellQty = t.confirmedQty ?? (t.lots * OPT_LOT)
  try {
    await pdhlSellPosition(t.symbol, sellQty, isExpiry)
    const pnl = exitPrem != null && t.entryPremium > 0
      ? Math.round((exitPrem - t.entryPremium) * sellQty)
      : 0
    _atmState.tradeHistory.push({
      symbol: t.symbol, type: t.type, strike: t.strike, lots: t.lots,
      entrySpot: t.entrySpot, entryPremium: t.entryPremium,
      exitPrem, pnl, reason, openedAt: t.openedAt,
      closedAt: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
    })
    _atmState.cumulPnl = _atmState.tradeHistory.reduce((s, h) => s + (h.pnl ?? 0), 0)
    if (_atmState.firstTradeProfitable === null) _atmState.firstTradeProfitable = pnl > 0
    _atmState.trade = null

    if (_atmState.firstTradeProfitable === true) {
      // First trade booked profit — no more trades
      _atmState.dayDone = true
      _atmState.status  = 'done'
      console.log(`[atm] day done: first trade profitable pnl=${pnl}`)
    } else if (_atmState.tradeCount >= 2) {
      // Max 2 trades reached
      _atmState.dayDone = true
      _atmState.status  = 'done'
      console.log(`[atm] day done: max trades reached`)
    } else if (reason !== 'sl' || pnl >= 0) {
      // Non-SL exit (manual / expiry floor hit above 60%) — no reversal
      _atmState.dayDone = true
      _atmState.status  = 'done'
    } else {
      // First trade exited with loss → queue reversal
      const revType = t.type === 'CE' ? 'PE' : 'CE'
      _atmState.reverseNow = { type: revType }
      _atmState.status = 'idle'
      console.log(`[atm] queued reversal → ${revType}`)
    }
    bustFundsCache(); bustDayActivityCache()
  } catch (e) {
    console.error('[atm] close error:', e.message)
    _atmState.status = 'active'
  }
}

// Target Mode and paper trading share the same transitions and spot rules.
let liveCH, paperCH, loadingLevels, retryLevelsAt = 0
const auditCH = (event, fields = {}) => console.log(JSON.stringify({ist:ist(Date.now()), strategy:ch.strategy,event,...fields}))
const niftyOption = p => /^NIFTY\d.*(CE|PE)$/.test(p.tradingsymbol)
const otherBusy = (ownChart=false) => (!ownChart && !!chartState?.trade) || !!_tmState.manualStops?.length || _manualTrades.length > 0 ||
  [_pdhlLiveState,_gapGoState,_atmState].some(x => x.trade || ['placing','pending_fill','closing'].includes(x.status))

async function brokerBook() {
  const signal = AbortSignal.timeout(ch.orderTimeoutMs)
  const [positions,orders,gtts] = await Promise.all([
    kiteGet('/portfolio/positions',signal),kiteGet('/orders',signal),kiteGet('/gtt/triggers',signal)
  ])
  // Keep reconciliation scoped to NIFTY. Entry must also respect other manual trades.
  const otherActivity=positions.data.net.some(p=>!niftyOption(p) && p.quantity!==0) ||
    orders.data.some(o=>!niftyOption(o) && !['COMPLETE','CANCELLED','REJECTED'].includes(o.status))
  return {otherActivity,positions:positions.data.net.filter(niftyOption), orders:orders.data.filter(niftyOption),
    protectedSymbols:gtts.data.filter(g=>g.status==='active' && g.condition && niftyOption(g.condition))
      .map(g=>g.condition.tradingsymbol)}
}

// Both controllers verify the same completed candles. Share one request
// and exclude the forming minute even when Kite includes the end timestamp.
let rangeRequest
function morningBars(date,until) {
  const key = date+until
  if (rangeRequest?.key === key) return rangeRequest.promise
  const promise = kiteGet('/instruments/historical/'+NIFTY_INDEX_TOKEN+'/minute?from='+date+'%20'+ch.marketOpenTime+':00&to='+date+'%20'+until+':00',AbortSignal.timeout(10000))
    .then(result=>result.data?.candles?.filter(bar=>Date.parse(bar[0]) !== Date.parse(date+'T'+until+':00+05:30')))
    .finally(()=>{ if (rangeRequest?.promise === promise) rangeRequest=null })
  rangeRequest = {key,promise}
  return promise
}

function realisedFunds(eq) {
  if (!Number.isFinite(eq?.net) || eq.enabled===false) return null
  const cash=eq.available?.live_balance ?? eq.available?.cash
  if (!Number.isFinite(cash)) return null
  return Math.min(cash,eq.net-Math.max(0,eq.utilised?.m2m_unrealised??0))
}

function makeCH(s,paper,saveOverride) {
  const file = paper ? TM_PAPER_DAY_STATE_FILE : TM_DAY_STATE_FILE
  const log = (event,fields) => auditCH(event,{paper,strategy:s.strategy,version:s.sr9Version??1,
    referencePrice:s.touchedLevel?.level,index:s.spot,activeSL:s.trade?.slLevel,...fields})
  if (!paper && !saveOverride && !s.trade) s.availableCapital=null
  if (s.trade?.token) liveFeed.subscribeToken(s.trade.token)
  const enabled = () => s.chartManual ? !_pdhlLiveState.enabled && s.owner===loadSession()?.user_id &&
    (!s.trade?.breakout || s.semi?.enabled) : entryEnabled(paper, _pdhlLiveState,
    paper || isF7(s) || _weeklyState.weekStartDate === getWednesdayIST(s.date))
  return controller(s,{
    now:Date.now, log, enabled, connected:liveFeed.isConnected, requireCoverage:true,
    morningBars:saveOverride ? null : morningBars,
    async chartBars(date,until) {
      const result=await kiteGet('/instruments/historical/'+NIFTY_INDEX_TOKEN+'/5minute?from='+date+
        '%2009:15:00&to='+date+'%20'+clock(until)+':00',AbortSignal.timeout(10000))
      return result.data?.candles
    },
    unavailable:()=>!paper && !isF7(s) && _pdhlLiveState.enabled && _weeklyState.weekStartDate !== getWednesdayIST(s.date)
      ? 'Weekly sizing unavailable' : null,
    occupied:() => !paper && (otherBusy(!!s.chartManual) || !!(s.chartManual && (_tmState.trade || _tmState.pending))), freeze:OPT_FREEZE,
    tag:() => 'ch'+crypto.randomBytes(8).toString('hex'),
    save(state) {
      if (saveOverride) return saveOverride()
      fs.writeFileSync(file+'.tmp',JSON.stringify(state))
      fs.renameSync(file+'.tmp',file)
    },
    subscribe:t=>liveFeed.subscribeToken(t.token),
    release(t) {
      if (t?.token && ![_tmState.trade,_tmPaperState.trade,_activeOptToken].some(p=>p?.token===t.token))
        liveFeed.unsubscribeToken(t.token)
    },
    premium:t=>liveFeed.getTickAge(t.token)<=ch.maxTickAgeMs ? liveFeed.getLtp(t.token) : null,
    paper, charges:saveOverride ? undefined : scenarioCharges,
    currentATM(t,spot) {
      return nearestOption(_nfoCache.data??[],s.date,t.type,spot)?.tradingsymbol===t.symbol
    },
    async prepare(t) {
      const instruments=await getNfoInstruments()
      const i = nearestOption(instruments,s.date,t.type,isC6(s) && !s.legacyC6?s.spot:t.entrySpot)
      if (s.chartManual && i) {
        s.expiryDate=i.expiry
        s.expiryDay=i.expiry===s.date
      }
      if (!i || i.expiry!==s.expiryDate || !(i.contractLot>0 && i.tickSize>0 && i.token)) return null
      return {symbol:i.tradingsymbol,strike:i.strike,token:i.token,lotSize:i.contractLot,tickSize:i.tickSize,
        lots:1,qty:i.contractLot,expiryDate:i.expiry,expiry:s.expiryDay,product:s.expiryDay?'NRML':'MIS'}
    },
    async price(t,side) {
      const signal = AbortSignal.timeout(ch.orderTimeoutMs)
      if (side==='SELL') {
        if (!paper) return protectedLimitPrice('NFO',t.symbol,side,signal)
        const price=await pdhlGetOptLtp(t.symbol,signal)
        if (!(price>0)) throw Error('Missing exit premium')
        return price
      }
      const key='NFO:'+t.symbol
      const quote=(await kiteGet('/quote?i='+encodeURIComponent(key),signal)).data?.[key]
      const timestamp=Date.parse(String(quote?.timestamp).replace(' ','T')+'+05:30')
      if (!(quote?.last_price>0 && Math.abs(Date.now()-timestamp)<=ch.maxTickAgeMs)) throw Error('Missing or stale option quote')
      if (isF7(s)) {
        const ask=quote.depth?.sell?.find(row=>row.quantity>0 && row.price>0)?.price
        if (!ask) throw Error('No executable offer')
        const limit=Number((Math.ceil(ask*(1+MARKET_PROTECTION_PCT)/t.tickSize)*t.tickSize).toFixed(2))
        if (t.confirmedQty) return paper?ask:limit
        let margin=s.availableCapital
        if (!paper) {
          const equity=(await kiteGet('/user/margins',signal)).data?.equity
          margin=availableMargin(equity)
          s.sizingMargin=margin ?? null
          s.availableCapital=realisedFunds(equity)
        }
        const batch=Math.floor(OPT_FREEZE/t.lotSize)*t.lotSize
        if (!batch) throw Error('Contract lot exceeds order limit')
        const plan=f7Size(s.availableCapital,margin,limit,t.lotSize,ch.maxLots*t.lotSize,
          (entry,exit,qty)=>scenarioCharges(entry,exit,qty,2*Math.ceil(qty/batch)),paper && isC6(s) && !s.legacyC6)
        if (plan.lots!==s.sizing?.lots) log('lot change',{previous:s.sizing?.lots,...plan})
        s.sizing=plan
        if (!plan.lots) throw Error('Insufficient funds including charges and price buffer')
        Object.assign(t,plan)
        return paper?ask:limit
      }
      const price=paper ? quote.last_price :
        Number((Math.ceil(quote.last_price*(1+MARKET_PROTECTION_PCT)/t.tickSize)*t.tickSize).toFixed(2))
      if (t.confirmedQty) return price
      if (paper) Object.assign(t,planPurchase(s.availableCapital,price,t.lotSize,ch.maxLots*t.lotSize,scenarioCharges))
      else {
        const equity = (await kiteGet('/user/margins',signal)).data?.equity
        s.sizingMargin = availableMargin(equity)
        s.availableCapital = equity?.net ?? null
        Object.assign(t,s.chartManual ? chartLots(equity,s.sizingMargin,price,t.lotSize,ch.maxLots)
          : planLivePurchase(equity,price,t.lotSize,ch.maxLots*t.lotSize,s.sizingMargin))
      }
      return price
    },
    async snapshot(t) {
      if (!paper) return brokerBook()
      const p = s.pending
      const quantity = t.confirmedQty + (!p ? 0 : p.side==='BUY' ? p.qty : -p.qty)
      const key = {tradingsymbol:t.symbol,product:t.product}
      const last_price = quantity > 0 && !s.exit && !t.held
        ? await pdhlGetOptLtp(t.symbol,AbortSignal.timeout(1000)) : null
      return {positions:[{...key,quantity,last_price}],orders:!p ? [] : [{...key,order_id:p.tag,tag:p.tag,
        transaction_type:p.side,status:'COMPLETE',quantity:p.qty,filled_quantity:p.qty,average_price:p.paperPrice}]}
    },
    async send(t,side,quantity,price,tag) {
      if (paper) return tag
      const params = {exchange:'NFO',tradingsymbol:t.symbol,product:t.product,validity:'DAY',
        transaction_type:side,quantity,tag,order_type:price ? 'LIMIT' : 'MARKET',...(price ? {price} : {})}
      const resp = await fetch('https://api.kite.trade/orders/regular',{
        method:'POST',headers:{...kiteHeaders(),'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams(params),signal:AbortSignal.timeout(ch.orderTimeoutMs)})
      bustFundsCache()
      bustDayActivityCache()
      return resp.ok && (await resp.json()).data?.order_id
    },
    async cancel(o) {
      if (paper) return
      const resp = await fetch('https://api.kite.trade/orders/regular/'+encodeURIComponent(o.order_id),
        {method:'DELETE',headers:kiteHeaders(),signal:AbortSignal.timeout(ch.orderTimeoutMs)})
      if (!resp.ok) throw Error('Cancellation failed')
    },
    closed(t,exit) {
      if (paper) return
      _weeklyState.weekChargesAccum = (_weeklyState.weekChargesAccum ?? 0) +
        (t.charges??scenarioCharges(t.entryPremium,exit,t.bought,t.filledOrders))
      saveWeeklyState()
      bustFundsCache()
      bustDayActivityCache()
    }
  })
}

const selectionFile=path.join(__dirname,'target_strategy.json')
let selection={active:defaultStrategy.strategy}
try {
  if (fs.existsSync(selectionFile)) {
    const value=JSON.parse(fs.readFileSync(selectionFile,'utf8'))
    if (![value.active,value.pending??value.active].every(id=>registry.some(r=>r.strategy===id))) throw Error()
    selection=value
  } else {
    const states=[TM_DAY_STATE_FILE,TM_PAPER_DAY_STATE_FILE].filter(file=>fs.existsSync(file))
      .map(file=>JSON.parse(fs.readFileSync(file,'utf8')))
    selection=initialSelection(dateIST(Date.now()),states)
  }
} catch { selection.error='Review strategy storage before trading' }

const fourSL = () => selection.fourSL !== false
function saveSelection(next) {
  next={fourSL:fourSL(),...next}
  fs.writeFileSync(selectionFile+'.tmp',JSON.stringify(next))
  fs.renameSync(selectionFile+'.tmp',selectionFile)
  selection=next
}

function loadCH(date,file) {
  try {
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : null
    if (registry.some(r=>r.strategy===saved?.strategy) && (!saved.date || !Array.isArray(saved.tradeHistory) ||
        (!!saved.trade !== ['placing','pending_fill','active','closing'].includes(saved.status)) ||
        (saved.pending && !saved.trade))) throw Error()
    const state = targetDay(date,saved,selection.active)
    state.fourSL=fourSL()
    // Keep the old engine for an already established pre-upgrade session.
    if (isC6(state) && !state.sr9Version) {
      if (state.opening || state.trade || state.pending || state.slCount || state.tradeHistory?.length) {
        state.legacyC6=true
        if (state.trade) state.trade.legacyC6=true
      } else if (!state.invalid) {
        state.sr9Version=c6.version
        state.levels=[]
      }
    }
    // A pre-G3 save cannot prove that the gap-day morning was untouched.
    if (isC6(state) && state.date===date && state.opening && state.opening!=='Normal' &&
        !state.g3 && !state.touchedLevel && !state.trade && !state.pending && clock(Date.now())>=c6.reduce)
      state.gap=true
    if (selection.error || state.strategy!==selection.active) state.fault=selection.error || 'Strategy mismatch. Review required'
    if (isF7(state)) {
      if (!Array.isArray(state.levels) || !Array.isArray(state.zones) ||
          ![state.slCount,state.slCountPreNoon,state.slCountPostNoon].every(n=>Number.isInteger(n) && n>=0) ||
          state.slCount!==state.slCountPreNoon+state.slCountPostNoon)
        state.fault='Incomplete strategy state. Review required'
      state.levels??=[]
      state.zones??=[]
      if (state.trade) {
        const t=state.trade
        if (!t.reference || !Number.isFinite(t.slLevel)) throw Error()
        if (![t.o1,t.v2,t.changes].every(Array.isArray)) {
          state.fault='Incomplete stop history. Review required'
          t.o1Incomplete=true
          t.o1=[]
          t.v2=[]
          t.changes=[]
        }
      }
    }
    if (state.status === 'placing' && !state.pending) state.recoveredIntent = true
    return state
  } catch {
    return {...newDay(date),fault:'Unreadable state file. Review required',dayDone:true,status:'done',invalid:true}
  }
}

const autoFile = path.join(__dirname, 'ch_auto_state.json')
let autoSaved = null, autoDate, autoError = false
try {
  if (fs.existsSync(autoFile)) {
    autoSaved = JSON.parse(fs.readFileSync(autoFile,'utf8'))
    if (typeof autoSaved?.date !== 'string' || typeof autoSaved.enabled !== 'boolean' ||
        typeof autoSaved.hold !== 'boolean') throw Error()
  }
} catch { autoSaved = {hold:true}; autoError = true }

function setAuto(choice) {
  try {
    fs.writeFileSync(autoFile+'.tmp', JSON.stringify(choice))
    fs.renameSync(autoFile+'.tmp', autoFile)
    autoSaved = choice
    autoError = false
    _pdhlLiveState.enabled = choice.enabled
    return true
  } catch {
    autoSaved = {hold:true}
    autoError = true
    _pdhlLiveState.enabled = false
    return false
  }
}

function syncAuto(date) {
  if (autoDate !== date) {
    autoDate = date
    _pdhlLiveState.enabled = false
  }
}

const loadC6=createC6Loader(async (instrument,session)=>{
  const response=await kiteGet(`/instruments/historical/${instrument}/5minute?from=${session}+00:00:00&to=${session}+23:59:59`)
  return response.data?.candles??[]
})

function ensureCH(date) {
  if (selection.pending && date>selection.date && !_tmState.trade && !_tmPaperState.trade) {
    try { saveSelection({active:selection.pending}) }
    catch { selection.error='Could not activate queued strategy' }
  }
  syncAuto(date)
  if (!liveCH || (_tmState.date !== date && !_tmState.trade)) {
    _tmState = loadCH(date,TM_DAY_STATE_FILE)
    liveCH = makeCH(_tmState,false)
  }
  if (!paperCH || (_tmPaperState.date !== date && !_tmPaperState.trade)) {
    _tmPaperState = loadCH(date,TM_PAPER_DAY_STATE_FILE)
    paperCH = makeCH(_tmPaperState,true)
  }
  if (loadingLevels || Date.now()<retryLevelsAt ||
      [_tmState,_tmPaperState].every(s=>(s.levels.length && s.expiryDate) || s.invalid || s.date !== date)) return
  loadingLevels = Promise.all([fetchNiftyDailyCandles(date),getNfoInstruments()]).then(async ([candles,contracts])=>{
    const option=nearestOption(contracts,date,'CE',1)
    if (!option?.contractLot) throw Error('Missing NIFTY contracts')
    const levels = {expiryDate:option.expiry,expiryDay:option.expiry===date,lotSize:option.contractLot}
    const expiries=new Set(Object.values(_nfoArchive).map(i=>i.expiry))
    const states=[_tmState,_tmPaperState]
    for (const state of states) {
      if (state.invalid || state.date!==date || state.levels.length && state.expiryDate) continue
      const history=isF7(state)?f7History(date,candles,expiries,levels.expiryDay):dailyLevels(date,candles)
      if (isC6(state)) {
        const info=await loadC6(date,NIFTY_INDEX_TOKEN,history)
        state.c6=info
        if (state===states[0]) {
          for (const ref of info.levels) auditCH('SR9_LEVEL_GENERATED',{strategy:state.strategy,date,...ref})
          for (const ref of info.invalidated) auditCH('SWING_LEVEL_INVALIDATED',{strategy:state.strategy,date,...ref})
        }
        if (state===states[0]) auditCH('C6-R3 session',{strategy:state.strategy,date,session:info.session,
          available:info.available,candles:info.count,groups:info.groups,levels:info.levels.length})
      }
      Object.assign(state,levels,history)
    }
    auditCH('daily levels validated',levels)
  }).catch(()=>{retryLevelsAt=Date.now()+30000; auditCH('daily levels unavailable')})
    .finally(()=>{loadingLevels=null})
}

import {SEMI_STOP_LIMIT,chartEntryOpen,chartReferences as semiReferences,breakout,chartLots,morningRange,manualZone,expiredLevels} from './strategies/chartSemi.js'
const chartFile=path.join(__dirname,'chart_position.json')
let chartState=null, chartEngine=null, chartTick=null
function saveChart() {
  fs.writeFileSync(chartFile+'.tmp',JSON.stringify(chartState))
  fs.renameSync(chartFile+'.tmp',chartFile)
}
if (fs.existsSync(chartFile)) {
  chartState=JSON.parse(fs.readFileSync(chartFile,'utf8'))
  const zone=chartState.semi?.zone
  if (zone && zone.level==null) zone.level=Number(((zone.low+zone.high)/2).toFixed(2))
  if (chartState.trade) {
    chartState.recoveredIntent=!chartState.pending && !chartState.trade.confirmedQty
    chartState.lastTick=0
    chartEngine=makeCH(chartState,false,saveChart)
  }
}
function chartPosition() {
  const s=chartState
  return s?.trade ? {...s.trade,status:s.status,error:s.fault || s.notice,reason:s.exit?.reason} : null
}
app.post('/api/live/chart-order',async(req,res)=>{
  const owner=loadSession()?.user_id
  if (!getAccessToken() || !owner) return res.status(401).json({error:'Connect Kite first'})
  const {action,type,at,revision,key,value}=req.body??{}
  const reject=error=>res.status(409).json({error})
  try {
    if (action==='semi' || action==='levels') {
      const date=dateIST(Date.now())
      ensureCH(date)
      if (chartState?.trade && chartState.owner!==owner) return reject('Account changed')
      const semi={...chartMode(date,owner),zone:null}
      if (action==='levels') {
        const levels=req.body.levels
        if (levels?.length && clock(Date.now())>='15:30') return reject('Daily levels close at 3:30 PM IST. Submit again tomorrow.')
        if (!Array.isArray(levels) || levels.length>4 || !levels.every(x=>Number.isFinite(x) && x>30 && x===+x.toFixed(2)))
          return reject('Enter up to four valid NIFTY levels')
        semi.levels=[...new Set(levels)]
      } else {
        if (typeof req.body.enabled!=='boolean') return reject('Invalid mode')
        semi.enabled=req.body.enabled
        if (semi.enabled && (_tmState.trade || _tmState.pending || _tmState.invalid || otherBusy(true)))
          return reject('Check existing positions before enabling SEMI MANUAL')
        if (semi.enabled && !setAuto({...autoChoice(date,false,_tmState),strategy:selection.active,userId:owner}))
          return reject('Could not disable AUTO')
      }
      chartState??={owner,date}
      const old=chartState.semi
      chartState.semi=semi
      try { saveChart() } catch(e) { chartState.semi=old; throw e }
      previousSemi=null
      return res.json({semi,enabled:_pdhlLiveState.enabled})
    }
    if (action==='buy') {
      const now=Date.now(), date=dateIST(now)
      ensureCH(date)
      manualDay(date)
      if (!['CE','PE'].includes(type) || _pdhlLiveState.enabled || _tmState.trade || _tmState.pending ||
          _tmState.invalid || otherBusy()) return reject('Turn AUTO off and verify positions before buying')
      if (!chartEntryOpen(clock(now))) return reject('Chart entries open from 09:15 until 14:00 IST')
      if (!chartTick || !liveFeed.isConnected() || now-chartTick.at>ch.maxTickAgeMs ||
          dateIST(chartTick.at)!==date || !chartEntryOpen(clock(chartTick.at)))
        return reject('Fresh market prices required before square-off')
      if (chartMode(date,owner).profitBooked) return reject('Profit booked. Chart trading finished for today.')
      await startChart(date,owner,type)
      if (!chartState.trade) return reject(chartState.notice || 'Entry cancelled')
    } else {
      const t=chartState?.trade
      if (!t || owner!==chartState.owner || at!==t.at) return reject('Position changed. Refresh the chart.')
      if (action==='sell' && t.confirmedQty && !chartState.pending) await chartEngine.manual()
      else if (action!=='level' || !chartEngine.changeLevel(at,revision,key,value))
        return reject('Level not saved. Check live price and position. SL needs at least 10 points of space.')
    }
    res.json({chartPosition:chartPosition(),chartReady:false})
  } catch { res.status(503).json({error:'Action unconfirmed. Check Kite and refresh.'}) }
})

let previousSemi=null,rangeRetry=0,rangeStart=null
function expireChartLevels(now) {
  const old=chartState?.semi
  const cleared=expiredLevels(old,dateIST(now),clock(now))
  if (!cleared) return
  chartState.semi=cleared
  previousSemi=null
  try { saveChart() } catch {
    chartState.semi=old
    console.error('Could not persist daily chart level cleanup. Retrying.')
  }
}
expireChartLevels(Date.now())
function chartMode(date,owner=loadSession()?.user_id) {
  const mode=chartState?.semi
  return mode && mode.owner===owner && mode.date===date ? mode :
    {date,owner,enabled:false,levels:[],zone:null,stops:0}
}
function startChart(date,owner,type,signal=null) {
  const now=Date.now()
  previousSemi=null
  chartState={...newDay(date),owner,chartManual:true,status:'placing',lastTick:chartTick.at,spot:chartTick.price,
    semi:{...chartMode(date,owner),zone:null},
    trade:{manualPosition:true,type,breakout:signal,
      manualZone:signal?null:manualZone(chartMode(date,owner).zone,type,chartTick.price),
      at:now,openedAt:ist(now).slice(11,19),entrySpot:chartTick.price,confirmedQty:0,revision:0}}
  chartEngine=makeCH(chartState,false,saveChart)
  return chartEngine.heartbeat()
}
function watchSemi(date,tick) {
  const owner=loadSession()?.user_id
  const mode=chartMode(date,owner)
  if (!owner || mode.profitBooked ||
      _pdhlLiveState.enabled || _tmState.trade || _tmState.pending || _tmState.invalid || otherBusy() ||
      !liveFeed.isConnected() || dateIST(tick.at)!==date || Date.now()-tick.at>ch.maxTickAgeMs ||
      !chartEntryOpen(clock(tick.at)) || !chartEntryOpen(clock(Date.now()))) {
    previousSemi=null
    return
  }
  // Manual zone tracking starts on the first eligible tick, even without saved prices.
  if (mode!==chartState?.semi) {
    chartState??={owner,date}
    chartState.semi=mode
    previousSemi=null
  }
  const {gap,prices}=semiReferences(_tmState,tick.open || _tmState.open)
  const after=mode.enabled && mode.stops<SEMI_STOP_LIMIT && gap && clock(tick.at)>='11:00'
  // Keep the 11:00 crossing eligible while Kite publishes the final minute.
  // Never replay a move from before activation or across a feed outage.
  if (!previousSemi || tick.at-previousSemi.at>ch.maxTickAgeMs) rangeStart=null
  if (after && !mode.range && previousSemi && clock(previousSemi.at)<'11:00' &&
      tick.at-previousSemi.at<=ch.maxTickAgeMs) rangeStart=tick.at
  if (after && !mode.range && Date.now()>rangeRetry) {
    rangeRetry=Date.now()+15000
    morningBars(date,'11:00').then(bars=>{
      const range=morningRange(date,bars)
      if (range && chartState?.semi===mode) {
        mode.range=range
        saveChart()
      }
    }).catch(()=>auditCH('SEMI morning range unavailable'))
  }
  const prev=previousSemi && tick.at-previousSemi.at<=ch.maxTickAgeMs ? previousSemi.price : null
  previousSemi=tick
  const zone=mode.zone
  const initial=rangeStart!==null && tick.at-rangeStart<=ch.maxTickAgeMs
  const signal=breakout(mode,prev,tick.price,prices,after?mode.range:null,initial)
  if (mode.range) rangeStart=null
  if (signal) return startChart(date,mode.owner,signal.type,signal)
  if (zone!==mode.zone) saveChart()
}

function driveCH(tick,token=getAccessToken()) {
  const date = dateIST(Date.now())
  if (!token) return
  if (tick && !tick.backup && tick.price>0 && Number.isFinite(tick.at) && tick.at<=Date.now()+1000 &&
      (!chartTick || tick.at>=chartTick.at)) chartTick=tick
  const wasTrading=!!chartState?.trade
  if (chartState?.trade && chartState.owner===loadSession()?.user_id) {
    try {
      const result=tick ? chartEngine.tick(tick) : chartEngine.heartbeat()
      result?.catch(()=>auditCH('chart worker error'))
    } catch { auditCH('chart state error') }
  }
  ensureCH(date)
  try { manualDay(date) } catch { auditCH('manual state unreadable') }
  if (!wasTrading && tick && tick===chartTick) {
    try { watchSemi(date,tick)?.catch(()=>auditCH('SEMI entry error')) }
    catch { auditCH('SEMI worker error') }
  }
  for (const t of _manualTrades) {
    if (!t.state?.trade || !(t.state.trade.held || t.state.exit || t.state.pending)) continue
    const engine = manualEngine(t)
    try {
      const result = tick ? engine.tick({...tick,live:true}) : engine.heartbeat()
      result?.catch(()=>auditCH('manual worker error'))
    } catch { auditCH('manual state error') }
  }
  for (const [state,engine] of [[_tmState,liveCH],[_tmPaperState,paperCH]]) {
    if (state.invalid || (engine === liveCH && !state.trade && !_pdhlLiveState.targetMode)) continue
    if (!state.trade && state.dayDone && (tick || !isC6(state) || !state.opening ||
        state.opening==='Normal' || state.g3?.frozenAt || state.date!==date || clock(Date.now())<c6.reduce)) continue
    try {
      if (tick && !state.levels.length && !state.trade) continue
      const result = tick ? engine.tick({...tick,live:true}) : engine.heartbeat()
      result?.catch(()=>auditCH('worker error'))
    } catch { auditCH('state error') }
  }
}

// Chart clients share the existing full-mode subscription. Never queue a
// backlog of old quotes for a slow client. EventSource will resynchronise.
const chartClients=new Set()
app.get('/api/analysis/spot-stream',(req,res)=>{
  const session=getAccessToken()
  if (!session) return res.sendStatus(401)
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform',
    'X-Accel-Buffering':'no'})
  res.write('retry: 3000\n\n')
  const send=(message,token)=>{
    if (res.destroyed || token!==session || !res.write(message)) {
      chartClients.delete(send)
      res.end()
    }
  }
  chartClients.add(send)
  const keepAlive=setInterval(()=>send(': ping\n\n',getAccessToken()),15000)
  res.on('close',()=>{ clearInterval(keepAlive); chartClients.delete(send) })
})
liveFeed.onSpot(tick=>{
  const token=getAccessToken()
  driveCH(tick,token)
  if (!chartClients.size || !Number.isFinite(tick.at) || !(tick.price>0)) return
  const age=Date.now()-tick.at
  if (age>ch.maxTickAgeMs || age< -1000 || clock(tick.at)<'09:15' || clock(tick.at)>='15:30') return
  const message='data: '+JSON.stringify({at:tick.at,price:tick.price})+'\n\n'
  for (const send of chartClients) send(message,token)
})
liveFeed.onOption((token,price)=>{
  if (chartState?.trade?.expiry && chartState.trade.token===token && chartState.owner===loadSession()?.user_id) {
    try { chartEngine.premium(price)?.catch(()=>auditCH('chart premium worker error')) }
    catch { auditCH('chart premium state error') }
  }
  for (const [state,engine] of [[_tmState,liveCH],[_tmPaperState,paperCH]]) {
    if (engine && !state.invalid && state.trade?.token===token) {
      try { engine.premium(price)?.catch(()=>auditCH('premium worker error')) }
      catch { auditCH('premium state error') }
    }
  }
})
// Independent of REST polling and price changes, including when AUTO is switched off.
setInterval(()=>{
  expireChartLevels(Date.now())
  const time = clock(Date.now())
  const weekday = new Date(Date.now()+330*60000).getUTCDay()
  if (weekday > 0 && weekday < 6 && time >= ch.marketOpenTime && time < '15:30')
    liveFeed.checkSpotFeed()
  if (time >= '09:00' && time <= '15:35' || _tmState.trade || _tmPaperState.trade) driveCH()
},1000)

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
  if (_pdhlLiveState.targetMode || _tmState.trade || !_pdhlLiveState.enabled) return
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
      openedAt: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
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
      closedAt: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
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
let _pdhlCprTop    = null  // today's CPR top (prev-day pivot calc)
let _pdhlCprBottom = null  // today's CPR bottom
let _pdhlCprDate   = null  // prev-day date for which CPR was last computed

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
      const slPts = { index: 25, idx25: 25, idx30: 30, idx35: 35 }[slType]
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
    case 'tm_target':          return 'Target P&L reached'
    case 'tm_loss_lock':       return 'Loss lock floor hit — final trade'
    case 'tm_loss_limit':      return 'Daily loss limit — 17% of capital'
    case 'emergency_sl_expiry': return 'Emergency SL — 20% premium cap (expiry)'
    case 'emergency_sl_final':  return `Emergency SL — final trade cap (max 10% / half prev-SL)`
    case 'auto_sl':     return 'Auto trade close — SL hit'
    case 'auto_target': return 'Auto trade close — Target hit'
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
    openTrade:        s.trade ?? null,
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
    tm2ndSlCumulPct:          s.tm2ndSlCumulPct          ?? null,
    tmLossLockFloor:          s.tmLossLockFloor          ?? null,
    tmLossLockSlSuppressed:   s.tmLossLockSlSuppressed   ?? false,
  })
}

function pdhlNewDay(today) {
  const { enabled, riskRulesEnabled, lossMode, applyOnExpiry, reducingCapital, targetMode, stopAfterFirstLoss } = _pdhlLiveState
  if (_pdhlPendingTimer) { clearTimeout(_pdhlPendingTimer); _pdhlPendingTimer = null }

  const saved = readJson(PDHL_DAY_STATE_FILE, null)
  if (saved?.date === today) {
    // Restore an open position (exact SL anchor + peaks) so a mid-trade restart resumes
    // seamlessly; the per-tick Kite reconciliation below closes it if the position is gone.
    const _hasOpen = saved.openTrade && ['active', 'pending_fill', 'closing'].includes(saved.status)
    const safeStatus = _hasOpen
      ? (saved.status === 'closing' ? 'active' : saved.status)
      : (['placing', 'pending_fill', 'active', 'closing'].includes(saved.status) ? 'idle' : saved.status)
    _pdhlLiveState = {
      date:              today,
      enabled, // Shared AUTO choice is handled by syncAuto.
      riskRulesEnabled:  saved.riskRulesEnabled  ?? riskRulesEnabled,
      lossMode:          saved.lossMode          ?? lossMode,
      applyOnExpiry:     saved.applyOnExpiry     ?? applyOnExpiry,
      reducingCapital:   saved.reducingCapital   ?? reducingCapital,
      firstCandleException: saved.firstCandleException ?? false,
      stopAfterFirstLoss:   saved.stopAfterFirstLoss   ?? false,
      lockProfit: false, indexLockEnabled: false,
      initialCapital:    saved.initialCapital    ?? null,
      firstTouchedLevel: saved.firstTouchedLevel ?? null,
      fceTouched: null, fceSeenBelowPDH: false, fceSeenAbovePDL: false,
      fceSlCount:        saved.fceSlCount        ?? 0,
      fceDone:           saved.fceDone           ?? false,
      status:            safeStatus,
      trade:             _hasOpen ? saved.openTrade : null,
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
      customTriggerLevel: null,
      customTriggerUsed:        saved.customTriggerUsed        ?? false,
      targetMode: true,
      tm2ndSlCumulPct:          saved.tm2ndSlCumulPct          ?? null,
      tmLossLockFloor:          saved.tmLossLockFloor          ?? null,
      tmLossLockSlSuppressed:   saved.tmLossLockSlSuppressed   ?? false,
    }
    console.log(`[pdhl] restored today's state — trades=${_pdhlLiveState.dayTrades} pnl=${_pdhlLiveState.dayPnl} status=${_pdhlLiveState.status}${_pdhlLiveState.trade ? ' openTrade=' + _pdhlLiveState.trade.symbol : ''}`)
    return
  }

  _pdhlLiveState = {
    date: today, enabled, riskRulesEnabled, lossMode, applyOnExpiry, reducingCapital, targetMode, stopAfterFirstLoss,
    firstCandleException: false, lockProfit: false, indexLockEnabled: false, initialCapital: null,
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
  if (slType === 'index')           return 25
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
// PDH trades (nearHigh=true):  CE SL = close <= anchor-25;  PE SL = close >= anchor+10
// PDL trades (nearHigh=false): PE SL = close >= anchor+25;  CE SL = close <= anchor-10
function pdhlSlHitClose(trade, lastClose) {
  if (lastClose == null) return false
  const { type, slAnchor: anchor, nearHigh } = trade
  if (anchor == null || nearHigh == null) return false
  if (nearHigh) {
    const sl = type === 'CE' ? anchor - 25 : anchor + 10
    return type === 'CE' ? lastClose <= sl : lastClose >= sl
  } else {
    const sl = type === 'PE' ? anchor + 25 : anchor - 10
    return type === 'PE' ? lastClose >= sl : lastClose <= sl
  }
}

// LTP-based SL for default mode (all non-FCE trades).
// CE: fires when niftyLtp ≤ max(anchor−25, entrySpot−45)   ← whichever is closer to entry
// PE: fires when niftyLtp ≥ min(anchor+25, entrySpot+45)
// If a profit-target override forces pct15 SL, that takes precedence.
function pdhlSlHitLtp(trade, niftyLtp, currentPrem) {
  const { type, slAnchor, entrySpot, slType, entryPremium } = trade
  if (slType?.startsWith('pct') && entryPremium != null && currentPrem != null)
    return currentPrem <= entryPremium * (1 - parseInt(slType.slice(3)) / 100)
  if (slType === 'entry25') {  // 4th-and-final DayHL trade: fixed 25-pt SL from entry spot
    if (entrySpot == null) return false
    if (type === 'CE') return niftyLtp <= (entrySpot - 25)
    return niftyLtp >= (entrySpot + 25)
  }
  if (entrySpot == null) return false
  const anchor = slAnchor ?? entrySpot   // fall back to entrySpot when no anchor set (e.g. synced manual trades)
  if (type === 'CE') return niftyLtp <= Math.max(anchor - 25, entrySpot - 45)
  return niftyLtp >= Math.min(anchor + 25, entrySpot + 45)
}

// Returns true when the 45-pt entry SL (not the anchor SL) governs — i.e. entry was
// far enough from anchor that entrySpot±45 is CLOSER to entry than anchor∓25.
function pdhlIs45ptSl(trade) {
  const { type, slAnchor: anchor, entrySpot } = trade
  if (anchor == null || entrySpot == null) return false
  if (type === 'CE') return (entrySpot - 45) > (anchor - 25)   // 45-pt level is higher → fires first
  return (entrySpot + 45) < (anchor + 25)                       // 45-pt level is lower  → fires first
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
  if (_pdhlLiveState.targetMode) return (_pdhlLiveState.slCount ?? 0) >= (isExpiry ? 1 : 3)
  const { lossMode, applyOnExpiry, slCountPre, slCountPost } = _pdhlLiveState
  if (lossMode === 1) return pdhlDayLimitHit(capital, dayPnl, isExpiry)
  if (isExpiry && !applyOnExpiry) return pdhlDayLimitHit(capital, dayPnl, isExpiry)
  if (lossMode === 2) return istMins >= 750 && slCountPost >= 4
  return false
}

async function pdhlSellPosition(tradingsymbol, quantity, isExpiry = false, product = null, orderIds = []) {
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

let _activeOptToken = null   // { symbol, token } — the option the WS is currently subscribed to

// Resolve an option's instrument_token from the in-memory caches (no REST call).
function optTokenFor(symbol) {
  if (!symbol) return null
  if (_nfoArchive[symbol]?.token) return _nfoArchive[symbol].token
  const inst = _nfoCache.data?.find(i => i.tradingsymbol === symbol)
  return inst?.token ?? null
}

async function pdhlGetOptLtp(symbol, signal) {
  // Prefer a fresh WebSocket tick (real-time) when the option is subscribed; fall back to REST.
  const tok = optTokenFor(symbol)
  if (tok != null) {
    const ws = liveFeed.getLtp(tok)
    if (ws != null && liveFeed.getTickAge(tok) < 5000) return ws
  }
  try {
    const r = await kiteGet(`/quote?i=${encodeURIComponent(`NFO:${symbol}`)}`, signal)
    return r.data?.[`NFO:${symbol}`]?.last_price ?? null
  } catch { return null }
}

async function pdhlGetOptionInfo(level, type, capital, otm = 1, fixedLots = null, signal) {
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
  const prem = await pdhlGetOptLtp(inst.tradingsymbol, signal)
  const lots = fixedLots != null
    ? fixedLots
    : (prem && prem > 0) ? Math.max(1, Math.floor(capital / (prem * OPT_LOT))) : 1
  return { symbol: inst.tradingsymbol, strike, expiry, lots, currentPremium: prem, lotSize: inst.lotSize || OPT_LOT }
}

function pdhlCloseTradeState(pnl, reason, capital, isExpiry, exitSpot = null, closedAtOverride = null) {
  const _entryPremOk = (_pdhlLiveState.trade?.entryPremium ?? 0) > 0
  if (_entryPremOk) {
    _pdhlLiveState.dayPnl += pnl ?? 0
  } else {
    console.warn(`[pdhl] Trade exited with entryPremium=0 — P&L update skipped (computed=${pnl}, reason=${reason}). Check LTP fetch at order placement.`)
  }
  _pdhlLiveState.dayTrades += 1

  const istNow   = new Date(Date.now() + 330 * 60000)
  const istMins  = istNow.getUTCHours() * 60 + istNow.getUTCMinutes()
  const closedAt = closedAtOverride ?? new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })

  // Only count SL exits that actually book a loss — profitable exits (trail above entry) don't penalise the counter
  if ((reason === 'sl' || reason === 'trail_sl') && (pnl ?? 0) < 0) {
    if (istMins < 750) _pdhlLiveState.slCountPre  += 1
    else               _pdhlLiveState.slCountPost += 1
  }
  // In target mode (non-expiry), FCE-originated SLs don't count toward the normal-phase SL limit.
  // On expiry days, all SLs (FCE and normal) count toward the single shared budget.
  // Emergency SL exits also count toward the SL budget so the day ends cleanly.
  const _isFceSl = _pdhlLiveState.targetMode && !isExpiry && (_pdhlLiveState.trade?.fceOriginated ?? false)
  const _isEmergencySl = reason === 'emergency_sl_expiry' || reason === 'emergency_sl_final'
  if ((reason === 'sl' || _isEmergencySl) && (pnl ?? 0) < 0 && !_isFceSl) {
    _pdhlLiveState.slCount = (_pdhlLiveState.slCount ?? 0) + 1
    // Capture cumulative P&L % at the 2nd normal-phase SL for final-trade loss lock reference
    if (_pdhlLiveState.targetMode && !isExpiry && (_pdhlLiveState.slCount ?? 0) === 2) {
      const refCap = _pdhlLiveState.initialCapital ?? capital
      if (refCap > 0) _pdhlLiveState.tm2ndSlCumulPct = _pdhlLiveState.dayPnl / refCap
    }
  }

  // Reset per-trade lock state; tm2ndSlCumulPct persists for the rest of the day
  _pdhlLiveState.tmLossLockFloor        = null
  _pdhlLiveState.tmLossLockSlSuppressed = false

  _pdhlLiveState.lockProfit = false        // reset for next trade
  _pdhlLiveState.indexLockEnabled = false  // reset for next trade

  if (_pdhlLiveState.trade) {
    const _ep  = _pdhlLiveState.trade.entryPremium ?? 0
    const _qty = _pdhlLiveState.trade.confirmedQty ?? (_pdhlLiveState.trade.lots ?? 1) * OPT_LOT
    const _lts = _pdhlLiveState.trade.lots ?? 1
    if (_ep > 0 && _qty > 0) {
      const _xp = _ep + (pnl ?? 0) / _qty
      _weeklyState.weekChargesAccum = (_weeklyState.weekChargesAccum ?? 0) + computeTradeCharges(_ep, Math.max(0.05, _xp), _lts)
    }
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
  const slLimitHit    = (_pdhlLiveState.slCount ?? 0) >= (_pdhlLiveState.targetMode ? (isExpiry ? 1 : 3) : 3)
  if (_pdhlLiveState.dayProfitBooked) {
    _pdhlLiveState.status = 'disabled_profit'
  } else if (_pdhlLiveState.dayHLFinalUsed) {
    // 4th-and-final DayHL trade has exited → day is truly done regardless of day type
    _pdhlLiveState.status = 'disabled_loss'
  } else if (reason === 'tm_loss_lock') {
    // Final-trade lock floor hit — day ends immediately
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
  if (_pdhlLiveState.targetMode || _tmState.trade || !_pdhlLiveState.enabled) return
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
  if (_pdhlLiveState.dayProfitBooked && !pt.isCustomOverride) return
  if ((_pdhlLiveState.slCount ?? 0) >= (_pdhlLiveState.targetMode ? (isExpiry ? 1 : 3) : 3) && !_pdhlLiveState.dayHLFinalArmed && !pt.isCustomOverride) return

  // Resolve symbol, direction, and entry details
  let type, symbol, strike, lots, tradeLots, entrySpot, slAnchor

  {
    const { touchInfo } = pt
    ;({ type, symbol, strike, lots } = touchInfo)
    // Target mode: round to nearest lots from 30% capital and actual premium (expiry same as non-expiry)
    if (!pt.fixedLots && _pdhlLiveState.targetMode && (touchInfo.currentPremium ?? 0) > 0) {
      tradeLots = Math.max(1, Math.round(tradeCap / (touchInfo.currentPremium * OPT_LOT)))
    } else {
      // If capital was capped, scale lots down proportionally (only when not fixedLots)
      tradeLots = (!pt.fixedLots && tradeCap < rawCapital && rawCapital > 0)
        ? Math.max(1, Math.floor(Number(lots) * tradeCap / rawCapital))
        : Number(lots)
    }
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

  if (_pdhlLiveState.targetMode || _tmState.trade || !_pdhlLiveState.enabled) return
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

    // When buy needed multiple chunks, confirm actual filled qty from Kite positions.
    // A single-chunk buy equals tradeLots * OPT_LOT so the lookup is a no-op in that case.
    let confirmedQty = tradeLots * OPT_LOT
    if (chunks.length > 1) {
      try {
        await new Promise(r => setTimeout(r, 1200))  // brief wait for Kite to reflect fills
        const posData = await kiteGet('/portfolio/positions')
        const pos = (posData.data?.day ?? []).find(p => p.tradingsymbol === symbol)
        if (pos) confirmedQty = Math.max(pos.day_buy_quantity - pos.day_sell_quantity, 0)
      } catch {}
    }
    const confirmedLots = Math.max(1, Math.round(confirmedQty / OPT_LOT))

    _pdhlLiveState.status = 'pending_fill'
    _pdhlLiveState.trade  = {
      symbol, type, strike: Number(strike), lots: confirmedLots, confirmedQty, slType,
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
      _pdhlLiveState.initialCapital = tradeCap
    }
    bustFundsCache(); bustDayActivityCache()
    console.log(`[pdhl-autoplace] ${pt.touchInfo?.isTouchWindow ? 'touch-window' : pt.isFce ? 'fce' : 'candle-close'} ${type} ${symbol} placed (${confirmedLots} lots${confirmedLots !== tradeLots ? ` [intended ${tradeLots}]` : ''} cap=${tradeCap})`)
  } catch (e) {
    console.error('[pdhl-autoplace]', e.message)
    _pdhlLiveState.status = 'idle'
  }
}

// ── GET /api/live/pdhl-state ─────────────────────────────────────────
async function runLiveTick(query = {}) {   // extracted from GET /api/live/pdhl-state (thin route added below)
  if (!getAccessToken()) return { connected: false }

  const today    = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const lotsQS   = parseInt(query.lots)
  const fixedLots = (Number.isInteger(lotsQS) && lotsQS >= 1 && lotsQS <= 15) ? lotsQS : null
  const _capQS      = Number(query.capital)
  const _capQSValid = fixedLots == null && _capQS >= 2000 && _capQS % 2000 === 0
  let capital       = fixedLots != null
    ? fixedLots * OPT_LOT * 100  // rough effective capital for loss-limit checks
    : (_capQSValid ? _capQS : 15000)  // temp; refined below after funds are known
  const slType   = query.sltype || 'index'
  const otm      = [0, 1, 2, 3].includes(Number(query.otm)) ? Number(query.otm) : 0
  const isExpiry = await isLiveExpiryDay(today)

  if (_pdhlLiveState.date !== today) pdhlNewDay(today)
  if (_gapGoState.date !== today) gapGoNewDay(today)
  if (_atmState.date !== today) atmNewDay(today)
    ensureCH(today)

  try {
    const fromDate = new Date(Date.now() + 330 * 60000 - 7 * 86400000).toISOString().slice(0, 10)
    const [candleR, niftyR, fundsR, posR, ordR, gttR, dailyR] = await Promise.allSettled([
      kiteGet(`/instruments/historical/${NIFTY_INDEX_TOKEN}/5minute?from=${fromDate}+09:00:00&to=${today}+15:30:00`),
      kiteGet('/quote?i=NSE%3ANIFTY%2050'),
      kiteGet('/user/margins'),
      kiteGet('/portfolio/positions'),
      kiteGet('/orders'),
      kiteGet('/gtt/triggers'),
      fetchNiftyDailyCandles(today),
    ])

    const daily = dailyR.status === 'fulfilled' ? dailyR.value : []
    const previous = daily.filter(b=>b[0].slice(0,10)<today).sort((a,b)=>a[0].localeCompare(b[0])).at(-1)
    const valid = previous && previous[2]>=previous[3] && previous[3]>0
    const pdh = valid ? previous[2] : null
    const pdl = valid ? previous[3] : null
    const pdhDate = valid ? previous[0].slice(0,10) : null
    if (valid && pdhDate !== _pdhlCprDate) {
      const pivot = (pdh+pdl+previous[4])/3
      const base = (pdh+pdl)/2
      _pdhlCprTop = Number(Math.max(base,2*pivot-base).toFixed(2))
      _pdhlCprBottom = Number(Math.min(base,2*pivot-base).toFixed(2))
      _pdhlCprDate = pdhDate
    }
    let todayCandlesAll = []
    let _formingClose = null   // close of the live forming 5-min bar — kept for FCE; level strategies use only CLOSED bars

    if (candleR.status === 'fulfilled') {
      const allC = (candleR.value.data?.candles ?? []).map(c => [c[0], c[1], c[2], c[3], c[4]])
      todayCandlesAll = allC.filter(c => c[0].startsWith(today))
      // Level strategies (PDH/PDL, range, custom, Day H/L, Gap&Go) act on CLOSED 5-min
      // bars only — drop the still-forming bar so live entries fire on candle close and
      // match the backtest. The forming bar's close is kept in _formingClose for FCE.
      if (todayCandlesAll.length) {
        const _lc = todayCandlesAll[todayCandlesAll.length - 1]
        const [_lh, _lm] = _lc[0].slice(11, 16).split(':').map(Number)
        const _nd   = new Date(Date.now() + 330 * 60000)
        const _nowM = _nd.getUTCHours() * 60 + _nd.getUTCMinutes()
        if (_nowM < (_lh * 60 + _lm) + 5) { _formingClose = _lc[4]; todayCandlesAll.pop() }
      }
    }

    const completed = clock(Date.now()) >= '16:00' && daily.find(b=>b[0].startsWith(today) && b[2]>=b[3] && b[3]>0)
    const nextDayPdh = completed ? completed[2] : null
    const nextDayPdl = completed ? completed[3] : null
    const nextDayDate = completed ? today : null

    // Extra level computation moved to after niftyLtp is initialized (below)

    // After 3:35 PM IST: persist today's H/L as tomorrow's PDH/PDL.
    const _istNowMs = Date.now() + 330 * 60000
    const _istNowDt = new Date(_istNowMs)
    const _istMins  = _istNowDt.getUTCHours() * 60 + _istNowDt.getUTCMinutes()
    const _istSecs  = _istNowDt.getUTCHours() * 3600 + _istNowDt.getUTCMinutes() * 60 + _istNowDt.getUTCSeconds()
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

    if (completed && _pdhlDayHlSavedDate !== today) {
      const todayHigh = nextDayPdh
      const todayLow = nextDayPdl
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

    let niftyLtp = niftyR.status === 'fulfilled'
      ? niftyR.value.data?.['NSE:NIFTY 50']?.last_price ?? null : null
    // Prefer a fresh WebSocket tick (real-time) over the REST quote; fall back if stale/missing.
    {
      const _wsN = liveFeed.getLtp(liveFeed.NIFTY_INDEX_TOKEN)
      if (_wsN != null && liveFeed.getTickAge(liveFeed.NIFTY_INDEX_TOKEN) < 5000) niftyLtp = _wsN
    }
    if (niftyLtp) _lastNiftyLtp = niftyLtp
    // Use a timestamped REST quote for protection only during a ticker outage.
    const backup = niftyR.value?.data?.['NSE:NIFTY 50']
    if (backup?.last_price && liveFeed.getTickAge(liveFeed.NIFTY_INDEX_TOKEN)>ch.maxTickAgeMs) {
      const at=Date.parse(String(backup.timestamp).replace(' ','T')+'+05:30')
      if (chartState?.trade && chartState.owner===loadSession()?.user_id)
        chartEngine.tick({at,price:backup.last_price,backup:true})?.catch(()=>auditCH('chart backup error'))
      for (const [state,engine] of [[_tmState,liveCH],[_tmPaperState,paperCH]]) {
        if (state.trade && !state.invalid)
          engine.tick({at,price:backup.last_price,backup:true})?.catch(()=>auditCH('backup spot error'))
      }
    }

    // After 4:00 PM: extra levels + historical nearest-level detection for next day.
    if ((nextDayPdh != null || nextDayPdl != null) && niftyLtp != null) {
      if (_nextSessionState.date !== today) {
        _nextSessionState = { ..._NSS_DEFAULTS, date: today }
      }
      // Running max/min extra level (niftyLtp exceeded today's session range)
      if (nextDayPdh != null && niftyLtp > nextDayPdh) {
        if (_nextSessionState.extraHigh == null || niftyLtp > _nextSessionState.extraHigh) {
          _nextSessionState.extraHigh = niftyLtp
          saveNextSessionState()
          console.log(`[nextSess] extraHigh updated: ${niftyLtp} vs nextDayPdh=${nextDayPdh}`)
        }
      }
      if (nextDayPdl != null && niftyLtp < nextDayPdl) {
        if (_nextSessionState.extraLow == null || niftyLtp < _nextSessionState.extraLow) {
          _nextSessionState.extraLow = niftyLtp
          saveNextSessionState()
          console.log(`[nextSess] extraLow updated: ${niftyLtp} vs nextDayPdl=${nextDayPdl}`)
        }
      }
      // Historical level detection: recompute whenever topLevel/botLevel changes (extraHigh keeps rising)
      const _histTopLevel = Math.max(nextDayPdh ?? 0, _nextSessionState.extraHigh ?? 0)
      const _histBotLevel = Math.min(nextDayPdl ?? Infinity, _nextSessionState.extraLow ?? Infinity)
      const _needHistRecompute = !_nextSessionState.histFetched
        || !_nextSessionState.histLevels?.length
        || _nextSessionState.histTopLevel !== _histTopLevel
        || _nextSessionState.histBotLevel !== _histBotLevel
      if (_needHistRecompute) {
        try {
          const dailyCandles = await fetchNiftyDailyCandles(today)
          // Last 250 trading days; exclude today's (last) candle which may still be live
          const last250 = dailyCandles.filter(b=>b[0].slice(0,10)<today).slice(-250)
          const topZone = _histTopLevel > 0 ? Math.ceil(_histTopLevel * 0.0012) : 0
          const botZone = _histBotLevel < Infinity ? Math.ceil(_histBotLevel * 0.0012) : 0
          const toIstDate = ts => new Date(new Date(ts).getTime() + 330 * 60000).toISOString().slice(0, 10)
          // A historical H level is only valid if no LATER candle had H >= that level
          // (meaning the price was actually untouched since the original candle).
          // Likewise a historical L level is only valid if no later candle had L <= that level.
          // This is detected via suffix max H / suffix min L computed from newest→oldest.
          const n = last250.length
          const sfxH = new Array(n + 1).fill(0)          // sfxH[i] = max H of last250[i..n-1]
          const sfxL = new Array(n + 1).fill(Infinity)   // sfxL[i] = min L of last250[i..n-1]
          for (let i = n - 1; i >= 0; i--) {
            sfxH[i] = Math.max(last250[i][2], sfxH[i + 1])
            sfxL[i] = Math.min(last250[i][3], sfxL[i + 1])
          }
          // sfxH[i+1] = max H of all candles AFTER index i; sfxL[i+1] = min L of all candles after i.
          // c[2] > sfxH[i+1] → no later candle reached this high → truly unvisited since this candle.
          // c[3] < sfxL[i+1] → no later candle dropped to this low → truly unvisited since this candle.
          // c[3] > sfxH[i+1] → candle LOW above PDH never re-tested from below → gap-up overhead resistance.
          // c[2] < sfxL[i+1] → candle HIGH below PDL never re-tested from above → gap-down support.
          const histLevels = []
          for (let i = 0; i < n; i++) {
            const c = last250[i], date = toIstDate(c[0])
            if (c[2] > _histTopLevel + topZone && c[2] > sfxH[i + 1])
              histLevels.push({ level: parseFloat(c[2].toFixed(2)), date })
            if (c[3] < _histBotLevel - botZone && c[3] < sfxL[i + 1])
              histLevels.push({ level: parseFloat(c[3].toFixed(2)), date })
            if (c[3] > _histTopLevel + topZone && c[3] > sfxH[i + 1])
              histLevels.push({ level: parseFloat(c[3].toFixed(2)), date })
            if (c[2] < _histBotLevel - botZone && c[2] < sfxL[i + 1])
              histLevels.push({ level: parseFloat(c[2].toFixed(2)), date })
          }
          histLevels.sort((a, b) => a.level - b.level)
          _nextSessionState.histLevels   = histLevels
          _nextSessionState.histFetched  = true
          _nextSessionState.histTopLevel = _histTopLevel
          _nextSessionState.histBotLevel = _histBotLevel
          saveNextSessionState()
          console.log(`[histLevels] ${histLevels.length} levels outside range [${_histBotLevel?.toFixed(0)}, ${_histTopLevel?.toFixed(0)}]`)
        } catch (e) {
          console.error('[histLevels] fetch error:', e.message)
        }
      }
    }

    let funds = { cash: 0, collateral: 0, available: 0, total: 0 }
    if (fundsR.status === 'fulfilled') {
      const eq  = fundsR.value.data?.equity
      const avl = eq?.available || {}
      const c   = Number(avl.live_balance ?? avl.cash ?? 0)
      const col = parseFloat(avl.collateral || 0)
      if (!_tmState.trade) {
        _tmState.sizingMargin=availableMargin(eq)
        _tmState.availableCapital=isF7(_tmState)?realisedFunds(eq):eq?.net ?? null
      }
      funds = {
        cash:      c,
        collateral: col,
        available: availableMargin(eq) || 0,
        total:     parseFloat((eq?.net || 0).toFixed(2)), // max deployable margin
      }
    }

    // ── Weekly tracker: margin sync, week boundary, expiry-day eval ─────
    if (funds.available > 0) {
      _weeklyState.lastKiteMargin     = funds.available
      _weeklyState.lastKiteMarginTime = new Date().toISOString()

      const currentWednesday = getWednesdayIST(today)
      if (_weeklyState.weekStartDate !== currentWednesday) {
        const lots = _weeklyState.nextWeekLots ?? _weeklyState.lots ?? 1
        _weeklyState = {
          ..._weeklyState,
          lots,
          weekStartDate:        currentWednesday,
          weekCumulPnl:         0,
          weekChargesAccum:     0,
          todayDate:            today,
          todayKitePnl:         0,
          expiryEvalDone:       false,
          inauguralEvalDone:    false,
          nextWeekLots:         lots,
          lastKiteMargin:       funds.available,
          lastKiteMarginTime:   new Date().toISOString(),
          weekProtectionActive: false,
        }
        saveWeeklyState()
        console.log(`[weekly] New week: ${currentWednesday} lots=${lots}`)
      }

      const isExpiryToday = await isLiveExpiryDay(today)
      if (isExpiryToday && _istMins >= 930 && !_weeklyState.expiryEvalDone && _weeklyState.weekStartDate != null) {
        const currentLots = _weeklyState.lots ?? 1
        if (!_weeklyState.firstEvalDone) {
          // Inaugural week — keep lots unchanged, just mark the first eval done
          _weeklyState.nextWeekLots    = currentLots
          _weeklyState.expiryEvalDone  = true
          _weeklyState.firstEvalDone   = true
          _weeklyState.inauguralEvalDone = true
          saveWeeklyState()
          console.log(`[weekly] Inaugural expiry eval: lot scaling skipped, lots stays at ${currentLots} for next week`)
        } else {
          const weekTarget    = currentLots * 5000
          const weekGrossPnl  = (_weeklyState.weekCumulPnl ?? 0) + (_weeklyState.todayKitePnl ?? 0)
          const pnl           = weekGrossPnl - (_weeklyState.weekChargesAccum ?? 0)
          let nextLots        = currentLots
          if (pnl >= weekTarget)  nextLots = nextLots + 1
          else if (pnl < 0)       nextLots = Math.max(1, nextLots - 1)
          _weeklyState.nextWeekLots   = nextLots
          _weeklyState.expiryEvalDone = true
          saveWeeklyState()
          console.log(`[weekly] Expiry eval: pnl=${pnl} target=${weekTarget} lots=${currentLots}→${nextLots}`)
        }
      }

      if (Date.now() - _weeklyMarginSaveTs > 60000) {
        _weeklyMarginSaveTs = Date.now()
        saveWeeklyState()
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

    // Weekly tracker: sync today's Kite P&L every tick; roll over at day boundary
    if (kiteDayPnl != null) {
      const prevDate = _weeklyState.todayDate
      if (prevDate && prevDate !== today) {
        // IST date changed — commit yesterday's kite P&L into the week cumulative
        _weeklyState.weekCumulPnl = (_weeklyState.weekCumulPnl ?? 0) + (_weeklyState.todayKitePnl ?? 0)
        console.log(`[weekly] Day rolled ${prevDate}→${today} +${_weeklyState.todayKitePnl ?? 0} weekCumulPnl=${_weeklyState.weekCumulPnl}`)
        saveWeeklyState()
      }
      _weeklyState.todayDate    = today
      // Before 9:15 AM IST Kite "day" positions still reflect the PREVIOUS session — use 0 until session opens
      _weeklyState.todayKitePnl = _istMins >= 555 ? kiteDayPnl : 0

      // Mid-week drawdown protection: if week net P&L <= -(lots×5000), force 1-lot for rest of week
      if (!_weeklyState.weekProtectionActive && (_weeklyState.lots ?? 1) > 1) {
        const _wGross  = (_weeklyState.weekCumulPnl ?? 0) + (_weeklyState.todayKitePnl ?? 0)
        const _wNet    = _wGross - (_weeklyState.weekChargesAccum ?? 0)
        const _wTarget = (_weeklyState.lots ?? 1) * 5000
        if (_wNet <= -_wTarget) {
          _weeklyState.weekProtectionActive = true
          saveWeeklyState()
          console.log(`[weekly] Mid-week protection triggered: weekNetPnl=${_wNet} <= -${_wTarget}. Forcing 1 lot for rest of week.`)
        }
      }
    }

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
        if ((o.tag === 'pdhlbot' || o.tag === 'tmbot') && o.transaction_type === 'BUY' && o.status === 'COMPLETE')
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
        // Use the specific buy order's fill price so the entry premium reflects THIS trade's actual fill,
        // not the cumulative average across all buys of this symbol today.
        const specificBuyOrd = ordR.status === 'fulfilled' && _pdhlLiveState.trade.orderId
          ? (ordR.value.data ?? []).find(o => o.order_id === _pdhlLiveState.trade.orderId && o.status === 'COMPLETE')
          : null
        const fillPrem = specificBuyOrd?.average_price > 0
          ? parseFloat(specificBuyOrd.average_price.toFixed(2))
          : posAvgBuy > 0
            ? parseFloat(posAvgBuy.toFixed(2))
            : storedPrem > 0
              ? storedPrem
              : parseFloat((pos?.last_price ?? 0).toFixed(2))
        // Also capture the actual Kite order fill timestamp as openedAt
        const fillTs = specificBuyOrd?.order_timestamp
        const fillOpenedAt = fillTs
          ? (() => { try { return new Date(String(fillTs).replace(' ', 'T') + '+05:30').toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) } catch { return null } })()
          : null
        _pdhlLiveState.trade = {
          ..._pdhlLiveState.trade,
          entryPremium: fillPrem,
          ...(fillOpenedAt ? { openedAt: fillOpenedAt } : {}),
        }
        savePdhlDayState()   // persist the open trade (SL anchor + entry) the moment the fill confirms
      }
    }

    // Sync: detect if active pdhlbot trade was closed externally (net qty → 0)
    if (_pdhlLiveState.status === 'active' && _pdhlLiveState.trade) {
      const sym = _pdhlLiveState.trade.symbol
      const pos = dayPos.find(p => p.tradingsymbol === sym)
      const net = pos ? pos.day_buy_quantity - pos.day_sell_quantity : 0
      if (net <= 0) {
        // Use pos.realised (not pos.pnl) as baseline — realised captures only closed-trade P&L,
        // while pos.pnl includes unrealised from the open portion at the time pnlAtSync was set,
        // which causes the incremental P&L to appear artificially positive when the option dropped.
        let pnl = Math.round((pos?.realised ?? pos?.pnl ?? 0) - (_pdhlLiveState.trade?.pnlAtSync ?? 0))
        // Order-based fallback: use actual Kite fill prices when position P&L isn't available.
        // For the specific trade: match THIS trade's buy order against the closing sell.
        if (ordR.status === 'fulfilled') {
          const thisBuyOrdId = _pdhlLiveState.trade.orderId
          const syOrds  = (ordR.value.data ?? []).filter(o => o.tradingsymbol === sym && o.exchange === 'NFO' && o.status === 'COMPLETE')
          const thisBuy = thisBuyOrdId ? syOrds.find(o => o.order_id === thisBuyOrdId) : null
          const sySells = syOrds.filter(o => o.transaction_type === 'SELL').sort((a, b) => a.order_timestamp > b.order_timestamp ? 1 : -1)
          // Find the sell(s) that closed this trade (after its buy timestamp)
          const thisBuyTs = thisBuy?.order_timestamp ?? _pdhlLiveState.trade.openedAt
          const closingSells = sySells.filter(s => !thisBuy || s.order_timestamp >= thisBuy.order_timestamp)
          if (thisBuy && closingSells.length > 0) {
            const tradeQty = thisBuy.quantity || 0
            let matchedQty = 0, matchedRevenue = 0
            for (const s of closingSells) {
              const take = Math.min(s.quantity || 0, tradeQty - matchedQty)
              matchedRevenue += (s.average_price || 0) * take
              matchedQty += take
              if (matchedQty >= tradeQty) break
            }
            if (matchedQty > 0) {
              pnl = Math.round(matchedRevenue - (thisBuy.average_price || 0) * matchedQty)
            }
          } else if (pnl === 0) {
            const syBuys = syOrds.filter(o => o.transaction_type === 'BUY')
            if (syBuys.length && sySells.length) {
              const syBQty = syBuys.reduce( (s, o) => s + (o.quantity || 0), 0)
              const sySQty = sySells.reduce((s, o) => s + (o.quantity || 0), 0)
              const syAvgB = syBuys.reduce( (s, o) => s + (o.average_price || 0) * (o.quantity || 0), 0) / (syBQty || 1)
              const syAvgS = sySells.reduce((s, o) => s + (o.average_price || 0) * (o.quantity || 0), 0) / (sySQty || 1)
              pnl = Math.round((syAvgS - syAvgB) * Math.min(syBQty, sySQty))
            }
          }
        }

        // Find the closing sell order to get actual fill timestamp and determine close reason
        const sellOrds = ordR.status === 'fulfilled'
          ? (ordR.value.data ?? []).filter(o => o.tradingsymbol === sym && o.transaction_type === 'SELL' && o.status === 'COMPLETE')
              .sort((a, b) => a.order_timestamp > b.order_timestamp ? -1 : 1)
          : []
        const latestSell = sellOrds[0] ?? null
        const closedAtKite = latestSell?.order_timestamp
          ? (() => { try { return new Date(String(latestSell.order_timestamp).replace(' ', 'T') + '+05:30').toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) } catch { return null } })()
          : null

        // If the BUY was placed by pdhlbot (auto trade), label it as auto close with SL/target
        const isBotBuy = pdhlbotSyms.has(sym)
        const syncReason = isBotBuy ? (pnl < 0 ? 'auto_sl' : 'auto_target') : 'sync'

        // Use capital stored in trade, not the query param
        pdhlCloseTradeState(pnl, syncReason, _pdhlLiveState.trade.capital, isExpiry, niftyLtp, closedAtKite)
        // Targets are cleared only if no profit target was just hit; on 'sync' close the user decided the exit
        if (_targetLevels.targetIndex != null || _targetLevels.targetExit != null) {
          _targetLevels = { targetIndex: null, targetExit: null, triggered: false, targetIndexDir: null, targetExitDir: null }
        }
      }
    }

    // Detect any open NIFTY position when idle OR when disabled (so an existing Kite position can still be tracked/targeted)
    if (!_pdhlLiveState.targetMode && ['idle','disabled_profit','disabled_loss'].includes(_pdhlLiveState.status)) {
      // Exclude positions managed by the Gap&Go system — those are tracked/closed by their own logic
      const _ggActiveSyms = new Set(
        ['placing', 'pending_fill', 'active', 'closing'].includes(_gapGoState.status) && _gapGoState.trade?.symbol
          ? [_gapGoState.trade.symbol]
          : []
      )
      // Exclude positions managed by TM and ATM bots — they have their own SL/close logic;
      // adopting them here causes PDHL to fire a duplicate close when the same SL level is hit.
      const _tmActiveSym  = ['placing', 'pending_fill', 'active', 'closing'].includes(_tmState.status)  ? _tmState.trade?.symbol  : null
      const _atmActiveSym = ['placing', 'pending_fill', 'active', 'closing'].includes(_atmState.status) ? _atmState.trade?.symbol : null
      const openP = dayPos.find(p =>
        (p.day_buy_quantity - p.day_sell_quantity) > 0 &&
        !gapgobotSyms.has(p.tradingsymbol) &&
        !_ggActiveSyms.has(p.tradingsymbol) &&
        p.tradingsymbol !== _tmActiveSym &&
        p.tradingsymbol !== chartState?.trade?.symbol &&
        p.tradingsymbol !== _atmActiveSym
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
        // Capture the most recent completed buy order — use its timestamp as the trade's openedAt
        const _syncBuyOrd = ordR.status === 'fulfilled'
          ? [...(ordR.value.data ?? [])]
              .filter(o => o.tradingsymbol === openP.tradingsymbol && o.transaction_type === 'BUY' && o.status === 'COMPLETE')
              .sort((a, b) => (a.order_timestamp > b.order_timestamp ? -1 : 1))[0] ?? null
          : null
        const syncOrdId = _syncBuyOrd?.order_id ?? null
        const _syncTs   = _syncBuyOrd?.order_timestamp
        const _syncOpenedAt = _syncTs
          ? (() => { try { return new Date(String(_syncTs).replace(' ', 'T') + '+05:30').toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) } catch { return new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) } })()
          : new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
        _pdhlLiveState.status = 'active'
        _pdhlLiveState.trade  = {
          symbol: openP.tradingsymbol, type: mType,
          product: openP.product ?? null,
          entrySpot: entryNifty,
          strike: 0, lots: syncLots,
          // Prefer specific buy order fill price over cumulative average_buy_price from position.
          entryPremium: _syncBuyOrd?.average_price > 0 ? parseFloat(_syncBuyOrd.average_price.toFixed(2)) : syncPremium,
          lotSize: OPT_LOT,
          slType: syncSlType, capital: syncCapital, source: isBot ? 'auto' : 'manual',
          peakMove: 0, peakProfitPct: 0,
          kiteManagedSl: false,
          slGraceUntil: isBot ? 0 : Date.now() + 30 * 1000,
          orderId: syncOrdId,
          // Use realised (not pnl) so the baseline excludes unrealised P&L of the new position.
          // If pnl were used, a drop in option price between adoption and close would make
          // the incremental P&L appear artificially positive (pnlAtSync too negative vs final realised).
          pnlAtSync: Math.round(openP.realised ?? openP.pnl ?? 0),
          openedAt: _syncOpenedAt,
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

    // Keep the WebSocket subscribed to the active option for real-time premium; drop it when flat.
    const _liveSym = _pdhlLiveState.trade?.symbol ?? _gapGoState.trade?.symbol ?? null
    if (_liveSym && _activeOptToken?.symbol !== _liveSym) {
      if (_activeOptToken) liveFeed.unsubscribeToken(_activeOptToken.token)
      const _tk = optTokenFor(_liveSym)
      if (_tk != null) { liveFeed.subscribeToken(_tk); _activeOptToken = { symbol: _liveSym, token: _tk } }
      else _activeOptToken = null
    } else if (!_liveSym && _activeOptToken) {
      liveFeed.unsubscribeToken(_activeOptToken.token)
      _activeOptToken = null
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
            ...(_pdhlLiveState.targetMode ? { slType: 'pct10' } : {}),
          }
          _pdhlLiveState.initialCapital   = (_pdhlLiveState.initialCapital ?? _lt.capital) + _addedCap
          _pdhlLiveState.lockProfit       = false
          _pdhlLiveState.indexLockEnabled = false
          console.log(`[pdhl] lot-add: ${_appQty}→${_kiteNet} qty, blended=₹${_blended}, newInitCap=₹${_pdhlLiveState.initialCapital}${_pdhlLiveState.targetMode ? ' slType→pct10' : ''}`)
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
      if (updated) { _pdhlLiveState.trade = upd; savePdhlDayState() }   // persist peaks so a mid-trade restart resumes the lock ladders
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
      const fceTrailHit = !fourSL() && !skipAppSl && inFceWindow && t2.fcPeak60
        && currentPrem != null && t2.entryPremium != null && currentPrem < t2.entryPremium * 1.50
      const fceFloorHit = !fourSL() && !skipAppSl && inFceWindow && !fceTrailHit && t2.fcPeak20
        && currentPrem != null && t2.entryPremium != null && currentPrem < t2.entryPremium * 1.05

      // Lock-profit floor: FCE trades after 9:20 carry a 5% per-trade premium floor if 20% peaked
      const fceCarriedFloor = (t2.isFirstCandleException && !inFceWindow && t2.fcPeak20) ? 0.05 : null

      // Cumulative P&L %: (day closed PnL + current live PnL) / initial capital
      const _initCap  = _pdhlLiveState.initialCapital ?? capital
      const _cumulPnl = (_pdhlLiveState.dayPnl ?? 0) + (livePnl ?? 0)
      const _cumulPct = _initCap > 0 ? _cumulPnl / _initCap : 0

      // Final-trade loss lock: arm / upgrade state on each tick, then set tmLossLockHit
      const _isFinalTrade = !fourSL() && _pdhlLiveState.targetMode && !isExpiry
        && (_pdhlLiveState.slCount ?? 0) === 2 && !(t2.fceOriginated ?? false)
      if (_isFinalTrade && (_pdhlLiveState.tm2ndSlCumulPct ?? null) !== null) {
        const _sl2Pct = _pdhlLiveState.tm2ndSlCumulPct
        if (!(_pdhlLiveState.tmLossLockSlSuppressed ?? false) && _cumulPct >= _sl2Pct / 2) {
          _pdhlLiveState.tmLossLockFloor        = _sl2Pct
          _pdhlLiveState.tmLossLockSlSuppressed = true
          savePdhlDayState()
          console.log(`[pdhl] final-trade half-lock armed: floor=${(_sl2Pct * 100).toFixed(1)}% cumulPct=${(_cumulPct * 100).toFixed(1)}%`)
        }
        if ((_pdhlLiveState.tmLossLockSlSuppressed ?? false)
            && (_pdhlLiveState.tmLossLockFloor ?? 0) < -0.10
            && _cumulPct >= 0) {
          _pdhlLiveState.tmLossLockFloor = -0.10
          savePdhlDayState()
          console.log(`[pdhl] final-trade zero-lock upgrade: floor=-10% cumulPct=${(_cumulPct * 100).toFixed(1)}%`)
        }
      }
      const tmLossLockHit = _isFinalTrade
        && (_pdhlLiveState.tmLossLockSlSuppressed ?? false)
        && (_pdhlLiveState.tmLossLockFloor ?? null) !== null
        && _cumulPct <= (_pdhlLiveState.tmLossLockFloor ?? -Infinity)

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
      const idxLockFloor = (!fourSL() && !isExpiry && _pdhlLiveState.indexLockEnabled) ? pdhlIndexLockFloor(t2.peakMove ?? 0) : null
      const indexLockHit = !fceTrailHit && !fceFloorHit && !skipAppSl && !protectiveTargetOn && _pdhlLockGate && idxLockFloor !== null
        && (t2.type === 'CE' ? niftyLtp <= t2.entrySpot + idxLockFloor : niftyLtp >= t2.entrySpot - idxLockFloor)

      // % lock-profit: ladder now based on cumulative P&L % (day PnL + live PnL) / initial capital.
      // FCE carried floor (5%) is per-trade premium-based and handled separately.
      const shouldLock = !fourSL() && !fceTrailHit && !fceFloorHit && !indexLockHit && !skipAppSl && !protectiveTargetOn
        && (_pdhlLiveState.lockProfit || fceCarriedFloor !== null)
      const stdFloor   = shouldLock
        ? (isExpiry ? pdhlExpiryLockFloor(t2.peakCumulPct ?? 0) : pdhlLockFloor(t2.peakCumulPct ?? 0))
        : null
      // FCE carried floor fires on per-trade premium drop; main lock fires on cumulative P&L drop
      const fceCarryHit   = shouldLock && fceCarriedFloor !== null && currentPrem != null && t2.entryPremium != null
        && currentPrem <= t2.entryPremium * (1 + fceCarriedFloor)
      const cumulLockHit  = shouldLock && stdFloor !== null && _cumulPct <= stdFloor
      const lockProfitHit = fceCarryHit || cumulLockHit

      const _lastCandleClose = _formingClose ?? (todayCandlesAll.length > 0 ? todayCandlesAll[todayCandlesAll.length - 1][4] : null)

      const slHit = (!fceTrailHit && !fceFloorHit && !lockProfitHit && !indexLockHit && !skipAppSl && !protectiveTargetOn
        && !(isExpiry && _pdhlLiveState.targetMode)
        && (fourSL() || !_pdhlLiveState.tmLossLockSlSuppressed))
        ? pdhlSlHitLtp(slTradeRef, niftyLtp, currentPrem)
        : false
      // On expiry, profit exits are handled entirely by the lock-profit ladder above (no index/trail)
      const trailSlHit = (!fceTrailHit && !fceFloorHit && !lockProfitHit && !indexLockHit && !protectiveTargetOn)
        ? (!fourSL() && !isExpiry && pdhlTrailSlHitNonExpiry(t2, niftyLtp))
        : false

      // Target levels: now fire unobstructed when protectiveTargetOn (lock-profit and index-lock are suppressed above)
      const targetHit = !fceTrailHit && !fceFloorHit && !lockProfitHit && !indexLockHit
        ? checkTargetExit(t2.type, niftyLtp)
        : null

      // _tmTargetHit and _expiryTmSl removed — Candle A Target Mode manages its own exits
      // via _tmState (index SL + profit floor). The pdhl-layer 10% target and expiry 15%
      // premium SL no longer apply to TM trades.
      const _tmTargetHit  = false
      const _expiryTmSl   = false

      if (tmLossLockHit || _tmTargetHit || targetHit || fceTrailHit || fceFloorHit || lockProfitHit || indexLockHit || slHit || trailSlHit) {
        const reason = tmLossLockHit ? 'tm_loss_lock'
          : _tmTargetHit ? 'tm_target' : targetHit ? 'target_exit' : fceTrailHit ? 'fce_trail' : fceFloorHit ? 'fce_floor' : lockProfitHit ? 'lock_profit' : indexLockHit ? 'index_lock' : slHit ? 'sl' : 'trail_sl'
        _pdhlLiveState.status = 'closing'
        try {
          const { symbol, lots, confirmedQty: _confirmedQty, capital: tradeCap, type: tradeType, product: tradeProduct } = t2
          const _autoExitPos = dayPos.find(p => p.tradingsymbol === symbol)
          // Use the smaller of: actual live net position OR confirmed bought qty.
          // Math.min prevents selling more than was actually filled (critical when multi-chunk buys partially fail).
          const _maxSellable = _confirmedQty ?? (lots * OPT_LOT)
          const _autoExitQty = _autoExitPos
            ? Math.min(_autoExitPos.day_buy_quantity - _autoExitPos.day_sell_quantity, _maxSellable)
            : _maxSellable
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

          if (!_pdhlLiveState.targetMode && reason === 'sl' && _pdhlLiveState.enabled && _pdhlLiveState.status === 'idle'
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
        if (!fourSL() && !_ggExit && _gapGoState.indexLockEnabled) {
          const _ggIdxFloor = pdhlIndexLockFloor(_gapGoState.peakMove)
          if (_ggIdxFloor !== null) {
            const _ggIdxLevel = _ggt2.type === 'CE' ? _ggt2.entrySpot + _ggIdxFloor : _ggt2.entrySpot - _ggIdxFloor
            if (_ggt2.type === 'CE' && niftyLtp <= _ggIdxLevel) _ggExit = 'lock_profit'
            if (_ggt2.type === 'PE' && niftyLtp >= _ggIdxLevel) _ggExit = 'lock_profit'
          }
        }

        // % lock-profit (cumulative ladder) — same rules as PDH/PDL
        if (!fourSL() && !_ggExit && _gapGoState.lockProfit) {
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
      if (!_pdhlLiveState.targetMode && _pdhlLiveState.enabled && _gapGoState.orActivated && !_gapGoState.dayDone && _gapGoState.status === 'idle'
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

    // ── ATM OR/gap detection — runs regardless of ATM enabled state ──────
    // atmOrReady is also used as the TM Candle A gate, so it must be set
    // even when ATM Momentum strategy is toggled OFF.
    if (niftyLtp && pdh && pdl && _istMins >= 555 && _istMins < 915) {
      if (!_atmState.atmOrReady && _istMins < 570) {
        if (niftyLtp < pdh) _atmState.atmGapSeenBelowPDH = true
        if (niftyLtp > pdl) _atmState.atmGapSeenAbovePDL = true
        if (!_atmState.atmGapSide) {
          if (niftyLtp > pdh * 1.0015 && !_atmState.atmGapSeenBelowPDH)
            _atmState.atmGapSide = 'up'
          else if (niftyLtp < pdl * 0.9985 && !_atmState.atmGapSeenAbovePDL)
            _atmState.atmGapSide = 'down'
        }
      }
      if (!_atmState.atmOrReady && _istMins >= 570) {
        const orC = todayCandlesAll.filter(c => { const t = c[0].slice(11,16); return t >= '09:15' && t < '09:30' })
        if (orC.length >= 3) {
          _atmState.atmOrHigh = parseFloat(Math.max(...orC.map(c => c[2])).toFixed(2))
          _atmState.atmOrLow  = parseFloat(Math.min(...orC.map(c => c[3])).toFixed(2))
          if (_atmState.atmGapSide) {
            const stillGap = (_atmState.atmGapSide === 'up'   && niftyLtp > pdh * 1.0015)
                          || (_atmState.atmGapSide === 'down' && niftyLtp < pdl * 0.9985)
            if (stillGap) {
              _atmState.atmGapConfirmed = true
              console.log(`[atm] gap confirmed: ${_atmState.atmGapSide} orHigh=${_atmState.atmOrHigh} orLow=${_atmState.atmOrLow}`)
            } else {
              _atmState.atmGapSide = null
            }
          }
          _atmState.atmOrReady = true
          console.log(`[atm] OR ready: orHigh=${_atmState.atmOrHigh} orLow=${_atmState.atmOrLow} gap=${_atmState.atmGapConfirmed}`)
        }
      }
    }

    // ── ATM Momentum Strategy tick ────────────────────────────────────
    if (_atmState.enabled && niftyLtp && pdh && pdl && _istMins >= 555 && _istMins < 915) {

      // 2. pending_fill → active (order filled check)
      if (_atmState.status === 'pending_fill' && _atmState.trade) {
        const atmPos = dayPos.find(p => p.tradingsymbol === _atmState.trade.symbol)
        const netQty = atmPos ? atmPos.day_buy_quantity - atmPos.day_sell_quantity : 0
        if (netQty > 0) {
          const fill = atmPos.average_buy_price > 0 ? atmPos.average_buy_price : _atmState.trade.entryPremium
          _atmState.trade = { ..._atmState.trade, entryPremium: parseFloat(fill.toFixed(2)), confirmedQty: netQty }
          _atmState.status = 'active'
        }
      }

      // 3. Active trade: external close detection (position fully sold externally)
      if (_atmState.status === 'active' && _atmState.trade) {
        const atmPos = dayPos.find(p => p.tradingsymbol === _atmState.trade.symbol)
        const netQty = atmPos ? atmPos.day_buy_quantity - atmPos.day_sell_quantity : 0
        if (netQty <= 0) {
          const pnl = Math.round(atmPos?.pnl ?? 0)
          _atmState.tradeHistory.push({ ..._atmState.trade, pnl, reason: 'manual', exitPrem: null })
          _atmState.cumulPnl = _atmState.tradeHistory.reduce((s, h) => s + (h.pnl ?? 0), 0)
          if (_atmState.firstTradeProfitable === null) _atmState.firstTradeProfitable = pnl > 0
          _atmState.trade = null
          _atmState.dayDone = true
          _atmState.status  = 'done'
        }
      }

      // 4. Active trade: SL and profit-floor monitoring
      if (_atmState.status === 'active' && _atmState.trade) {
        const t = _atmState.trade
        const atmPos = dayPos.find(p => p.tradingsymbol === t.symbol)
        const livePnl = atmPos?.pnl ?? 0
        const qty = t.confirmedQty ?? (t.lots * OPT_LOT)
        const currPrem = t.entryPremium > 0 && qty > 0
          ? parseFloat((t.entryPremium + livePnl / qty).toFixed(2))
          : null

        // Track peak premium % for first trade's floor trigger
        if (currPrem != null && t.entryPremium > 0 && _atmState.tradeCount === 1) {
          const pp = (currPrem - t.entryPremium) / t.entryPremium
          if (pp > (t.peakPremPct ?? 0)) _atmState.trade = { ...t, peakPremPct: pp }
        }

        // Compute cumulative P&L including live position
        const closedPnl = _atmState.tradeHistory.reduce((s, h) => s + (h.pnl ?? 0), 0)
        const totalCumul = closedPnl + livePnl
        const dayCapital = _atmState.dayCapital ?? (t.capital ?? 1)
        const cumulPct   = dayCapital > 0 ? totalCumul / dayCapital : 0
        if (cumulPct > _atmState.peakCumulPct) _atmState.peakCumulPct = cumulPct

        // Trigger floor logic once peak hits 20% (cumul) or 20% (first-trade premium)
        if (!fourSL() && !_atmState.floorTriggered) {
          const premHit = _atmState.tradeCount === 1 && (_atmState.trade.peakPremPct ?? 0) >= 0.20
          if (_atmState.peakCumulPct >= 0.20 || premHit) {
            _atmState.floorTriggered = true
            console.log(`[atm] floor triggered: peakCumulPct=${_atmState.peakCumulPct.toFixed(3)} premHit=${premHit}`)
          }
        }

        // Compute current floor in ₹
        let _currentFloor = null
        if (!fourSL() && !isExpiry && _atmState.floorTriggered) {
          const steps = Math.floor(_atmState.peakCumulPct / 0.20)
          _currentFloor = Math.max(0, (steps - 1) * 0.20) * dayCapital
        }
        if (!fourSL() && isExpiry && _atmState.peakCumulPct >= 0.90) {
          _currentFloor = 0.60 * dayCapital
        }
        _atmState.slFloor = _currentFloor

        // Check floor breach
        const floorBreach = _currentFloor != null && totalCumul < _currentFloor

        // On expiry, if above 60% floor — let Kite handle it (no programmatic exit)
        const expiryAboveFloor = isExpiry && _atmState.peakCumulPct >= 0.90 && cumulPct >= 0.60

        // Check index-based SL (0.18% of entry index from entry spot, before floor triggers)
        const indexSlHit = (fourSL() || !_atmState.floorTriggered) && t.slLevel != null && niftyLtp != null
          && (t.type === 'CE' ? niftyLtp <= t.slLevel : niftyLtp >= t.slLevel)

        if (floorBreach && !expiryAboveFloor) {
          console.log(`[atm] floor SL: totalCumul=${totalCumul.toFixed(0)} floor=${_currentFloor.toFixed(0)}`)
          await atmClose('sl_floor', currPrem, isExpiry)
        } else if (indexSlHit) {
          console.log(`[atm] index SL: niftyLtp=${niftyLtp} slLevel=${t.slLevel} type=${t.type}`)
          await atmClose('sl', currPrem, isExpiry)
        }
      }

      // 5. Queued reversal — place immediately
      if (_atmState.status === 'idle' && _atmState.reverseNow && !_atmState.dayDone) {
        const revType = _atmState.reverseNow.type
        _atmState.reverseNow = null
        await atmPlace(revType, niftyLtp, isExpiry, funds.total)
      }

      // 6. Entry detection — only when idle, not done, under trade limit
      if (_atmState.status === 'idle' && !_atmState.dayDone
          && !_atmState.reverseNow
          && _atmState.tradeCount < 2
          && _atmState.atmOrReady
          && _istMins < 900) {

        const isRangeDay  = _pdhlLiveState.rangeDayConfirmed
        const rdHL        = _pdhlLiveState.rangeDayHighLow

        if (isRangeDay && _istMins >= 615 && rdHL) {
          // ── Range day: closest-level candle-close breakout ──
          const rdLevels = [
            { level: pdh,                  side: 'PDH' },
            { level: pdl,                  side: 'PDL' },
            { level: rdHL.dayHigh,         side: 'ORH' },
            { level: rdHL.dayLow,          side: 'ORL' },
          ].filter(x => x.level != null)
          if (rdLevels.length) {
            const closest = rdLevels.reduce((best, x) => {
              const dist = Math.abs(niftyLtp - x.level)
              return !best || dist < Math.abs(niftyLtp - best.level) ? x : best
            }, null)
            if (closest) {
              const afterCandles = todayCandlesAll.filter(c => c[0].slice(11,16) >= '10:15')
              if (afterCandles.length > 0) {
                const lc = afterCandles[afterCandles.length - 1]
                if (lc[0] !== _atmState.lastCandleTime) {
                  // Breakout: candle closes above or below the closest level
                  if (lc[4] > closest.level && lc[3] <= closest.level) {
                    _atmState.lastCandleTime = lc[0]
                    console.log(`[atm] range breakout UP: ${closest.side}=${closest.level} close=${lc[4]}`)
                    await atmPlace('CE', lc[4], isExpiry, funds.total)
                  } else if (lc[4] < closest.level && lc[2] >= closest.level) {
                    _atmState.lastCandleTime = lc[0]
                    console.log(`[atm] range breakout DN: ${closest.side}=${closest.level} close=${lc[4]}`)
                    await atmPlace('PE', lc[4], isExpiry, funds.total)
                  }
                }
              }
            }
          }
        } else if (!isRangeDay) {
          // ── Gap day: ORH/ORL only; Normal day: closest PDH/PDL + closest ORH/ORL ──
          let watchLevels
          if (_atmState.atmGapConfirmed) {
            watchLevels = [
              { level: _atmState.atmOrHigh, side: 'ORH' },
              { level: _atmState.atmOrLow,  side: 'ORL' },
            ]
          } else {
            const closerPDHL = (pdh != null && pdl != null)
              ? (Math.abs(niftyLtp - pdh) <= Math.abs(niftyLtp - pdl)
                  ? { level: pdh, side: 'PDH' } : { level: pdl, side: 'PDL' })
              : pdh != null ? { level: pdh, side: 'PDH' } : pdl != null ? { level: pdl, side: 'PDL' } : null
            const closerORHL = (_atmState.atmOrHigh != null && _atmState.atmOrLow != null)
              ? (Math.abs(niftyLtp - _atmState.atmOrHigh) <= Math.abs(niftyLtp - _atmState.atmOrLow)
                  ? { level: _atmState.atmOrHigh, side: 'ORH' } : { level: _atmState.atmOrLow, side: 'ORL' })
              : _atmState.atmOrHigh != null ? { level: _atmState.atmOrHigh, side: 'ORH' }
              : _atmState.atmOrLow  != null ? { level: _atmState.atmOrLow,  side: 'ORL' } : null
            watchLevels = [closerPDHL, closerORHL].filter(Boolean)
          }

          if (!_atmState.touchedLevel) {
            for (const { level, side } of watchLevels) {
              if (!level) continue
              if (Math.abs(niftyLtp - level) <= 2) {
                _atmState.touchedLevel = level
                _atmState.touchedSide  = side
                console.log(`[atm] touch detected: ${side}=${level} LTP=${niftyLtp}`)
                break
              }
            }
          }

          if (_atmState.touchedLevel != null) {
            const up = niftyLtp >= _atmState.touchedLevel + 10
            const dn = niftyLtp <= _atmState.touchedLevel - 10
            if (up || dn) {
              const entType = up ? 'CE' : 'PE'
              console.log(`[atm] 10pt trigger: ${_atmState.touchedSide}=${_atmState.touchedLevel} LTP=${niftyLtp} → ${entType}`)
              _atmState.touchedLevel = null  // reset so we don't re-trigger
              _atmState.touchedSide  = null
              await atmPlace(entType, niftyLtp, isExpiry, funds.total)
            }
          }
        }
      }
    }
    // ── End ATM Momentum Strategy ─────────────────────────────────────

    // Scenario H observes spot updates directly.
    // ── Manual Trade Management (Target Mode) ────────────────────────────
    // Detects manual NIFTY option positions and applies zone or far-mode rules.
    // Detection requires AUTO on; monitoring runs regardless of AUTO state.
    if (_pdhlLiveState.targetMode && niftyLtp != null && _istMins >= 555 && _istMins < 930) {
      manualDay(today)

      if (ordR.status==='fulfilled' && Array.isArray(ordR.value.data))
        liveCH.manualStops(null,ordR.value.data)
      // Phase A: detect new manual positions (always runs — observation only)
      {
        const autoSymbol = _tmState.trade?.symbol ?? null
        for (const pos of dayPos) {
          if (pos.exchange !== 'NFO') continue
          const sym  = pos.tradingsymbol
          if (!sym.startsWith('NIFTY')) continue
          const type = sym.endsWith('CE') ? 'CE' : sym.endsWith('PE') ? 'PE' : null
          if (!type) continue
          if ([autoSymbol,chartState?.trade?.symbol,_pdhlLiveState.trade?.symbol,_gapGoState.trade?.symbol,_atmState.trade?.symbol].includes(sym)) continue
          if (sym===chartState?.lastClosedSymbol && Date.now()-chartState.lastClosedAt<30000) continue
          // Skip for 30 s after auto-close: Kite position snapshot may still show the trade open
          if (sym === _tmState.lastClosedSymbol && Date.now() - (_tmState.lastClosedAt ?? 0) < 30000) continue
          if (_manualTrades.some(t => t.symbol === sym && t.product === pos.product)) continue
          if (_tmState.manualStops?.some(batch=>batch.symbol===sym && batch.product===pos.product)) continue
          const netQty = pos.day_buy_quantity - pos.day_sell_quantity
          if (netQty <= 0) continue

          const entryPrem = parseFloat((pos.average_price || pos.buy_price || pos.average_buy_price || 0).toFixed(2))
          const entrySpot = niftyLtp
          const product   = pos.product || 'MIS'
          const isInZone = _tmState.zones.some(z => entrySpot >= z.lower && entrySpot <= z.upper)

          let mode, slLevel = null, slPrem = null, targetPrem = null
          if (isInZone) {
            mode = 'zone'
            const todayHigh = todayCandlesAll.length > 0 ? parseFloat(Math.max(...todayCandlesAll.map(c => c[2])).toFixed(2)) : niftyLtp
            const todayLow  = todayCandlesAll.length > 0 ? parseFloat(Math.min(...todayCandlesAll.map(c => c[3])).toFixed(2)) : niftyLtp
            slLevel = type === 'CE'
              ? parseFloat(Math.max(todayLow,  entrySpot - 30).toFixed(2))
              : parseFloat(Math.min(todayHigh, entrySpot + 30).toFixed(2))
          } else {
            mode       = 'far'
            slPrem     = parseFloat((entryPrem * 0.90).toFixed(2))
            targetPrem = parseFloat((entryPrem * 1.20).toFixed(2))
          }

          _manualTrades.push({
            symbol: sym, type, netQty, entryPrem, entrySpot, product, mode, at:Date.now(),
            slLevel, initialSL:slLevel, slPrem, targetPrem, peakFavorableMove: 0, lockedPts: 0,
            managing: _pdhlLiveState.enabled,  // true if AUTO was already on at detection
            openedAt: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
          })
          console.log(`[mt] detected ${type} ${sym} mode=${mode} ep=${entryPrem} spot=${entrySpot} sl=${slLevel ?? slPrem}`)
        }
      }

      // Phase B: monitor SL/target/ratchet/EOD for all tracked manual trades
      for (let i = _manualTrades.length - 1; i >= 0; i--) {
        let t = _manualTrades[i]

        // Activate management the first tick AUTO is on — stays active permanently after that
        if (t.busy || _tmState.manualStops?.some(batch=>batch.symbol===t.symbol && batch.product===t.product)) continue
        if (!manualControlled(t) && !t.managing && _pdhlLiveState.enabled) {
          t = { ...t, managing: true }
          _manualTrades[i] = t
          console.log(`[mt] management activated: ${t.symbol} entrySpot=${t.entrySpot} mode=${t.mode} sl=${t.slLevel ?? t.slPrem}`)
        }

        const pos    = dayPos.find(p => p.tradingsymbol === t.symbol && p.product === t.product)
        if (!pos) continue
        const netQty = pos.day_buy_quantity - pos.day_sell_quantity
        if (netQty <= 0) {
          const closedPnl = Math.round(pos.pnl ?? 0)
          console.log(`[mt] external close: ${t.symbol} pnl=${closedPnl} (weekly P&L tracked via Kite sync)`)
          _manualTrades.splice(i, 1)
          saveManual()
          continue
        }

        if (manualControlled(t)) {
          // A REST spot quote backs up HOLD monitoring when the ticker is stale.
          if (t.state?.trade?.held && !t.state.exit && Date.now()-t.state.lastTick > ch.maxTickAgeMs) {
            manualEngine(t).tick({price:niftyLtp,at:Date.now()})?.catch(()=>auditCH('manual worker error'))
          }
          continue
        }
        t.netQty = netQty
        if (pos.average_price > 0) t.entryPrem = pos.average_price
        // No server action until management is activated
        if (!t.managing) continue

        const livePnl  = pos.pnl ?? 0
        const currPrem = t.entryPrem > 0
          ? parseFloat((t.entryPrem + livePnl / netQty).toFixed(2))
          : null

        // If user has a Kite SL/GTT order pending, defer SL exit to Kite — only profit/target
        // exits fire from server side. pdhlSellPosition cancels the Kite SL on any server exit.
        const hasKiteSl = pdhlHasKiteSl(ordR, gttR, t.symbol)
        let exitReason = null

        if (t.mode === 'zone') {
          // Update peak and ratchet lock (always — Kite SL doesn't block profit lock advancement)
          const favorableMove = t.type === 'CE' ? niftyLtp - t.entrySpot : t.entrySpot - niftyLtp
          if (favorableMove > t.peakFavorableMove) {
            t = { ...t, peakFavorableMove: favorableMove }
            _manualTrades[i] = t
          }
          if (!fourSL() && t.peakFavorableMove >= 100) {
            const newLock = Math.floor((t.peakFavorableMove - 50) / 50) * 50
            if (newLock > t.lockedPts) {
              const newSl = t.type === 'CE'
                ? parseFloat((t.entrySpot + newLock).toFixed(2))
                : parseFloat((t.entrySpot - newLock).toFixed(2))
              t = { ...t, lockedPts: newLock, slLevel: newSl }
              _manualTrades[i] = t
              console.log(`[mt] lock ${newLock}pts: SL → ${newSl} (${t.symbol})`)
            }
          }
          const stop = fourSL() ? t.initialSL ?? t.slLevel : t.slLevel
          const slHit = !hasKiteSl && (t.type === 'CE' ? niftyLtp <= stop : niftyLtp >= stop)
          if (slHit) exitReason = 'sl'
        } else {
          // Far mode: premium-based SL and target
          if (currPrem != null) {
            if (!hasKiteSl && currPrem <= t.slPrem) exitReason = 'sl'
            else if (currPrem >= t.targetPrem)      exitReason = 'target'
          }
        }

        // EOD: close NRML trades at 15:15 (MIS is auto-squared by broker)
        if (!exitReason && t.product === 'NRML' && _istMins >= 915) exitReason = 'eod'

        if (exitReason) {
          try {
            t.busy = true
            const ids=[]
            const countStop=fourSL() && exitReason==='sl' && _istMins<840
            try {
              await pdhlSellPosition(t.symbol, netQty, isExpiry,t.product,ids)
            } finally {
              if (countStop && ids.length) liveCH.manualStops({symbol:t.symbol,product:t.product,ids})
            }
            if (countStop) {
              // Keep the original stop while Kite confirms or rejects the sale.
              delete t.busy
              continue
            }
            console.log(`[mt] closed ${t.type} ${t.symbol} reason=${exitReason} pnl=${Math.round(livePnl)} (weekly P&L tracked via Kite sync)`)
            _manualTrades.splice(i, 1)
            saveManual()
            bustFundsCache(); bustDayActivityCache()
          } catch (e) {
            delete t.busy
            console.error(`[mt] close error ${t.symbol}:`, e.message)
          }
        }
      }
    }
    // ── End Manual Trade Management ──────────────────────────────────────

    // Touch detection — sets server-side pendingTrigger with 5s countdown
    const canLimits = ((_pdhlLiveState.slCount ?? 0) < 3 || _pdhlLiveState.dayHLFinalArmed) && !_pdhlLiveState.dayProfitBooked

    // Queued reversals (reverseTrigger / waitAnchorReturn) may fire even past the daily SL limit
    // so that an already-approved reversal isn't silently dropped when canLimits flips false.
    const hasQueuedReversal = !!_pdhlLiveState.reverseTrigger || !!_pdhlLiveState.waitAnchorReturn

    if (_pdhlLiveState.enabled && _pdhlLiveState.status === 'idle' && (!pdh || !pdl)) {
      console.warn(`[pdhl] AUTO ON but PDH/PDL not set — pdh=${pdh} pdl=${pdl}`)
    }
    if (_pdhlLiveState.enabled && _pdhlLiveState.status === 'idle' && pdh && pdl && !canLimits && !hasQueuedReversal) {
      console.log(`[pdhl] touch detection blocked: dayProfitBooked=${_pdhlLiveState.dayProfitBooked} dayPnl=${_pdhlLiveState.dayPnl} lossMode=${_pdhlLiveState.lossMode}`)
    }

    // ── Custom level — deliberate manual OVERRIDE ────────────────────────
    // Fires even after the day's profit is booked or the SL limit is reached
    // (unlike the auto strategies). Candle-close based, once per day. Standalone
    // so it never affects the other strategies' day-done gating.
    {
      const _custLvl  = _pdhlLiveState.customTriggerLevel
      const _custBusy = ['placing','pending_fill','active','closing'].includes(_pdhlLiveState.status)
                     || ['placing','pending_fill','active','closing'].includes(_gapGoState.status)
      if (!_pdhlLiveState.targetMode && _pdhlLiveState.enabled && _custLvl != null && !_pdhlLiveState.customTriggerUsed
          && !_pdhlLiveState.pendingTrigger && !_pdhlLiveState.waitAnchorReturn && !_custBusy
          && _istMins >= 555 && _istMins < 930
          && todayCandlesAll.length > 0) {
        const _cc = todayCandlesAll[todayCandlesAll.length - 1]
        if (_cc && _cc[0] !== _pdhlLiveState.lastTrigCandle && _cc[2] >= _custLvl && _cc[3] <= _custLvl) {
          const _cType = _cc[4] >= _custLvl ? 'CE' : 'PE'
          const _cCap  = _pdhlLiveState.reducingCapital ? capital * capMultiplier(_pdhlLiveState.slCount ?? 0) : capital
          const _cInfo = await pdhlGetOptionInfo(_cc[4], _cType, _cCap, otm, fixedLots)
          if (_cInfo) {
            if (_pdhlPendingTimer) clearTimeout(_pdhlPendingTimer)
            const _cPtCap = _pdhlLiveState.targetMode
              ? Math.max(5000, Math.floor(funds.available * 0.30 / 5000) * 5000)
              : capital
            _pdhlLiveState.lastTrigCandle    = _cc[0]
            _pdhlLiveState.customTriggerUsed = true
            _pdhlLiveState.firstTouchedLevel = 'Custom'
            _pdhlLiveState.pendingTrigger = {
              touchInfo: { type: _cType, level: _cc[4], nearLevel: 'Custom', candleClose: _cc[4],
                           candleTime: _cc[0], slAnchor: _custLvl, nearHigh: _cType === 'CE', ..._cInfo },
              capital: _cPtCap, slType: 'index', expiresAt: Date.now() + 5000,
              fixedLots: fixedLots ?? null, isCustomOverride: true,
            }
            _pdhlPendingTimer = setTimeout(pdhlAutoPlace, 5000)
            console.log(`[pdhl] custom-level OVERRIDE candle-close: level=${_custLvl} close=${_cc[4]} → ${_cType} ${_cInfo.symbol} (bypasses day-done gates)`)
          }
        }
      }
    }

    if (_pdhlLiveState.enabled && _pdhlLiveState.status === 'idle' && pdh && pdl && (canLimits || hasQueuedReversal)
        && !_pdhlLiveState.pendingTrigger && !_pdhlLiveState.targetMode
        && _istMins >= 555 && _istMins < 930
        && !['placing','pending_fill','active','closing'].includes(_gapGoState.status)
        && !(_gapGoState.dayDone && _gapGoState.gapConfirmed && !_gapGoState.gapInvalidated && !_pdhlLiveState.dayHLFinalArmed && !_pdhlLiveState.targetMode)) {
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
            // SL = LTP ± 25 pts, detected immediately on every LTP poll (pdhlSlHit, not candle-close).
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

      // 2.0. Custom trigger level — now handled by the standalone OVERRIDE block
      // earlier (fires even after the day's profit/SL stop), so nothing here.

      // 2. Default mode: candle-close detection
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
            } else if (_pdhlLiveState.targetMode
                       && _gapGoState.dayDone
                       && _gapGoState.gapConfirmed && !_gapGoState.gapInvalidated
                       && _gapGoState.orHigh != null) {
              // Gap day target mode: use 15m H/L (OR high/low) as touch levels after Gap & Go finishes.
              // Same candle-span + close-direction logic as normal PDH/PDL.
              const orH = _gapGoState.orHigh
              const orL = _gapGoState.orLow
              const touchedHigh = cHigh >= orH && cLow <= orH
              const touchedLow  = cLow  <= orL && cHigh >= orL
              const _ftl        = _pdhlLiveState.firstTouchedLevel
              const _skipHigh   = touchedHigh && _ftl && _ftl !== '15mHigh'
              const _skipLow    = touchedLow  && _ftl && _ftl !== '15mLow'
              const eligHigh    = touchedHigh && !_skipHigh
              const eligLow     = touchedLow  && !_skipLow
              // When both levels are eligible (no lock yet, or lock matches the touched one),
              // pick the level the candle close is nearer to.
              if (eligHigh && eligLow) {
                if (Math.abs(cClose - orH) <= Math.abs(cClose - orL)) {
                  type = cClose >= orH ? 'CE' : 'PE'; level = cClose; nearLevel = '15mHigh'; slAnchorLevel = orH
                } else {
                  type = cClose <= orL ? 'PE' : 'CE'; level = cClose; nearLevel = '15mLow';  slAnchorLevel = orL
                }
              } else if (eligHigh) {
                type = cClose >= orH ? 'CE' : 'PE'; level = cClose; nearLevel = '15mHigh'; slAnchorLevel = orH
              } else if (eligLow) {
                type = cClose <= orL ? 'PE' : 'CE'; level = cClose; nearLevel = '15mLow';  slAnchorLevel = orL
              }
            } else {
              // Normal PDH/PDL candle-span detection
              const touchedHigh = cHigh >= pdh && cLow <= pdh
              const touchedLow  = cLow  <= pdl && cHigh >= pdl
              const _ftl        = _pdhlLiveState.firstTouchedLevel
              const _skipHigh   = touchedHigh && _ftl && _ftl !== 'PDH'
              const _skipLow    = touchedLow  && _ftl && _ftl !== 'PDL'
              const eligHigh    = touchedHigh && !_skipHigh
              const eligLow     = touchedLow  && !_skipLow
              if (eligHigh && eligLow) {
                if (Math.abs(cClose - pdh) <= Math.abs(cClose - pdl)) {
                  type = cClose >= pdh ? 'CE' : 'PE'; level = cClose; nearLevel = 'PDH'; slAnchorLevel = pdh
                } else {
                  type = cClose <= pdl ? 'PE' : 'CE'; level = cClose; nearLevel = 'PDL'; slAnchorLevel = pdl
                }
              } else if (eligHigh) {
                type = cClose >= pdh ? 'CE' : 'PE'; level = cClose; nearLevel = 'PDH'; slAnchorLevel = pdh
              } else if (eligLow) {
                type = cClose <= pdl ? 'PE' : 'CE'; level = cClose; nearLevel = 'PDL'; slAnchorLevel = pdl
              }
            }

            const _isGapDayTm = _pdhlLiveState.targetMode
              && _gapGoState.dayDone && _gapGoState.gapConfirmed
              && !_gapGoState.gapInvalidated && _gapGoState.orHigh != null
            if (type) {
              const _slCntDef  = _pdhlLiveState.slCount ?? 0
              const _effCapDef = _pdhlLiveState.reducingCapital ? capital * capMultiplier(_slCntDef) : capital
              const info = await pdhlGetOptionInfo(level, type, _effCapDef, otm, fixedLots)
              if (info) {
                touchInfo = {
                  type, level, nearLevel, candleClose: cClose, candleTime: lastC[0],
                  slAnchor: slAnchorLevel,
                  nearHigh: nearLevel === 'PDH' || nearLevel === 'DayHigh' || nearLevel === '15mHigh',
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
            } else if (!_wHL && !_isGapDayTm) {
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
        const _rdFirstTrig = _pdhlLiveState.rangeDayFirstTrigger
        const lastC = todayCandlesAll[todayCandlesAll.length - 1]
        if (lastC && lastC[0] !== _pdhlLiveState.lastTrigCandle) {
          const cHigh = lastC[2], cLow = lastC[3], cClose = lastC[4]
          let type = null, level = null, nearLevel = null, slAnchorLevel = null
          // Span detection + level lock + closest-to-close tie-break across all 4 levels
          const tPDH = cHigh >= pdh    && cLow <= pdh
          const tPDL = cLow  <= pdl    && cHigh >= pdl
          const tORH = cHigh >= orHigh && cLow <= orHigh
          const tORL = cLow  <= orLow  && cHigh >= orLow
          const ePDH = tPDH && (!_rdFirstTrig || _rdFirstTrig === 'PDH')
          const ePDL = tPDL && (!_rdFirstTrig || _rdFirstTrig === 'PDL')
          const eORH = tORH && (!_rdFirstTrig || _rdFirstTrig === 'DayHigh')
          const eORL = tORL && (!_rdFirstTrig || _rdFirstTrig === 'DayLow')
          const rdCands = []
          if (ePDH) rdCands.push({ anchor: pdh,    name: 'PDH',     t: cClose >= pdh    ? 'CE' : 'PE' })
          if (ePDL) rdCands.push({ anchor: pdl,    name: 'PDL',     t: cClose <= pdl    ? 'PE' : 'CE' })
          if (eORH) rdCands.push({ anchor: orHigh, name: 'DayHigh', t: cClose >= orHigh ? 'CE' : 'PE' })
          if (eORL) rdCands.push({ anchor: orLow,  name: 'DayLow',  t: cClose <= orLow  ? 'PE' : 'CE' })
          if (rdCands.length > 0) {
            const best = rdCands.reduce((a, b) => Math.abs(cClose - a.anchor) <= Math.abs(cClose - b.anchor) ? a : b)
            type = best.t; level = cClose; nearLevel = best.name; slAnchorLevel = best.anchor
          }
          if (type) {
            const _slCntRD  = _pdhlLiveState.slCount ?? 0
            const _effCapRD = _pdhlLiveState.targetMode
              ? Math.max(5000, Math.floor(funds.available * 0.30 / 5000) * 5000)
              : (_pdhlLiveState.reducingCapital ? capital * capMultiplier(_slCntRD) : capital)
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

      // Set pending trigger — all entries fire immediately (0ms)
      if (touchInfo) {
        if (_pdhlPendingTimer) clearTimeout(_pdhlPendingTimer)
        const isFce          = !!touchInfo.isFirstCandleException
        const isTW           = !!touchInfo.isTouchWindow
        const isRev          = !!touchInfo.isReverse
        const isDayHLFinal   = !!touchInfo.isDayHLFinal
        const delay          = 0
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

    const ordersAvailable = ordR.status === 'fulfilled' && Array.isArray(ordR.value.data)
    const mergedHistory = ordersAvailable
      ? sessionTrades(ordR.value.data, _pdhlLiveState.tradeHistory, OPT_LOT)
      : []

    // Extra + historical levels computed today (after 4 PM) — shown in next-day display
    const _nssIsToday = _nextSessionState.date === today
    const nextDayExtraHigh     = _nssIsToday && _nextSessionState.extraHigh     != null ? _nextSessionState.extraHigh     : null
    const nextDayExtraLow      = _nssIsToday && _nextSessionState.extraLow      != null ? _nextSessionState.extraLow      : null
    // hist levels for metrics bar: show when previewing next day (_nssIsToday) OR during the session using yesterday's NSS (_hasExtraToday)
    const _hasExtraToday = _nextSessionState.date != null && _nextSessionState.date !== today
    const _hasNssData = _nssIsToday || _hasExtraToday
    const _nssHls    = _hasNssData ? (_nextSessionState.histLevels ?? []) : []
    // preview mode → use next-day PDH/PDL; current-session mode → use live PDH/PDL
    const _nssTopL   = !_hasNssData ? 0
      : _nssIsToday ? Math.max(nextDayPdh ?? 0, _nextSessionState.extraHigh ?? 0)
      : Math.max(pdh ?? 0, _nextSessionState.extraHigh ?? 0)
    const _nssBotL   = !_hasNssData ? Infinity
      : _nssIsToday ? Math.min(nextDayPdl ?? Infinity, _nextSessionState.extraLow ?? Infinity)
      : Math.min(pdl ?? Infinity, _nextSessionState.extraLow ?? Infinity)
    const _nssAboveR = _nssHls.filter(l => l.level > _nssTopL)
    const _nssBelowR = _nssHls.filter(l => l.level < _nssBotL)
    // From 9:15:03 onwards, nearest hist levels update live to reflect the actual gap open.
    // Before that (after 4 PM preview or pre-open), show static nearest above PDH and below PDL.
    const _MKT_OPEN_SECS_NSS = 9 * 3600 + 15 * 60  // 9:15:00 IST in seconds
    const _liveHtL = Math.max(pdh ?? 0, _nextSessionState.extraHigh ?? 0)
    const _liveHbL = Math.min(pdl ?? Infinity, _nextSessionState.extraLow ?? Infinity)
    const _nssLiveMode = _hasExtraToday && niftyLtp != null && _istSecs >= _MKT_OPEN_SECS_NSS + 3
    let nextDayHistAbove = null, nextDayHistAboveDate = null
    let nextDayHistBelow = null, nextDayHistBelowDate = null
    if (_nssHls.length > 0) {
      if (_nssLiveMode) {
        if (niftyLtp > _liveHtL) {
          // Gap-up: nearest hist above LTP (overhead resistance) + nearest hist in gap below LTP (gap support)
          const above  = _nssHls.filter(l => l.level > niftyLtp)
          const gapSup = _nssHls.filter(l => l.level > _liveHtL && l.level < niftyLtp)
          if (above.length > 0)  { nextDayHistAbove = above[0].level; nextDayHistAboveDate = above[0].date }
          if (gapSup.length > 0) { nextDayHistBelow = gapSup[gapSup.length - 1].level; nextDayHistBelowDate = gapSup[gapSup.length - 1].date }
        } else if (niftyLtp < _liveHbL) {
          // Gap-down: nearest hist below LTP (support) + nearest hist in gap above LTP (gap resistance)
          const below  = _nssHls.filter(l => l.level < niftyLtp)
          const gapRes = _nssHls.filter(l => l.level < _liveHbL && l.level > niftyLtp)
          if (below.length > 0)  { nextDayHistBelow = below[below.length - 1].level; nextDayHistBelowDate = below[below.length - 1].date }
          if (gapRes.length > 0) { nextDayHistAbove = gapRes[0].level; nextDayHistAboveDate = gapRes[0].date }
        } else {
          // Normal open within range: static nearest above PDH/ExtraHigh and below PDL/ExtraLow
          if (_nssAboveR.length > 0) { nextDayHistAbove = _nssAboveR[0].level; nextDayHistAboveDate = _nssAboveR[0].date }
          if (_nssBelowR.length > 0) { nextDayHistBelow = _nssBelowR[_nssBelowR.length - 1].level; nextDayHistBelowDate = _nssBelowR[_nssBelowR.length - 1].date }
        }
      } else {
        // Preview (after 4 PM) or pre-open: static nearest above PDH/ExtraHigh and below PDL/ExtraLow
        if (_nssAboveR.length > 0) { nextDayHistAbove = _nssAboveR[0].level; nextDayHistAboveDate = _nssAboveR[0].date }
        if (_nssBelowR.length > 0) { nextDayHistBelow = _nssBelowR[_nssBelowR.length - 1].level; nextDayHistBelowDate = _nssBelowR[_nssBelowR.length - 1].date }
      }
    }
    const controls = []
    function addControl(t,source,status,fault) {
      const position = posR.value?.data?.net?.find(p=>p.tradingsymbol===t.symbol && p.product===t.product)
      if (position?.quantity === 0) return
      controls.push({source,status,fault,symbol:t.symbol,at:t.at,product:t.product,
        entrySpot:t.entrySpot,qty:t.confirmedQty,held:!!t.held,cancelling:!!t.holdCancel,
        ...holdMetrics(t,position,isExpiry),...(isF7(t)?{eligible:false}:{})})
    }
    if (_tmState.trade?.confirmedQty) addControl(_tmState.trade,'auto',_tmState.status,_tmState.fault)
    if (_manualTradesDate === today) for (const t of _manualTrades) {
      if (t.state?.dayDone && !t.state.trade) continue
      addControl(t.state?.trade ?? {...t,confirmedQty:t.netQty,entryPremium:t.entryPrem},
        'manual',t.state?.status ?? 'active',t.state?.fault)
    }
    return {
      controls,
      chartPosition:chartPosition(),semi:chartMode(today),
      chartNotice:chartState?.date===today && !chartState.trade ? chartState.notice : null,
      chartReady:chartEntryOpen(clock(Date.now())) && !chartMode(today).profitBooked && !otherBusy() && !_tmState.trade && !_tmState.pending && !_tmState.invalid &&
        posR.value?.data?.net?.every(p=>p.quantity===0) &&
        ordR.value?.data?.every(o=>['COMPLETE','REJECTED','CANCELLED'].includes(o.status)),
      connected: true, today, pdh, pdl, pdhDate,
      nextDayPdh, nextDayPdl, nextDayDate, nextDayExtraHigh, nextDayExtraLow,
      nextDayHistAbove, nextDayHistAboveDate, nextDayHistBelow, nextDayHistBelowDate,
      niftyLtp, funds, isExpiry, autoError,
      kiteMargin: fundsR.status==='fulfilled' ? fundsR.value.data?.equity?.net ?? null : null,
      dayHigh: niftyR.status === 'fulfilled' ? niftyR.value.data?.['NSE:NIFTY 50']?.ohlc?.high : null,
      dayLow: niftyR.status === 'fulfilled' ? niftyR.value.data?.['NSE:NIFTY 50']?.ohlc?.low : null,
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
      ordersAvailable,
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
      stopAfterFirstLoss:   _pdhlLiveState.stopAfterFirstLoss ?? false,
      tm2ndSlCumulPct:      _pdhlLiveState.tm2ndSlCumulPct      ?? null,
      tmLossLockFloor:      _pdhlLiveState.tmLossLockFloor      ?? null,
      tmLossLockSlSuppressed: _pdhlLiveState.tmLossLockSlSuppressed ?? false,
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
      atm: {
        enabled:           _atmState.enabled,
        status:            _atmState.status,
        trade:             _atmState.trade,
        tradeCount:        _atmState.tradeCount,
        tradeHistory:      _atmState.tradeHistory,
        dayCapital:        _atmState.dayCapital,
        cumulPnl:          _atmState.cumulPnl,
        floorTriggered:    _atmState.floorTriggered,
        peakCumulPct:      _atmState.peakCumulPct,
        slFloor:           _atmState.slFloor,
        firstTradeProfitable: _atmState.firstTradeProfitable,
        dayDone:           _atmState.dayDone,
        atmGapSide:        _atmState.atmGapSide,
        atmGapConfirmed:   _atmState.atmGapConfirmed,
        atmOrHigh:         _atmState.atmOrHigh,
        atmOrLow:          _atmState.atmOrLow,
        atmOrReady:        _atmState.atmOrReady,
        touchedLevel:      _atmState.touchedLevel,
        touchedSide:       _atmState.touchedSide,
      },
      selection,
      eligibleZone: !_pdhlLiveState.enabled && !controls.length && posR.status==='fulfilled' &&
        Array.isArray(posR.value.data?.net) && !posR.value.data.net.some(p=>p.quantity!==0) &&
        ordersAvailable && !ordR.value.data.some(o=>!['COMPLETE','CANCELLED','REJECTED'].includes(o.status))
        ? liveCH.previewZone() : null,
      tm: liveCH.view(),
      paper: paperCH.view(),
    }
  } catch (e) {
    console.error('[pdhl-state]', e.message)
    return { connected: true, error: e.message }
  }
}

// ── Server-side live engine ──────────────────────────────────────────
// runLiveTick() is driven BOTH by the browser poll (route below) AND a
// server-side timer, so auto-trading runs on the VPS even with the laptop
// closed / Wi-Fi off. _liveTickInFlight coalesces concurrent callers into a
// single run, so a trade can never be evaluated or placed twice.
let _liveTickInFlight = null
const storedLots = readJson(LIVE_CONFIG_FILE, {})?.targetLots
let selectedLots = validLots(storedLots) ? storedLots : 1
let lotNotice = null

function selectLots(lots, reason = null) {
  if (lots !== selectedLots) {
    fs.writeFileSync(LIVE_CONFIG_FILE + '.tmp', JSON.stringify({targetLots:lots}))
    fs.renameSync(LIVE_CONFIG_FILE + '.tmp', LIVE_CONFIG_FILE)
    selectedLots = lots
  }
  lotNotice = reason
}

function availableMargin(eq) {
  const av = eq?.available
  if (av?.live_balance == null && av?.cash == null) return NaN
  return Number(av.live_balance ?? av.cash) + Number(av.collateral ?? 0)
}




function liveTickCoalesced(query) {
  if (_liveTickInFlight) return _liveTickInFlight   // join the in-flight run, share its result
  _liveTickInFlight = (async () => {
    try { return await runLiveTick(query) }
    finally { _liveTickInFlight = null }
  })()
  return _liveTickInFlight
}

// GET /api/live/pdhl-state — browser polls this for display; logic lives in runLiveTick().
app.get('/api/live/pdhl-state', async (req, res) => {
  const out = await liveTickCoalesced({})
  res.json({...out,selectedLots,lotNotice,fourSL:fourSL()})
})

// ── GET /api/live/ws-status — quick WebSocket health check ──
// connected = socket open; tickAgeMs = ms since the last NIFTY tick (small during
// market hours = live data flowing). Outside market hours ticks stop — that's normal.
app.get('/api/live/ws-status', (req, res) => {
  const age = liveFeed.getTickAge(liveFeed.NIFTY_INDEX_TOKEN)
  const ist = new Date(Date.now() + 330 * 60000)
  const m   = ist.getUTCHours() * 60 + ist.getUTCMinutes()
  res.json({
    connected:   liveFeed.isConnected(),
    niftyLtp:    liveFeed.getLtp(liveFeed.NIFTY_INDEX_TOKEN),
    tickAgeMs:   age === Infinity ? null : age,
    marketHours: m >= 555 && m < 930,
  })
})

// Server-side driver: evaluate every second during market hours (09:15–15:30 IST),
// independent of any browser. Self-gates on login + market hours. Set LIVE_ENGINE=off
// to disable and fall back to browser-only driving (kill switch).
const LIVE_ENGINE_ENABLED   = process.env.LIVE_ENGINE !== 'off'
const LIVE_ENGINE_INTERVAL_MS = 1000
if (LIVE_ENGINE_ENABLED) {
  setInterval(() => {
    const ist = new Date(Date.now() + 330 * 60000)
    const m   = ist.getUTCHours() * 60 + ist.getUTCMinutes()
    if (m < 555 || m >= 936) return     // 555=09:15, 936=15:36 IST (runs past 15:30 so PDH/PDL save at 15:35 fires)
    if (!getAccessToken()) return        // not logged in yet
    liveTickCoalesced({}).catch(e => console.error('[live-engine]', e.message))
  }, LIVE_ENGINE_INTERVAL_MS)
  console.log(`[live-engine] server-side driver ON (${LIVE_ENGINE_INTERVAL_MS}ms, 09:15–15:36 IST)`)
}

// Start the WebSocket price feed on boot (if already logged in) and after each morning login.
function startLiveFeed() {
  const tok = getAccessToken()
  if (tok && process.env.ZERODHA_API_KEY) liveFeed.startTicker(process.env.ZERODHA_API_KEY, tok)
}
startLiveFeed()

// Before direction is known, only reduce the selector when neither ATM side
// supports that many lots. The actual contract is checked again before BUY.
async function previewLots(requested) {
  const now = Date.now()
  const spot = liveFeed.getLtp(NIFTY_INDEX_TOKEN)
  if (!getAccessToken() || !spot || !liveFeed.isConnected() ||
      liveFeed.getTickAge(NIFTY_INDEX_TOKEN) > ch.maxTickAgeMs)
    return { lots:requested, reason:'Margin will be checked at entry' }
  const signal = AbortSignal.timeout(ch.orderTimeoutMs)
  const [funds,ce,pe] = await Promise.all([
    kiteGet('/user/margins',signal),
    pdhlGetOptionInfo(spot,'CE',0,0,requested,signal),
    pdhlGetOptionInfo(spot,'PE',0,0,requested,signal)
  ])
  const plans = [ce,pe].map(info => sizeATM(requested,info.currentPremium,Number(info.lotSize),
    availableMargin(funds.data?.equity),info.expiry === dateIST(now),_weeklyState.weekProtectionActive))
  if (plans[0].lots !== plans[1].lots)
    return {lots:Math.max(...plans.map(p=>p.lots)),reason:'ATM limits: CE '+plans[0].lots+' / PE '+plans[1].lots+' lots'}
  return plans[0].affordable ? plans[0] : plans[1]
}

let lotRevision = 0
app.post('/api/live/lots', async (req,res) => {
  const lots = req.body?.lots
  if (!validLots(lots)) return res.status(400).json({error:'Choose 1 to 80 lots'})
  if (_tmPaperState.trade || _tmPaperState.pending) return res.status(409).json({error:'Paper trade in progress'})
  const revision = ++lotRevision
  let plan
  try { plan = await previewLots(lots) }
  catch { return res.status(503).json({error:'Could not verify ATM prices and margin. Selection unchanged.'}) }
  if (revision !== lotRevision || _tmPaperState.trade || _tmPaperState.pending)
    return res.status(409).json({error:'Selection changed or trade in progress'})
  try {
    selectLots(plan.lots,plan.reason)
    res.json({selectedLots,lotNotice})
  } catch { res.status(500).json({error:'Unable to save lot selection'}) }
})

app.post('/api/live/four-sl',(req,res)=>{
  const value=req.body?.fourSL
  if (typeof value!=='boolean') return res.status(400).json({error:'Expected a boolean'})
  if (selection.error) return res.status(409).json({error:selection.error})
  try {
    saveSelection({...selection,fourSL:value})
    for (const state of [_tmState,_tmPaperState]) state.fourSL=value
    res.json({fourSL:value})
  } catch { res.status(500).json({error:'Could not save profit lock preference'}) }
})
app.get('/api/live/target-strategy',(req,res)=>res.json(selection))
app.post('/api/live/target-strategy',async (req,res)=>{
  const id=req.body?.strategy
  if (!registry.some(r=>r.strategy===id)) return res.status(400).json({error:'Unknown strategy'})
  if (!getAccessToken()) return res.status(401).json({error:'Connect Zerodha to verify positions'})
  try {
    const book=await brokerBook()
    const date=dateIST(Date.now())
    ensureCH(date)
    const states=[_tmState,_tmPaperState]
    const next=chooseStrategy(selection.active,id,date,states)
    if (selection.error || !next || otherBusy() ||
        book.positions.some(p=>p.quantity!==0) || book.protectedSymbols.length ||
        book.orders.some(o=>!['COMPLETE','CANCELLED','REJECTED'].includes(o.status)))
      return res.status(409).json({error:'Resolve positions, pending orders or state errors first'})
    const change=next.active!==selection.active
    if (change && !setAuto(autoChoice(date,false,_tmState))) throw Error()
    saveSelection(next)
    if (change) {
      liveCH=paperCH=null
      ensureCH(date)
    }
    res.json(selection)
  } catch { res.status(503).json({error:'Could not verify broker state or save strategy'}) }
})

app.post('/api/live/scenario-paper-close', async (req,res) => {
  ensureCH(dateIST(Date.now()))
  if (!req.body?.tradeId || _tmPaperState.trade?.tradeId!==req.body.tradeId || _tmPaperState.invalid)
    return res.status(409).json({error:'Paper trade changed or unavailable'})
  await paperCH.manual()
  res.json({status:_tmPaperState.status})
})

app.post('/api/live/pdhl-enable', (req,res) => {
  const {enabled} = req.body ?? {}
  if (typeof enabled !== 'boolean' || req.body.targetMode === false)
    return res.status(400).json({error:'Only Target Mode AUTO can be changed'})
  if (enabled && !getAccessToken()) return res.status(401).json({error:'Connect Zerodha first'})
  if (enabled && chartState?.trade) return res.status(409).json({error:'Close the chart trade before enabling AUTO'})
  if (enabled && chartMode(dateIST(Date.now())).enabled)
    return res.status(409).json({error:'Turn SEMI MANUAL off before enabling AUTO'})
  const date = dateIST(Date.now())
  syncAuto(date)
  if (enabled) {
    ensureCH(date)
    if (selection.error || _tmState.invalid || _tmState.fault)
      return res.status(409).json({error:selection.error || _tmState.fault || 'Review Target Mode state first'})
  }
  if (enabled && !_pdhlLiveState.enabled) {
    try { liveCH.activate() }
    catch { return res.status(503).json({error:'AUTO disabled. Could not initialise live entry state.'}) }
  }
  if (!setAuto({...autoChoice(date,enabled,_tmState),strategy:selection.active,userId:loadSession()?.user_id}))
    return res.status(503).json({error:'AUTO disabled. Could not save choice. Check server storage.'})
  res.json({enabled,targetMode:true,autoError:false})
})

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


// ── POST /api/live/pdhl-close ────────────────────────────────────────
app.post('/api/live/pdhl-close', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  if (!_pdhlLiveState.trade) return res.status(400).json({ error: 'No active trade to close' })
  if (_pdhlLiveState.status === 'closing')
    return res.status(400).json({ error: 'Close already in progress' })
  if (!['active', 'pending_fill'].includes(_pdhlLiveState.status))
    return res.status(400).json({ error: 'No active trade to close' })

  const originalTrade = _pdhlLiveState.trade
  const expected = req.body?.expected
  if (expected && (expected.symbol !== originalTrade.symbol || expected.orderId !== originalTrade.orderId ||
      expected.openedAt !== originalTrade.openedAt || _pdhlLiveState.status !== 'active'))
    return res.status(409).json({error:'Position changed. Check the active trade.'})
  const { symbol, lots, entryPremium, capital, product: tradeProduct } = originalTrade
  const today    = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const isExpiry = await isLiveExpiryDay(today)

  // Fetch current Kite position to sell full qty (includes manually added lots)
  let manualCloseQty     = lots * OPT_LOT
  let manualCloseEntry   = entryPremium
  try {
    const posData = await kiteGet('/portfolio/positions')
    const pos = (posData.data?.day ?? []).find(p => p.tradingsymbol === symbol)
    if (expected && (!pos || pos.day_buy_quantity <= pos.day_sell_quantity || pos.product !== tradeProduct))
      return res.status(409).json({error:'No matching long position. Check Kite.'})
    if (pos) {
      const kiteNet = pos.day_buy_quantity - pos.day_sell_quantity
      if (expected) manualCloseQty = kiteNet
      if (kiteNet > manualCloseQty) manualCloseQty = kiteNet
      if (pos.average_buy_price > 0) manualCloseEntry = parseFloat(pos.average_buy_price.toFixed(2))
    }
  } catch {
    if (expected) return res.status(503).json({error:'Could not verify position. Check Kite.'})
  }
  if (_pdhlLiveState.trade !== originalTrade || _pdhlLiveState.status === 'closing')
    return res.status(409).json({error:'Position changed or exit already pending.'})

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

// ── GET /api/live/weekly-state ────────────────────────────────────────
app.get('/api/live/weekly-state', (req, res) => {
  const lots         = _weeklyState.lots ?? 1
  const dailyTarget  = lots * 1000
  const weekTarget   = lots * 5000
  const nextWeekLots = _weeklyState.nextWeekLots ?? lots
  const weekCumulPnl  = (_weeklyState.weekCumulPnl ?? 0) + (_weeklyState.todayKitePnl ?? 0)  // gross
  const weekCharges   = _weeklyState.weekChargesAccum ?? 0
  const weekNetPnl    = weekCumulPnl - weekCharges
  res.json({
    ..._weeklyState,
    lots,
    dailyTarget,
    weekTarget,
    weekCumulPnl,
    weekCharges,
    weekNetPnl,
    remaining:           weekTarget - weekNetPnl,
    nextWeekLots,
    nextWeekDailyTarget: nextWeekLots * 1000,
  })
})

// ── GET /api/live/atm-state ───────────────────────────────────────────
app.get('/api/live/atm-state', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  try {
    const tick = await liveTickCoalesced(req.query)
    res.json({ connected: true, ...tick.atm, niftyLtp: tick.niftyLtp, isExpiry: tick.isExpiry })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})


// ── POST /api/live/atm-close ──────────────────────────────────────────
app.post('/api/live/atm-close', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  if (!_atmState.trade) return res.status(400).json({ error: 'No active ATM trade' })
  try {
    const today    = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
    const isExpiry = await isLiveExpiryDay(today)
    const sym      = _atmState.trade.symbol
    const prem     = await pdhlGetOptLtp(sym)
    await atmClose('manual', prem, isExpiry)
    res.json({ ok: true })
  } catch (e) {
    console.error('[atm-close]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── POST /api/live/tm-close ───────────────────────────────────────────
app.post('/api/live/position-action', async (req,res)=>{
  if (!getAccessToken()) return res.status(401).json({error:'Not connected'})
  const {action,source,symbol,product,at,qty} = req.body ?? {}
  if (!['hold','leave','sell'].includes(action) || !['manual','auto'].includes(source) || !symbol || !at)
    return res.status(400).json({error:'Invalid position action'})
  const date = dateIST(Date.now())
  let manual
  try {
    const expiry = await isLiveExpiryDay(date)
    const matches = t=>t && t.symbol===symbol && t.product===product && t.at===at
    let engine = liveCH, state = _tmState
    if (source === 'manual') {
      const t = _manualTradesDate === date && _manualTrades.find(matches)
      if (!t || t.busy || t.netQty !== qty || t.state?.dayDone)
        return res.status(409).json({error:'Manual position changed. Refresh before retrying.'})
      manual = t
      t.busy = true
      if (!t.state) {
        t.state = {...newDay(date),status:'active',lastTick:_tmState.lastTick,spot:_tmState.spot,
          trade:{manualPosition:true,symbol,product,at,qty,confirmedQty:qty,bought:qty,
            type:t.type,entryPremium:t.entryPrem,entrySpot:t.entrySpot,expiry,openedAt:t.openedAt}}
      }
      state = t.state
      engine = manualEngine(t)
    }
    if (!matches(state.trade) || state.trade.confirmedQty !== qty || state.status !== 'active')
      return res.status(409).json({error:'Position changed. Refresh and check Kite.'})
    if (action === 'sell') {
      await engine.manual()
    } else {
      const applied = await engine.setHold(state.trade,action==='hold',expiry)
      if (!applied) return res.status(409).json({error:state.fault || 'Action unavailable. Check live profit, position and pending Kite orders.'})
    }
    res.json({ok:true})
  } catch {
    res.status(503).json({error:'Action unconfirmed. Check Kite and refresh.'})
  } finally {
    if (manual) {
      delete manual.busy
      if (!manualControlled(manual)) {
        delete manual.state
        manualEngines.delete(manual)
      }
      saveManual()
    }
  }
})

app.post('/api/live/tm-close', async (req, res) => {
  if (!getAccessToken()) return res.status(401).json({ connected: false, error: 'Not connected' })
  ensureCH(dateIST(Date.now()))
  if (!_tmState.trade) return res.status(400).json({ error: 'No active TM trade' })
  if (req.body?.expected && (_tmState.status !== 'active' || _tmState.trade.at !== req.body.expected.at ||
      _tmState.trade.symbol !== req.body.expected.symbol))
    return res.status(409).json({error:'Position changed. Refresh and check the active trade.'})
  try {
    await liveCH.manual()
    if (_tmState.trade) return res.status(409).json({error:_tmState.fault || 'Exit pending broker confirmation'})
    res.json({ok:true})
  } catch { res.status(503).json({error:'Check position with broker'}) }
})

// ── GET /api/tm/paper — paper trading state for the UI ───────────────
app.get('/api/tm/paper', (req, res) => {
  res.json({
    enabled:      true,
    status:       _tmPaperState.status,
    activeTrade:  _tmPaperState.trade,
    touchedLevel: _tmPaperState.touchedLevel,
    tradeHistory: _tmPaperState.tradeHistory ?? [],
    cumulPnl:     _tmPaperState.cumulPnl ?? 0,
    dayDone:      _tmPaperState.dayDone,
    slCount:      _tmPaperState.slCount ?? 0,
    waitForReentry: !_tmPaperState.armed && !!_tmPaperState.touchedLevel,
  })
})

// ── Static files (production build) ─────────────────────────────────
const distDir = path.join(__dirname, 'dist')
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir))
  app.get('/{*path}', (req, res) => res.sendFile(path.join(distDir, 'index.html')))
}

const PORT = process.env.PORT || 3001
app.listen(PORT, () => console.log(`API server → http://localhost:${PORT}`))
