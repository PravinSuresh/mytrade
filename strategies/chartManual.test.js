import test from 'node:test'
import assert from 'node:assert/strict'
import {newDay} from './ch.js'
import {controller} from './chExecution.js'

import {breakout,chartLots,morningRange,manualZone,expiredLevels} from './chartSemi.js'

test('daily cleanup clears saved levels and zone at 15:30 IST or overdue restart',()=>{
  const mode={date:'2027-01-01',levels:[25000],zone:{level:25000},enabled:true,stops:1}
  assert.equal(expiredLevels(mode,mode.date,'15:29'),null)
  const cleared=expiredLevels(mode,mode.date,'15:30')
  assert.deepEqual(cleared,{...mode,levels:[],zone:null})
  assert.deepEqual(expiredLevels(mode,'2027-01-02','08:00'),cleared)
  assert.equal(expiredLevels(cleared,mode.date,'15:31'),null)
})

test('first crossed level arms, strict breaks compete with gap range and stop at two',()=>{
  const m={enabled:true,levels:[25030,25000],stops:0}
  assert.equal(breakout(m,24995,25030),null)
  assert.deepEqual(m.zone,{level:25000,low:24970,high:25030})
  assert.equal(breakout(m,25030,25031).type,'CE')
  assert.equal(breakout(m,25000,24965,[],{high:25060,low:24980}).boundary,24980)
  m.zone=null
  assert.equal(breakout(m,24800,24840,[24805]).low,24775)
  m.stops=2
  assert.equal(breakout(m,24800,24840,[24805]),null)
})

test('only freeze complete 09:15 through 10:59 candles',()=>{
  const m={enabled:true,levels:[],stops:0}
  const range={low:24900,high:25100}
  assert.equal(breakout(m,25101,25102,[],range,true).type,'CE')
  assert.equal(breakout(m,25101,25102,[],range),null)
  const date='2026-12-30'
  const bars=Array.from({length:105},(_,i)=>[new Date(Date.parse(date+'T03:45Z')+60000*i).toISOString(),0,25000+i,24900-i])
  assert.deepEqual(morningRange(date,bars),{high:25104,low:24796})
  assert.equal(morningRange(date,bars.slice(1)),null)
})

test('nearest affordable chart lots by expiry',()=>{
  const eq={enabled:true,net:100000}
  assert.equal(chartLots(eq,100000,100,65,false,80).lots,8)
  assert.equal(chartLots(eq,100000,100,65,true,80).lots,4)
  assert.throws(()=>chartLots(eq,6000,100,65,false,80))
})

for (const kind of ['semi','manual zone','chart','range']) for (const type of ['CE','PE']) for (const reason of ['sl','target']) {
  test(kind+' '+type+' restores dragged '+reason+' and exits once',async()=>{
    const semi=kind==='semi' || kind==='range'
    const date='2026-12-30', sign=type==='CE'?1:-1
    let now=Date.parse(date+'T14:20:00+05:30'), saved, quantity=0
    const symbol='NIFTY123'+type
    const orders=[]
    const io={
      now:()=>now,enabled:()=>true,occupied:()=>false,connected:()=>true,
      log:()=>{},save:s=>{saved=structuredClone(s)},closed:()=>{},
      currentATM:()=>true,prepare:()=>({symbol,qty:65,lotSize:65,product:'MIS'}),
      freeze:1800,price:()=>100,tag:()=>String(orders.length+1),
      snapshot:()=>({positions:[{tradingsymbol:symbol,product:'MIS',quantity,last_price:1}],orders}),
      send(t,side,qty,tagPrice,tag) {
        quantity+=side==='BUY'?qty:-qty
        orders.push({transaction_type:side,order_id:tag,tradingsymbol:symbol,product:'MIS',
          status:'COMPLETE',filled_quantity:qty,quantity:qty,average_price:tagPrice})
        return tag
      }
    }
    const state={...newDay(date),chartManual:true,status:'placing',lastTick:now,spot:25000,
      trade:{type,manualPosition:true,entrySpot:25000,confirmedQty:0,at:now,revision:0}}
    const level=25000-sign*37
    state.semi={enabled:semi,stops:1,levels:[level]}
    if (kind==='range') state.trade.breakout=sign===1 ? {low:24939,high:24999,boundary:24999} : {low:25001,high:25061,boundary:25001}
    if (kind==='semi' || kind==='manual zone') {
      const signal=breakout(state.semi,level,25000)
      if (semi) state.trade.breakout=signal
      else {
        assert.equal(signal,null)
        assert.equal(manualZone(state.semi.zone,type,level+sign*30),null)
        state.trade.manualZone=manualZone(state.semi.zone,type,25000)
      }
    }
    const engine=controller(state,io)
    await engine.heartbeat()
    now+=1100
    await engine.heartbeat()
    assert.equal(state.status,'active')
    const t=state.trade
    assert.equal(t.slLevel,25000-sign*(kind==='range'?61:kind==='chart'?50:47))
    assert.equal(t.targetLevel,25000+sign*(kind==='range'?60:kind==='chart'?100:80))
    engine.tick({at:now,price:25000+sign*30})
    assert.equal(engine.changeLevel(t.at,0,'slLevel',25000+sign*21),false)
    assert.equal(engine.changeLevel(t.at,0,'slLevel',25000+sign*20),true)
    assert.equal(engine.changeLevel(t.at,0,'targetLevel',25000+sign*70),false)
    assert.equal(engine.changeLevel(t.at,1,'targetLevel',25000+sign*70),true)
    const restored=structuredClone(saved)
    const worker=controller(restored,io)
    now+=1100
    await worker.tick({at:now,price:25000+sign*(reason==='sl'?20:70)})
    assert.equal(restored.exit.reason,reason)
    now+=1100
    await worker.heartbeat()
    assert.equal(restored.trade,null)
    assert.equal(restored.semi.stops,semi && reason==='sl'?2:1)
    assert.deepEqual(orders.map(o=>o.transaction_type),['BUY','SELL'])
  })
}
