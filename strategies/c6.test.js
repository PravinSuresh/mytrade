import test from 'node:test'
import assert from 'node:assert/strict'
import {createC6Loader,identifyC6R3Levels} from './c6.js'
import {c6,f7,targetDay,chooseStrategy,registry,initialSelection} from './targetRegistry.js'
import {observe,recover} from './f7.js'
import {manage,closed,allocation,premium} from './f7Risk.js'
import {c6Rules} from './c6Rules.js'
import {chartReferences,c6Calendar} from './c6Chart.js'
import {controller} from './chExecution.js'

const date='2026-12-21', prev='2026-12-18',range={pdh:25300,pdl:24700,pdhDate:prev}
const time=t=>Date.parse(date+'T'+t+'+05:30')
const start=Date.parse(prev+'T09:15:00+05:30')
const bar=(i,h=25010,l=24990)=>{
  const mid=(h+l)/2
  return [new Date(start+i*300000).toISOString(),i%2?mid:l,h,l,i%2?l:mid]
}
const group=Array.from({length:6},(_,i)=>bar(i))
const check=(rows,r=range)=>identifyC6R3Levels(rows,r,date)
const hit=bar(6,25100,24900)
const fixture=[[25180,25130],[25175,25140],[25190,25135],[25165,25145],[25185,25125],[25170,25150]].map(([h,l],i)=>bar(i,h,l))
test('worked example with mixed colours, wick overlap, exact thresholds and partial window',()=>{
  const x=check([...fixture,bar(6,25187.725,25127.2525)])
  assert.deepEqual(x.levels.map(l=>l.level),[25150,25165])
  for(const r of x.levels){
    const a=r.sources[0]
    assert.equal(a.support,25150)
    assert.equal(a.resistance,25165)
    assert.ok(Math.abs(a.reactionPercent-0.15)<1e-10)
    assert.match(a.confirmationTime,/09:45/)
  }
})
for(const [h,l,want] of [[25187.724,25127.253,[]],[25188,25128,[25150]],[25187,25127,[25165]]])
  test('independent endpoint confirmation '+h,()=>{
    assert.deepEqual(check([...fixture,bar(6,h,l)]).levels.map(r=>r.level),want)
  })
test('disjoint candles and unconfirmed final group',()=>{
  assert.equal(check([...group.slice(1),bar(6,25100,25030),bar(7,25200,24800)]).groups,0)
  assert.equal(check(group).levels.length,0)
})
test('one common price keeps both classifications, sorting and timestamp deduplication',()=>{
  const x=check([hit,...group.slice(2),bar(0,25000),bar(1,25010,25000),hit])
  assert.equal(x.count,7)
  assert.equal(x.levels.length,1)
  assert.deepEqual(x.levels[0].sources.map(s=>s.type),['C6_R3_RESISTANCE','C6_R3_SUPPORT'])
})
test('rolling groups retain nearby prices, exact duplicates and subsequent breaks as provenance',()=>{
  const x=check([bar(0,25009.95),...group.slice(1),bar(6),bar(7,25100,24900),bar(8,25200,24800)])
  assert.deepEqual(x.levels.map(r=>r.level),[24990,25009.95,25010])
  assert.ok(x.levels[0].sources.length>1)
})
test('range endpoints excluded',()=>{
  assert.deepEqual(check([...group,hit],{...range,pdh:25010,pdl:24990}).levels,[])
})
test('original wicks cannot confirm either side and missing confirmation minutes stop scanning',()=>{
  const extreme=bar(0,25100,24900)
  assert.equal(check([extreme,...group.slice(1),bar(6)]).levels.length,0)
  assert.equal(check([...group,bar(6),bar(8,25100,24900)]).levels.length,0)
  assert.equal(check([bar(0),bar(1),bar(3),bar(4),bar(5),bar(6),bar(7,25100,24900)]).groups,0)
})
test('prior evening special session is read in IST, ignoring current-day candles',()=>{
  const rows=[...group,hit].map(([stamp,...rest])=>[new Date(Date.parse(stamp)+9*3600000).toISOString(),...rest])
  const data=check([...rows,bar(288)])
  assert.equal(data.count,7)
  assert.equal(data.levels.length,2)
  assert.match(data.levels[0].sources[0].formationStart,/18:15/)
})
test('no missing, invalid, future or cross-session bars can complete a group or reaction',()=>{
  const invalid=[group[2][0],26000,25010,24990,24990]
  for(const bars of [[...group.slice(1),hit],[...group.filter((_,i)=>i!==2),invalid,hit],
    [...group,bar(7,25100,24900)],[...group,bar(288,25100,24900)]]){
    assert.equal(check(bars).levels.length,0)
  }
  assert.equal(check([...group,hit],{...range,pdhDate:date}).available,false)
})
for(const n of [6,7]) test('reaction on subsequent bar '+n,()=>{
  const bars=[...group,...Array.from({length:n-1},(_,i)=>bar(6+i)),bar(5+n,25100,24900)]
  const first=check(bars).levels.flatMap(l=>l.sources).filter(s=>s.formationStart.includes('09:15'))
  assert.equal(first.length,n===6?2:0)
})
test('loader shares requests across engines, respects session keys and handles unavailable data',async()=>{
  let calls=0
  const load=createC6Loader(async id=>{calls++;if(id===2) throw Error();return [...group,hit]})
  const [a,b]=await Promise.all([load(date,1,range),load(date,1,range)])
  assert.equal(a,b)
  assert.equal(calls,1)
  assert.equal((await load(date,2,range)).available,false)
  assert.equal(calls,2)
})
const noop=()=>{}
test('C6 default preserves active trades and used risk when selection file is absent',()=>{
  assert.deepEqual(initialSelection(date,[]),{active:c6.strategy})
  for(const r of registry.slice(0,2)){
    const saved=targetDay(date,null,r.strategy)
    for(const state of [{...saved,trade:{}},{...saved,slCount:1}]){
      assert.deepEqual(initialSelection(date,[state]),{active:r.strategy,pending:c6.strategy,date})
      assert.equal(targetDay(date,state),state)
    }
  }
})
const refs=prices=>prices.map(level=>({level,name:'C6-R3 Support',type:'C6_R3_SUPPORT',sources:[]}))
const day=(prices=[25000])=>({...targetDay(date,null,c6.strategy),...range,session:1,average:1,
  levels:[{name:'PDH',level:range.pdh},{name:'PDL',level:range.pdl},{name:'Historical high',historical:true,level:25500}],
  c6:{available:true,levels:refs(prices)}})
