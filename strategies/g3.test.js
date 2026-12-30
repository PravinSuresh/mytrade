import test from 'node:test'
import assert from 'node:assert/strict'
import {c6,f7,targetDay,registry,chooseStrategy} from './targetRegistry.js'
import {advance,observe,recover} from './f7.js'
import {allocation,manage,premium,closed} from './f7Risk.js'
import {finish} from './ch.js'
import {controller} from './chExecution.js'
import {g3Status,historicalHour,restoreHour} from './g3.js'
import {chartReferences} from './c6Chart.js'
import {replayC6} from './c6Replay.js'

const date='2026-12-23'
const at=t=>Date.parse(date+'T'+t+'+05:30')
const start=at('09:15')
const noop=()=>{}
function day(id=c6.strategy) {
  return {...targetDay(date,null,id),pdh:25000,pdl:24800,session:1,average:1,expiryDay:false,
    levels:[{name:'PDH',level:25000},{name:'PDL',level:24800},{name:'Historical high',level:25500,historical:true}],
    c6:{available:true,levels:[{name:'C6-R3 Support',level:24900,sources:[]}]}}
}
function tick(s,time,price,open=25100) {
  return observe(s,{at:typeof time==='number'?time:at(time),price,open},noop,true)
}
function bars(count=165,step=1) {
  return Array.from({length:count},(_,i)=>[new Date(start+i*step*60000).toISOString(),25100,
    i*step===55?25250:25120,i*step===10?25070:25090,25100])
}
function morning(s=day()) {
  for(const [stamp,o,h,l] of bars(12,5)) {
    const t=Date.parse(stamp)
    tick(s,t,o)
    tick(s,t+10000,l)
    tick(s,t+20000,h)
    tick(s,t+240000,o)
  }
  tick(s,'10:15',25300)
  return s
}
function signal(s,side='High',type='CE') {
  const ref=side==='High'?25250:25070
  const price=ref+(type==='CE'?40:-40)
  tick(s,'12:00',ref-10)
  tick(s,'12:04:59',price)
  return tick(s,'12:05',price)
}

for(const [open,classification] of [[25100,'Gap up'],[24700,'Gap down'],[24800,'Normal'],[25000,'Normal'],[24900,'Normal']])
  test('opening remains fixed '+open,()=>{
    const s=day()
    tick(s,'09:15',open,open)
    tick(s,'10:00',24900)
    tick(s,'12:00',24900)
    assert.equal(s.opening,classification)
    assert.equal(!!s.g3,classification!=='Normal')
    if (s.g3) assert.ok(!s.g3.active && s.eligible.every(r=>!r.sources))
  })

test('12 complete bars freeze both wicks and formation times. Later extremes and repeated timers cannot change them',()=>{
  const s=morning()
  assert.equal(s.g3.high,25250)
  assert.equal(s.g3.low,25070)
  assert.equal(s.g3.highAt,at('10:10:20'))
  assert.equal(s.g3.lowAt,at('09:25:10'))
  assert.equal(s.g3.frozenAt,at('10:15'))
  assert.equal(g3Status(s,'10:30'),'Range Frozen – Waiting Until Noon')
  tick(s,'11:00',25030)
  tick(s,'11:55',25220)
  tick(s,'11:59:59',25300)
  assert.equal(s.touchedLevel,null)
  assert.equal(tick(s,'12:00',25300),undefined)
  assert.ok(s.g3.active)
  assert.equal(s.armed,false)
  assert.deepEqual(s.zones.map(z=>[z.lower,z.upper]),[[25217.175,25282.825],[25037.409,25102.591]])
  const snapshot=JSON.stringify(s.g3)
  advance(s,'12:01',noop)
  assert.equal(JSON.stringify(s.g3),snapshot)
  tick(s,'12:02',24990)
  assert.equal(s.touchedLevel,null)
  assert.deepEqual(s.eligible.map(r=>r.name),['G3 High','G3 Low'])
})
test('historical range validates timestamp order, duplicates, OHLC and completeness',()=>{
  const rows=bars(13,5)
  rows[12][2]=25800
  const r=historicalHour(date,rows)
  assert.equal(r.high,25250)
  assert.equal(r.low,25070)
  assert.equal(r.highAt,at('10:10'))
  assert.equal(r.lowAt,at('09:25'))
  for(const bad of [rows.slice(1),[rows[0],...rows],rows.slice(0,11),rows.slice().reverse(),
    [[rows[0][0],25100,25000,25000,25100],...rows.slice(1)]]) assert.equal(historicalHour(date,bad),undefined)
})
test('no G3 on incomplete history. Existing gap levels continue',()=>{
  const s=day()
  tick(s,'09:15',25100)
  tick(s,'10:15',25200)
  assert.equal(restoreHour(s,bars(59),noop),false)
  tick(s,'12:00',25100)
  assert.equal(g3Status(s,'12:00'),'Historical Data Incomplete')
  tick(s,'12:01',25000)
  assert.equal(s.touchedLevel.name,'PDH')
})
for(const [price,name] of [[25000,'PDH'],[25500,'Historical high']])
  test(name+' without trade has priority at noon',()=>{
    const s=morning()
    tick(s,'10:45',price)
    tick(s,'12:00',25230)
    assert.equal(s.touchedLevel.name,name)
    assert.ok(!s.g3.active && s.g3.original)
  })
