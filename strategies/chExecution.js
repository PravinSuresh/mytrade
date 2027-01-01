import {entryCutoff, rangeFault, recoverRange, targetModeConfig as c, clock, dateIST, advance, blocked, observe, finish, protect, windowInfo, calculateLots, protectPremium} from './ch.js'

import {isF7,isSR9,f7} from './targetRegistry.js'
import {chartEntryOpen,chartSquareOff,chartPremium,chartBreakeven,chartInterval} from './chartSemi.js'
import {gapDay,restoreHour} from './g3.js'
import * as rules from './f7.js'
import {premium as lock,allocation,eligibleLots,simulationLots,closed} from './f7Risk.js'

const terminal = o => ['COMPLETE','REJECTED','CANCELLED'].includes(o.status)

// A manual order can arrive during quote and margin requests. Only the
// already confirmed quantity of this split purchase may be present.
function clearForBuy(t,{positions,orders,protectedSymbols=[],otherActivity}) {
  if (otherActivity || !Array.isArray(positions) || !Array.isArray(orders) || !Array.isArray(protectedSymbols) ||
      protectedSymbols.length || orders.some(o=>!o.order_id || !terminal(o))) return false
  const open=positions.filter(p=>p.quantity!==0)
  const ours=p=>p.tradingsymbol===t.symbol && p.product===t.product
  if (t.confirmedQty ? open.length!==1 || !ours(open[0]) || open[0].quantity!==t.confirmedQty : open.length) return false
  // Order fills can become visible before the positions endpoint catches up.
  const filled=new Map()
  for (const o of orders) {
    if (!o.filled_quantity) continue
    if (!Number.isInteger(o.filled_quantity) || !['BUY','SELL'].includes(o.transaction_type)) return false
    const key=o.tradingsymbol+'/'+o.product
    filled.set(key,(filled.get(key)??0)+(o.transaction_type==='BUY'?1:-1)*o.filled_quantity)
  }
  for (const [key,qty] of filled)
    if (qty>0 && (key!==t.symbol+'/'+t.product || qty>t.confirmedQty)) return false
  return true
}
const exchangeTime=o=>Date.parse(String(o.exchange_update_timestamp||o.exchange_timestamp).replace(' ','T')+'+05:30')

function externalSale(t,orders) {
  if (!t.orderId || !t.filledAt || t.confirmedQty!==t.bought || t.soldValue) return
  const since=Math.floor(t.filledAt/1000)*1000
  const fills=orders.filter(o=>o.exchange==='NFO' && o.tradingsymbol===t.symbol &&
    o.product===t.product && o.filled_quantity>0 && !(exchangeTime(o)<since))
  if (!fills.some(o=>o.order_id===t.orderId && o.transaction_type==='BUY')) return
  const sales=fills.filter(o=>o.transaction_type==='SELL')
  if (!sales.length || fills.some(o=>!terminal(o) || !Number.isFinite(exchangeTime(o)) ||
      !Number.isInteger(o.filled_quantity) || !(o.average_price>0)) ||
      fills.reduce((n,o)=>n+(o.transaction_type==='BUY'?o.filled_quantity:0),0)!==t.bought ||
      sales.reduce((n,o)=>n+o.filled_quantity,0)!==t.bought) return
  return {at:Math.max(...sales.map(exchangeTime)),count:sales.length,
    stop:sales.some(o=>o.order_id===t.kiteStopId && !!t.kiteStopId || ['SL','SL-M'].includes(o.order_type)),
    value:sales.reduce((v,o)=>v+o.average_price*o.filled_quantity,0)}
}
const conflict = 'Broker position or orders require review'
const orderConflict = 'Broker orders or GTT on position. Manual review required'
const unknownStop = 'Kite stop status unconfirmed. Check broker'

export function holdMetrics(t,position,expiry) {
  const threshold = expiry ? 20 : 10
  const qty = t.confirmedQty
  const entry = t.entryPremium
  const price = position?.last_price
  if (!(qty > 0 && entry > 0 && price > 0 && position.quantity === qty))
    return {threshold,eligible:false}
  const capital = Math.round(entry * qty * 100)
  const profit = Math.round((price - entry) * qty * 100)
  return {threshold,pnl:profit/100,percent:profit*100/capital,eligible:profit*100 > threshold*capital}
}

