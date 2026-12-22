import {targetModeConfig as c, clock, dateIST, advance, blocked, observe, finish} from './ch.js'

const terminal = o => ['COMPLETE','REJECTED','CANCELLED'].includes(o.status)
const conflict = 'Broker position or orders require review'

// Each controller owns one trade. Price observation is synchronous, including while
// a broker call is outstanding. Only the serialized worker may submit an order.
// Browser visits never enable trading. Only an opening exchange tick or a manual choice can.
export function autoDecision(saved, date, opening) {
  if (saved?.hold === true) return false
  if (saved?.date === date) return saved.enabled === true
  return opening === true
}

export function autoChoice(date, enabled, state) {
  const traded = state.date === date && (state.trade?.bought > 0 || state.tradeHistory?.length > 0)
  return {date, enabled, hold: !enabled && !traded}
}

export function entryEnabled(paper, live, weeklyReady) {
  return paper === true || (live.targetMode === true && live.enabled === true && weeklyReady === true)
}

export function controller(s, io) {
  const {now,log,save} = io
  let busy = null, nextCheck = 0
  function persist() {
    try { save(s) }
    catch { s.fault = 'State write failed'; log('state failure'); throw Error(s.fault) }
  }
  function fresh() {
    return s.lastTick && now() - s.lastTick <= c.maxTickAgeMs && io.connected()
  }
  function allowed(t) {
    const time = clock(now())
    return io.enabled() && fresh() && !s.fault && !s.dayDone && dateIST(now()) === s.date &&
      time < c.lastEntryTime && time >= c.marketOpenTime &&
      t.opening === (time < c.openingStrategyEndTime) &&
      (clock(t.at) < c.afternoonSessionStart) === (time < c.afternoonSessionStart) &&
      now() - t.at <= c.maxTickAgeMs && !io.occupied()
  }
  function fail(reason) {
    if (s.fault === reason) return
    s.fault = reason
    log('order blocked',{reason})
    persist()
  }
  function drop(reason) {
    s.trade = s.pending = s.exit = null
    s.armed = false
    s.status = s.dayDone ? 'done' : 'idle'
    s.notice = reason
    log('entry cancelled',{reason})
    persist()
  }
  function start(t) {
    if (!allowed(t) || s.trade || s.status !== 'idle') return
    s.status = 'placing'
    s.trade = t
    s.notice = null
    if (t.reversal) { s.reversals++; log('immediate reversal',{type:t.type}) }
    log('entry signal',{type:t.type,spot:t.entrySpot,sl:t.initialSL,reason:t.entryReason})
    persist()
  }
  function requestExit(reason,at=now(),price=s.spot) {
    if (!s.trade || s.exit) return
    s.exit = {reason,at,price}
    s.status = 'closing'
    log('exit requested',s.exit)
    persist()
  }
  function timer() {
    if (s.date !== dateIST(now()) || clock(now()) >= c.squareOffTime) {
      if (!s.dayDone) {
        s.dayDone = true
        s.reason = 'Mandatory square-off'
        if (!s.trade) s.status = 'done'
        log('mandatory square-off')
        persist()
      }
      requestExit('eod')
    } else if (s.opening && !s.dayDone) {
      if (io.requireCoverage && !s.touchedLevel && !s.fallback && !s.fault &&
          clock(now()) >= c.levelSelectionCutoff && !fresh()) {
        s.fault = 'Missing spot feed at range cutoff'
        log('level selection blocked',{reason:s.fault})
        persist()
      }
      const before = s.phase + String(s.fallback)
      advance(s,clock(now()),log)
      if (before !== s.phase + String(s.fallback)) persist()
    }
  }
  function tick(t) {
    if (!Number.isFinite(t.at) || !(t.price > 0) || now()-t.at > c.maxTickAgeMs || t.at-now() > 1000 || t.at < s.lastTick) return
    if (s.lastTick === t.at && t.price === s.spot) return
    if (clock(now()) >= c.squareOffTime) return heartbeat()
    const action = observe(s,t,log,io.enabled() && !io.occupied())
    if (action?.reason) requestExit(action.reason,action.at,action.price)
    else if (action) start(action)
    persist()
    if (action && s.trade) return pump(true)
  }

  async function submit(t, side, quantity) {
    const price = await io.price(t,side)
    if (s.trade !== t || s.pending) return
    if (side === 'BUY' && (!allowed(t) || s.exit)) {
      if (!t.confirmedQty) drop('Signal expired or disabled')
      else requestExit('incomplete entry')
      return
    }
    const qty = Math.min(side === 'BUY' ? t.qty - t.confirmedQty : quantity, io.freeze)
    if (!(qty > 0)) return fail(conflict)
    const tag = io.tag()
    s.pending = {tag,side,qty,at:now()}
    if (side === 'BUY') s.status = 'pending_fill'
    else t.attempts = (t.attempts || 0) + 1
    persist() // Write ahead of the network call. Unknown outcomes are never resubmitted.
    try {
      const id = await io.send(t,side,qty,price,tag)
      if (!id) throw Error()
      s.pending.id = id
      log('submitted',{side,qty,tag})
      persist()
    } catch { fail('Order outcome unknown. Check broker') }
  }

  async function reconcile() {
    const t = s.trade
    if (!t) return
    // Never turn an interrupted, unjournaled intent into a new order after restart.
    if (s.recoveredIntent && !s.pending && !t.confirmedQty) {
      delete s.recoveredIntent
      return drop('Interrupted entry discarded')
    }
    if (!t.symbol) {
      if (!allowed(t) || s.exit) return drop('Placement interrupted')
      const info = await io.prepare(t)
      if (!info?.symbol || !Number.isSafeInteger(info.qty) || info.qty <= 0) return drop('No instrument')
      Object.assign(t,info)
      persist()
    }
    const {positions,orders,protectedSymbols=[]} = await io.snapshot(t)
    if (!Array.isArray(positions) || !Array.isArray(orders)) throw Error()
    if (positions.some(p => !p.tradingsymbol || !p.product || !Number.isInteger(p.quantity)) ||
        orders.some(o => !o.order_id || !o.status)) throw Error('Incomplete broker data')
    if (s.notice === 'Broker check failed') s.notice = null
    const matching = positions.filter(p => p.tradingsymbol === t.symbol && p.product === t.product)
    if (matching.length > 1) return fail(conflict)
    const net = matching.length ? matching[0].quantity : 0
    if (!Number.isInteger(net) || net < 0) return fail(conflict)
    const p = s.pending
    if (p) {
      const found = orders.filter(o => p.id ? o.order_id === p.id : o.tag === p.tag)
      if (found.length !== 1) {
        if (now()-p.at >= c.orderTimeoutMs) fail('Order missing. Check broker')
        return
      }
      const o = found[0]
      if (o.tradingsymbol !== t.symbol || o.transaction_type !== p.side || o.product !== t.product ||
          o.quantity !== p.qty || !Number.isInteger(o.filled_quantity) || o.filled_quantity < 0 || o.filled_quantity > p.qty)
        return fail(conflict)
      if (!terminal(o)) {
        const urgent = p.side === 'BUY' && (s.exit || clock(now()) >= c.lastEntryTime || !io.enabled())
        if (!p.cancel && (urgent || now()-p.at >= c.orderTimeoutMs)) {
          p.cancel = true
          persist()
          await io.cancel(o)
          log('cancel requested',{tag:p.tag})
        } else if (p.cancel && now()-p.at > 2*c.orderTimeoutMs) fail('Cancellation unconfirmed')
        return
      }
      if (o.status === 'REJECTED') log('order rejected',{side:p.side,tag:p.tag})
      const n = o.filled_quantity
      const expected = t.confirmedQty + (p.side === 'BUY' ? n : -n)
      if (net !== expected || (n && !(o.average_price > 0))) {
        if (now()-p.at >= c.orderTimeoutMs) fail(conflict)
        return
      }
      if (p.side === 'BUY') {
        if (!net) return drop('Entry rejected or cancelled')
        t.entryPremium = ((t.entryPremium || 0)*t.confirmedQty + n*(o.average_price || 0))/net
        t.bought = net
        t.capital = Math.round(net*t.entryPremium)
        s.dayCapital ??= t.capital
        if (n < p.qty) t.qty = net
      } else {
        t.soldValue = (t.soldValue || 0) + n*(o.average_price || 0)
        if (n === p.qty) t.attempts = 0
      }
      s.pending = null
      t.confirmedQty = net
      s.fault = null
      log('order terminal',{status:o.status,filled:n,net})
      persist()
    }
    const outstanding = orders.filter(o => !terminal(o))
    if (net !== t.confirmedQty) {
      if (!matching.length && t.confirmedQty) return fail('Missing broker position. Check broker')
      if (!net && t.confirmedQty && !outstanding.some(o=>o.tradingsymbol===t.symbol)) {
        // External closure cannot safely be attributed to a C-H stop.
        s.exit = {reason:'external close',at:now(),price:s.spot}
        finish(s,now(),null,null,log)
        persist()
        return
      }
      return fail(conflict)
    }
    if (t.bought && !net) {
      if (outstanding.some(o=>o.tradingsymbol===t.symbol)) return fail(conflict)
      const exitPrem = t.soldValue/t.bought
      const pnl = Math.round(t.soldValue - t.entryPremium*t.bought)
      const reversal = finish(s,now(),pnl,exitPrem,log)
      persist()
      io.closed(t,exitPrem)
      if (reversal && allowed(reversal)) { start(reversal); return reconcile() }
      return
    }
    if (s.exit) {
      if (!net) return drop('Cancelled before submission')
      if (outstanding.some(o=>o.tradingsymbol===t.symbol) || protectedSymbols.includes(t.symbol))
        return fail('Broker orders or GTT on position. Manual review required')
      if (t.attempts >= c.maxExitAttempts) return fail('Exit retry limit. Manual close required')
      return submit(t,'SELL',net)
    }
    if (net < t.qty) {
      if (positions.some(p=>p.quantity !== 0 && !matching.includes(p)) || outstanding.length || protectedSymbols.length) {
        if (!net) return drop(conflict)
        return requestExit('incomplete entry')
      }
      return submit(t,'BUY',t.qty-net)
    }
    if (s.fault === conflict || s.fault === 'Missing broker position. Check broker') s.fault = null
    if (s.status !== 'active') { s.status = 'active'; persist() }
  }
  function pump(force=false) {
    if (busy) return busy
    if (!s.trade || (!force && now()<nextCheck)) return
    nextCheck = now()+1000
    busy = Promise.resolve().then(reconcile).catch(() => {
      nextCheck = now()+3000
      s.notice = 'Broker check failed'
      log('reconciliation failed')
      if (s.status === 'placing' && !s.pending && !s.trade?.confirmedQty) drop(s.notice)
    }).finally(()=>{busy=null})
    return busy
  }
  function heartbeat() {
    const was = s.exit
    timer()
    return pump(!was && !!s.exit)
  }
  function manual() {
    // An explicit operator retry is allowed only for a terminal failed exit.
    if (s.trade && !s.pending && s.exit && s.trade.attempts >= c.maxExitAttempts) {
      s.trade.attempts = c.maxExitAttempts - 1
      log('manual exit retry')
      persist()
    }
    requestExit('manual')
    return pump(true)
  }
  function view() {
    const time = clock(now())
    const reason = blocked(s,time) || io.unavailable?.() || (!io.enabled() && 'AUTO off') || (!fresh() && 'Waiting for fresh spot') ||
      (io.occupied() && 'Another position or order') || (!s.armed && 'Waiting for level or zone entry')
    return {...s,blocked:reason || null, morningLeft:Math.max(0,c.maxSLBeforeNoon-s.slCountPreNoon),
      afternoonLeft:Math.max(0,c.maxSLAfterNoon-s.slCountPostNoon)}
  }
  return {tick,heartbeat,manual,view}
}