test('gap down PDL touch remains selected',()=>{
  const s=day()
  tick(s,'09:15',24700,24700)
  tick(s,'10:00',24800)
  tick(s,'12:00',24700)
  assert.equal(s.touchedLevel.name,'PDL')
  assert.equal(s.g3.active,false)
})
test('gap down noon uses the same high and low rules',()=>{
  const s=day()
  for(let i=0;i<12;i++) tick(s,start+i*300000,24700-i*10,24700)
  tick(s,'12:00',24680)
  assert.equal(s.touchedLevel.type,'G3_FIRST_HOUR_HIGH')
  tick(s,'12:04',24740)
  assert.equal(tick(s,'12:05',24742).type,'CE')
})
for(const [name,patch] of Object.entries({pending:{pending:{}},trade:{trade:{slLevel:25000}},
  executed:{tradeHistory:[{}]},armed:{armed:true},completed:{dayDone:true},fault:{fault:'blocked'},
  exhausted:{slCount:4,slCountPreNoon:3,slCountPostNoon:1},F7:{average:0.849}}))
  test('noon veto '+name,()=>{
    const s=Object.assign(morning(),patch)
    advance(s,'12:00',noop)
    assert.equal(s.g3.active,false)
    assert.equal(s.slCount,patch.slCount??0)
    if(name==='F7') assert.match(s.g3.reason,/F7/)
    if(name==='exhausted') assert.match(s.g3.reason,/exhausted/i)
  })
test('late noon observation arms the nearest overlapping zone without a centre touch',()=>{
  const s=day()
  for(let i=0;i<12;i++) tick(s,start+300000*i,25100+i)
  tick(s,'12:01',25103)
  assert.equal(s.touchedLevel.name,'G3 Low')
  assert.equal(s.touchedLevel.activatedAt,at('12:01'))
  tick(s,'12:02',25111)
  assert.equal(s.touchedLevel.name,'G3 Low')
})
for(const side of ['High','Low']) for(const type of ['CE','PE'])
  test('G3 '+side+' '+type+' directional breakout and opposite boundary',()=>{
    const s=morning()
    const t=signal(s,side,type)
    assert.equal(t.type,type)
    assert.equal(t.reference.type,'G3_FIRST_HOUR_'+side.toUpperCase())
    assert.equal(t.initialSL,type==='CE'?t.reference.lower:t.reference.upper)
    assert.equal(t.confirmedAt,at('12:05'))
    assert.equal(t.g3.frozenAt,at('10:15'))
    assert.equal(t.strategy,c6.strategy)
    assert.equal(allocation(s,'12:05').remaining,2)
  })
for(const close of [25250,25282.825,25217.175,25270])
  test('wick, doji or boundary cannot qualify '+close,()=>{
    const s=morning()
    tick(s,'12:00',25250)
    tick(s,'12:02',25300)
    tick(s,'12:03',25200)
    tick(s,'12:04:59',close)
    assert.equal(tick(s,'12:05',25300),undefined)
  })
