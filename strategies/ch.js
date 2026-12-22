// Entry and initial protection use spot. Expiry profit locks use option premiums.
export const targetModeConfig = Object.freeze({
  strategy: 'C-H', historicalLevelsEnabled: true, historicalLookbackYears: 1,
  marketOpenTime: '09:15', openingStrategyEndTime: '09:20', levelSelectionCutoff: '10:15',
  afternoonSessionStart: '12:00', lastEntryTime: '14:30', squareOffTime: '15:15',
  openingZonePercentage: 0.045, openingSLPercentage: 0.09,
  regularZonePercentage: 0.12, regularSLPercentage: 0.10,
  expirySLPercentage: 0.12,
  immediateReversalEnabled: true, maxImmediateReversals: 1,
  maxSLBeforeNoon: 2, maxSLAfterNoon: 2,
  profitLockOnExpiry: true, profitLockOnNonExpiry: true,
  firstProfitTriggerPoints: 50, firstProfitLockPoints: 30,
  secondProfitTriggerPercentage: 0.35, secondProfitLockPercentage: 0.27,
  stopAfterProfit: true, allowAdditionalTradeAfterProfit: false,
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
  const legacy = saved && (saved.openTrade || (saved.date === date && (saved.dayDone || saved.status !== 'idle' || saved.tradeHistory?.length)))
  return {date, strategy:c.strategy, status:legacy?'done':'idle', dayDone:!!legacy,
    invalid:!!saved?.openTrade, reason:legacy?'Previous strategy state requires review':null, trade:null, pending:null,
    slCountPreNoon:0, slCountPostNoon:0, slCount:0, reversals:0, tradeHistory:[], cumulPnl:0,
    levels:[], zones:[], touchedLevel:null, armed:false, fallback:false, lastTick:0}
}

export function blocked(s, time) {
  if (s.fault) return s.fault
  if (s.dayDone) return s.reason || 'Trading completed'
  if (s.status !== 'idle') return s.status
  if (time < c.marketOpenTime) return 'Before open'
  if (time >= c.lastEntryTime) return 'Entry cutoff'
  if (time < c.afternoonSessionStart ? s.slCountPreNoon >= c.maxSLBeforeNoon : s.slCountPostNoon >= c.maxSLAfterNoon)
    return 'SL allowance exhausted'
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

export function advance(s, time, log) {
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
  return {type, entrySpot:spot, at, opening, reversal, openedAt:ist(at).slice(11,19),
    initialSL, slLevel:initialSL, stage:0, confirmedQty:0,
    entryReason:reversal ? 'Opening reversal' : s.touchedLevel.name + (type === 'CE' ? ' upper breakout' : ' lower breakout')}
}

export function applyExpiryStop(t) {
  if (!t.expiry || t.opening || t.manualPosition) return
  const distance = pct(t.entrySpot,c.expirySLPercentage)
  t.initialSL = t.slLevel = clean(t.entrySpot + (t.type === 'CE' ? -distance : distance))
}

export function protectPremium(t, price, log) {
  if (!t.expiry || !c.profitLockOnExpiry || t.held || t.manualPosition ||
      !(t.entryPremium > 0) || !Number.isFinite(price) || price <= 0) return
  t.peakPremium = Math.max(t.peakPremium ?? t.entryPremium, price)
  const stage = Math.floor(clean(t.peakPremium / t.entryPremium)) - 1
  if (stage > (t.premiumStage ?? 0)) {
    t.premiumStage = stage
    t.lockedPct = stage <= 2 ? stage * 50 : 200 + (stage - 3) * 50
    t.premiumFloor = clean(t.entryPremium + pct(t.entryPremium,t.lockedPct))
    log('expiry profit lock',{stage,lockedPct:t.lockedPct,floor:t.premiumFloor})
  }
  if (price <= t.premiumFloor) return 'lock_profit'
}

export function protect(t, price, log) {
  const sign = t.type === 'CE' ? 1 : -1
  if (t.held) return (price - t.entrySpot) * sign <= 0 ? 'hold_entry' : undefined
  if (t.manualPosition) return
  const move = clean((price - t.entrySpot) * sign)
  if (!t.expiry && c.profitLockOnNonExpiry) {
    const stage = move >= clean(pct(t.entrySpot,c.secondProfitTriggerPercentage)) ? 2
      : move >= c.firstProfitTriggerPoints ? 1 : 0
    if (stage > t.stage) {
      const lock = stage === 2 ? pct(t.entrySpot,c.secondProfitLockPercentage) : c.firstProfitLockPoints
      const sl = clean(t.entrySpot + sign * lock)
      if ((sl - t.slLevel)*sign > 0) t.slLevel = sl
      t.stage = stage
      log('profit lock',{stage,sl:t.slLevel})
    }
  }
  if ((price - t.slLevel)*sign <= 0) return t.stage ? 'lock_profit' : 'sl'
}

export function observe(s, tick, log, allow) {
  const {price, at, open} = tick
  const time = clock(at)
  if (s.date !== dateIST(at) || time < c.marketOpenTime || !(price > 0) ||
      at < s.lastTick || (at === s.lastTick && price === s.spot)) return
  const gapInFeed = !s.lastTick ? time > c.marketOpenTime : at - s.lastTick > c.maxTickAgeMs
  if (!s.opening && open > 0 && s.levels.length) {
    s.open = open
    s.opening = open > s.pdh ? 'Gap up' : open < s.pdl ? 'Gap down' : 'Normal'
    s.high = s.low = s.spot = open
    log('opening',{open,classification:s.opening})
  }
  // Full index packets include session extremes. On a late connection they
  // can prove a single touch but cannot tell which of several levels came first.
  let prev = s.spot ?? price
  if (gapInFeed && s.opening && !s.touchedLevel && !s.fallback && !s.dayDone && !s.fault && tick.live) {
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
  s.lastTick = at
  s.spot = price
  const wasFallback = s.fallback
  if (s.opening) {
    advance(s,time,log)
    s.high = Math.max(s.high,price,tick.high || price)
    s.low = Math.min(s.low,price,tick.low || price)
  }
  if (s.trade && !s.exit) {
    const reason = protect(s.trade,price,log)
    if (reason) return {reason,at,price}
  }
  if (s.fault || !s.opening || s.dayDone || s.status !== 'idle' || time >= c.lastEntryTime) return
  if (!s.fallback && !s.touchedLevel) {
    const first = s.levels.filter(l => (!l.historical || s.opening !== 'Normal') && crossed(prev,price,l.level))
      .sort((a,b) => Math.abs(a.level-prev) - Math.abs(b.level-prev))[0]
    if (!first) return
    s.touchedLevel = first
    s.zones = [zone(first,s.phase)]
    s.armed = true
    log('central touch',first)
    log('zone',s.zones[0])
    log('zone entered',s.zones[0])
  }
  if (s.fallback && !s.touchedLevel) {
    const z = s.zones.filter(z => inside(z,price) || (wasFallback && (inside(z,prev) || crossed(prev,price,z.level))))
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
  if (!type) return
  const reason = blocked(s,time) || (!allow && 'AUTO disabled')
  log('breakout',{type,price,reason})
  if (!reason) return entry(s,type,price,at)
}

// Called only once, after every exit order is terminal and the broker confirms flat.
export function finish(s, now, pnl, exitPrem, log) {
  if (!s.trade || !s.exit) return
  const t = s.trade, x = s.exit
  const time = clock(x.at)
  log("exit confirmed",{reason:x.reason,spot:x.price,pnl})
  s.tradeHistory.push({...t,reason:x.reason,exitSpot:x.price,exitPrem,pnl,closedAt:ist(now).slice(11,19)})
  s.cumulPnl += pnl ?? 0
  s.lastClosedSymbol = t.symbol
  s.lastClosedAt = now
  s.trade = s.exit = s.pending = null
  s.status = 'idle'
  s.armed = false
  if (x.reason === 'sl') {
    s.slCount++
    if (time < c.afternoonSessionStart) s.slCountPreNoon++
    else s.slCountPostNoon++
    if (s.fallback) resetFallback(s,log)
    else s.armed = s.zones.some(z => inside(z,x.price) || inside(z,s.spot))
    log('stop executed',{time,count:s.slCount})
  }
  s.profitBooked = x.reason === 'lock_profit' || pnl > 0
  if ((s.profitBooked && c.stopAfterProfit && !c.allowAdditionalTradeAfterProfit) ||
      x.reason !== 'sl' || s.slCountPostNoon >= c.maxSLAfterNoon || clock(now) >= c.squareOffTime) {
    s.dayDone = true
    s.status = 'done'
    s.reason = s.profitBooked ? 'Profit booked' : x.reason === 'sl' ? 'Afternoon SL limit' : x.reason
    log('trading terminated',{reason:s.reason})
    return
  }
  if (c.immediateReversalEnabled && !t.reversal && t.opening && !s.profitBooked && !t.stage &&
      s.reversals < c.maxImmediateReversals && time < c.openingStrategyEndTime &&
      clock(now) < c.openingStrategyEndTime && !blocked(s,clock(now))) {
    return entry(s,t.type === 'CE' ? 'PE' : 'CE',s.spot,now,true)
  }
}
