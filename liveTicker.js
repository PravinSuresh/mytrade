import {ist, targetModeConfig as ch} from './strategies/ch.js'
let spotListener
let optionListener
export function onOption(fn) { optionListener=fn }
export function onSpot(fn) { spotListener = fn }
// ── Live WebSocket price feed (KiteTicker) ───────────────────────────
// Maintains an in-memory LTP cache for the NIFTY index + the active option so
// the server-side trade engine can read real-time prices without REST polling.
//
// Self-contained & additive: nothing here places orders or touches trade state.
//
// IMPORTANT: KiteTicker's built-in auto-reconnect calls process.exit(1) when it
// gives up (kiteconnect dist/lib/ticker.js) — that would kill the whole server
// (and crash-loop every morning before login). So we DISABLE it (reconnect:false)
// and run our own reconnect loop, which can never exit the process.
import { KiteTicker } from 'kiteconnect'

export const NIFTY_INDEX_TOKEN = 256265   // NSE:NIFTY 50

let _ticker         = null
let _connected      = false
let _stopped        = true
let _reconnectTimer = null
const _ltp        = new Map()   // instrument_token → { price, at: epoch-ms }
const _subscribed = new Set()   // tokens we want subscribed (persists across reconnects)

const RECONNECT_DELAY_MS = 10_000

let lastSpotAt = 0, connectedAt = 0, resubscribedAt = 0

// A transport heartbeat alone cannot establish NIFTY freshness.
export function checkSpotFeed(now = Date.now()) {
  if (!_connected || !_ticker || now - Math.max(connectedAt,lastSpotAt) <= ch.maxTickAgeMs) return
  if (!resubscribedAt) {
    resubscribedAt = now
    console.warn(JSON.stringify({ist:ist(now),event:'NIFTY stale, requesting full mode',lastSpotAt}))
    try {
      _ticker.subscribe([NIFTY_INDEX_TOKEN])
      _ticker.setMode(_ticker.modeFull,[NIFTY_INDEX_TOKEN])
    } catch { console.warn('[ticker] full subscription failed') }
  } else if (now-resubscribedAt >= 15000) {
    console.warn('[ticker] no fresh NIFTY after subscription, reconnecting')
    _connected = false
    try { _ticker.disconnect() } catch { console.warn('[ticker] disconnect failed') }
    _scheduleReconnect()
  }
}

function _scheduleReconnect() {
  if (_stopped || _reconnectTimer) return
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = null
    if (_stopped || !_ticker) return
    console.warn('[ticker] reconnecting…')
    try { _ticker.connect() } catch { console.error('[ticker] reconnect error:'); _scheduleReconnect() }
  }, RECONNECT_DELAY_MS)
}

// Start (or restart) the ticker. Call again after a fresh morning login to swap
// in the new access token.
export function startTicker(apiKey, accessToken) {
  stopTicker()
  if (!apiKey || !accessToken) {
    console.warn('[ticker] missing api_key/access_token — not starting')
    return
  }
  _stopped = false
  _subscribed.add(NIFTY_INDEX_TOKEN)

  // reconnect:false — we manage reconnection ourselves (see note above).
  _ticker = new KiteTicker({ api_key: apiKey, access_token: accessToken, reconnect: false })

  const socket = _ticker
  _ticker.on('connect', () => {
    if (socket !== _ticker || _connected) return
    console.log(JSON.stringify({ist:ist(Date.now()),event:'WebSocket connected'}))
    clearTimeout(_reconnectTimer)
    _reconnectTimer = null
    _connected = true
    connectedAt = Date.now()
    resubscribedAt = lastSpotAt = 0
    const tokens = [..._subscribed]
    if (tokens.length) {
      _ticker.subscribe(tokens)
      _ticker.setMode(_ticker.modeFull, [NIFTY_INDEX_TOKEN])
      const options = tokens.filter(id => id !== NIFTY_INDEX_TOKEN)
      if (options.length) _ticker.setMode(_ticker.modeLTP, options)
    }
    console.log(`[ticker] connected — subscribed ${tokens.length} tokens`)
  })

  _ticker.on('ticks', (ticks) => {
    if (socket !== _ticker || !_connected) return
    const now = Date.now()
    for (const t of ticks) {
      if (t?.instrument_token === NIFTY_INDEX_TOKEN && t.last_price > 0 && t.exchange_timestamp) {
        const at = t.exchange_timestamp.getTime()
        if (at >= lastSpotAt && at <= now+1000 && now-at <= ch.maxTickAgeMs) {
          lastSpotAt = at
          resubscribedAt = 0
        }
        spotListener?.({price:t.last_price,at,open:t.ohlc?.open,
          high:t.ohlc?.high,low:t.ohlc?.low})
      }
      if (t?.instrument_token != null && t.last_price > 0) {
        _ltp.set(t.instrument_token, { price: t.last_price, at: now })
        if (t.instrument_token !== NIFTY_INDEX_TOKEN) optionListener?.(t.instrument_token,t.last_price)
      }
    }
  })

  _ticker.on('error', () => console.error('[ticker] error:'))
  _ticker.on('close', () => { if (socket === _ticker && !socket.connected()) { _connected = false; _scheduleReconnect() } })
  _ticker.on('disconnect', (e) => {
    if (socket !== _ticker) return
    _connected = false
    console.warn(`[ticker] disconnected (code=${e?.code ?? '?'}) — retry in ${RECONNECT_DELAY_MS / 1000}s`)
    _scheduleReconnect()
  })

  try { _ticker.connect() } catch { console.error('[ticker] connect error:'); _scheduleReconnect() }
}

// Subscribe the active option (or any extra token). Idempotent.
export function subscribeToken(token) {
  if (token == null) return
  _subscribed.add(token)
  if (_ticker && _connected) {
    _ticker.subscribe([token])
    _ticker.setMode(_ticker.modeLTP, [token])
  }
}

// Unsubscribe on exit. NIFTY index is never dropped.
export function unsubscribeToken(token) {
  if (token == null || token === NIFTY_INDEX_TOKEN) return
  _subscribed.delete(token)
  _ltp.delete(token)
  if (_ticker && _connected) _ticker.unsubscribe([token])
}

// Latest LTP for a token, or null if none seen yet.
export function getLtp(token) { return _ltp.get(token)?.price ?? null }

// Age (ms) of the last tick for a token — used to fall back to REST when stale.
export function getTickAge(token) {
  const e = _ltp.get(token)
  return e ? Date.now() - e.at : Infinity
}

export function isConnected() { return _connected }

export function stopTicker() {
  _stopped = true
  if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null }
  try { _ticker?.disconnect() } catch { console.warn('[ticker] disconnect failed') }
  _ticker = null
  _connected = false
  _ltp.clear()
}
