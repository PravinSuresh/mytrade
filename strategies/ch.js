// Entry and initial protection use spot. Both profit locks use option premiums.
import {MAX_LOTS, STEP, marginLots} from './lotSizing.js'
export const targetModeConfig = Object.freeze({
  strategy: 'Scenario H', historicalLevelsEnabled: true, historicalLookbackYears: 1,
  marketOpenTime: '09:15', openingStrategyEndTime: '09:20', levelSelectionCutoff: '10:15',
  afternoonSessionStart: '12:00', expiryEntryEnd: '13:30', afternoonEntryEnd: '14:00', squareOffTime: '15:15',
  openingZonePercentage: 0.045, openingSLPercentage: 0.09,
  regularZonePercentage: 0.12, regularSLPercentage: 0.135,
  immediateReversalEnabled: false, maxImmediateReversals: 0,
  maxSLBeforeNoon: 2, maxSLAfterNoon: 2,
  expiryStep:100, expiryLockStep:50, expiryThirdLock:200,
  intermediate:[[50,5],[75,20],[100,50],[150,75],[200,100],[300,200]],
  weekdays:{
    3:{day:'Wednesday',locks:[[50,30],[75,50]],target:100},
    5:{day:'Friday',locks:[[50,5],[75,20],[100,50],[150,100]],target:200},
  },
  startingCapital:30000, milestone:STEP, maxLots:MAX_LOTS,
  maxTickAgeMs: 5000, orderTimeoutMs: 10000, maxExitAttempts: 3,
})
const c = targetModeConfig
export const ist = ms => new Date(ms + 330 * 60000).toISOString().replace('Z','+05:30')
export const clock = ms => ist(ms).slice(11,16)
export const dateIST = ms => ist(ms).slice(0,10)
const pct = (v, p) => v * p / 100
const clean = x => Number(x.toFixed(8))
export function since(date) {
  const d = new Date(date + 'T00:00:00Z')
  const month = d.getUTCMonth()
  d.setUTCFullYear(d.getUTCFullYear() - c.historicalLookbackYears)
  if (d.getUTCMonth() !== month) d.setUTCDate(0)
  return d.toISOString().slice(0,10)
}

export function dailyLevels(date, candles) {
  const start = since(date)
  const days = [...new Map(candles.map(([ts,,high,low]) => {
    const day = ts.slice(0,10)
    return [day, {date:day, high, low}]
  })).values()].filter(d => d.date >= start && d.date < date)
    .sort((a,b) => a.date.localeCompare(b.date))
  if (!days.length || days.some(d => !(d.high >= d.low && d.low > 0))) throw Error('Missing daily data')
  const prev = days.at(-1)
  const levels = new Map()
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i]
    const previous = d === prev
    if (!previous && !c.historicalLevelsEnabled) break
    for (const side of ['high','low']) {
      const level = d[side]
      if (levels.has(level) || days.slice(i+1).some(b => b.low <= level && b.high >= level)) continue
      const name = previous ? (side === 'high' ? 'PDH' : 'PDL') : 'Historical ' + side
      levels.set(level, {name, side, level, date:d.date, historical:!previous})
    }
  }
  return {pdh:prev.high, pdl:prev.low, pdhDate:prev.date, levels:[...levels.values()], sessions:days.length}
}

export function newDay(date, saved) {
  if (saved?.strategy === c.strategy && (saved.date === date || saved.trade || saved.pending)) return saved
  if (saved?.trade || saved?.pending) return {...saved,invalid:true,fault:'Legacy order or position. Reconcile manually before migration'}
  const legacy = saved && (saved.openTrade || (saved.date === date && (saved.dayDone || saved.status !== 'idle' || saved.tradeHistory?.length)))
  return {availableCapital:saved?.strategy===c.strategy ? saved.availableCapital : c.startingCapital, date, strategy:c.strategy, status:legacy?'done':'idle', dayDone:!!legacy,
    invalid:!!saved?.openTrade, reason:legacy?'Previous strategy state requires review':null, trade:null, pending:null,
    slCountPreNoon:0, slCountPostNoon:0, slCount:0, reversals:0, tradeHistory:[], cumulPnl:0,
    levels:[], zones:[], touchedLevel:null, armed:false, fallback:false, lastTick:0}
}

