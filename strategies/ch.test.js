import {sizeATM,validLots,marginLots,minimumMargin} from './lotSizing.js'
import {planLivePurchase} from './ch.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {recoverRange,newDay, dailyLevels, observe, protect, entry, finish, blocked, since, nearestOption,calculateLots,planPurchase, protectPremium} from './ch.js'
import {controller,entryEnabled,autoChoice,autoDecision,holdMetrics} from './chExecution.js'

const date = '2026-12-21'
const at = time => Date.parse(date+'T'+time+'+05:30')
const bars = [['2026-12-15',0,25200,24700],['2026-12-16',0,25100,24800],['2026-12-18',0,25000,24900]]
const day = () => Object.assign(newDay(date),{expiryDay:true},dailyLevels(date,bars))
const noop = ()=>{}
function spot(s,time,price,open=24950) {
  return observe(s,{price,at:at(time),open},noop,true)
}
function signal(s,time='09:16') {
  spot(s,'09:15',25000)
  return spot(s,time,25035)
}
function stop(s,time,price=25010) {
  s.exit={reason:'sl',at:at(time),price}
  s.spot=price
  return finish(s,at(time),-100,80,noop)
}

test('1 opening PDH to CE',()=>{
  const s=day()
  spot(s,'09:15',24999)
  assert.equal(s.touchedLevel,null)
  spot(s,'09:16',25000)
  assert.equal(s.zones[0].upper,25011.25)
  const t=spot(s,'09:17',25012)
  assert.equal(t.type,'CE')
  assert.equal(t.initialSL,24989.4892)
})
test('2 opening PDL to PE',()=>{
  const s=day()
  spot(s,'09:15',24900)
  assert.equal(spot(s,'09:16',24888).type,'PE')
})
test('3 opening SL blocks reversals until the next candle',()=>{
  const s=day()
  s.trade=signal(s)
  const t=stop(s,'09:17')
  assert.equal(t,undefined)
  assert.equal(spot(s,'09:19:59',24960),undefined)
  assert.equal(s.armed,false)
  assert.equal(s.slCountPreNoon,1)
})
test('4 second SL cannot reverse',()=>{
  const s=day()
  s.trade=signal(s)
  stop(s,'09:17')
  spot(s,'09:20',25000)
  s.trade=spot(s,'09:20:01',24960)
  assert.equal(s.trade.type,'PE')
  assert.equal(stop(s,'09:21'),undefined)
  assert.equal(s.slCount,2)
})
test('5 09:20 changes zone only',()=>{
  const s=day()
  s.trade=signal(s)
  s.status='active'
  const old=s.trade.slLevel
  spot(s,'09:20',25030)
  assert.equal(s.trade.slLevel,old)
  assert.equal(s.zones[0].upper,25030)
  assert.equal(stop(s,'09:20'),undefined)
})
test('6 regular CE and PE SL',()=>{
  const s=day()
  spot(s,'09:20',25000)
  assert.equal(entry(s,'CE',25030,at('09:20')).slLevel,24996.2095)
  assert.equal(entry(s,'PE',24970,at('09:20')).slLevel,25003.7095)
  assert.equal(spot(s,'09:21',25031).type,'CE')
})
for(const [name,open,price,want] of [
  ['7 gap up',25080,25103,25100],['8 gap down',24820,24799,24800],
  ['9 PDH first',25005,24700,25000],['10 historical first of several',25220,24900,25200],
  ['12 overnight gap skips 25100',25150,25190,undefined]
]) test(name,()=>{
  const s=day()
  spot(s,'09:15',price,open)
  assert.equal(s.touchedLevel?.level,want)
})
test('11 wick equality invalidates, incomplete candles ignored, gaps preserved',()=>{
  const data=dailyLevels(date,[...bars,['2026-12-17',0,25200,25150],[date,0,26000,24000]])
  assert.equal(data.levels.find(l=>l.level===25200).date,'2026-12-17')
  assert.ok(data.levels.some(l=>l.level===25100))
  assert.equal(data.pdhDate,'2026-12-18')
  assert.equal(since('2024-02-29'),'2023-02-28')
})
function fallback(){
  const s=day()
  spot(s,'09:15',24910)
  spot(s,'10:14:59',24990)
  spot(s,'10:15',24980)
  return s
}
test('13 day range frozen at cutoff',()=>{
  const s=fallback()
  assert.ok(s.fallback)
  assert.deepEqual(s.zones.map(z=>z.level),[24990,24910])
  spot(s,'10:16',25050)
  assert.equal(s.zones[0].level,24990)
})
test('14 fallback zone does not require centre',()=>{
  const s=fallback()
  assert.equal(s.touchedLevel.name,'Day high')
  assert.equal(spot(s,'10:16',24950).type,'PE')
})
test('15 fallback recalculates on SL',()=>{
  const s=fallback()
  s.trade=spot(s,'10:16',25050)
  stop(s,'10:17')
  assert.equal(s.zones[0].level,25050)
  assert.equal(s.touchedLevel,null)
})
test('16 inside at SL cannot arm a fresh crossing',()=>{
  const s=day()
  s.trade=signal(s,'09:30')
  stop(s,'09:31')
  assert.equal(spot(s,'09:32',25031),undefined)
  assert.equal(s.armed,false)
})
test('17 morning suspension',()=>{
  const s=day()
  s.slCountPreNoon=2
  assert.equal(signal(s),undefined)
})
test('18 noon resumes on retained level',()=>{
  const s=day()
  s.slCountPreNoon=2
  spot(s,'09:15',25000)
  assert.equal(spot(s,'12:00',25031).type,'CE')
  assert.equal(s.touchedLevel.name,'PDH')
})
test('19 afternoon termination and idempotence',()=>{
  const s=day()
  s.trade=signal(s,'12:00')
  s.slCountPostNoon=1
  stop(s,'12:01')
  finish(s,at('12:02'),0,0,noop)
  assert.equal(s.slCountPostNoon,2)
  assert.ok(s.dayDone)
})
test('live purchases use margin and reduce lots within available funds',()=>{
  const equity={net:22825,available:{cash:801.8,live_balance:22825}}
  assert.deepEqual(planLivePurchase(equity,148,65,1755),{lots:1,qty:65})
  assert.equal(planLivePurchase({net:100000},100,65,5200,50000).lots,1)
  assert.equal(planLivePurchase({net:52000},800,65,1755).lots,1)
  assert.throws(()=>planLivePurchase({net:51999.99},800,65,1755))
  assert.throws(()=>planLivePurchase({available:{cash:50000}},148,65,1755))
})
for (const [day,levels,target] of [
  [23,[[50,30],[75,50]],100],
  [25,[[50,5],[75,20],[100,50],[150,100]],200],
]) test('non-expiry locks and booking on December '+day,()=>{
  const t={entryPremium:100,expiry:false,at:Date.parse('2026-12-'+day+'T10:00:00+05:30')}
  for (const [gain,floor] of levels) {
    protectPremium(t,100+gain-0.05,noop)
    assert.ok((t.lockedPct??0)<floor)
    assert.equal(protectPremium(t,100+gain,noop),undefined)
    assert.equal(t.lockedPct,floor)
    assert.equal(protectPremium({...t},100+floor,noop),'lock_profit')
  }
  assert.equal(protectPremium(t,100+target-0.05,noop),undefined)
  assert.equal(protectPremium(t,100+target,noop),'target')
  assert.equal(protectPremium(t,100+target+0.05,noop),'target')
})
for (const day of [21,22,24]) test('non-expiry trailing floors on December '+day,()=>{
  const t={at:Date.parse('2026-12-'+day+'T10:00:00+05:30'),entryPremium:100,type:'CE',entrySpot:25000,slLevel:24970,expiry:false}
  for(const [price,floor] of [[149,undefined],[150,105],[175,120],[200,150],[250,175],[300,200],[350,200],[400,300],[900,300]]) {
    assert.equal(protectPremium(t,price,noop),undefined)
    assert.equal(t.premiumFloor,floor)
  }
  assert.equal(protectPremium(t,300,noop),'lock_profit')
  assert.equal(protect(t,24970,noop),'sl')
})
test('expiry spot SL uses signal time and remains independent of premium locks',()=>{
  for(const type of ['CE','PE']) for(const opening of [true,false]){
    const sign=type==='CE'?1:-1
    const t=entry({touchedLevel:{name:'test'}},type,25000,at(opening?'09:19':'09:20'))
    Object.assign(t,{expiry:true,entryPremium:20})
    protect(t,25000+sign*120,noop)
    protectPremium(t,120,noop)
    assert.equal(t.slLevel,25000-sign*(opening?22.5:33.75))
    assert.equal(protect(t,t.slLevel,noop),'sl')
  }
})
test('expiry premium ladder uses peak, ignores missing quotes and respects HOLD',()=>{
  const t={expiry:true,entryPremium:20}
  for(const [price,floor] of [[39.95,undefined],[40,30],[60,40],[80,60],[100,70],[120,80],[260,150]]){
    assert.equal(protectPremium(t,price,noop),undefined)
    assert.equal(t.premiumFloor,floor)
  }
  for(const price of [151,0,null,NaN]) assert.equal(protectPremium(t,price,noop),undefined)
  t.held=true
  assert.equal(protectPremium(t,140,noop),undefined)
  t.held=false
  assert.equal(protectPremium(t,150,noop),'lock_profit')
})
function won() {
  const s=day()
  s.cumulPnl=-500
  s.trade=signal(s)
  s.exit={reason:'lock_profit',price:25065,at:at('09:17')}
  finish(s,at('09:17'),100,102,noop)
  return s
}
test('23 profit ends negative session',()=>{
  const s=won()
  assert.equal(s.slCount,0)
  assert.ok(s.dayDone && s.cumulPnl<0)
  assert.ok(blocked(s,'12:00'))
})
test('24 cutoff',()=>assert.equal(signal(day(),'14:30'),undefined))
test('29 restart preserves completed day',()=>assert.ok(newDay(date,structuredClone(won())).dayDone))

