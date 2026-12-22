import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionTrades } from './sessionTrades.js'
const order = (id,side,price,qty,time) => ({
  exchange:'NFO', tradingsymbol:'NIFTY25500PE', product:'MIS', order_id:id,
  transaction_type:side, average_price:price, quantity:qty, status:'COMPLETE',
  order_timestamp:'2026-12-21 '+time+':00'
})
const a=order(1,'BUY',43.1,195,'11:58'), b=order(2,'SELL',39.3,195,'12:05')
const c=order(3,'BUY',44.2,325,'13:52'), d=order(4,'SELL',40,325,'14:03')
test('tracked buys consume their own exits without duplicate cumulative rows',()=>{
  const rows=sessionTrades([d,c,b,a],[{orderId:'3',closedPnl:-11187}],65)
  assert.deepEqual(rows.map(t=>[t.openedAt,t.closedAt,t.closedPnl]),[['11:58 am','12:05 pm',-741],['01:52 pm','02:03 pm',-1365]])
  assert.deepEqual(sessionTrades([b,c],[],65),[])
})
test('partial fills, split exits and product isolation',()=>{
  const rows=sessionTrades([{...a,status:'CANCELLED',filled_quantity:65},{...b,product:'NRML'},c,
    {...d,quantity:130},order(5,'SELL',45,260,'14:04')],[],65)
  assert.deepEqual(rows.map(t=>[t.quantity,t.closedPnl]),[[65,-201.5],[65,-273],[260,208]])
})
test('missing premium does not become zero or use saved day pnl',()=>{
  assert.equal(sessionTrades([a,{...b,average_price:null}],[{orderId:1,closedPnl:-11187}],65)[0].closedPnl,null)
})