export const calculateLots = marginLots

export function planLivePurchase(equity, price, lotSize, freeze, available = equity?.net) {
  const margin = equity?.net
  if (!Number.isFinite(margin) || equity.enabled === false) throw Error('Available margin unavailable')
  if (!Number.isSafeInteger(lotSize) || lotSize <= 0 || !Number.isFinite(price) || price <= 0)
    throw Error('Invalid option price or lot size')
  const lots = Math.min(calculateLots(available), Math.floor(freeze/lotSize),
    Math.floor(Math.round(margin*100)/(Math.round(price*100)*lotSize)))
  if (!(lots >= 1)) throw Error('Insufficient available margin for one lot')
  return {lots,qty:lots*lotSize}
}

export function planPurchase(capital, price, lotSize, freeze, charges) {
  const lots = calculateLots(capital), qty = lots*lotSize
  if (!Number.isSafeInteger(lotSize) || lotSize <= 0 || !(qty <= freeze)) throw Error('Invalid lot or quantity limit')
  if (!(price > 0 && Number.isFinite(capital) && price*qty + charges(price,price,qty) <= capital))
    throw Error('Insufficient capital including charges')
  return {lots,qty}
}

export function nearestOption(instruments,date,type,spot) {
  return instruments.filter(i=>i.name==='NIFTY' && i.type===type && i.expiry>=date && i.strike>0)
    .sort((a,b)=>a.expiry.localeCompare(b.expiry) || Math.abs(a.strike-spot)-Math.abs(b.strike-spot) || b.strike-a.strike)[0]
}

export const entryCutoff = s => s.fourSL || s.expiryDay === false ? c.afternoonEntryEnd : c.expiryEntryEnd

export function windowInfo(s,time) {
  if (s.fourSL) return {
    window:time>=c.marketOpenTime && time<c.afternoonEntryEnd ? '09:15 – 14:00' : null,
    next:time<c.marketOpenTime ? c.marketOpenTime : null,
    extra:!!s.profitBooked && !s.expiryDay && !s.additionalUsed && !s.dayDone &&
      time<c.openingStrategyEndTime && s.slCount<4
  }
  const windows = s.expiryDay ? [[c.marketOpenTime,entryCutoff(s)]] :
    [[c.marketOpenTime,c.openingStrategyEndTime],[c.openingStrategyEndTime,c.levelSelectionCutoff],
      [c.afternoonSessionStart,entryCutoff(s)]]
  const current = windows.find(([a,b])=>time>=a && time<b)
  const extra = !!s.profitBooked && !s.expiryDay && !s.additionalUsed && !s.dayDone &&
    time<c.openingStrategyEndTime && s.slCountPreNoon<c.maxSLBeforeNoon
  const next = s.dayDone || s.profitBooked || s.slCountPostNoon>=c.maxSLAfterNoon ? null :
    s.slCountPreNoon>=c.maxSLBeforeNoon && time<c.afternoonSessionStart ? c.afternoonSessionStart :
    windows.find(([a])=>time<a)?.[0]
  return {window:current?.join(' – '),next,extra}
}

export function blocked(s, time) {
  if (s.fault) return s.fault
  if (s.dayDone) return s.reason || 'Trading completed'
  if (s.status !== 'idle') return s.status
  if (time < c.marketOpenTime) return 'Before open'
  if (time >= entryCutoff(s)) return 'Entry cutoff'
  if (s.fourSL ? s.slCount>=4 : time < c.afternoonSessionStart ? s.slCountPreNoon >= c.maxSLBeforeNoon : s.slCountPostNoon >= c.maxSLAfterNoon)
    return 'SL allowance exhausted'
  if (s.expiryDay == null) return 'Waiting for expiry'
  const {window,extra} = windowInfo(s,time)
  if (s.profitBooked && !extra) return 'Profit booked'
  if (!window) return 'Outside entry window'
  if (!s.opening) return 'Waiting for official open'
  return null
}

