import test from 'node:test'
import assert from 'node:assert/strict'
import {newDay} from './ch.js'
import {controller} from './chExecution.js'

for (const type of ['CE','PE']) for (const reason of ['sl','target']) {
  test('chart '+type+' restores dragged '+reason+' and exits once',async()=>{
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
    const engine=controller(state,io)
    await engine.heartbeat()
    now+=1100
    await engine.heartbeat()
    assert.equal(state.status,'active')
    const t=state.trade
    assert.equal(t.slLevel,25000-sign*50)
    assert.equal(t.targetLevel,25000+sign*100)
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
    assert.deepEqual(orders.map(o=>o.transaction_type),['BUY','SELL'])
  })
}