test('chronological wick and breakout in the same bar, and no 14:00 confirmation',()=>{
  const s=morning()
  tick(s,'12:00',25160)
  tick(s,'12:01',25220)
  tick(s,'12:04',25290)
  assert.equal(tick(s,'12:05',25293).type,'CE')
  const late=morning()
  tick(late,'13:55',25225)
  tick(late,'13:59:59',25300)
  assert.equal(tick(late,'14:00',25300),undefined)
})
test('cold recovery at noon restores first hour and prior activation before considering G3',()=>{
  for(const touched of [true,false]){
    const s=day()
    observe(s,{at:at('12:03'),price:25150,open:25100,live:true},noop,true)
    assert.ok(s.gap)
    assert.equal(s.g3?.evaluatedAt,undefined)
    const rows=bars(169)
    if(touched) rows[90][3]=24990
    assert.equal(recover(s,rows,'12:04',noop),true)
    assert.equal(s.g3.active,!touched)
    assert.equal(s.touchedLevel.name,touched?'PDH':'G3 Low')
    assert.equal(s.trade,null)
    assert.equal(s.firstSignal,undefined)
    assert.equal(s.g3.high,25250)
    assert.equal(s.g3.low,25070)
    const restored=targetDay(date,JSON.parse(JSON.stringify(s)),c6.strategy)
    assert.equal(restored.touchedLevel.name,s.touchedLevel.name)
  }
})
test('restart before noon reconstructs hourly wicks but never arms an early G3 zone',()=>{
  const s=day()
  tick(s,'10:30',25100)
  s.gap=true
  assert.equal(recover(s,bars(76),'10:31',noop),true)
  assert.equal(s.g3.active,false)
  assert.equal(s.g3.low,25070)
  assert.equal(s.touchedLevel,null)
  tick(s,'12:00',25220)
  assert.equal(s.touchedLevel.name,'G3 High')
})
test('O1 and V2 remain active after 14:00 with no loosening',()=>{
  const s=morning()
  const t=signal(s)
  t.favourable=true
  for(let i=0;i<7;i++){
    const stamp=at('13:45')+300000*i
    manage(t,{at:stamp,open:25265,high:25310,low:25260,close:25300},25300,stamp+300000,noop)
  }
  assert.equal(t.slLevel,25250)
  assert.equal(t.outside,6)
  assert.ok(t.v2Activated)
})
test('R2 retains G3 reference, temporary stop and two-stop limit',()=>{
  const s=morning()
  const t=signal(s)
  s.trade=t
  t.entryPremium=100
  t.intersection={at:at('12:05'),high:25310,low:25230}
  const stop=time=>{
    s.exit={at:at(time),filledAt:at(time),reason:'sl'}
    finish(s,at(time),-100,90,noop,closed)
  }
  stop('12:13')
  assert.equal(tick(s,'12:14',25200),undefined)
  tick(s,'12:15',25225)
  s.trade=tick(s,'12:16',25210)
  assert.equal(s.trade.type,'PE')
  assert.equal(s.trade.temporary,25310)
  assert.equal(s.trade.reference.level,25250)
  stop('12:17')
  assert.equal(s.slCountPostNoon,2)
  assert.ok(s.dayDone)
  assert.equal(s.g3.high,25250)
})
test('L11 and profitable exit termination, expiry exemption',()=>{
  for(const expiryDay of [true,false]) {
    const s=morning()
    s.expiryDay=expiryDay
    const t=signal(s)
    t.entryPremium=100
    premium(t,151,noop)
    assert.equal(premium(t,109,noop),expiryDay?undefined:'lock_profit')
    closed(s,t,{at:at('12:20'),reason:'lock_profit'},109,at('12:20'),noop)
    assert.ok(s.dayDone)
  }
})
test('original F7 and selection persistence',()=>{
  const s=morning(day(f7.strategy))
  tick(s,'12:00',25240)
  assert.equal(s.g3,undefined)
  assert.equal(registry.filter(r=>r.strategy===c6.strategy).length,1)
  assert.equal(chooseStrategy(c6.strategy,f7.strategy,date,[{trade:{}}]),null)
})
test('occupied account cannot switch to G3 after noon once its position closes',()=>{
  const s=morning()
  observe(s,{at:at('12:00'),price:25230},noop,false,true)
  tick(s,'12:01',25250)
  assert.equal(s.g3.active,false)
  assert.match(s.g3.reason,/Existing Position/)
  assert.equal(s.touchedLevel,null)
})
test('manual loss consuming the final afternoon allowance blocks further entries',()=>{
  const s=morning()
  s.trade={...signal(s),entryPremium:100}
  s.slCount=s.slCountPostNoon=1
  s.exit={reason:'manual',price:s.trade.initialSL,at:at('12:06')}
  finish(s,at('12:06'),-10,90,noop,closed)
  assert.equal(s.slCountPostNoon,2)
  assert.equal(s.dayDone,true)
  assert.equal(s.reason,'SL allowance exhausted')
})