function zone(l, phase) {
  const width = pct(l.level, phase === 'opening' ? c.openingZonePercentage : c.regularZonePercentage)
  return {...l, upper:clean(l.level + width), lower:clean(l.level - width)}
}
const inside = (z,p) => p >= z.lower && p <= z.upper
const crossed = (a,b,x) => x >= Math.min(a,b) && x <= Math.max(a,b)
function resetFallback(s, log) {
  s.fallback = true
  s.touchedLevel = null
  s.armed = false
  s.zones = [zone({name:'Day high',level:s.high},'regular'), zone({name:'Day low',level:s.low},'regular')]
  log('day zones', {zones:s.zones})
}

// After the non-expiry cutoff, keep the first PDH/PDL touch even
// while an earlier afternoon range setup or position has priority.
function watchLateLevel(s,log) {
  if (!s.fallback || s.expiryDay !== false || s.lateLevel || s.dayDone || s.fault) return
  const hits = s.levels.filter(l=>!l.historical && (s.autoAt?s.autoLow:s.low)<=l.level && l.level<=(s.autoAt?s.autoHigh:s.high))
  if (hits.length > 1) {
    s.lateAmbiguous = true
    return
  }
  if (hits.length) {
    s.lateLevel = hits[0]
    log('late central touch',s.lateLevel)
  }
}

function selectLateLevel(s,log) {
  if (s.lateAmbiguous) {
    s.fault = 'Cannot determine first PDH or PDL touch after cutoff'
    log('level selection blocked',{reason:s.fault})
    return
  }
  if (!s.lateLevel) return
  s.fallback = false
  s.armed = false
  s.touchedLevel = s.lateLevel
  s.zones = [zone(s.lateLevel,'regular')]
  log('late zone selected',s.zones[0])
}

// Rebuild only the frozen levels. Never replay an entry or use post-cutoff extremes.
export const rangeFault = s => ['Missing spot feed at range cutoff',
  'Incomplete morning feed. Cannot establish first touch or frozen range',
  'Ambiguous first touch in index range'].includes(s.fault)

export function recoverRange(s, bars, until = c.levelSelectionCutoff, log = ()=>{}) {
  if (!Array.isArray(bars) || !s.opening || !s.levels.length || s.touchedLevel || s.fallback ||
      s.trade || s.pending || s.dayDone || s.status !== 'idle' || s.invalid ||
      !rangeFault(s) || until <= c.marketOpenTime || until > c.levelSelectionCutoff) return false
  const start = Date.parse(s.date+'T'+c.marketOpenTime+':00+05:30')
  const end = Date.parse(s.date+'T'+until+':00+05:30')
  if (bars.length !== (end-start)/60000 || bars[0]?.[1] !== s.open) return false
  let high = -Infinity, low = Infinity, first = null
  for (const [i,bar] of bars.entries()) {
    if (!Array.isArray(bar)) return false
    const [stamp,o,h,l,close] = bar
    if (Date.parse(stamp) !== start+i*60000 || ![o,h,l,close].every(v=>Number.isFinite(v) && v>0) ||
        h < Math.max(o,close) || l > Math.min(o,close)) return false
    high = Math.max(high,h)
    low = Math.min(low,l)
    if (!first && !(start+i*60000<s.autoAt)) {
      const hits = s.levels.filter(x=>(!x.historical || s.opening !== 'Normal') && l<=x.level && x.level<=h)
      if (hits.length > 1) return false
      first = hits[0]
    }
  }
  // Before the cutoff, a partial history must also explain any touch
  // in the current minute. Never guess between levels in a single bar.
  if (!first && !s.autoAt && until < c.levelSelectionCutoff) {
    const hits = s.levels.filter(x=>(!x.historical || s.opening !== 'Normal') && s.low<=x.level && x.level<=s.high)
    if (hits.length > 1) return false
    first = hits[0]
  }
  s.phase = until < c.openingStrategyEndTime ? 'opening' : 'regular'
  s.fault = null
  s.armed = false
  s.touchedLevel = first || null
  s.fallback = !first && until === c.levelSelectionCutoff
  s.zones = first ? [zone(first,s.phase)] : !s.fallback ? [] : [zone({name:'Day high',level:high},s.phase),zone({name:'Day low',level:low},s.phase)]
  s.high = Math.max(s.high,high)
  s.low = Math.min(s.low,low)
  const time = clock(s.lastTick)
  if (s.expiryDay === false && s.fallback) {
    watchLateLevel(s,log)
    selectLateLevel(s,log)
    if (s.fault || time < c.afternoonSessionStart) return true
  }
  const current = s.zones.find(z=>inside(z,s.spot))
  if (current && !(s.lastTick<s.reentryAt)) {
    s.armed = true
    if (s.fallback) s.touchedLevel = current
  }
  return true
}