const tick=(s,t,price,open=25000)=>observe(s,{at:time(t),price,open},noop,true)
test('profitable dynamic stop ends C6 trading even with SL allowance remaining',()=>{
  const s=day()
  tick(s,'09:15',25000)
  const t=tick(s,'09:16',25050)
  t.entryPremium=100
  closed(s,t,{reason:'dynamic_sl',at:time('09:30')},100.05,time('09:30'),noop)
  assert.ok(allocation(s,'09:31').remaining>0)
  assert.equal(s.reason,'Profit booked')
  tick(s,'09:31',25000)
  assert.equal(tick(s,'09:32',25050),undefined)
  assert.equal(targetDay(date,JSON.parse(JSON.stringify(s))).dayDone,true)
})
for(const open of [24600,25400]) test('gap classification stays fixed '+open,()=>{
  const s=day()
  tick(s,'09:15',open,open)
  tick(s,'09:17',25000)
  assert.ok(s.eligible.every(r=>!r.sources))
  assert.ok(s.eligible.some(r=>r.historical))
})
for(const open of [24700,25300,25280,24720]) test('inclusive normal open and daily priority '+open,()=>{
  const s=day([open])
  tick(s,'09:15',open,open)
  assert.equal(s.opening,'Normal')
  assert.ok(['PDH','PDL'].includes(s.touchedLevel.name))
})
test('overlapping zones resolve nearest, lower on tie, with stable activation',()=>{
  const s=day([25020,25005,24995])
  tick(s,'09:15',25000)
  tick(s,'09:16',25020)
  assert.equal(s.touchedLevel.level,24995)
  assert.equal(s.touchedLevel.activatedAt,time('09:15'))
})
test('outside touch, first encounter and accelerated adverse extreme',()=>{
  const s=day([25000,25010])
  tick(s,'09:15',24900,24900)
  assert.equal(s.touchedLevel,null)
  tick(s,'09:16',25000)
  const t=tick(s,'09:17',25012)
  assert.equal(t.reference.level,25000)
  assert.equal(t.initialSL,24935)
  assert.equal(t.strategy,c6.strategy)
})
test('recovered minute wicks use prior price and first minute',()=>{
  const s=day([25010,25000])
  tick(s,'09:15',24900,24900)
  s.gap=true
  assert.ok(recover(s,[[new Date(time('09:15')).toISOString(),24900,25020,24899,24910]],'09:16',noop))
  assert.equal(s.touchedLevel.level,25000)
})
test('missing history leaves only normal daily references and noon fallback',()=>{
  const s=day()
  s.c6.available=false
  tick(s,'09:15',25000)
  assert.equal(s.eligible.length,2)
  tick(s,'11:30',25000)
  tick(s,'12:00',25000)
  assert.ok(s.fallback)
  assert.ok(!s.touchedLevel?.sources)
})
test('original F7 ignores intermediate levels and selection cannot bypass risk',()=>{
  const s=day()
  s.strategy=f7.strategy
  tick(s,'09:15',25000)
  assert.equal(s.touchedLevel,null)
  assert.equal(chooseStrategy(s.strategy,c6.strategy,date,[s]).active,c6.strategy)
  s.slCount=1
  assert.equal(chooseStrategy(s.strategy,c6.strategy,date,[s]).pending,c6.strategy)
  s.trade={}
  assert.equal(chooseStrategy(s.strategy,c6.strategy,date,[s]),null)
})
for(const sign of [1,-1]) test('both directions, timed contraction and directional confirmation '+sign,()=>{
  const s=day()
  tick(s,'09:15',25000)
  assert.equal(s.zones[0].upper,25037.5)
  const spot=25000+sign*34
  tick(s,'10:14:59',spot)
  assert.equal(tick(s,'10:15',spot),undefined)
  assert.equal(s.zones[0].lower,24967.5)
  tick(s,'10:19',spot+sign)
  const t=tick(s,'10:20',spot+sign*2)
  assert.equal(t.initialSL,25000-sign*32.5)
  assert.equal(t.entrySpot,spot+sign*2)
  assert.equal(t.type,sign===1?'CE':'PE')
})
test('C6 reference carries through O1, V2, temporary R2 and L11',()=>{
  const s=day()
  tick(s,'09:15',25000)
  const t=tick(s,'09:16',25050)
  t.favourable=true
  t.entryPremium=100
  assert.equal(t.initialSL,24962.5)
  for(let i=0;i<6;i++){
    const at=time('09:20')+i*300000
    manage(t,{at,open:25020,close:25050,low:25010,high:25060},25050,at+300000,noop)
  }
  assert.ok(t.v2Activated)
  assert.equal(t.slLevel,25000)
  premium(t,151,noop)
  assert.equal(premium(t,109,noop),'lock_profit')
  s.armed=false
  closed(s,t,{reason:'sl',at:time('09:51'),filledAt:time('09:51')},90,time('09:51'),noop)
  tick(s,'09:52',25000)
  assert.equal(tick(s,'09:53',24950),undefined)
  assert.equal(s.armed,false)
  tick(s,'09:55',25000)
  const r=tick(s,'09:55:01',24950)
  assert.equal(r.reference.level,25000)
  assert.equal(r.temporary,25060)
})
test('cutoff, allocation, filter and expiry follow F7',()=>{
  const s=day()
  tick(s,'09:15',25000)
  s.average=0.84
  assert.equal(tick(s,'09:20',25050),undefined)
  assert.ok(s.dayDone)
  const x=day()
  tick(x,'09:15',25000)
  x.slCount=1
  assert.equal(tick(x,'14:00',25050),undefined)
  assert.equal(allocation(x,'12:00').afternoonLeft,2)
  const t={expiry:true,entryPremium:100,session:1}
  premium(t,200,noop)
  assert.equal(t.premiumFloor,undefined)
})
test('registry and rules include the new independent strategy with consistent tables',()=>{
  assert.equal(registry.find(r=>r.strategy===c6.strategy),c6)
  assert.equal(c6.baseStrategy,f7.strategy)
  for(const [,cols,rows] of c6Rules) for(const row of rows) assert.equal(row.length,cols.length)
})