for (const type of ['CE','PE']) for (const points of [19.95,20,21]) {
  test(type+' manual exit, adverse points '+points+' of 40',()=>{
    const s=morning(),dir=type==='CE'?1:-1
    s.trade={...signal(s,'High',type),entryPremium:100,entrySpot:25250,initialSL:25250-dir*40}
    s.exit={reason:'manual',price:25250-dir*points,at:at('12:06')}
    finish(s,at('12:06'),-10,90,noop,closed)
    assert.equal(s.slCount,points>=20?1:0)
    assert.equal(s.slCountPostNoon,s.slCount)
    assert.equal(s.dayDone,false)
    assert.equal(tick(s,'12:07',25300),undefined)
    assert.equal(tick(s,'12:07:01',25250),undefined)
    if (points>=20) {
      assert.equal(tick(s,'12:07:02',25300),undefined)
      assert.equal(s.armed,false)
      tick(s,'12:10',25250)
      assert.equal(tick(s,'12:10:01',25300)?.type,'CE')
    } else assert.equal(tick(s,'12:07:02',25300)?.type,'CE')
  })
}

for (const mode of ['paper','app','kite','missing','stale','profit']) test('manual reconciliation '+mode,async()=>{
  const s=morning(),t=signal(s)
  const key={tradingsymbol:'N',product:'MIS',exchange:'NFO',quantity:65,filled_quantity:65,status:'COMPLETE'}
  const orders=[{...key,order_id:'1',transaction_type:'BUY',average_price:100,exchange_update_timestamp:date+' 12:05:00'}]
  Object.assign(t,{orderId:'1',symbol:'N',product:'MIS',entryPremium:100,bought:65,qty:65,confirmedQty:65,filledAt:at('12:05')})
  Object.assign(s,{trade:t,status:'active'})
  let now=at('12:06'),net=65,sends=0
  function sell(){
    net=0
    if(mode!=='missing') orders.push({...key,order_id:'2',transaction_type:'SELL',average_price:mode==='profit'?105:95,
      exchange_update_timestamp:date+' 12:06:00'})
    return '2'
  }
  const e=controller(s,{paper:mode==='paper',now:()=>now,enabled:()=>true,connected:()=>true,occupied:()=>false,
    log:noop,save:noop,freeze:130,tag:()=>'2',closed:noop,price:()=>95,
    snapshot:()=>({positions:[{...key,quantity:net}],orders}),
    send(){sends++;return sell()}})
  if(mode!=='stale') await e.tick({at:now,price:25240})
  if(['paper','app'].includes(mode)) await e.manual()
  else sell()
  now+=2000
  await e.tick({at:now,price:25285})
  await e.heartbeat()
  assert.equal(sends,['paper','app'].includes(mode)?1:0)
  assert.equal(s.trade,null)
  assert.equal(s.tradeHistory.length,1)
  assert.equal(s.dayDone,['missing','stale','profit'].includes(mode))
  if (!s.dayDone) {
    assert.equal(s.tradeHistory[0].exitSpot,25240)
    assert.equal(s.slCount,1)
    assert.equal(s.cumulPnl,-325)
  }
})

for (const boundary of ['10:15','12:00']) test('heartbeat waits for exchange ticks at '+boundary,async()=>{
  const s=day()
  for (let i=0;i<12;i++) tick(s,start+i*300000,25100)
  const now=at(boundary)
  tick(s,now-2000,25100)
  const e=controller(s,{now:()=>now,enabled:()=>true,connected:()=>true,occupied:()=>false,
    log:noop,save:noop,morningBars:async()=>bars(60)})
  await e.heartbeat()
  const last=boundary==='10:15'?25300:25000
  tick(s,now-1000,last)
  tick(s,now,last)
  if (boundary==='10:15') assert.equal(s.g3.high,25300)
  else {
    assert.equal(s.touchedLevel?.name,'PDH')
    assert.equal(s.g3.active,false)
  }
})