export function advance(s, time, log) {
  if (s.profitBooked && !s.trade && !s.dayDone && time>=c.openingStrategyEndTime) {
    Object.assign(s,{dayDone:true,status:'done',reason:'Additional entry window closed'})
  }
  const phase = time < c.openingStrategyEndTime ? 'opening' : 'regular'
  if (phase !== s.phase) {
    s.phase = phase
    if (s.touchedLevel && !s.fallback) {
      s.zones = [zone(s.touchedLevel, phase)]
      log('zone', s.zones[0])
    }
  }
  if (!s.fault && s.opening && !s.fallback && !s.touchedLevel && time >= c.levelSelectionCutoff) resetFallback(s, log)
}

export function entry(s, type, spot, at, reversal = false) {
  const opening = clock(at) < c.openingStrategyEndTime
  const distance = pct(spot, opening ? c.openingSLPercentage : c.regularSLPercentage)
  const initialSL = clean(spot + (type === 'CE' ? -distance : distance))
  return {tradeId:s.date+'-'+at+'-'+type, reference:s.touchedLevel,zone:s.zones?.find(z=>z.name===s.touchedLevel?.name),
    expiry:s.expiryDay, additional:!!s.profitBooked, type, entrySpot:spot, at, opening, reversal, openedAt:ist(at).slice(11,19),
    initialSL, slLevel:initialSL, confirmedQty:0,
    entryReason:reversal ? 'Opening reversal' : s.touchedLevel.name + (type === 'CE' ? ' upper breakout' : ' lower breakout')}
}

export function protectPremium(t, price, log, disableLock=false) {
  if (t.held || t.manualPosition || !(t.entryPremium>0 && Number.isFinite(price) && price>0)) return
  t.currentPremium = price
  t.peakPremium = Math.max(t.peakPremium ?? t.entryPremium,price)
  t.profitPct = clean((price/t.entryPremium-1)*100)
  t.highestPct = clean((t.peakPremium/t.entryPremium-1)*100)
  const stage = Math.floor(t.highestPct/c.expiryStep)
  const rule = !t.expiry && Number.isFinite(t.at) && c.weekdays[new Date(t.at+330*60000).getUTCDay()]
  const lock = t.expiry ? (stage>=3 ? c.expiryThirdLock+(stage-3)*c.expiryLockStep : stage*c.expiryLockStep) :
    (rule?.locks ?? c.intermediate).findLast(([threshold])=>t.highestPct>=threshold)?.[1]
  if (!disableLock && lock > (t.lockedPct ?? 0)) {
    t.lockedPct = lock
    t.premiumFloor = clean(t.entryPremium + pct(t.entryPremium,lock))
    log('premium lock',{lock,floor:t.premiumFloor})
  }
  if (rule && t.profitPct >= rule.target) return 'target'
  if (!disableLock && price <= t.premiumFloor) return 'lock_profit'
}