// Independent order book and position snapshots. Never imports the server or SDK.
test('AUTO requires daily opt-in, manual hold survives restart and next day',()=>{
  const next='2026-12-22'
  assert.equal(autoDecision(null,date,false),false)
  assert.equal(autoDecision(null,date,true),false)
  const hold=autoChoice(date,false,day())
  assert.equal(autoDecision(hold,date,true),false)
  assert.equal(autoDecision(JSON.parse(JSON.stringify(hold)),next,true),false)
  assert.equal(autoDecision(autoChoice(next,true,day()),next,false),true)
  const off=autoChoice(date,false,{date,trade:{bought:65}})
  assert.equal(autoDecision(off,date,true),false)
  assert.equal(autoDecision(off,next,false),false)
  assert.equal(autoDecision(off,next,true),false)
})
function mock() {
  let ms=at('09:15'), net=0, state={...day(),expiryDay:false}, engine
  const orders=[]
  const io={now:()=>ms,log:noop,save:noop,freeze:1755,connected:()=>true,enabled:()=>true,occupied:()=>false,
    tag:()=>String(orders.length+1),closed:noop,cancel:noop,
    prepare:t=>({symbol:'NIFTY'+t.type,qty:65,expiry:false,product:'MIS'}),
    price:()=>100,
    snapshot:t=>({positions:[{tradingsymbol:t.symbol,product:t.product,quantity:net}],orders}),
    send(t,side,quantity,price,tag) {
      orders.push({order_id:tag,tag,quantity,product:t.product,tradingsymbol:t.symbol,
        transaction_type:side,filled_quantity:0,average_price:price,status:'OPEN'})
      return tag
    }}
  engine=controller(state,io)
  return {orders,io,get s(){return state},get e(){return engine},
    restart(){ state=newDay(date,structuredClone(state)); engine=controller(state,io) },
    async tick(time,price){ms=at(time);await engine.tick({price,open:24950,at:ms})},
    async beat(time){ms=at(time);await engine.heartbeat()},
    fill(n=65,status='COMPLETE',price=100){
      const o=orders.at(-1)
      Object.assign(o,{filled_quantity:n,status,average_price:price})
      net+=o.transaction_type==='BUY'?n:-n
    }}
}
for (const auto of [false,true]) {
  test('same breakout with paper enabled and AUTO '+auto,async()=>{
    const live=mock(), paper=mock(), settings={targetMode:true,enabled:auto}
    live.io.enabled=()=>entryEnabled(false,settings,true)
    paper.io.enabled=()=>entryEnabled(true,settings,false)
    for (const [time,price] of [['09:15',25000],['09:16',25015]]) {
      await Promise.all([live.tick(time,price),paper.tick(time,price)])
    }
    assert.equal(paper.orders.length,1)
    assert.equal(live.orders.length,Number(auto))
    if (auto) {
      assert.equal(live.s.trade.at,paper.s.trade.at)
      assert.equal(live.s.trade.type,paper.s.trade.type)
      assert.equal(entryEnabled(false,settings,false),false)
    }
    settings.enabled=!auto
    paper.fill()
    await paper.beat('09:16:02')
    assert.equal(paper.s.status,'active')
    assert.equal(live.orders.length,Number(auto))
  })
}
test('AUTO switched off during pricing prevents live submission',async()=>{
  const m=mock(), settings={targetMode:true,enabled:true}
  m.io.enabled=()=>entryEnabled(false,settings,true)
  m.io.price=()=>{settings.enabled=false;return 100}
  await m.tick('09:15',25000)
  await m.tick('09:16',25015)
  assert.equal(m.orders.length,0)
})
async function placed(){
  const m=mock()
  await m.tick('09:15',25000)
  await m.tick('09:16',25015)
  assert.equal(m.orders.length,1)
  return m
}
async function active(){
  const m=await placed()
  m.fill()
  await m.beat('09:16:02')
  assert.equal(m.s.status,'active')
  return m
}
for(const paper of [true,false]) test('expiry lock survives restart and exits without a spot tick, paper='+paper,async()=>{
  const m=mock()
  m.io.enabled=()=>entryEnabled(paper,{targetMode:true,enabled:!paper},true)
  m.io.prepare=()=>({symbol:'NIFTYCE',qty:65,expiry:true,product:'NRML'})
  const snapshot=m.io.snapshot
  let premium=120
  m.io.snapshot=t=>{
    const book=snapshot(t)
    book.positions[0].last_price=premium
    return book
  }
  await m.tick('09:15',25000)
  await m.tick('09:16',25015)
  m.fill(65,'COMPLETE',20)
  await m.beat('09:16:02')
  assert.equal(m.s.trade.premiumFloor,80)
  m.restart()
  premium=81
  await m.beat('09:21')
  assert.equal(m.s.trade.premiumFloor,80)
  premium=79
  await m.beat('09:21:02')
  assert.equal(m.s.exit.reason,'lock_profit')
  assert.equal(m.orders.at(-1).transaction_type,'SELL')
  m.fill(65,'COMPLETE',79)
  await m.beat('09:21:04')
  assert.equal(m.s.dayDone,true)
})
test('25 square-off verifies exit',async()=>{
  const m=await active()
  await m.beat('15:15')
  assert.equal(m.s.status,'closing')
  m.fill()
  await m.beat('15:15:02')
  assert.equal(m.s.status,'done')
})
test('26 no price change needed, no repeat sells',async()=>{
  const m=await active()
  await m.beat('15:15')
  await m.beat('15:15:03')
  assert.deepEqual(m.orders.map(o=>o.transaction_type),['BUY','SELL'])
})
test('27 duplicate ticks',async()=>{
  const m=await placed()
  await Promise.all([m.tick('09:16',25015),m.tick('09:16',25015)])
  assert.equal(m.orders.length,1)
})
test('28 restart reconciles active position',async()=>{
  const m=await active()
  m.restart()
  await m.beat('09:17')
  assert.equal(m.s.status,'active')
  assert.equal(m.orders.length,1)
})
test('30 rejection does not count and partial fill sizes exit',async()=>{
  const r=await placed()
  r.fill(0,'REJECTED')
  await r.beat('09:17')
  assert.equal(r.s.slCount,0)
  assert.equal(r.s.trade,null)
  const m=await placed()
  m.fill(30,'CANCELLED')
  await m.beat('09:17')
  await m.beat('15:15')
  assert.equal(m.orders.at(-1).quantity,30)
  m.fill(10,'CANCELLED')
  await m.beat('15:15:03')
  assert.equal(m.orders.at(-1).quantity,20)
})
test('31 simultaneous SL, manual and clock',async()=>{
  const m=await active()
  await Promise.all([m.tick('15:15',24980),m.beat('15:15'),m.e.manual()])
  assert.equal(m.orders.length,2)
})
test('no reversal after confirmed flat across restart',async()=>{
  const m=await active()
  await m.tick('09:17',24990)
  await m.beat('09:17:01')
  assert.equal(m.orders.length,2)
  m.restart()
  m.fill(65,'COMPLETE',90)
  await m.beat('09:17:02')
  assert.equal(m.orders.length,2)
  assert.equal(m.s.reentryAt,at('09:20'))
  assert.equal(m.s.slCount,1)
})
test('failed position lookup never implies flat',async()=>{
  const m=await active()
  m.io.snapshot=()=>{throw Error()}
  await m.beat('09:18')
  assert.ok(m.s.trade)
  assert.equal(m.orders.length,1)
})
test('unknown submission never resubmits',async()=>{
  const m=mock()
  let calls=0
  m.io.send=()=>{calls++;throw Error()}
  await m.tick('09:15',25000)
  await m.tick('09:16',25015)
  m.restart()
  await m.beat('09:17')
  assert.equal(calls,1)
  assert.ok(m.s.pending)
})
test('stale and out of order ticks cannot activate a level',async()=>{
  const m=mock()
  await m.tick('09:16',24995)
  await m.e.tick({price:25000,open:24950,at:at('09:15')})
  assert.equal(m.s.touchedLevel,null)
  await m.tick('09:17',25000)
  await m.e.tick({price:25040,at:at('09:16:59')})
  assert.equal(m.orders.length,0)
})
function quote(m,price) {
  const snapshot=m.io.snapshot
  m.io.snapshot=t=>{
    const book=snapshot(t)
    book.positions[0].last_price=price
    return book
  }
}
test('strict per-position HOLD thresholds and unavailable prices',()=>{
  const t={entryPremium:100,confirmedQty:65}
  for(const expiry of [true,false]){
    const last_price=expiry?120:110
    assert.equal(holdMetrics(t,{quantity:65,last_price},expiry).eligible,false)
    assert.equal(holdMetrics(t,{quantity:65,last_price:last_price+0.05},expiry).eligible,true)
    assert.equal(holdMetrics(t,null,expiry).eligible,false)
  }
})
test('HOLD persists and ignores locks until CE entry touch, without reversal',async()=>{
  const m=await active()
  quote(m,115)
  await m.tick('09:16:03',25070)
  await m.e.premium(150)
  assert.equal(await m.e.setHold(m.s.trade,true,false),true)
  m.restart()
  await m.tick('09:17',25150)
  await m.tick('09:17:01',25020)
  assert.equal(m.s.trade.lockedPct,5)
  assert.equal(m.orders.length,1)
  await m.tick('09:17:02',25015)
  assert.equal(m.s.exit.reason,'hold_entry')
  m.fill()
  await m.beat('09:17:04')
  assert.equal(m.s.trade,null)
  assert.equal(m.orders.length,2)
})
test('LEAVE requires profit and restores previous lock',async()=>{
  const m=await active()
  quote(m,121)
  await m.tick('09:16:03',25070)
  await m.e.premium(150)
  assert.equal(await m.e.setHold(m.s.trade,true,true),true)
  quote(m,120)
  assert.equal(await m.e.setHold(m.s.trade,false,true),false)
  assert.equal(m.s.trade.held,true)
  quote(m,122)
  assert.equal(await m.e.setHold(m.s.trade,false,true),true)
  assert.equal(m.orders.length,1)
  await m.e.premium(105)
  assert.equal(m.s.exit.reason,'lock_profit')
})
test('manual PE returns to entry, SELL and EOD override HOLD',async()=>{
  for(const reason of ['hold_entry','manual','eod']){
    const m=await active()
    Object.assign(m.s.trade,{manualPosition:true,type:'PE'})
    quote(m,115)
    await m.tick('09:16:03',24980)
    assert.equal(await m.e.setHold(m.s.trade,true,false),true)
    if(reason==='manual') await m.e.manual()
    else if(reason==='eod') await m.beat('15:15')
    else await m.tick('09:17',25016)
    assert.equal(m.s.exit.reason,reason)
    assert.equal(m.orders.length,2)
  }
})
test('external Kite close clears held manual position without a sell',async()=>{
  const m=await active()
  m.s.trade.manualPosition=true
  quote(m,115)
  await m.tick('09:16:03',25030)
  assert.equal(await m.e.setHold(m.s.trade,true,false),true)
  m.restart()
  kiteStop(m)
  m.fill()
  await m.beat('09:17')
  assert.equal(m.s.trade,null)
  assert.equal(m.orders.length,2)
  assert.equal(m.s.tradeHistory.at(-1).reason,'external close')
})
test('held EOD exit handles a replacement Kite stop without duplicate selling',async()=>{
  const m=await active()
  quote(m,115)
  await m.tick('09:16:03',25030)
  await m.e.setHold(m.s.trade,true,false)
  const stop=kiteStop(m)
  await m.beat('15:15')
  assert.equal(m.s.exit.cancelStop.id,stop.order_id)
  assert.equal(m.orders.length,2)
  stop.status='CANCELLED'
  await m.beat('15:15:02')
  assert.equal(m.orders.length,3)
})
test('HOLD waits for cancellation before entry exit or accepts an external fill',async()=>{
  for(const filled of [true,false]){
    const m=await active(), stop=kiteStop(m)
    quote(m,115)
    let count=0
    m.io.cancel=()=>count++
    await m.tick('09:16:03',25030)
    assert.equal(await m.e.setHold(m.s.trade,true,false),true)
    assert.equal(count,1)
    await m.tick('09:17',25015)
    assert.equal(m.orders.length,2)
    if(filled) m.fill()
    else stop.status='CANCELLED'
    await m.beat('09:17:02')
    assert.equal(m.orders.length,filled?2:3)
    if(filled) assert.equal(m.s.trade,null)
  }
})
function kiteStop(m) {
  const o={order_id:'manual',tradingsymbol:m.s.trade.symbol,exchange:'NFO',product:'MIS',
    variety:'regular',transaction_type:'SELL',order_type:'SL',status:'TRIGGER PENDING',
    trigger_price:80,quantity:65,filled_quantity:0}
  m.orders.push(o)
  return o
}
test('Kite stop cancellation preserves first index breach even after recovery',async()=>{
  const m=await active(), o=kiteStop(m)
  await m.tick('09:17',24980)
  assert.equal(m.s.status,'closing')
  assert.equal(m.s.exit.cancelStop.id,o.order_id)
  await m.tick('09:17:02',25015)
  o.status='CANCELLED'
  await m.beat('09:17:03')
  assert.equal(m.orders.length,3)
  assert.equal(m.s.exit.reason,'sl')
})
test('cancelling below initial stop rechecks fresh spot immediately',async()=>{
  const m=await active(), o=kiteStop(m)
  await m.beat('09:17')
  await m.tick('09:17:01',24980)
  o.status='CANCELLED'
  await m.beat('09:17:02')
  assert.equal(m.orders.length,3)
  assert.equal(m.s.exit.reason,'sl')
})
test('missing or cancelling Kite stop does not imply a cancelled order',async()=>{
  const m=await active(), o=kiteStop(m)
  await m.beat('09:17')
  m.orders.pop()
  await m.tick('09:17:01',24980)
  assert.match(m.s.fault,/unconfirmed/)
  assert.equal(m.orders.length,1)
  m.orders.push(o)
  o.status='CANCEL PENDING'
  await m.beat('09:17:02')
  assert.equal(m.orders.length,2)
  o.status='CANCELLED'
  await m.beat('09:17:03')
  assert.equal(m.orders.length,3)
  assert.equal(m.s.fault,null)
})
test('profit lock cancels only once and needs explicit zero-fill confirmation',async()=>{
  const m=await active(), o=kiteStop(m), cancelled=[]
  m.io.cancel=x=>cancelled.push(x.order_id)
  await m.beat('09:17')
  await m.e.premium(150)
  assert.equal(m.s.trade.lockedPct,5)
  await m.e.premium(105)
  assert.equal(m.s.exit.reason,'lock_profit')
  await m.beat('09:17:03')
  assert.deepEqual(cancelled,['manual'])
  m.orders.pop()
  await m.beat('09:17:04')
  assert.equal(m.orders.length,1)
  m.orders.push(o)
  o.status='CANCELLED'
  await m.beat('09:17:05')
  assert.equal(m.orders.length,3)
  assert.equal(m.orders.at(-1).transaction_type,'SELL')
})
test('Kite fill during cancellation closes externally without a second sell',async()=>{
  const m=await active()
  kiteStop(m)
  await m.e.premium(150)
  await m.e.premium(105)
  m.fill()
  await m.beat('09:17:04')
  assert.equal(m.orders.length,2)
  assert.equal(m.s.tradeHistory.at(-1).reason,'external close')
})
test('partial or triggered stop is never automatically cancelled',async()=>{
  for(const change of [{quantity:32},{status:'OPEN'},{product:'NRML'}]){
    const m=await active()
    Object.assign(kiteStop(m),change)
    let count=0
    m.io.cancel=()=>count++
    await m.e.premium(150)
    await m.e.premium(105)
    assert.equal(count,0)
    assert.match(m.s.fault,/GTT/)
    assert.equal(m.orders.length,2)
  }
})
test('GTT conflict blocks duplicate exit and reversal',async()=>{
  const m=await active()
  const snapshot=m.io.snapshot
  m.io.snapshot=t=>({...snapshot(t),protectedSymbols:[t.symbol]})
  await m.tick('09:17',24980)
  assert.equal(m.orders.length,1)
  assert.match(m.s.fault,/GTT/)
  assert.equal(m.s.slCount,0)
})
test('blocked overlapping NIFTY position',async()=>{
  const m=mock()
  m.io.snapshot=()=>({positions:[{tradingsymbol:'NIFTYPE',product:'MIS',quantity:65}],orders:[]})
  await m.tick('09:15',25000)
  await m.tick('09:16',25012)
  assert.equal(m.orders.length,0)
})
test('cancel outstanding buy once at cutoff',async()=>{
  const m=await placed()
  let count=0
  m.io.cancel=()=>count++
  await m.beat('14:30')
  await m.beat('14:31')
  assert.equal(count,1)
  assert.ok(m.s.pending)
})
test('SL fill time sets the counter even when reconciliation crosses noon',async()=>{
  const m=await active()
  await m.tick('11:59:59',24980)
  m.fill(65,'COMPLETE',90)
  m.orders.at(-1).exchange_update_timestamp=date+' 11:59:59'
  await m.beat('12:00:03')
  assert.equal(m.s.slCountPreNoon,1)
  assert.equal(m.s.slCountPostNoon,0)
})
test('failed or late closing fill cannot reverse after 09:20',async()=>{
  const m=await active()
  await m.tick('09:19:58',24980)
  m.fill(65,'COMPLETE',90)
  await m.beat('09:20')
  assert.equal(m.orders.length,2)
  assert.equal(m.s.trade,null)
})
test('fresh crossing required when stop is outside',()=>{
  const s=day()
  s.trade=signal(s,'09:30')
  stop(s,'09:32',25035)
  assert.equal(spot(s,'09:33',25050),undefined)
  assert.equal(spot(s,'09:34',25025),undefined)
  assert.equal(spot(s,'09:35',25032),undefined)
  spot(s,'09:35:01',25000)
  assert.equal(spot(s,'09:35:02',25032).type,'CE')
})
test('first central level remains after cutoff even without a trade',()=>{
  const s=day()
  spot(s,'09:16',25001)
  spot(s,'10:15',25010)
  assert.equal(s.fallback,false)
  assert.equal(s.touchedLevel.name,'PDH')
  assert.equal(s.zones[0].upper,25030)
})
test('spot SL and profit lock survive restart',async()=>{
  const m=await active()
  await m.e.premium(200)
  m.restart()
  assert.equal(m.s.trade.lockedPct,50)
  await m.e.premium(150)
  m.fill(65,'COMPLETE',110)
  await m.beat('09:19:02')
  assert.equal(m.s.slCount,0)
  assert.ok(m.s.profitBooked)
})
test('exit retries stop at configured cap',async()=>{
  const m=await active()
  await m.beat('15:15')
  for (let i=1;i<=3;i++) {
    m.fill(0,'REJECTED')
    await m.beat('15:15:0'+i)
  }
  assert.equal(m.orders.length,4)
  assert.match(m.s.fault,/retry limit/)
  assert.equal(m.s.slCount,0)
})