const daily=[['2026-12-17',25000,25500,24600,25000],[prev,25000,25300,24700,25050]]
const opening=price=>[[date+'T09:15:00+05:30',price,price,price,price]]
test('chart calendar uses daily levels and distinguishes gaps and missing history',()=>{
  const classify=(open,rows)=>c6Calendar([...daily,[date,open,25400,24600,25000]],rows,date,date)[0].dayType
  assert.equal(classify(25300,[...group,hit]),'c6')
  assert.equal(classify(25300.05,[...group,hit]),'gap')
  assert.equal(classify(25000,[]),'none')
  assert.equal(classify(25000,[...group,bar(6)]),'pdhl')
})
test('chart uses daily extremes, intermediate prices and the exact engine widths',()=>{
  const x=chartReferences(date,daily,[...group,hit],opening(25000))
  assert.deepEqual(x.refs.map(r=>r.level),[24700,24990,25010,25300])
  assert.equal(x.focus,24990)
  assert.equal(x.refs[1].early.upper,25027.485)
  assert.equal(x.refs[1].late.lower,24957.513)
  assert.equal(x.selected,undefined)
  assert.throws(()=>chartReferences(date,daily,[],[]))
})
test('chart uses actual saved C6 reference and SL only for matching sessions',()=>{
  const state={...day([25010]),pdhDate:prev,open:25000,touchedLevel:{level:25010},trade:{slLevel:24990}}
  const x=chartReferences(date,daily,[],opening(25000),state)
  assert.equal(x.focus,25010)
  assert.equal(x.stop,24990)
  state.date=prev
  assert.equal(chartReferences(date,daily,[],opening(25000),state).stop,undefined)
})
test('chart gap open replaces intermediate candidates with untouched historical levels',()=>{
  const x=chartReferences(date,daily,[...group,hit],opening(25400))
  assert.deepEqual(x.refs.map(r=>r.level),[24600,24700,25300,25500])
})
test('chart only introduces fallback after complete morning data',()=>{
  const bars=Array.from({length:34},(_,i)=>[new Date(time('09:15')+i*300000).toISOString(),25000,25014,24990,25000])
  const x=chartReferences(date,daily,[],bars)
  assert.deepEqual(x.refs.filter(r=>r.from==='12:00').map(r=>r.level),[24990,25014])
  assert.equal(chartReferences(date,daily,[],bars.slice(0,-1)).refs.length,2)
})