function pendingStop(o,t,net) {
  return net > 0 && net === t.qty && o.status === 'TRIGGER PENDING' &&
    o.exchange === 'NFO' && o.variety === 'regular' && o.product === t.product &&
    o.transaction_type === 'SELL' && ['SL','SL-M'].includes(o.order_type) &&
    o.quantity === net && o.filled_quantity === 0 && o.trigger_price > 0
}

// Each controller owns one trade. Price observation is synchronous, including while
// a broker call is outstanding. Only the serialized worker may submit an order.
// Require an explicit Scenario H opt-in for this session.
export function autoDecision(saved, date) {
  return saved?.strategy === c.strategy && saved.date === date && saved.enabled === true && !saved.hold
}

export function autoChoice(date, enabled, state) {
  const traded = state.date === date && (state.trade?.bought > 0 || state.tradeHistory?.length > 0)
  return {strategy:c.strategy,date, enabled, hold: !enabled && !traded}
}

export function entryEnabled(paper, live, weeklyReady) {
  return paper === true || (live.targetMode === true && live.enabled === true && weeklyReady === true)
}

function recordManualStop(s,orders) {
  if (!orders.length || orders.some(o=>!o || !terminal(o))) return false
  const fills=orders.filter(o=>o.filled_quantity>0 && o.transaction_type==='SELL')
  if (!fills.length) return true
  const fill=Math.max(...fills.map(exchangeTime))
  if (!Number.isFinite(fill) || dateIST(fill)!==s.date) return false
  if (s.slCount<4) {
    s.slCount++
    if (clock(fill)<c.afternoonSessionStart) s.slCountPreNoon++
    else s.slCountPostNoon++
  }
  s.armed=false
  s.reentryAt=Math.max(s.reentryAt||0,Math.floor(fill/300000)*300000+300000)
  return true
}