for(const [time,normal,expiry] of [
  ['09:19:59',true,true],['09:20:00',true,true],['10:14:59',true,true],['10:15:00',false,true],['11:59:59',false,true],
  ['12:00:00',true,true],['13:29:59',true,true],['13:30:00',true,false],
  ['13:59:59',true,false],['14:00:00',false,false]
]) test('fresh breakout '+time,()=>{
  for(const expiryDay of [false,true]) assert.equal(!!signal({...day(),expiryDay},time),expiryDay?expiry:normal)
})
test('restricted breakout cannot fire at noon without a fresh crossing',()=>{
  const s={...day(),expiryDay:false}
  assert.equal(signal(s,'11:59:59'),undefined)
  assert.equal(spot(s,'12:00',25040),undefined)
  spot(s,'12:01',25000)
  assert.equal(spot(s,'12:02',25035).type,'CE')
})
test('one additional trade reserves a single allowance and ends the session',async()=>{
  const m=await active()
  await m.e.premium(400)
  await m.e.premium(300)
  m.fill(65,'COMPLETE',295)
  await m.beat('09:17')
  assert.ok(m.e.view().extra)
  await m.tick('09:17:01',25018)
  assert.equal(m.orders.length,2)
  await m.tick('09:17:02',25000)
  await m.tick('09:17:03',25015)
  m.fill()
  await m.beat('09:17:05')
  assert.equal(m.s.slCountPreNoon,1)
  await m.tick('09:18',24980)
  m.fill(65,'COMPLETE',80)
  await m.beat('09:18:02')
  assert.ok(m.s.dayDone)
  assert.equal(m.s.slCountPreNoon,1)
  assert.equal(m.orders.length,4)
})
test('profitable morning cannot resume at noon',()=>{
  const s={...day(),expiryDay:false}
  s.trade=signal(s)
  s.exit={reason:'lock_profit',at:at('09:17')}
  finish(s,at('09:17'),20,110,noop)
  spot(s,'09:20',25000)
  assert.ok(s.dayDone)
  assert.equal(spot(s,'12:00',25040),undefined)
})
test('holiday shifted Monday contract and nearest available strike',()=>{
  const rows=[[date,24950],[date,25050],['2026-12-29',25000]].map(([expiry,strike])=>({expiry,strike,type:'PE',name:'NIFTY'}))
  assert.equal(nearestOption(rows,date,'PE',25002),rows[1])
  assert.equal(nearestOption(rows,'2026-12-23','PE',25002),rows[2])
})
test('capital rises and falls, charges and quantity cap',()=>{
  for(let n=2;n<=81;n++){
    assert.equal(calculateLots(minimumMargin(n)),Math.min(80,n))
    assert.equal(calculateLots(minimumMargin(n)-1),Math.min(80,n-1))
  }
  assert.throws(()=>planPurchase(30000,500,60,1755,()=>1))
  assert.throws(()=>planPurchase(1300000,10,70,1755,()=>1))
  assert.deepEqual(planPurchase(30000,100,60,1755,()=>50),{lots:1,qty:60})
})
test('day low remains available after blocked high breakout',()=>{
  const s={...fallback(),expiryDay:false}
  assert.equal(spot(s,'11:45',24955),undefined)
  spot(s,'11:59',24910)
  spot(s,'12:00',24910)
  const t=spot(s,'12:00:01',24870)
  assert.equal(t.reference.name,'Day low')
  assert.equal(t.type,'PE')
})
test('mandatory exit waits for cancellation of matching broker stop',async()=>{
  const m=await active(), stop=kiteStop(m)
  await m.beat('15:15')
  assert.equal(m.s.exit.cancelStop.id,stop.order_id)
  stop.status='CANCELLED'
  await m.beat('15:15:02')
  assert.equal(m.orders.at(-1).transaction_type,'SELL')
})
test('wick reported in full packet selects level without close confirmation',()=>{
  const s=day()
  observe(s,{at:at('09:15'),open:24950,price:24995,high:25000,low:24950},noop,true)
  assert.equal(s.touchedLevel.name,'PDH')
})
test('stop filled after noon uses afternoon quota',async()=>{
  const m=await active()
  await m.tick('11:59:59',24980)
  m.fill(65,'COMPLETE',90)
  m.orders.at(-1).exchange_update_timestamp=date+' 12:00:01'
  await m.beat('12:00:03')
  assert.equal(m.s.slCountPostNoon,1)
})

