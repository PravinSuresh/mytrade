import test from 'node:test'
import assert from 'node:assert/strict'
import {targetDay,registry,f7,chooseStrategy} from './targetRegistry.js'
import {comparison,tables} from './targetRules.js'
import {observe,history,recover,blocked} from './f7.js'
import {manage,allocation,initial,size,closed,premium,eligibleLots,zone} from './f7Risk.js'
import {finish} from './ch.js'
import {controller} from './chExecution.js'

const date='2026-12-21', at=time=>Date.parse(date+'T'+time+'+05:30')
const noop=()=>{}
test('PDH and PDL zones use the previous daily high and low, excluding today',()=>{
  const s=history('2026-12-29',[
    ['2026-12-28',25300,25390.65,25163.55,25374.47],
    ['2026-12-29',25400,25500,25100,25300]
  ],new Set(),true)
  assert.equal(s.pdhDate,'2026-12-28')
  assert.equal(s.pdh,25390.65)
  assert.equal(s.pdl,25163.55)
  for (const [name,level] of [['PDH',s.pdh],['PDL',s.pdl]]) {
    const z=zone(s.levels.find(l=>l.name===name),'10:15')
    assert.equal(z.lower,Number((level*0.9987).toFixed(8)))
    assert.equal(z.upper,Number((level*1.0013).toFixed(8)))
  }
})
const levels=[{name:'PDH',level:25000},{name:'PDL',level:24500}]
const day=()=>({...targetDay(date,null,f7.strategy),levels,pdh:25000,pdl:24500,session:1,expiryDay:false,average:0.85})
const tick=(s,time,price,open=25010)=>observe(s,{at:at(time),price,open},noop,true)
function trade(s=day()) {
  tick(s,'09:15',25010)
  return {...tick(s,'09:16',25041),entryPremium:100}
}
function stop(s,time='09:30',fill=time,price=90) {
  s.exit={reason:'sl',at:at(time),filledAt:at(fill)}
  finish(s,at(fill),-20,price,noop,closed)
}
test('registry, documentation and migration preserve selections, states and balances',()=>{
  assert.deepEqual(registry.map(r=>r.strategy),[f7.strategy,'Scenario H','F7_L11_O1_C6_R3'])
  assert.equal(targetDay(date).strategy,'F7_L11_O1_C6_R3')
  const saved=targetDay(date,null,'Scenario H')
  saved.availableCapital=60000
  assert.equal(targetDay(date,JSON.parse(JSON.stringify(saved)),saved.strategy).strategy,saved.strategy)
  assert.equal(targetDay(date,saved).availableCapital,60000)
  saved.trade={symbol:'open'}
  assert.equal(targetDay(date,saved),saved)
  assert.equal(comparison.length,26)
  assert.ok(comparison.every(row=>row.length===registry.length+1 && !row.includes(undefined)))
  assert.equal(tables.length,8)
  assert.equal(tables.at(-1)[2].length,80)
})
test('previous sessions exclude current date, count actual holiday-shifted expiry, select historical gap level',()=>{
  const bars=[14,15,16,17,18,21].map(i=>['2026-12-'+i,24950,i===14?25200:25000,24500])
  const data=history(date,bars,new Set(['2026-12-17']),false)
  assert.equal(data.session,2)
  assert.equal(data.sessions,5)
  const s={...day(),...data}
  tick(s,'09:15',25201,25201)
  assert.equal(s.touchedLevel.level,25200)
  assert.equal(history(date,bars.slice(2),new Set(),true).average,null)
  assert.match(blocked({...s,average:null},'10:20'),/Missing/)
})
test('inside open requires full breakout, outside uses accelerated threshold and observed extremes',()=>{
  const s=day()
  tick(s,'09:15',25000)
  assert.equal(tick(s,'09:16',25037.5),undefined)
  assert.equal(tick(s,'09:17',25041).initialSL,24962.5)
  const a=day()
  tick(a,'09:15',25100,25100)
  tick(a,'09:16',25000)
  assert.equal(tick(a,'09:17',24988.75),undefined)
  assert.equal(tick(a,'09:18',24988).initialSL,25065)
  a.high=25087.5
  assert.equal(initial(a,'PE',24988,true).initialSL,25087.5)
  a.low=24900
  assert.equal(initial(a,'CE',25013,true).initialSL,24935)
})
test('F7 threshold and rejection persist',()=>{
  for (const avg of [0.84,0.85]) {
    const s=day()
    s.average=avg
    tick(s,'09:15',25010)
    assert.equal(!!tick(s,'09:20',25041),avg===0.85)
    assert.equal(targetDay(date,JSON.parse(JSON.stringify(s))).dayDone,avg<0.85)
    assert.equal(s.slCount,0)
  }
  const s=day()
  s.average=0.4
  assert.equal(trade(s).type,'CE')
})
for (const [close,type] of [[25036,'CE'],[24964,'PE'],[25000,undefined]]) test('reduced zone and directional confirmation '+close,()=>{
  const s=day()
  tick(s,'09:15',25010)
  tick(s,'10:14',25038)
  assert.equal(tick(s,'10:15',25000),undefined)
  assert.equal(s.zones[0].upper,25032.5)
  tick(s,'10:17',25060)
  assert.equal(tick(s,'10:19',close),undefined)
  assert.equal(tick(s,'10:20',close)?.type,type)
})
test('fallback freezes prior extremes and needs zone entry',()=>{
  const s=day()
  tick(s,'09:15',24750,24750)
  tick(s,'11:30',24800)
  tick(s,'11:59',24700)
  tick(s,'12:00',24750)
  assert.equal(s.touchedLevel,null)
  tick(s,'12:01',24790)
  tick(s,'12:04',24850)
  assert.equal(tick(s,'12:05',24851).reference.level,24800)
})
for (const type of ['PE','CE']) test(type+' retains O1 beneath tighter temporary protection across restart',()=>{
  const sign=type==='CE'?1:-1
  const level=25390.65, temporary=type==='PE'?25382.8:25398.5
  const start=at('10:15:54'), spot=level+sign*60
  const t={...trade(),type,expiry:true,reference:{level},at:start,filledAt:start,
    entrySpot:level+sign*33.2,temporary,slLevel:temporary,expires:start+f7.duration}
  for(let i=0;i<6;i++){
    const time=at('10:20')+i*300000
    manage(t,{at:time,open:spot,close:spot,low:spot-1,high:spot+1},spot,time+300000,noop)
  }
  assert.equal(t.outside,6)
  assert.equal(t.permanent,level)
  assert.equal(t.slLevel,temporary)
  const saved=JSON.parse(JSON.stringify(t))
  manage(saved,null,spot,saved.expires-1,noop)
  assert.equal(saved.slLevel,temporary)
  manage(saved,null,spot,saved.expires,noop)
  assert.equal(saved.slLevel,level)
  assert.equal(manage(saved,null,level,saved.expires+1,noop),'dynamic_sl')
  delete saved.permanent
  saved.slLevel=level-sign*33
  manage(saved,null,spot,saved.expires+2,noop)
  assert.equal(saved.slLevel,level)
})
test('V2 records a permanent boundary without widening a temporary CE stop',()=>{
  const t={...trade(),favourable:true,o1Incomplete:true,temporary:24990,slLevel:24990,expires:at('10:10')}
  for(let i=0;i<6;i++) run(t,i,25010,25020)
  assert.equal(t.permanent,24967.5)
  assert.equal(t.slLevel,24990)
  manage(t,null,25020,t.expires,noop)
  assert.equal(t.slLevel,24967.5)
})
function run(t,i,open,close) {
  const start=at('09:20')+i*300000
  manage(t,{at:start,open,close,low:24990,high:25100},close,start+300000,noop)
}
test('V2 and O1 independent, wick resets, no permanent loosening',()=>{
  const t=trade()
  t.favourable=true
  run(t,0,25010,25060)
  run(t,1,25050,25060)
  assert.equal(t.v2.length,0)
  for(let i=2;i<9;i++) run(t,i,25010,25060)
  assert.equal(t.slLevel,25000)
  assert.equal(t.v2.length,6)
  assert.equal(t.outside,6)
  const other=trade()
  other.favourable=true
  for(let i=0;i<6;i++) run(other,i,25010,25020)
  assert.equal(other.slLevel,24967.5)
  assert.equal(other.outside,0)
  const v=trade()
  v.favourable=true
  v.o1Incomplete=true
  for(let i=0;i<6;i++) run(v,i,25010,25020)
  assert.equal(v.source,'V2 overlap')
})
for (const price of [25050,24950]) test('R2 full post-fill sequence and temporary stop '+price,()=>{
  const s=day()
  s.trade=trade(s)
  run(s.trade,0,25030,25045)
  stop(s)
  assert.equal(tick(s,'10:20',24950),undefined)
  tick(s,'10:21',25000)
  const t=tick(s,'10:22',price)
  assert.equal(t.type,price>25000?'CE':'PE')
  assert.equal(t.temporary,price>25000?24990:25100)
  manage(t,null,price,t.expires,noop)
  assert.equal(t.slLevel,price>25000?24967.5:25032.5)
})
test('S4 all carry cases and confirmed noon fill',()=>{
  for(let i=0;i<=3;i++) {
    const s={...day(),slCountPreNoon:i,slCount:i}
    assert.equal(allocation(s,'12:00').remaining,i===3?1:2)
  }
  const s=day()
  s.trade=trade(s)
  stop(s,'11:59','12:00')
  assert.equal(s.slCountPostNoon,1)
  assert.equal(s.slCountPreNoon,0)
  assert.equal(blocked(s,'14:00'),'Entry cutoff')
})
test('gross profit ends day even if net negative',()=>{
  const s=day()
  s.trade=trade(s)
  stop(s,'09:40','09:41',100.01)
  assert.equal(s.profitBooked,true)
  assert.equal(s.dayDone,true)
})
test('L11 one floor per session persists, no expiry or additional session lock',()=>{
  for(const [session,peak,floor] of [[1,150,110],[2,170,120],[3,200,130],[4,250,150],[0,500],[5,500]]) {
    const t={...trade(),session,expiry:session===0}
    premium(t,peak,noop)
    assert.equal(t.premiumFloor,floor)
    if (floor) assert.equal(premium(JSON.parse(JSON.stringify(t)),floor,noop),'lock_profit')
  }
})
test('sizing reduces at milestones, margin, charges and freeze',()=>{
  assert.deepEqual([100000,100001,129999.99,130000,160000,2440000,159999,129999,100000].map(eligibleLots),[1,2,2,3,4,80,3,2,1])
  assert.equal(size(200000,100000,100,65,1755,()=>1).lots,1)
  assert.equal(size(200000,130000,100,65,1755,()=>1).lots,3)
  assert.equal(size(200000,129999,100,65,1755,()=>1).lots,2)
  assert.equal(size(90000,6000,100,60,200,()=>1).lots,0)
  assert.equal(size(90000,12000,100,60,200,()=>1).lots,1)
  assert.equal(size(90000,90000,100,60,100,()=>1).lots,1)
})
test('selection refuses active orders and queues after trading in either account',()=>{
  const a=day(),b=day()
  const choose=()=>chooseStrategy(f7.strategy,'Scenario H',date,[a,b])
  assert.deepEqual(choose(),{active:'Scenario H'})
  a.pending={tag:'123'}
  assert.equal(choose(),null)
  a.pending=null
  b.trade=trade(b)
  assert.equal(choose(),null)
  stop(b)
  assert.deepEqual(JSON.parse(JSON.stringify(choose())),{active:f7.strategy,pending:'Scenario H',date})
})
test('reconnect merges partial five-minute history into the first O1 candle',()=>{
  const s=day()
  s.trade=trade(s)
  observe(s,{live:true,price:25060,at:at('09:22')},noop,true)
  tick(s,'09:23',25065)
  const bars=Array.from({length:8},(_,i)=>[new Date(at('09:15')+i*60000).toISOString(),i===0?25010:25035,25080,25005,25050])
  assert.equal(recover(s,bars.slice(0,7),'09:22',noop),false)
  assert.ok(recover(s,bars,'09:23',noop))
  tick(s,'09:25',25066)
  assert.equal(s.trade.o1.length,1)
  assert.equal(s.trade.o1[0].open,25035)
  assert.equal(s.trade.o1[0].close,25065)
})
test('frozen zones ignore pre-noon candles during recovery',()=>{
  const s=day()
  tick(s,'09:15',24750,24750)
  tick(s,'11:30',24800)
  tick(s,'11:59',24700)
  tick(s,'12:00',24750)
  s.gap=true
  const bars=Array.from({length:166},(_,i)=>[new Date(at('09:15')+i*60000).toISOString(),24750,
    i===135?24800:24750,i===164?24700:24750,24750])
  assert.ok(recover(s,bars,'12:01',noop))
  assert.equal(s.touchedLevel,null)
  assert.equal(s.armed,false)
})
test('reconnect restores minute facts without replay',()=>{
  const s=day()
  tick(s,'09:15',24750,24750)
  s.gap=true
  const bars=[[new Date(at('09:15')).toISOString(),24750,25010,24740,25005]]
  assert.ok(recover(s,bars,'09:16',noop))
  assert.equal(s.touchedLevel.level,25000)
  assert.equal(s.trade,null)
})
for(const mode of ['base','paper','live'])
for(const manual of [true,false]) test(mode+' mock controller duplicate prevention, restart and '+(manual?'manual':'mandatory')+' exit',async()=>{
  let now=at('09:15'),saved,enabled=true
  const orders=[],key={tradingsymbol:'N',product:'MIS'}
  const io={now:()=>now,enabled:()=>enabled,connected:()=>true,occupied:()=>false,log:noop,
    save:s=>{saved=JSON.stringify(s)},freeze:100,tag:()=>String(orders.length+1),
    prepare:async()=>({symbol:'N',product:'MIS',qty:10}),price:async()=>100,
    snapshot:async()=>({positions:[{...key,quantity:orders.length===1?10:0}],orders}),
    send:async(t,side,qty,price,tag)=>{
      orders.push({...key,order_id:tag,transaction_type:side,quantity:qty,filled_quantity:qty,average_price:price,status:'COMPLETE'})
      return tag
    },closed:noop}
  const paper=day(), live=day()
  if (mode!=='base') {
    io.paper=mode==='paper'
    live.strategy='F7_L11_O1_C6_R3'
    live.pdh=25300
    live.levels=[{name:'PDH',level:25300},levels[1]]
    live.c6={available:true,levels:[{level:25000,name:'C6-R3 Support',type:'C6_R3_SUPPORT',sources:[]}]}
  }
  let engine=controller(live,io)
  engine.tick({at:now,open:25010,price:25010})
  now=at('09:16')
  await Promise.all([1,2].map(()=>engine.tick({at:now,price:25050})))
  assert.equal(orders.length,1)
  const restored=targetDay(date,JSON.parse(saved))
  engine=controller(restored,io)
  await engine.heartbeat()
  assert.equal(restored.trade.confirmedQty,10)
  if (mode!=='base') {
    assert.equal(restored.trade.reference.type,'C6_R3_SUPPORT')
    assert.equal(restored.trade.strategy,live.strategy)
  }
  enabled=false
  now=at(manual?'09:20':'15:15')
  await (manual?engine.manual():engine.heartbeat())
  now+=2000
  await engine.heartbeat()
  assert.equal(orders.length,2)
  assert.equal(restored.tradeHistory[0].reason,manual?'manual':'eod')
  assert.equal(paper.tradeHistory.length,0)
})
