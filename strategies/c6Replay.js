import {clock,finish} from './ch.js'
import {c6,targetDay} from './targetRegistry.js'
import {history,observe} from './f7.js'
import {closed,premium} from './f7Risk.js'

const dayMs=86400000
const money=n=>Math.round(n*100)/100
const noop=()=>{}
const startAt=(date,time)=>Date.parse(date+'T'+time+':00+05:30')

// Prefer actual listed expiries. Bound the search so a sparse archive cannot
// silently turn a weekly option into a distant monthly contract.
export function replayContract(date,daily,expiries,weekly) {
  const scheduled=weekly(date)
  const listed=[...expiries].filter(d=>d>=date && d<=scheduled).sort()[0]
  const expiry=listed??scheduled
  const sessions=[...new Set(daily.map(b=>b[0].slice(0,10)))].filter(d=>d<date).sort()
  const priorDate=new Date(Date.parse(scheduled)-7*dayMs).toISOString().slice(0,10)
  const prior=sessions.findLast(d=>d<=priorDate)
  const known=sessions.findLast(d=>expiries.has(d))
  const dates=new Set(expiries)
  const inferred=prior && (!known || known<prior)
  if (inferred) dates.add(prior)
  return {expiry,dates,estimatedExpiry:!listed || (date!==expiry && !!inferred)}
}

function completeBars(rows,start,end,interval) {
  const byTime=new Map()
  for (const [stamp,o,h,l,c] of rows) {
    const at=Date.parse(stamp)
    if (at>=start && at+interval<=end && [o,h,l,c].every(Number.isFinite) &&
        l>0 && l<=Math.min(o,c) && h>=Math.max(o,c)) byTime.set(at,[o,h,l,c])
  }
  const bars=[]
  for (let at=start;at+interval<=end;at+=interval) {
    if (!byTime.has(at)) break
    bars.push({at,prices:byTime.get(at)})
  }
  return bars
}

// Isolated model account. Never call the order controller, persist, or update live state.
export function replayC6({date,daily,info,minutes=[],bars,contract,lotSize,estimatedLot,
  priceOption,charges,strikeFor,now=Date.now()}) {
  const {expiry,dates,estimatedExpiry}=contract
  const start=startAt(date,c6.marketOpenTime),square=startAt(date,c6.squareOffTime)
  const expiryAt=startAt(expiry,'15:30')
  const end=Math.min(now,square)
  const one=completeBars(minutes,start,end,60000)
  const five=completeBars(bars,start,end,300000)
  const minute=one.length>0 && one.length>=five.length*5
  const feed=minute?one:five, interval=minute?60000:300000
  const lots=5,qty=lotSize*lots,iv=0.15,rate=0.065
  const model={lots,qty,lotSize,estimatedLot,expiry,estimatedExpiry,iv,rate,
    interval:interval/60000,trades:[],gross:0,charges:0,net:0}
  if (!feed.length) return {...model,message:'No complete candles from the session open.'}
  const expiryDay=expiry===date
  const s={...targetDay(date,null,c6.strategy),...history(date,daily,dates,expiryDay),
    c6:info,expiryDay,expiryDate:expiry}
  if (s.average==null || s.session==null)
    return {...model,message:'Insufficient prior daily history for F7 or expiry classification.'}
  const open=bars[0][1]
  const quote=(t,spot,at)=>Math.max(0.05,money(priceOption(t.type,spot,t.strike,
    Math.max(0,expiryAt-at)/(365*dayMs),rate,iv)))
  function tick(at,price) {
    const eod=at>=square
    const action=eod?null:observe(s,{at,price,open},noop,true)
    if (s.trade) {
      const t=s.trade
      const exit=quote(t,price,at)
      const reason=eod?'eod':action?.reason??premium(t,exit,noop)
      if (!reason) return
      const cost=charges(t.entryPremium,exit,qty)
      const gross=money((exit-t.entryPremium)*qty)
      const net=money(gross-cost)
      const label={sl:'Spot SL',dynamic_sl:'Dynamic SL',lock_profit:'L11 premium floor',eod:'15:15 square-off'}[reason]
      Object.assign(model.trades.at(-1),{exit:clock(at),exitSpot:money(price),exitPremium:exit,
        exitReason:reason==='sl'||reason==='dynamic_sl'?label+' · '+t.source:label,
        sl:money(t.slLevel),gross,charges:cost,net})
      model.gross=money(model.gross+gross)
      model.charges=money(model.charges+cost)
      model.net=money(model.net+net)
      s.exit={at,price,filledAt:at,reason}
      finish(s,at,net,exit,noop,closed)
    } else if (action?.type) {
      const t={...action,strike:strikeFor(price),filledAt:at,bought:qty,confirmedQty:qty}
      t.entryPremium=quote(t,price,at)
      s.trade=t
      s.status='active'
      const setup=s.slCount?'R2 re-entry':t.opening&&!s.openInside?'Accelerated':
        clock(at)>=c6.reduce?'5-minute close':'Immediate'
      model.trades.push({entry:clock(at),entrySpot:money(price),entryPremium:t.entryPremium,
        type:t.type,strike:t.strike,reference:t.reference.level,initialSL:money(t.initialSL),
        entryReason:setup+' · '+t.entryReason})
    }
  }
  // Linear segments between candle extremes approximate intrabar crossings.
  // Each endpoint is visited exactly once and never beyond the last completed bar.
  for (const {at,prices:[o,h,l,c]} of feed) {
    const path=c>=o?[o,l,h,c]:[o,h,l,c]
    tick(at,o)
    for (let k=0;k<3 && !s.dayDone;k++) {
      // Resolve crossings closely even on large wicks. Preserve the actual
      // open between bars, where a gap can legitimately jump over a stop.
      const distance=path[k+1]-path[k]
      const steps=Math.min(5000,Math.max(10,Math.ceil(Math.abs(distance)/0.1)))
      for (let j=1;j<=steps && !s.dayDone;j++) {
        const spot=path[k]+distance*j/steps
        tick(at+Math.floor((interval-1)*(k+j/steps)/3),spot)
      }
    }
    if (s.dayDone) break
  }
  const until=feed.at(-1).at+interval
  if (s.trade && until===square && now>=square) {
    const opening=[minutes,bars].map(rows=>rows.find(b=>Date.parse(b[0])===square)?.[1])
      .find(v=>Number.isFinite(v) && v>0)
    if (opening) tick(square,opening)
    else model.message='15:15 opening price unavailable. Open trade excluded from totals.'
  }
  if (s.trade) Object.assign(model.trades.at(-1),{sl:money(s.trade.slLevel),exitReason:'Open at last observation'})
  if (s.g3?.active && s.touchedLevel) model.selectedG3=s.touchedLevel.type
  model.through=clock(Math.min(until,square))
  model.incomplete=!s.dayDone && (until+interval<=end || !!s.trade && now>=square)
  if (s.reason) model.message=s.reason
  else if (until<=square && until+interval<=end) model.message='Replay stopped at a gap in candle data.'
  else if (s.trade) model.message??='Open trade excluded from realised totals.'
  else if (!model.trades.length) model.message='No qualifying entry in the available candles.'
  return model
}