test('late start with unknown touch order is blocked',()=>{
  const s=day()
  observe(s,{price:24950,open:24950,high:25010,low:24890,at:at('09:45'),live:true},noop,true)
  assert.match(s.fault,/Incomplete morning/)
  assert.equal(spot(s,'09:46',25040),undefined)
})
test('late start with one provable touch preserves that level',()=>{
  const s=day()
  const action=observe(s,{price:25050,open:24950,high:25050,low:24940,at:at('09:45'),live:true},noop,true)
  assert.equal(s.touchedLevel.name,'PDH')
  assert.equal(action,undefined)
})
test('missing position row is not proof of external closure',async()=>{
  const m=await active()
  m.io.snapshot=()=>({positions:[],orders:m.orders})
  await m.beat('09:17')
  assert.ok(m.s.trade)
  assert.match(m.s.fault,/Missing broker/)
})


test('selector permits only integer lots from 1 to 80',()=>{
  for (const n of [0,81,-1,1.1,null,'5',NaN]) assert.equal(validLots(n),false)
  for (let n=1;n<=80;n++) assert.ok(validLots(n))
})
test('regular margin includes exactly 90 percent',()=>{
  assert.equal(sizeATM(9,100,65,65000,false).lots,9)
  assert.equal(sizeATM(9,100,65,64999.99,false).lots,1)
})
test('expiry caps whole lots at 20 percent without increasing selection',()=>{
  assert.equal(sizeATM(10,100,65,97500,true).lots,3)
  assert.equal(sizeATM(10,100,65,97499.99,true).lots,2)
  assert.equal(sizeATM(2,100,65,97500,true).lots,2)
})
test('one-lot minimum still requires enough actual margin',()=>{
  for(const expiry of [false,true]){
    const plan=sizeATM(25,100,65,6500,expiry)
    assert.equal(plan.lots,1)
    assert.equal(plan.affordable,true)
    assert.equal(sizeATM(25,100,65,6499.99,expiry).affordable,false)
  }
})
test('missing quote or margin fails closed',()=>{
  assert.throws(()=>sizeATM(2,null,65,50000,false))
  assert.throws(()=>sizeATM(2,100,65,NaN,false))
})
test('weekly protection and instrument-specific lot size',()=>{
  assert.equal(sizeATM(25,100,40,200000,false,true).qty,40)
  assert.equal(sizeATM(25,100,40,200000,false).qty,1000)
})
test('live margin tiers increase and decrease at each threshold with a 80 lot cap',()=>{
  assert.equal(marginLots(50000),1)
  assert.equal(marginLots(100000),1)
  assert.equal(marginLots(100000.01),1)
  for (let n=2;n<=80;n++) {
    const boundary=n===2?100001:100000+(n-2)*30000
    assert.equal(minimumMargin(n),boundary)
    assert.equal(marginLots(boundary),n)
    assert.equal(marginLots(boundary-0.01),n-1)
  }
  assert.equal(marginLots(2500000),80)
  assert.throws(()=>marginLots(NaN))
  assert.throws(()=>marginLots(null))
})
test('auto tiers respect affordability, weekly protection, expiry and 90 percent checks',()=>{
  const plan=(balance,price,expiry=false,weekly=false)=>sizeATM(marginLots(balance),price,65,balance,expiry,weekly)
  assert.equal(plan(5000,100).affordable,false)
  assert.equal(plan(100000,500).lots,1)
  assert.equal(plan(150000,200,true).lots,2)
  assert.equal(plan(150000,100,false,true).lots,1)
})
test('mock broker receives increasing and decreasing live quantities after repricing',async()=>{
  for (const [available,expected] of [[100000,65],[100001,130],[129999.99,130],[130000,195],[160000,260],[190000,325],[189999,260],[159999,195],[129999,130],[100000,65]]) {
    const m=mock()
    m.io.price=t=>{
      Object.assign(t,sizeATM(marginLots(available),100,65,available,false))
      return 100
    }
    await m.tick('09:15',25000)
    await m.tick('09:16',25015)
    assert.equal(m.orders.length,1)
    assert.equal(m.orders[0].quantity,expected)
  }
})
test('80 lots enter in whole-lot batches within the order limit',async()=>{
  const m=mock()
  m.io.prepare=t=>({symbol:'NIFTY'+t.type,qty:80*65,lotSize:65,product:'MIS'})
  await m.tick('09:15',25000)
  await m.tick('09:16',25015)
  for (const qty of [1755,1755,1690]) {
    assert.equal(m.orders.at(-1).quantity,qty)
    m.fill(qty)
    await m.beat('09:16:0'+m.orders.length)
  }
  assert.equal(m.s.trade.confirmedQty,5200)
  assert.equal(m.orders.length,3)
})
test('broker receives revised order quantity after sizing',async()=>{
  const m=mock()
  m.io.prepare=t=>({symbol:'NIFTY'+t.type,qty:25*65,product:'MIS'})
  m.io.price=t=>{
    Object.assign(t,sizeATM(25,100,65,97500,true))
    return 100
  }
  await m.tick('09:15',25000)
  await m.tick('09:16',25015)
  assert.equal(m.orders[0].quantity,195)
})