test('stale freeze heartbeat retries incomplete first-hour history without placing any order',async()=>{
  let now=at('10:15'),requests=0
  const s=day()
  for (let i=0;i<12;i++) tick(s,start+i*300000,25100)
  const e=controller(s,{now:()=>now,enabled:()=>true,connected:()=>true,occupied:()=>false,
    log:noop,save:noop,morningBars:async(d,end)=>{
      assert.equal(end,'10:15')
      return bars(++requests===1?59:60)
    }})
  await e.heartbeat()
  assert.equal(s.g3.frozenAt,undefined)
  now+=61000
  await e.heartbeat()
  assert.equal(requests,2)
  assert.equal(s.g3.high,25250)
  assert.equal(s.g3.low,25070)
  assert.equal(s.g3.active,false)
  assert.equal(s.trade,null)
})
test('pre-noon original gap entry remains accelerated and cannot be replaced',()=>{
  const s=day()
  tick(s,'09:15',25100)
  tick(s,'09:16',25000)
  const t=tick(s,'09:17',24985)
  assert.equal(t.reference.name,'PDH')
  assert.equal(t.type,'PE')
  s.trade=t
  advance(s,'12:00',noop)
  assert.equal(s.g3.active,false)
  assert.equal(s.trade,t)
})
test('reconnecting after G3 activation ignores all pre-noon range touches',()=>{
  const s=morning()
  tick(s,'12:00',25150)
  s.gap=true
  const rows=bars(168)
  for(const row of rows.slice(165)) row.splice(1,4,25150,25180,25120,25150)
  assert.ok(recover(s,rows,'12:03',noop))
  assert.equal(s.touchedLevel,null)
  assert.equal(s.g3.active,true)
})
test('chart only shows frozen references once the first hour has completed',()=>{
  const daily=[['2026-12-22',24900,25000,24800,24900]]
  assert.equal(chartReferences(date,daily,[],bars(12,5)).g3.length,0)
  assert.equal(chartReferences(date,daily,[],bars(13,5)).g3[0].level,25250)
})
test('replay does not anticipate noon or later highs',()=>{
  const input={date,daily:[16,17,18,21,22].map(d=>['2026-12-'+d,24900,25000,24700,24900]),
    info:{levels:[],available:true},minutes:[],bars:bars(35,5),contract:{expiry:'2026-12-29',dates:new Set(['2026-12-22'])},
    lotSize:65,priceOption:()=>100,charges:()=>0,strikeFor:()=>25250}
  input.bars[12][2]=25400
  input.bars[33].splice(1,4,25220,25300,25220,25290)
  input.bars[34].splice(1,4,25290,25291,25289,25290)
  assert.deepEqual(replayC6({...input,now:at('12:05')}).trades,[])
  const r=replayC6({...input,now:at('12:10')})
  assert.equal(r.trades[0].reference,25250)
  assert.equal(r.trades[0].entry,'12:05')
})
for (const paper of [true,false]) test('mocked '+(paper?'paper':'live')+' G3 entry, restart and square-off',async()=>{
  const s=morning(),orders=[]
  let now=at('12:00'),net=0
  const key={tradingsymbol:'N',product:'MIS'}
  const io={paper,now:()=>now,enabled:()=>true,connected:()=>true,occupied:()=>false,
    log:noop,save:noop,freeze:130,tag:()=>String(orders.length+1),closed:noop,
    prepare:()=>({symbol:'N',lotSize:65,qty:65,product:'MIS'}),price:()=>100,
    snapshot:()=>({positions:[{...key,quantity:net}],orders}),
    send(t,side,qty,price,tag){
      net+=side==='BUY'?qty:-qty
      orders.push({...key,order_id:tag,transaction_type:side,quantity:qty,filled_quantity:qty,average_price:price,status:'COMPLETE'})
      return tag
    }}
  let e=controller(s,io)
  for(const [time,price] of [['12:00',25225],['12:04',25300],['12:05',25295],['12:05',25295]]){
    now=at(time)
    await e.tick({at:now,price})
  }
  assert.equal(orders.length,1)
  const restored=targetDay(date,JSON.parse(JSON.stringify(s)))
  e=controller(restored,io)
  await e.heartbeat()
  assert.equal(restored.trade.reference.name,'G3 High')
  now=at('15:15')
  await e.heartbeat()
  now+=2000
  await e.heartbeat()
  assert.equal(orders.length,2)
  assert.equal(net,0)
  assert.equal(restored.tradeHistory[0].reason,'eod')
})
