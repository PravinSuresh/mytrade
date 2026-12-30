import {clock,dateIST,dailyLevels,entry,targetModeConfig as h} from './ch.js'
import {f7 as c,isC6,isSR9} from './targetRegistry.js'
import {zone,allocation,initial,manage,bucket,round} from './f7Risk.js'
import {trackG3,freezeHour,evaluateG3,restoreHour,gapDay} from './g3.js'

export function history(date,bars,expiries,expiryDay) {
  const days=[...new Map(bars.map(b=>[b[0].slice(0,10),b])).entries()]
    .filter(([d])=>d<date && Date.parse(date)-Date.parse(d)<=365*86400000)
    .sort(([a],[b])=>a.localeCompare(b))
  const levels=dailyLevels(date,days.map(([,b])=>b))
  const last=days.slice(-5)
  const average=last.length===5 && last.every(([,b])=>b[1]>0 && b[1]>=b[3] && b[1]<=b[2])
    ?round(last.reduce((sum,[,b])=>sum+(b[2]-b[3])*100/b[1],0)/5):null
  const prior=days.findLastIndex(([d])=>expiries.has(d))
  const session=expiryDay?0:prior<0 || Date.parse(date)-Date.parse(days[prior][0])>10*86400000?null:days.length-prior
  return {...levels,average,session}
}

export function rejectsFirstSignal(s,time) {
  return !s.firstSignal && s.average<c.threshold &&
    ((time>=c.openingStrategyEndTime && time<c.reduce) || time>=c.noon)
}

export function blocked(s,time) {
  if (s.fault || s.dayDone) return s.fault || s.reason || 'Trading completed'
  if (s.status!=='idle') return s.status
  if (s.average==null) return 'Missing five completed daily ranges'
  if (s.session==null) return 'Previous NIFTY expiry unavailable'
  if (s.gap) return 'Incomplete feed. Verifying minute candles'
  if (time<c.marketOpenTime) return 'Before open'
  if (time>=c.cutoff) return 'Entry cutoff'
  if (!allocation(s,time).remaining) return 'SL allowance exhausted'
  if (!s.opening) return 'Waiting for official open'
  if (s.fallback && time<c.noon) return 'Waiting for noon range'
}

const inside=(z,p)=>p>=z.lower && p<=z.upper
const nearest=(levels,p)=>levels.sort((a,b)=>Math.abs(a.level-p)-Math.abs(b.level-p))[0]
function choose(s,hits,price) {
  if (!isC6(s) || s.opening!=='Normal' || s.fallback) return nearest(hits,price)
  return hits.sort((a,b)=>Number(!!a.sources)-Number(!!b.sources) ||
    Math.abs(a.level-price)-Math.abs(b.level-price) || a.level-b.level)[0]
}
function select(s,ref,time,log,at) {
  if (s.fallback && s.zones.length===2) s.frozenZones=s.zones
  if (isC6(s)) ref={...ref,strategy:s.strategy,activatedAt:at,type:ref.type??ref.name}
  if (s.g3?.active) log('G3 first zone entered',{at,type:ref.type,level:ref.level,selection:'Nearest eligible zone, high first on tie'})
  s.touchedLevel=ref
  s.zones=[zone(ref,time)]
  s.armed=true
  if (isSR9(s)) {
    log('REFERENCE_SELECTED',{at,price:s.spot,level:ref.level,type:ref.type})
    log('ZONE_ARMED',{at,level:ref.level,width:s.zones[0].width})
  }
  log(ref.historical?'historical level selected':'reference selected',ref)
  log('zone entered',s.zones[0])
}

function frozenZones(s,high,low,time) {
  const config=isC6(s)?{strategy:s.strategy}:{}
  return [zone({...config,name:'Day high',level:high},time),zone({...config,name:'Day low',level:low},time)]
}

export function advance(s,time,log,occupied=false) {
  freezeHour(s,time,log)
  if (!s.gap) evaluateG3(s,time,log,occupied)
  s.phase=time<c.reduce?'Early':'Reduced'
  if (s.touchedLevel) s.zones=[zone(s.touchedLevel,time)]
  if (!s.touchedLevel && time>=c.fallback && !s.fallback && s.high<s.pdh && s.low>s.pdl) s.fallback=true
  if (time>=c.noon && s.opening && !s.gap) {
    if (s.carried==null) {
      s.carried=allocation(s,time).carry
      log('SL carry',{carry:s.carried})
    }
    if (s.fallback && !s.zones.length) {
      s.zones=frozenZones(s,s.high,s.low,time)
      log('frozen zones',{zones:s.zones})
    }
  }
}

export function triggers(s,time) {
  if (!s.touchedLevel) return
  return zone(s.touchedLevel,time,time<c.openingStrategyEndTime && !s.openInside && !s.slCount && !s.manualReentry?c.accelerated:undefined)
}