for(const paper of [true,false]) for(const direction of [1,-1])
test((paper?'paper':'live')+' split fills preserve first-fill SL timer, peak, lock and exact exits '+direction,async()=>{
  const s=day(), orders=[]
  let now=time('09:15'),net=0,feeCount
  const key={tradingsymbol:'N',product:'MIS'}
  const io={paper,now:()=>now,enabled:()=>true,connected:()=>true,occupied:()=>false,
    log:noop,save:noop,freeze:130,tag:()=>String(orders.length+1),closed:noop,
    prepare:()=>({symbol:'N',lotSize:65,qty:195,product:'MIS'}),
    price:()=>100,charges:(a,b,qty,n)=>{feeCount=n;return 20*n},
    snapshot:()=>({positions:[{...key,quantity:net}],orders}),
    send(t,side,qty,price,tag){
      net+=side==='BUY'?qty:-qty
      assert.ok(net>=0)
      orders.push({...key,order_id:tag,transaction_type:side,quantity:qty,filled_quantity:qty,
        average_price:side==='SELL'?109:price,status:'COMPLETE',exchange_update_timestamp:
          new Date(now+330*60000).toISOString().slice(0,19)})
      return tag
    }}
  const e=controller(s,io)
  await e.tick({at:now,open:25000,price:25000})
  s.slCount=s.slCountPreNoon=1
  s.special={low:24990,high:25010}
  now=time('09:16')
  await e.tick({at:now,price:25000+direction*50})
  const first=now
  now+=1000
  await e.heartbeat()
  e.premium(155)
  now+=1000
  await e.heartbeat()
  assert.equal(s.trade.filledAt,first)
  assert.equal(s.trade.expires,first+3600000)
  assert.equal(s.trade.peakPremium,155)
  assert.equal(s.trade.premiumFloor,110)
  assert.equal(s.trade.confirmedQty,195)
  await e.premium(109)
  for(let i=0;i<2;i++){now+=1000;await e.heartbeat()}
  assert.equal(s.trade,null)
  assert.equal(net,0)
  assert.equal(feeCount,4)
  assert.equal(s.tradeHistory[0].reason,'lock_profit')
  assert.equal(s.tradeHistory[0].pnl,9*195-80)
  assert.equal(s.dayDone,true)
  assert.deepEqual(orders.map(o=>[o.transaction_type,o.quantity]),[['BUY',130],['BUY',65],['SELL',130],['SELL',65]])
})
