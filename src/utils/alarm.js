let _ctx = null
let _stopFn = null

function getCtx() {
  if (!_ctx || _ctx.state === 'closed') {
    _ctx = new (window.AudioContext || window.webkitAudioContext)()
  }
  if (_ctx.state === 'suspended') _ctx.resume()
  return _ctx
}

function scheduleBeep(ac, freq, wave, startT, durS, gain) {
  const osc = ac.createOscillator()
  const env = ac.createGain()
  osc.type = wave
  osc.frequency.value = freq
  env.gain.setValueAtTime(0, startT)
  env.gain.linearRampToValueAtTime(gain, startT + 0.012)
  env.gain.setValueAtTime(gain, startT + durS - 0.05)
  env.gain.linearRampToValueAtTime(0, startT + durS)
  osc.connect(env)
  env.connect(ac.destination)
  osc.start(startT)
  osc.stop(startT + durS + 0.01)
  return osc
}

// Speak the stock symbol 5 times using the browser's TTS engine.
// Normalises NSE symbols so they sound natural: BAJAJ-AUTO → "BAJAJ AUTO", M&M → "M and M".
export function speakSymbol(symbol) {
  if (!window.speechSynthesis) return
  window.speechSynthesis.cancel()
  const text = symbol.replace(/-/g, ' ').replace(/&/g, ' and ')
  for (let i = 0; i < 5; i++) {
    const u = new SpeechSynthesisUtterance(text)
    u.rate   = 1.1
    u.volume = 1.0
    window.speechSynthesis.speak(u)
  }
}

// Speak a NIFTY MA touch callout — "NIFTY 20 M A touch" or "NIFTY 55 M A touch"
export function speakNiftyMaTouch(ma) {
  if (!window.speechSynthesis) return
  window.speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(`NIFTY ${ma} M A touch`)
  u.rate   = 1.1
  u.volume = 1.0
  window.speechSynthesis.speak(u)
}

// Announce a confirmed NIFTY strategy BUY signal — "NIFTY BUY CALL 24500 CE"
export function speakNiftySignal(direction, strike) {
  if (!window.speechSynthesis) return
  window.speechSynthesis.cancel()
  const type = direction === 'CE' ? 'CALL' : 'PUT'
  const u = new SpeechSynthesisUtterance(`NIFTY BUY ${type} ${strike} ${direction}`)
  u.rate = 1.0; u.volume = 1.0
  window.speechSynthesis.speak(u)
}

// Announce a profit milestone — e.g. "NIFTY trade profit five thousand"
export function speakNiftyProfit(text) {
  if (!window.speechSynthesis) return
  window.speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  u.rate = 1.1; u.volume = 1.0
  window.speechSynthesis.speak(u)
}

// type: 'watchlist' → single 1-second beep
export function playAlarm(type) {
  if (_stopFn) { _stopFn(); _stopFn = null }
  try {
    const ac  = getCtx()
    const now = ac.currentTime
    const osc = scheduleBeep(ac, 880, 'sine', now, 1.0, 0.85)

    _stopFn = () => { try { osc.stop() } catch {} }
    setTimeout(() => { _stopFn = null }, 1100)
  } catch (e) {
    console.warn('[alarm]', e)
  }
}

export function stopAlarm() {
  if (_stopFn) { _stopFn(); _stopFn = null }
}