function candle(s,at,price) {
  const start=bucket(at)
  const old=s.bar
  if (old?.at!==start) {
    s.bar={at:start,open:price,high:price,low:price,close:price}
    if (old?.at===start-300000 && !old.partial) return old
  } else {
    old.high=Math.max(old.high,price)
    old.low=Math.min(old.low,price)
    old.close=price
  }
}

export function observe(s,tick,log,allow,occupied=false) {
  const {at,price,open}=tick,time=clock(at)
  if (dateIST(at)!==s.date || time<c.marketOpenTime || at<s.lastTick || !tick.activation && at===s.lastTick && price===s.spot) return
  const missing=tick.live && (s.lastTick?at-s.lastTick>h.maxTickAgeMs:time>c.marketOpenTime)
  if (!s.opening && open>0 && s.levels.length) {
    s.open=s.high=s.low=s.spot=open
    s.opening=open>s.pdh?'Gap up':open<s.pdl?'Gap down':'Normal'
    s.eligible=s.levels.filter(l=>!l.historical || s.opening!=='Normal')
    if (isC6(s)) {
      if (s.opening==='Normal' && s.c6?.available) s.eligible.push(...s.c6.levels)
      s.eligible=s.eligible.map(l=>({...l,strategy:s.strategy}))
    }
    const ref=choose(s,s.eligible.filter(l=>inside(zone(l,c.marketOpenTime),open)),open)
    const openedAt=Date.parse(s.date+'T09:15:00+05:30')
    const prearmed=isSR9(s) && s.autoAt<=openedAt
    if (prearmed) s.autoWaiting=false
    if (ref && (!s.autoAt || prearmed)) {
      s.openInside=true
      select(s,ref,time,log,openedAt)
    }
  }
  const prev=s.autoWaiting?price:s.spot??price
  if ((missing || tick.backup) && s.opening) {
    s.recoverAfter=Math.floor(at/60000)*60000+60000
    s.gap=true
    s.armed=false
  }
  s.lastTick=at
  s.spot=price
  if (gapDay(s) && time<c.reduce) {
    if (tick.live && time===c.marketOpenTime && !s.g3) trackG3(s,at,s.open,time)
    trackG3(s,at,price,time)
    // Spot OHLC can include wicks between stream updates. Only use these
    // session extremes while the entire session is still in the first hour.
    if (tick.live && tick.high>=price && tick.low>0 && tick.low<=price) {
      trackG3(s,at,tick.high,time)
      trackG3(s,at,tick.low,time)
    }
  }
  if (gapDay(s) && time>=c.reduce && !s.gap) freezeHour(s,time,log)
  const bar=candle(s,at,price)
  const t=s.trade
  if (t && !s.exit) {
    const waitingFill=isSR9(t) && s.status!=='active' && !t.confirmedQty && !t.filledAt
    const reason=manage(t,s.gap || waitingFill?null:bar,price,at,log)
    if (reason) return {reason,price,at}
  }
  if (!s.opening) return
  if (s.gap) {
    s.high=Math.max(s.high,price,tick.high||price)
    s.low=Math.min(s.low,price,tick.low||price)
    return
  }
  advance(s,time,log,occupied)
  s.high=Math.max(s.high,price,tick.high||price)
  s.low=Math.min(s.low,price,tick.low||price)
  if (t || s.dayDone || s.fault || time>=c.cutoff || at<s.reentryAt || s.autoAt && tick.backup) return
  const baseline=s.autoWaiting
  s.autoWaiting=false
  const hadLevel=!!s.touchedLevel
  if (!hadLevel) {
    const zoneEntry=s.fallback || s.g3?.active
    if (s.autoAt && (!isSR9(s) || baseline || zoneEntry)) {
      const candidates=zoneEntry?s.zones:s.eligible.map(l=>zone(l,time))
      const ref=choose(s,candidates.filter(z=>inside(z,price)),price)
      if (ref) {
        select(s,ref,time,log,at)
        if (baseline) s.openInside=true
        return
      }
      if (baseline || zoneEntry) return
    }
    const hit=zoneEntry?s.zones.filter(z=>inside(z,price)):
      s.eligible.filter(l=>Math.min(prev,price)<=l.level && Math.max(prev,price)>=l.level)
    const ref=choose(s,hit,zoneEntry?price:prev)
    if (!ref) return
    select(s,ref,time,log,at)
  }
  const z=s.zones[0], trigger=triggers(s,time)
  if (!s.armed) {
    if (inside(z,price) && allocation(s,time).remaining) {
      s.armed=true
      log(isSR9(s)?'REENTRY_ARMED':'re-entry armed',z)
    }
    return
  }
  let type
  const reentry=s.slCount || s.manualReentry
  if (!reentry && time>=c.reduce) {
    if (!hadLevel || !bar || bar.at<s.autoAt || clock(bar.at)<(s.g3?.active?c.noon:c.reduce)) return
    if (bar.close>z.upper && bar.close>bar.open) type='CE'
    if (bar.close<z.lower && bar.close<bar.open) type='PE'
  } else {
    if (prev<=trigger.upper && price>trigger.upper) type='CE'
    if (prev>=trigger.lower && price<trigger.lower) type='PE'
  }
  if (!type || !allow || blocked(s,time)) return
  const sl=initial(s,type,price,trigger.width===c.accelerated)
  if (!sl) return
  s.armed=false
  log(reentry?'R2 breakout':'zone breakout',{type,price})
  if (!s.firstSignal) {
    const rejected=rejectsFirstSignal(s,time)
    s.firstSignal={time,at,rejected}
    log(rejected?'F7_ENTRY_BLOCKED':'F7 accepted',{average:s.average,time})
    if (rejected) {
      Object.assign(s,{dayDone:true,status:'done',reason:'F7 low range in restricted window'})
      return
    }
  }
  log('BREAKOUT_DETECTED',{at,price,type,reentry:!!reentry,level:z.level})
  log(sl.temporary?'TEMPORARY_SL_SET':'INITIAL_SL_SET',sl)
  const confirmedAt=s.g3?.active?(reentry?at:bar.at+300000):null
  if (confirmedAt) log('G3 breakout confirmed',{type,confirmedAt,reference:s.touchedLevel.type,price})
  return {...entry(s,type,price,at),...sl,session:s.session,strategy:s.strategy,version:s.sr9Version??c.version,
    ...(confirmedAt?{confirmedAt,openingClass:s.opening,openingIndex:s.open,g3:{...s.g3}}:{}),
    ...(isC6(s)?{initialSource:sl.source,legacyC6:s.legacyC6}:{}),
    activatedAt:at,expires:sl.temporary?at+c.duration:null,changes:[],v2:[],o1:[],outside:0}
}