export function controller(s, io) {
  const {now,log,save} = io
  const modern=isF7(s)
  const squareOff=s.chartManual?chartSquareOff:c.squareOffTime
  // Kite reports exchange updates to the second. Keep recent index samples
  // separate from the option premium and never substitute a later polling price.
  const spots=[]
  function spotAt(at) {
    const end=io.paper?at:at+999
    return spots.findLast(p=>p.at<=end && p.at>=at-c.maxTickAgeMs)?.price??null
  }
  const cutoff=()=>modern?f7.cutoff:entryCutoff(s)
  const watchPremium=(trade,price,logger)=>(modern?lock:protectPremium)(trade,price,logger,s.fourSL)
  const windowAt=time=>modern?{window:time>=f7.marketOpenTime && time<f7.cutoff?f7.marketOpenTime+' – '+f7.cutoff:null}:windowInfo(s,time)
  let busy = null, nextCheck = 0
  let holdCommand = null
  function persist() {
    try { save(s) }
    catch { s.fault = 'State write failed'; log('state failure'); throw Error(s.fault) }
  }
  function fresh() {
    return s.lastTick && !s.backupSpot && now() - s.lastTick <= c.maxTickAgeMs && io.connected()
  }
  function allowed(t) {
    const time = clock(now())
    if (s.chartManual) return fresh() && !s.fault && !s.dayDone && io.enabled() && !io.occupied() &&
      dateIST(now())===s.date && chartEntryOpen(time) &&
      (t.confirmedQty>0 || now()-t.at<=c.maxTickAgeMs)
    return !(now()<s.reentryAt) && (!s.fourSL || s.slCount<4) && windowAt(time).window && (!modern || !s.gap && allocation(s,time).remaining && (clock(t.at)<f7.reduce)===(time<f7.reduce)) &&
      (!t.additional || windowAt(time).extra) && io.enabled() && fresh() && !s.fault && !s.dayDone && dateIST(now()) === s.date &&
      time < cutoff() && time >= c.marketOpenTime &&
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
    const cancelled=s.trade
    if (isSR9(s) && cancelled && !cancelled.bought && !s.tradeHistory.length &&
        !s.firstSignal?.rejected && s.firstSignal?.at===cancelled.at) delete s.firstSignal
    s.trade = s.pending = s.exit = null
    s.armed = false
    s.status = s.dayDone ? 'done' : 'idle'
    s.notice = reason
    log('entry cancelled',{reason})
    if (modern) s.lastExecutionFailure={reason,at:now(),tradeId:cancelled?.tradeId}
    persist()
    io.release?.(cancelled)
  }
  function start(t) {
    if (!allowed(t) || s.trade || s.status !== 'idle') return
    s.status = 'placing'
    t.strategy=s.strategy
    t.version=isSR9(s)?2:1
    s.trade = t
    s.notice = null
    log('entry signal',{type:t.type,spot:t.entrySpot,sl:t.initialSL,reason:t.entryReason})
    persist()
  }
  function requestExit(reason,at=now(),price=s.spot) {
    if (!s.trade || s.exit) return
    s.exit = {reason,at,price}
    s.status = 'closing'
    log('exit requested',s.exit)
    if (reason==='eod') log('FORCED_SQUARE_OFF',s.exit)
    persist()
  }
  // A fresh exchange tick can still be in transit when the wall clock crosses a boundary.
  function awaitingBoundary(time) {
    if (!gapDay(s) || !fresh()) return false
    const last=clock(s.lastTick)
    return (!s.g3?.frozenAt && last<f7.reduce && time>=f7.reduce) ||
      (!s.g3?.evaluatedAt && last<f7.noon && time>=f7.noon)
  }
  function timer() {
    if (s.date !== dateIST(now()) || clock(now()) >= squareOff) {
      if (!s.dayDone) {
        s.dayDone = true
        s.reason = 'Mandatory square-off'
        if (!s.trade) s.status = 'done'
        log('mandatory square-off')
        persist()
      }
      requestExit('eod')
    } else if (s.opening && !s.dayDone) {
      if (modern) {
        const time=clock(now())
        if (awaitingBoundary(time)) return
        if (gapDay(s) && time>=f7.reduce && s.g3 && !s.g3.frozenAt && !fresh()) s.g3.unverified=true
        if (time>=f7.noon && s.carried==null && !fresh()) s.gap=true
        if (!s.gap) {
          const frozen=s.g3?.frozenAt,decision=s.g3?.evaluatedAt
          rules.advance(s,time,log,gapDay(s) && time>=f7.noon && !s.g3?.evaluatedAt && io.occupied())
          if (frozen!==s.g3?.frozenAt || decision!==s.g3?.evaluatedAt) persist()
        }
        return
      }
      if (io.requireCoverage && !s.touchedLevel && !s.fallback && !s.fault &&
          clock(now()) >= c.levelSelectionCutoff && !fresh()) {
        s.fault = 'Missing spot feed at range cutoff'
        log('level selection blocked',{reason:s.fault,connected:io.connected(),lastTick:s.lastTick,ageMs:s.lastTick ? now()-s.lastTick : null,backup:!!s.backupSpot})
        persist()
      }
      const before = s.phase + String(s.fallback) + s.status
      advance(s,clock(now()),log)
      if (before !== s.phase + String(s.fallback) + s.status) persist()
    }
  }
  function activate() {
    if (io.paper || s.trade || s.pending || s.dayDone || s.status!=='idle') return
    const at=now()
    s.autoAt=at
    if (isSR9(s) && s.touchedLevel && (s.slCount || s.manualReentry)) {
      s.armed=false
      s.reentryAt=Math.max(s.reentryAt||0,at+1)
      persist()
      return
    }
    s.autoWaiting=true
    s.openInside=false
    s.touchedLevel=s.lateLevel=null
    s.lateAmbiguous=s.armed=false
    s.autoLow=s.autoHigh=null
    if (s.g3?.active) s.zones=s.g3.zones
    else if (s.fallback && modern) s.zones=s.frozenZones??s.zones
    else if (!s.fallback) s.zones=[]
    if (s.g3?.original && !s.tradeHistory.length) delete s.g3.evaluatedAt
    if (s.bar && s.bar.at<at) s.bar.partial=true
    if (fresh() && s.opening && !s.gap && !(at<s.reentryAt) && clock(at)<cutoff()) {
      const lastTick=s.lastTick
      const observeSpot=modern?rules.observe:observe
      observeSpot(s,{at,price:s.spot,activation:true},log,false,io.occupied())
      s.lastTick=lastTick
    }
    persist()
  }
  let checkingBars=false, nextBarCheck=0
  async function checkChartBars(trade,at) {
    if (!io.chartBars || checkingBars || at<nextBarCheck || !trade.confirmedQty ||
        !trade.filledAt || trade.breakeven || trade.spotLocked) return
    const end=Math.floor(at/chartInterval)*chartInterval
    if (end<(Math.ceil(trade.filledAt/chartInterval)+3)*chartInterval) return
    checkingBars=true
    nextBarCheck=at+10000
    try {
      let bars
      try { bars=await io.chartBars(s.date,end) }
      catch { log('chart candles unavailable'); return }
      if (s.trade!==trade || s.exit || !trade.confirmedQty || trade.spotLocked ||
          !Array.isArray(bars) || dateIST(now())!==s.date) return
      if (!chartBreakeven(trade,bars,end)) {
        if (bars.some(b=>Date.parse(b[0])===end-chartInterval)) nextBarCheck=end+chartInterval
        return
      }
      const sign=trade.type==='CE'?1:-1
      trade.breakeven=true
      if ((trade.entrySpot-trade.slLevel)*sign>0) trade.slLevel=trade.entrySpot
      trade.revision++
      log('chart breakeven armed',{entry:trade.entrySpot,sl:trade.slLevel})
      persist()
      if (now()-s.lastTick<=c.maxTickAgeMs && (s.spot-trade.slLevel)*sign<=0) {
        requestExit('sl',s.lastTick,s.spot)
        return pump(true)
      }
    } finally { checkingBars=false }
  }
  function tick(t) {
    if (!s.trade && t.at<s.autoAt) return
    if (!Number.isFinite(t.at) || !(t.price > 0) || now()-t.at > c.maxTickAgeMs || t.at-now() > 1000 || t.at < s.lastTick) return
    if (s.lastTick === t.at && t.price === s.spot) return
    if (clock(now()) >= squareOff) return heartbeat()
    s.backupSpot=!!t.backup
    if (s.chartManual) {
      s.lastTick=t.at
      s.spot=t.price
      const trade=s.trade
      if (!trade || s.exit || !(trade.confirmedQty || s.pending)) return
      const sign=trade.type==='CE'?1:-1
      if ((t.price-trade.slLevel)*sign<=0) requestExit(trade.spotLocked?'lock_profit':'sl',t.at,t.price)
      else if (trade.expiry) {
        if (!trade.spotLocked && (t.price-trade.entrySpot)*sign>=120) {
          const floor=+(trade.entrySpot+sign*50).toFixed(2)
          if ((floor-trade.slLevel)*sign>0) trade.slLevel=floor
          trade.spotLocked=true
          trade.revision++
          persist()
        }
      } else if ((t.price-trade.targetLevel)*sign>=0) requestExit('target',t.at,t.price)
      if (s.exit) return pump(true)
      return checkChartBars(trade,t.at)
    }
    if (modern && !t.backup && io.connected()) {
      spots.push({at:t.at,price:t.price})
      while (spots[0].at<t.at-60000) spots.shift()
    }
    const enabled=!t.backup && io.enabled()
    const occupied=(enabled || gapDay(s)) && io.occupied()
    const action = (modern?rules.observe:observe)(s,t,log,enabled && !occupied,occupied)
    if (action?.reason) requestExit(action.reason,action.at,action.price)
    else if (action) start(action)
    persist()
    if (action && s.trade) return pump(true)
  }

  async function submit(t, side, quantity) {
    let price
    try { price = await io.price(t,side) }
    catch (error) {
      if (side==='BUY' && !t.confirmedQty) return drop(error.message)
      throw error
    }
    if (s.trade !== t || s.pending) return
    if (side==='BUY' && !io.paper && !s.exit) {
      const clear=clearForBuy(t,await io.snapshot(t))
      if (s.trade!==t || s.pending) return
      if (!clear) {
        if (!t.confirmedQty) return drop('Another position or order. Entry cancelled.')
        // Leave an already filled batch protected. Reconcile again before any sale.
        t.qty=t.confirmedQty
        s.status='active'
        s.notice='Remaining purchase cancelled. Check Kite positions and orders.'
        persist()
        return
      }
    }
    if (side==='BUY' && !t.confirmedQty && s.chartManual) {
      if (!io.currentATM(t,s.spot)) return drop('ATM changed before submission')
      const sign=t.type==='CE'?1:-1
      t.entrySpot=s.spot
      const setup=t.breakout ?? t.manualZone
      if (setup && (s.spot-setup.boundary)*sign<=0) return drop('Breakout reversed before submission')
      t.targetLevel=Number((s.spot+sign*120).toFixed(2))
      if (setup?.level!=null) {
        t.slLevel=t.initialSL=Number((setup.level-sign*10).toFixed(2))
      } else {
        t.slLevel=t.initialSL=Number((s.spot-sign*40).toFixed(2))
      }
    }
    if (side==='BUY' && !t.confirmedQty && isSR9(s)) {
      if (io.currentATM && !io.currentATM(t,s.spot)) return drop('ATM changed before submission')
      if (!(t.type==='CE'?s.spot>t.slLevel:s.spot<t.slLevel)) return drop('Invalid stop at submission')
      t.entrySpot=s.spot
    }
    if (side==='BUY' && !s.exit && stopChartPurchase(t)) return
    if (side === 'BUY' && (!allowed(t) || s.exit)) {
      if (!t.confirmedQty) drop('Signal expired or disabled')
      else requestExit('incomplete entry')
      return
    }
    const batch = t.lotSize ? Math.floor(io.freeze/t.lotSize)*t.lotSize : io.freeze
    const qty = Math.min(side === 'BUY' ? t.qty - t.confirmedQty : quantity, batch)
    if (!Number.isSafeInteger(qty) || qty<=0 || (side==='BUY' && t.lotSize && qty%t.lotSize!==0))
      return fail(conflict)
    const tag = io.tag()
    s.pending = {tag,side,qty,at:now()}
    if (io.paper) s.pending.paperPrice=price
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

  // Cancel only the outstanding quantity at cutoff. Keep managing filled lots.
  function stopChartPurchase(t) {
    if (!s.chartManual || chartEntryOpen(clock(now()))) return false
    if (!t.confirmedQty) drop('Chart entry window closed')
    else {
      t.qty=t.confirmedQty
      s.status='active'
      persist()
    }
    return true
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
      io.subscribe?.(t)
      persist()
    }
    const {positions,orders,protectedSymbols=[]} = await io.snapshot(t)
    if (!Array.isArray(positions) || !Array.isArray(orders)) throw Error()
    if (positions.some(p => !p.tradingsymbol || !p.product || !Number.isInteger(p.quantity)) ||
        orders.some(o => !o.order_id || !o.status)) throw Error('Incomplete broker data')
    if (s.notice === 'Broker check failed') s.notice = null
    const matching = positions.filter(p => p.tradingsymbol === t.symbol && p.product === t.product)
    if (!io.paper && !s.pending && !t.confirmedQty && !t.bought && matching.some(p=>p.quantity!==0))
      return drop('Manual position already present. Entry cancelled.')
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
        const urgent = p.side === 'BUY' && (s.exit || (s.chartManual ? !chartEntryOpen(clock(now())) : !windowAt(clock(now())).window) || t.opening && clock(now())>=c.openingStrategyEndTime || !io.enabled())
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
      if (n) t.filledOrders=(t.filledOrders??(t.bought?1:0))+1
      if (p.side === 'BUY') {
        if (!net) return drop('Entry rejected or cancelled')
        t.orderId=o.order_id
        if ((modern || s.chartManual) && n) {
          const stamp=exchangeTime(o)
          const fillTime=Number.isFinite(stamp)?stamp:io.paper?p.at:now()
          if (!t.confirmedQty) {
            t.filledAt=fillTime
            if (isSR9(t)) {
              s.special=null
              t.favourable=false
              delete t.favourableAt
              t.mfe=t.mae=0
              log('ENTRY_CONFIRMED',{fillTime,spot:t.entrySpot,sl:t.slLevel,price:o.average_price,qty:n})
            }
            if (t.temporary) t.expires=fillTime+f7.duration
            t.activatedAt=fillTime
          }
          log('entry fill',{price:o.average_price,qty:n,at:fillTime})
        }
        t.entryPremium = ((t.entryPremium || 0)*t.confirmedQty + n*(o.average_price || 0))/net
        if (t.additional && !s.additionalUsed) {
          s.additionalUsed=true
          if (s.fourSL) t.countOnStop=true
          else {
            s.slCountPreNoon++
            s.slCount++
          }
        }
        t.bought = net
        if ((modern || s.chartManual && t.expiry) && t.confirmedQty) {
          // A later batch changes average cost, not the start of the trade.
          t.peakPremium=Math.max(t.peakPremium??0,t.entryPremium)
          if (t.lockedPct) t.premiumFloor=Math.max(t.premiumFloor??0,
            Number((t.entryPremium*(1+t.lockedPct/100)).toFixed(8)))
        } else {
          t.peakPremium=t.currentPremium=t.entryPremium
          t.highestPct=t.profitPct=0
        }
        if (t.lotSize) t.lots=net/t.lotSize
        t.capital = Math.round(net*t.entryPremium)
        s.dayCapital ??= t.capital
        if (n < p.qty) t.qty = net
      } else {
        if (n && s.exit) {
          const filledAt=exchangeTime(o)
          s.exit.filledAt=Number.isFinite(filledAt) ? filledAt : io.paper ? p.at : now()
          if (modern && s.exit.reason==='manual') s.exit.price=spotAt(io.paper?p.at:filledAt)
          log('exit fill',{price:o.average_price,qty:n,at:s.exit.filledAt,reason:s.exit.reason})
        }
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
        const sale=(modern || s.chartManual) && !io.paper && !s.pending && (!s.exit || s.exit.reason==='manual') &&
          externalSale(t,orders)
        if (sale) {
          s.exit={reason:sale.stop?'sl':'external close',at:sale.at,filledAt:sale.at,price:spotAt(sale.at)}
          t.soldValue=sale.value
          t.filledOrders=(t.filledOrders??1)+sale.count
          t.confirmedQty=0
        } else {
          // Unverified external closure must not enable another entry.
          s.exit = {reason:'external close',at:now(),price:modern?null:s.spot}
          finish(s,now(),null,null,log,modern?closed:null)
          persist()
          io.release?.(t)
          return
        }
      } else return fail(conflict)
    }
    if (t.bought && !net) {
      if (outstanding.some(o=>o.tradingsymbol===t.symbol)) return fail(conflict)
      const exitPrem = t.soldValue/t.bought
      t.charges = io.charges?.(t.entryPremium,exitPrem,t.bought,t.filledOrders) ?? 0
      const pnl = Number((t.soldValue - t.entryPremium*t.bought - t.charges).toFixed(2))
      if (Number.isFinite(s.availableCapital)) s.availableCapital = Number((s.availableCapital+pnl).toFixed(2))
      if (s.chartManual && pnl>0) s.semi.profitBooked=true
      if (t.breakout && s.exit?.reason==='sl') s.semi.stops++
      finish(s,now(),pnl,exitPrem,log,modern?closed:null)
      persist()
      io.release?.(t)
      io.closed(t,exitPrem)
      return
    }
    const same = outstanding.filter(o=>o.tradingsymbol===t.symbol)
    const gtt = protectedSymbols.includes(t.symbol)
    const stop = !gtt && same.length === 1 && pendingStop(same[0],t,net) ? same[0] : null
    if (t.holdCancel) {
      const previous = orders.find(o=>o.order_id===t.holdCancel.id)
      if (previous?.status !== 'CANCELLED' || previous.filled_quantity !== 0) {
        if (now()-t.holdCancel.at >= c.orderTimeoutMs) fail(unknownStop)
        return
      }
      delete t.holdCancel
      delete t.kiteStopId
      if (s.fault === unknownStop) s.fault = null
      persist()
    }
    if (holdCommand && !s.exit && s.status === 'active' && !s.fault &&
        clock(now()) < squareOff && dateIST(now()) === s.date &&
        holdMetrics(t,matching[0],holdCommand.expiry).eligible &&
        !gtt && (!same.length || stop) && (!t.kiteStopId || stop || orders.some(o=>
          o.order_id === t.kiteStopId && o.status === 'CANCELLED' && !o.filled_quantity))) {
      t.held = holdCommand.value
      holdCommand.applied = true
      log(t.held ? 'hold activated' : 'hold released',{symbol:t.symbol})
      if (t.held && stop) t.holdCancel = {id:stop.order_id,at:now()}
      persist()
      if (t.held && fresh() && protect(t,s.spot,log)) requestExit('hold_entry')
      if (t.holdCancel) {
        await io.cancel(stop)
        return
      }
    }
    if (t.kiteStopId && !s.exit?.cancelStop) {
      const previous = orders.find(o=>o.order_id===t.kiteStopId)
      if (!previous || previous.filled_quantity !== 0 || previous.status === 'COMPLETE')
        return fail(unknownStop)
      if (s.fault === unknownStop) { s.fault = null; persist() }
      // Keep the ID through trigger, modification and cancellation transitions.
      if (!terminal(previous) && !stop) return fail(orderConflict)
      if (s.fault === orderConflict && !gtt && (!same.length || stop)) { s.fault = null; persist() }
    }
    // A successful DELETE only acknowledges the request. Recheck both books before selling.
    if (s.exit?.cancelStop) {
      const {id,at} = s.exit.cancelStop
      const previous = orders.find(o=>o.order_id===id)
      if (previous?.status !== 'CANCELLED' || previous.filled_quantity !== 0) {
        if (now()-at >= c.orderTimeoutMs) fail('Kite stop cancellation unconfirmed. Check broker')
        return
      }
      delete s.exit.cancelStop
      if (s.fault === 'Kite stop cancellation unconfirmed. Check broker') s.fault = null
      persist()
    }
    if (s.chartManual && t.expiry && !s.exit && net>0)
      checkChartPremium(t,io.premium?.(t) ?? matching[0]?.last_price)
    if (!t.held && !t.manualPosition && !s.exit && net > 0 && (modern || net === t.qty)) {
      const price = io.premium?.(t) ?? matching[0]?.last_price
      const peak = t.peakPremium
      const reason = watchPremium(t,price,log)
      if (reason) requestExit(reason)
      else if (peak !== t.peakPremium) persist()
    }
    if (stop && !s.exit) {
      if (t.kiteStopId !== stop.order_id) {
        t.kiteStopId = stop.order_id
        if (s.fault === orderConflict) s.fault = null
        log('broker stop detected',{id:t.kiteStopId})
        persist()
      }
      return
    }
    if (t.kiteStopId && !stop) {
      delete t.kiteStopId
      log('broker stop removed')
      if (!s.exit && fresh() && protect(t,s.spot,log) === 'sl') requestExit('sl',s.lastTick,s.spot)
      persist()
    }
    if (s.exit) {
      if (!net) return drop('Cancelled before submission')
      if (stop && (!t.manualPosition || t.held)) {
        s.exit.cancelStop = {id:stop.order_id,at:now()}
        persist()
        await io.cancel(stop)
        log('exit requested Kite stop cancellation',{id:stop.order_id,reason:s.exit.reason})
        return
      }
      if (same.length || gtt) return fail(orderConflict)
      if (t.attempts >= c.maxExitAttempts) return fail('Exit retry limit. Manual close required')
      return submit(t,'SELL',net)
    }
    if (net < t.qty) {
      if (stopChartPurchase(t)) return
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
  let retryRangeAt = 0
  function checkRange() {
    const time = clock(now())
    return io.morningBars && s.opening && s.status === 'idle' && !s.dayDone &&
      dateIST(now()) === s.date && time > c.marketOpenTime && time < cutoff() && rangeFault(s)
  }
  const needsHistory=()=>modern ? io.morningBars && s.gap && now()>=(s.recoverAfter??0) &&
    clock(now())>c.marketOpenTime && s.date===dateIST(now()) : checkRange()
  const rangeEnd = () => modern || clock(now()) < c.levelSelectionCutoff ? clock(now()) : c.levelSelectionCutoff
  async function restoreRange() {
    retryRangeAt = Infinity
    try {
      const until = rangeEnd()
      const bars = await io.morningBars(s.date,until)
      if (needsHistory() && fresh() && rangeEnd() === until && (modern?rules.recover(s,bars,until,log,io.occupied()):recoverRange(s,bars,until,log))) {
        persist()
        if (modern && s.trade && !s.exit && protect(s.trade,s.spot,log)==='sl') {
          requestExit(s.trade.changes.length?'dynamic_sl':'sl')
          await pump(true)
        }
        if (!s.fault) log('morning range recovered',{zones:s.zones})
      } else log('morning range unverified')
    } catch { log('morning range recovery failed') }
    finally { retryRangeAt = now()+60000 }
  }
  let retryHourAt=0
  async function verifyHour() {
    retryHourAt=Infinity
    try {
      const rows=await io.morningBars(s.date,f7.reduce)
      if (restoreHour(s,rows,log)) persist()
    } catch { log('G3 first hour unavailable') }
    finally { retryHourAt=now()+60000 }
  }
  function heartbeat() {
    const was = s.exit
    timer()
    if (now() >= retryRangeAt && needsHistory() && fresh()) void restoreRange()
    else if (gapDay(s) && !s.gap && !s.g3?.frozenAt && !s.g3?.evaluatedAt && io.morningBars &&
        now()>=retryHourAt && dateIST(now())===s.date && clock(now())>=f7.reduce &&
        !awaitingBoundary(clock(now()))) void verifyHour()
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
    const reason = (modern?rules.blocked:blocked)(s,time) || io.unavailable?.() || (!io.enabled() && 'AUTO off') || (!fresh() && 'Waiting for fresh spot') ||
      (io.occupied() && 'Another position or order') || (!s.armed && 'Waiting for level or zone entry')
    const margin = io.paper ? s.availableCapital : s.sizingMargin
    const lots = Number.isFinite(margin) ? (io.paper && isSR9(s)?simulationLots:modern?eligibleLots:calculateLots)(margin) : null
    if (modern) return {...s,marketTime:time,...allocation(s,time),...windowAt(time),lots,quantity:lots && s.lotSize?lots*s.lotSize:null,
      triggers:rules.triggers(s,time),blocked:reason||null,spotFresh:!!fresh(),rangeRecovery:!!s.gap,
      spotAgeSeconds:s.lastTick?Math.max(0,Math.floor((now()-s.lastTick)/1000)):null}
    return {...s,spotAgeSeconds:s.lastTick ? Math.max(0,Math.floor((now()-s.lastTick)/1000)) : null,spotFresh:!!fresh(),rangeRecovery:!!checkRange(),...windowInfo(s,time),lots,quantity:lots && s.lotSize ? lots*s.lotSize : null,blocked:reason || null, morningLeft:Math.max(0,c.maxSLBeforeNoon-s.slCountPreNoon),
      afternoonLeft:Math.max(0,c.maxSLAfterNoon-s.slCountPostNoon)}
  }
  async function setHold(t,value,expiry) {
    if (modern) return false
    if (busy) await busy
    if (busy || !t || s.trade !== t || s.status !== 'active' || s.pending || s.exit ||
        !!t.held === value || t.holdCancel || !(t.entrySpot > 0)) return false
    const cmd = {value,expiry,applied:false}
    holdCommand = cmd
    try { await pump(true); return cmd.applied }
    finally { holdCommand = null }
  }
  function checkChartPremium(t,price) {
    const floor=t.premiumFloor
    const reason=chartPremium(t,price)
    if (reason) requestExit(reason)
    else if (floor!==t.premiumFloor) persist()
  }
  function premium(price) {
    const t=s.trade
    if (!t?.confirmedQty || s.exit || t.held) return
    if (s.chartManual) {
      checkChartPremium(t,price)
      if (s.exit) return pump(true)
      return
    }
    if (t.manualPosition) return
    const peak=t.peakPremium
    const reason=watchPremium(t,price,log)
    if (reason) { requestExit(reason); return pump(true) }
    if (peak!==t.peakPremium) persist()
  }
  // Run the same selection as a fresh AUTO activation without arming live state.
  function previewZone() {
    const at=now(), time=clock(at)
    if (io.paper || io.enabled() || io.occupied() || !fresh() || dateIST(at)!==s.date ||
        s.invalid || s.pending || s.trade || s.exit || at<s.reentryAt ||
        (modern && rules.rejectsFirstSignal(s,time)) ||
        (modern?rules.blocked:blocked)(s,time)) return null
    const copy=structuredClone(s)
    controller(copy,{...io,now:()=>at,save:()=>{},log:()=>{}}).activate()
    if (copy.fault || copy.dayDone || copy.gap || (modern?rules.blocked:blocked)(copy,time)) return null
    return copy.zones.find(z=>copy.spot>=z.lower && copy.spot<=z.upper)??null
  }
  function manualStops(submission,orders) {
    if (submission) (s.manualStops??=[]).push(submission)
    else if (s.manualStops?.length) {
      const pending=s.manualStops.filter(batch=>!recordManualStop(s,batch.ids.map(id=>orders.find(o=>o.order_id===id))))
      if (pending.length===s.manualStops.length) return
      s.manualStops=pending
    } else return
    persist()
  }
  function changeLevel(at,revision,key,value) {
    const t=s.trade
    if (!s.chartManual || !t || t.at!==at || t.revision!==revision || s.status!=='active' ||
        s.pending || s.exit || !fresh() || !Number.isFinite(value) || value<=0) return false
    if (t.expiry && key==='targetLevel') return false
    if (t.breakeven && key==='slLevel' && (value-t.entrySpot)*(t.type==='CE'?1:-1)<0) return false
    if (t.spotLocked && (value-t.entrySpot)*(t.type==='CE'?1:-1)<50) return false
    const distance=(value-s.spot)*(t.type==='CE'?1:-1)
    if (!(key==='slLevel' ? distance<=-10 : key==='targetLevel' && distance>0)) return false
    const previous=t[key]
    t[key]=value
    t.revision++
    try { persist() } catch (error) {
      t[key]=previous
      t.revision--
      throw error
    }
    return true
  }
  return {premium,tick,heartbeat,manual,view,setHold,activate,previewZone,manualStops,changeLevel}
}