export function protect(t, price) {
  const sign = t.type === 'CE' ? 1 : -1
  if (t.held) return (price - t.entrySpot) * sign <= 0 ? 'hold_entry' : undefined
  if (t.manualPosition) return
  if ((price - t.slLevel)*sign <= 0) return 'sl'
}

export function observe(s, tick, log, allow) {
  const {price, at, open} = tick
  const time = clock(at)
  if (s.date !== dateIST(at) || time < c.marketOpenTime || !(price > 0) ||
      at < s.lastTick || (!tick.activation && at === s.lastTick && price === s.spot)) return
  const gapInFeed = !s.lastTick ? time > c.marketOpenTime : at - s.lastTick > c.maxTickAgeMs
  if (!s.opening && open > 0 && s.levels.length) {
    s.open = open
    s.opening = open > s.pdh ? 'Gap up' : open < s.pdl ? 'Gap down' : 'Normal'
    s.high = s.low = s.spot = open
    log('opening',{open,classification:s.opening})
  }
  // Full index packets include session extremes. On a late connection they
  // can prove a single touch but cannot tell which of several levels came first.
  let prev = s.autoWaiting || s.reentryAt && s.lastTick<s.reentryAt ? price : s.spot ?? price
  if (!s.autoAt && gapInFeed && s.opening && !s.touchedLevel && !s.fallback && !s.dayDone && !s.fault && tick.live) {
    const rangeKnown = tick.high >= price && tick.low > 0 && tick.low <= price
    const possible = s.levels.filter(l => (!l.historical || s.opening !== 'Normal') &&
      tick.low <= l.level && l.level <= tick.high)
    if (!rangeKnown || possible.length > 1 || time >= c.levelSelectionCutoff) {
      s.fault = 'Incomplete morning feed. Cannot establish first touch or frozen range'
      log('level selection blocked',{reason:s.fault})
    } else if (possible.length === 1) {
      s.touchedLevel = possible[0]
      s.phase = time < c.openingStrategyEndTime ? 'opening' : 'regular'
      s.zones = [zone(s.touchedLevel,s.phase)]
      s.armed = true
      log('recovered central touch',s.touchedLevel)
    }
    prev = price
  }
  const beforeNoon = !s.lastTick || clock(s.lastTick) < c.afternoonSessionStart
  s.lastTick = at
  s.spot = price
  const wasFallback = s.fallback
  if (s.opening) {
    advance(s,time,log)
    s.high = Math.max(s.high,price,tick.high || price)
    s.low = Math.min(s.low,price,tick.low || price)
  }
  if (!s.trade && (at<s.reentryAt || s.autoAt && tick.backup)) return
  if (s.autoAt && s.opening) {
    s.autoWaiting=false
    s.autoLow=Math.min(s.autoLow??price,price)
    s.autoHigh=Math.max(s.autoHigh??price,price)
  }
  if (s.opening && time < c.afternoonEntryEnd) watchLateLevel(s,log)
  if (s.trade && !s.exit) {
    const reason = protect(s.trade,price,log)
    if (reason) return {reason,at,price}
  }
  if (s.fault || !s.opening || s.dayDone || s.status !== 'idle' || time >= entryCutoff(s)) return
  if (!s.expiryDay && (s.fallback || s.lateLevel)) {
    // A pre-noon price cannot arm an afternoon breakout.
    if (beforeNoon || time < c.afternoonSessionStart) {
      s.armed = false
      if (s.fallback) s.touchedLevel = null
    }
    if (s.fallback && !s.armed) selectLateLevel(s,log)
    if (s.fault || time < c.afternoonSessionStart) return
  }
  if (!s.fallback && !s.touchedLevel) {
    const eligible = s.levels.filter(l => !l.historical || s.opening !== 'Normal')
    const wick = s.autoAt ? eligible.filter(l=>inside(zone(l,s.phase),price))
      .sort((a,b)=>Math.abs(a.level-price)-Math.abs(b.level-price)).slice(0,1)
      : eligible.filter(l=>tick.low<=l.level && l.level<=tick.high)
    if (wick.length>1 && !eligible.some(l=>crossed(prev,price,l.level))) {
      s.fault='Ambiguous first touch in index range'
      return
    }
    const first = eligible.filter(l => crossed(prev,price,l.level))
      .sort((a,b) => Math.abs(a.level-prev) - Math.abs(b.level-prev))[0]
      ?? wick[0]
    if (!first) return
    s.touchedLevel = first
    s.zones = [zone(first,s.phase)]
    s.armed = true
    log('central touch',first)
    log('zone',s.zones[0])
    log('zone entered',s.zones[0])
  }
  if (s.fallback && !s.armed) {
    const z = s.zones.filter(z => inside(z,price) || (s.expiryDay && wasFallback && (inside(z,prev) || crossed(prev,price,z.level))))
      .sort((a,b) => Math.abs(a.level-prev)-Math.abs(b.level-prev))[0]
    if (!z) return
    s.touchedLevel = z
    s.armed = true
    log('day zone entered',z)
  }
  const z = s.zones.find(z => z.name === s.touchedLevel?.name)
  if (!z) return
  if (!s.armed) {
    if (inside(z,price)) { s.armed = true; log('zone re-entry',z) }
    return
  }
  const type = prev <= z.upper && price > z.upper ? 'CE' : prev >= z.lower && price < z.lower ? 'PE' : null
  if (gapInFeed && tick.live && !inside(z,price)) {
    s.armed=false
    if (s.fallback) s.touchedLevel=null
  }
  if (!type || (gapInFeed && tick.live)) return
  s.armed=false
  const reason = blocked(s,time) || (!allow && 'AUTO disabled')
  log('breakout',{type,price,reason})
  if (!reason) return entry(s,type,price,at)
  if (s.fallback) s.touchedLevel=null
}