// Rebuild chronological facts only. Never infer R2 order from a candle's wick.
export function recover(s,bars,until,log,occupied=false) {
  const start=Date.parse(s.date+'T'+c.marketOpenTime+':00+05:30')
  const end=Date.parse(s.date+'T'+until+':00+05:30')
  if (!s.gap || !bars.length || bars.length!==(end-start)/60000 || bars[0][1]!==s.open) return false
  if (end<s.recoverAfter) return false
  // Validate the entire response before changing a stop or selecting a level.
  if (!bars.every((row,i)=>{
    if (!Array.isArray(row)) return false
    const [stamp,o,h,l,close]=row
    return Date.parse(stamp)===start+i*60000 && [o,h,l,close].every(Number.isFinite) &&
      l>0 && h>=Math.max(o,close) && l<=Math.min(o,close)
  })) return false
  if (until>=c.reduce) restoreHour(s,bars,log)
  let high=s.open,low=s.open,bar
  const t=s.trade
  for (const [i,[,o,h,l,close]] of bars.entries()) {
    const at=start+i*60000,time=clock(at)
    if (time>=c.noon) evaluateG3(s,time,log,occupied)
    if (!s.touchedLevel && !s.fallback && time>=c.fallback && high<s.pdh && low>s.pdl) s.fallback=true
    if (s.fallback && time>=c.noon && !s.zones.length) {
      s.zones=frozenZones(s,high,low,time)
    }
    const g3=s.g3?.active
    if (at>=(s.autoAt??0) && at>=(s.reentryAt??0) && !s.touchedLevel && (!s.fallback || time>=c.noon) && (!g3 || time>=c.noon && time<c.cutoff)) {
      const hits=s.fallback || g3?s.zones.filter(z=>l<=z.upper && h>=z.lower):s.eligible.filter(r=>l<=r.level && h>=r.level)
      if (hits.length>1 && !g3 && !(isC6(s) && s.opening==='Normal' && !s.fallback)) return false
      if (hits.length) select(s,choose(s,hits,g3?o:i?bars[i-1][4]:o),until,log,at)
    }
    high=Math.max(high,h)
    low=Math.min(low,l)
    if (i%5===0) bar={at,open:o,high:h,low:l}
    Object.assign(bar,{high:Math.max(bar.high,h),low:Math.min(bar.low,l),close})
    if (t && i%5===4 && bar.at>=(t.filledAt??t.at) && bar.at>(t.lastBar??0)) {
      if (t.type==='CE'?bar.high>t.entrySpot:bar.low<t.entrySpot) {
        t.favourable=true
        if (isSR9(t)) t.favourableAt=Math.min(t.favourableAt??Infinity,at+59999)
      }
      manage(t,bar,isSR9(t)?bar.close:s.spot,at+60000,log)
    }
  }
  if (until===c.noon && s.fallback && !s.zones.length)
    s.zones=frozenZones(s,high,low,until)
  s.high=Math.max(high,s.high)
  s.low=Math.min(low,s.low)
  s.gap=false
  advance(s,until,log,occupied)
  s.armed=!!s.touchedLevel && !t && !s.slCount && !s.manualReentry
  if (s.bar?.at===bar.at) {
    s.bar.open=bar.open
    s.bar.high=Math.max(s.bar.high,bar.high)
    s.bar.low=Math.min(s.bar.low,bar.low)
  }
  delete s.recoverAfter
  log('F7 history restored',{until})
  return true
}