test('cutoff recovery verifies every minute and excludes later extremes',()=>{
  const s=day()
  spot(s,'09:15',24950)
  s.fault='Missing spot feed at range cutoff'
  spot(s,'10:35',24800)
  const bars=Array.from({length:60},(_,i)=>[new Date(at('09:15')+60000*i).toISOString(),24950,24990,24920,24950])
  assert.equal(recoverRange(s,bars.slice(1)),false)
  assert.equal(recoverRange(s,bars.with(1,bars[0])),false)
  assert.equal(recoverRange(s,bars.with(1,[bars[1][0],24950,25001,24899,24950])),false)
  assert.equal(recoverRange(s,bars),true)
  assert.deepEqual(s.zones.map(z=>z.level),[24990,24920])
  assert.equal(s.low,24800)
  assert.equal(s.armed,false)
  assert.equal(s.trade,null)
})

const morning = () => Array.from({length:60},(_,i)=>[
  new Date(at('09:15')+i*60000).toISOString(),24950,24990,24920,24950])

for (const paper of [true,false]) for (const exhausted of [true,false]) {
  test('server resumes at noon after cutoff outage, paper='+paper+', SLs exhausted='+exhausted, async()=>{
    const m=mock()
    let connected=false, requests=0
    Object.assign(m.io,{paper,requireCoverage:true,connected:()=>connected,
      morningBars:async(d,end)=>{
        requests++
        assert.equal(d,date)
        assert.equal(end,'10:15')
        return morning()
      }})
    await m.tick('09:15',24950)
    m.s.slCountPostNoon=exhausted ? 2 : 1
    await m.beat('10:15')
    assert.match(m.s.fault,/Missing spot/)
    m.restart()
    await m.beat('12:01')
    assert.equal(requests,0)
    connected=true
    await m.tick('12:01:01',24990)
    await m.beat('12:01:01')
    assert.equal(m.s.fault,null)
    assert.equal(m.s.armed,true)
    assert.equal(m.orders.length,0)
    await m.tick('12:01:02',25030)
    await m.tick('12:01:02',25030)
    assert.equal(m.orders.length,exhausted ? 0 : 1)
    assert.equal(m.s.slCountPostNoon,exhausted ? 2 : 1)
    assert.equal(requests,1)
  })
}