// Called only once, after every exit order is terminal and the broker confirms flat.
export function finish(s, now, pnl, exitPrem, log, onClosed) {
  if (!s.trade || !s.exit) return
  const t = s.trade, x = s.exit
  const time = clock(x.filledAt ?? x.at)
  log("exit confirmed",{reason:x.reason,spot:x.price,pnl})
  s.tradeHistory.push({...t,reason:x.reason,exitSpot:x.price,exitPrem,pnl,closedAt:ist(x.filledAt ?? now).slice(11,19),
    exitFilledAt:x.filledAt??now,grossPnl:exitPrem!=null && t.bought?clean((exitPrem-t.entryPremium)*t.bought):null})
  s.cumulPnl += pnl ?? 0
  s.lastClosedSymbol = t.symbol
  s.lastClosedAt = now
  s.trade = s.exit = s.pending = null
  s.status = 'idle'
  s.armed = false
  if (onClosed) return onClosed(s,t,x,exitPrem,now,log)
  if (x.reason === 'sl' && (!t.additional || t.countOnStop)) {
    s.reentryAt=Math.floor((x.filledAt??now)/300000)*300000+300000
    s.slCount++
    if (time < c.afternoonSessionStart) s.slCountPreNoon++
    else s.slCountPostNoon++
    if (s.fallback && s.expiryDay) resetFallback(s,log)
    else if (s.fallback) { s.touchedLevel=null; selectLateLevel(s,log) }
    log('stop executed',{time,count:s.slCount})
  }
  s.profitBooked ||= pnl > 0
  if (s.profitBooked && !t.expiry && !t.additional && ['sl','lock_profit','target'].includes(x.reason) &&
      windowInfo(s,clock(now)).extra) {
    s.armed=false
    return
  }
  if (s.profitBooked || t.additional || !['sl','lock_profit'].includes(x.reason) ||
      (s.fourSL ? s.slCount>=4 : s.slCountPostNoon >= c.maxSLAfterNoon) || clock(now) >= c.squareOffTime) {
    s.dayDone = true
    s.status = 'done'
    s.reason = s.profitBooked ? 'Profit booked' : x.reason === 'sl' ? (s.fourSL?'SL allowance exhausted':'Afternoon SL limit') : x.reason
    log('trading terminated',{reason:s.reason})
    return
  }
}
