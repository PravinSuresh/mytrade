import test from 'node:test'
import assert from 'node:assert/strict'
import {controller} from './chExecution.js'
import {targetDay,registry} from './targetRegistry.js'
import {blocked,protectPremium,finish,targetModeConfig} from './ch.js'
import {allocation,premium,closed} from './f7Risk.js'
import * as modern from './f7.js'

const date='2026-12-21', at=time=>Date.parse(date+'T'+time+':00+05:30')
const noop=()=>{}
const day=strategy=>({...targetDay(date,null,strategy),fourSL:true,opening:'Normal',
  session:1,average:1,expiryDay:true,pdh:25000,pdl:24500})

for (const {strategy} of registry) test(strategy+' shares four stops across noon',()=>{
  const legacy=strategy===targetModeConfig.strategy
  const gate=legacy?blocked:modern.blocked
  for (const times of [['09:20','09:30','09:40','10:00'],['12:01','12:15','12:30','13:55'],['09:30','11:50','12:01','13:55']]) {
    const s=day(strategy)
    assert.ok(gate(s,'09:14'))
    assert.ok(!gate(s,'09:15'))
    assert.ok(!gate(s,'13:59'))
    assert.ok(gate(s,'14:00'))
    for (const time of times) {
      assert.ok(!gate(s,time))
      assert.equal(allocation(s,time).remaining,4-s.slCount)
      const t={entryPremium:100,type:'CE',entrySpot:25000,initialSL:24970,at:at(time)}
      const x={reason:'sl',at:t.at,filledAt:t.at,price:24970}
      if (legacy) {
        s.trade=t
        s.exit=x
        finish(s,t.at,-10,90,noop)
      } else closed(s,t,x,90,t.at,noop)
    }
    assert.equal(s.slCount,4)
    assert.ok(gate(s,'13:59'))
    assert.equal(s.dayDone,true)
  }
})

test('profit locks are bypassed even for an already armed floor',()=>{
  for (const monitor of [premium,protectPremium]) {
    const t={entryPremium:100,session:1}
    monitor(t,180,noop,true)
    assert.equal(t.premiumFloor,undefined)
    monitor(t,180,noop)
    assert.ok(t.premiumFloor>100)
    assert.equal(monitor(t,100,noop,true),undefined)
    assert.equal(monitor(t,100,noop),'lock_profit')
  }
})

test('manual stop batches wait for broker fills and count once',()=>{
  const s=day()
  const engine=controller(s,{save:noop,log:noop})
  const order={order_id:'a',transaction_type:'SELL',status:'COMPLETE',filled_quantity:65,exchange_timestamp:date+' 11:58:00'}
  engine.manualStops({ids:['a','b']})
  engine.manualStops(null,[order])
  assert.equal(s.slCount,0)
  const orders=[order,{...order,order_id:'b',exchange_timestamp:date+' 12:01:00'}]
  engine.manualStops(null,orders)
  engine.manualStops(null,orders)
  assert.equal(s.slCount,1)
  assert.equal(s.slCountPostNoon,1)
  assert.equal(s.reentryAt,at('12:05'))
  engine.manualStops({ids:['a']})
  engine.manualStops(null,[{...order,status:'REJECTED',filled_quantity:0}])
  assert.equal(s.slCount,1)
})

test('preview follows spot without arming, hides on stale data, AUTO or occupancy',()=>{
  const s=day(), now=at('09:16')
  s.levels=s.eligible=[{name:'PDH',level:s.pdh},{name:'PDL',level:s.pdl}]
  s.lastTick=now
  let auto=false,busy=false
  const engine=controller(s,{now:()=>now,enabled:()=>auto,occupied:()=>busy,connected:()=>true})
  for (const [price,name] of [[25001,'PDH'],[24750,undefined],[24501,'PDL'],[25000,'PDH']]) {
    s.spot=price
    const before=structuredClone(s)
    assert.equal(engine.previewZone()?.name,name)
    assert.deepEqual(s,before)
  }
  auto=true
  assert.equal(engine.previewZone(),null)
  auto=false
  busy=true
  assert.equal(engine.previewZone(),null)
  busy=false
  s.slCount=4
  assert.equal(engine.previewZone(),null)
  s.slCount=0
  s.average=0.5
  s.lastTick=at('09:30')
  const filtered=controller(s,{now:()=>s.lastTick,enabled:()=>false,occupied:()=>false,connected:()=>true})
  assert.equal(filtered.previewZone(),null)
  s.average=1
  s.lastTick=now
  s.lastTick-=60000
  assert.equal(engine.previewZone(),null)
})