test('before cutoff, ordered candles prove which level came first after reconnect',()=>{
  const s=day()
  observe(s,{price:24995,at:at('09:45'),open:24950,high:25001,low:24899,live:true},noop,true)
  const bars=morning().slice(0,30)
  bars[1][2]=25001
  bars[2][3]=24899
  assert.equal(recoverRange(s,bars,'09:45'),true)
  assert.equal(s.touchedLevel.name,'PDH')
  assert.equal(s.armed,true)
  assert.equal(s.fallback,false)
})

test('recovery cannot clear an order fault or a pending trade',()=>{
  const s=day()
  spot(s,'09:15',24950)
  s.fault='Order outcome unknown. Check broker'
  assert.equal(recoverRange(s,morning()),false)
  s.fault='Missing spot feed at range cutoff'
  s.pending={tag:'pending'}
  assert.equal(recoverRange(s,morning()),false)
})

for (const paper of [false,true]) test('non-expiry afternoon cutoff, paper='+paper,async()=>{
  for (const [time,count] of [['13:59:59',1],['14:00:00',0]]) {
    const m=mock()
    m.io.paper=paper
    await m.tick('09:15',25000)
    await m.tick('13:59:58',25000)
    await m.tick(time,25035)
    assert.equal(m.orders.length,count)
    assert.equal(!!m.e.view().window,!!count)
  }
})

function frozenDay() {
  const s={...day(),expiryDay:false}
  spot(s,'09:15',24910)
  spot(s,'10:14:59',24990)
  spot(s,'10:15',24980)
  return s
}

for (const paper of [true,false]) {
  test('second morning window shares opening SLs, paper='+paper,async()=>{
    for (const used of [1,2]) {
      const m=mock()
      m.io.paper=paper
      m.s.slCountPreNoon=used
      await m.tick('09:19:59',25000)
      await m.tick('09:20',25015)
      assert.equal(m.orders.length,0)
      assert.equal(m.s.zones[0].upper,25030)
      await m.tick('09:20:01',25035)
      assert.equal(m.orders.length,used===1 ? 1 : 0)
      if (used===1) assert.equal(m.s.trade.initialSL,25001.20275)
      else assert.equal(m.e.view().blocked,'SL allowance exhausted')
    }
  })
  test('late PDH persists through restart and needs afternoon zone entry, paper='+paper,async()=>{
    const m=mock()
    m.io.paper=paper
    Object.assign(m.s,frozenDay())
    await m.tick('10:30',25000)
    assert.equal(m.s.touchedLevel.name,'PDH')
    await m.tick('11:59:59',25020)
    m.restart()
    await m.tick('12:00',25040)
    assert.equal(m.orders.length,0)
    await m.tick('12:01',25010)
    await m.tick('12:01:01',25031)
    assert.equal(m.orders.length,1)
    assert.equal(m.s.trade.reference.name,'PDH')
    assert.equal(m.s.trade.type,'CE')
  })
}

test('first frozen zone has priority through breakout, then late PDH after SL',()=>{
  const s=frozenDay()
  assert.equal(s.armed,false)
  spot(s,'12:01',24985)
  assert.equal(s.touchedLevel.name,'Day high')
  spot(s,'12:02',25000)
  s.trade=spot(s,'12:03',25025)
  assert.equal(s.trade.reference.name,'Day high')
  assert.equal(s.trade.type,'CE')
  stop(s,'12:04',24990)
  assert.equal(s.touchedLevel.name,'PDH')
  assert.equal(s.slCountPostNoon,1)
  spot(s,'12:05',25002)
  s.trade=spot(s,'12:06',24969)
  assert.equal(s.trade.type,'PE')
  stop(s,'12:07',25002)
  assert.equal(s.dayDone,true)
})

test('late PDL wick selects the regular zone and can break down until 14:00',()=>{
  const s=frozenDay()
  observe(s,{at:at('12:20'),price:24935,low:24900,high:24990},noop,true)
  assert.equal(s.touchedLevel.name,'PDL')
  assert.equal(s.armed,false)
  spot(s,'13:59:58',24920)
  assert.equal(spot(s,'13:59:59',24870).type,'PE')
})

test('non-expiry fallback keeps the cutoff extremes after a stop',()=>{
  const s=frozenDay()
  spot(s,'12:01',24998)
  s.trade=spot(s,'12:02',24950)
  assert.equal(s.trade.type,'PE')
  stop(s,'12:03',24981)
  assert.deepEqual(s.zones.map(z=>z.level),[24990,24910])
})

test('recovery selects a single post-cutoff touch without arming before noon',()=>{
  const s={...day(),expiryDay:false}
  observe(s,{at:at('11:00'),price:25001,high:25010,low:24920,open:24950,live:true},noop,true)
  assert.ok(recoverRange(s,morning()))
  assert.equal(s.touchedLevel.name,'PDH')
  assert.equal(s.armed,false)
})
