// Only GETs are exposed to the dashboard. No order or trading engine imports.
const nifty = row => row.exchange === 'NFO' && /^NIFTY\d/.test(row.tradingsymbol)
const day = ms => new Date(ms + 330*60000).toISOString().slice(0,10)
const numeric = v => Number.isFinite(v) ? v : null

export async function dashboard(get, now = Date.now()) {
  const today = day(now)
  const from = day(now - 30*86400000)
  const unavailable = []
  async function read(label, path, fn, ttl) {
    try {
      const result = fn(await get(path, ttl))
      if (result != null) return result
    } catch (error) {
      if (error.expired) throw error
    }
    unavailable.push(label)
    return null
  }
  const [niftyLtp, previous, equity, kiteDayPnl, tradeCount] = await Promise.all([
    read('NIFTY quote','/quote?i=NSE%3ANIFTY%2050', d => numeric(d['NSE:NIFTY 50'].last_price), 1000),
    read('previous trading session','/instruments/historical/256265/day?from='+from+'&to='+today, d =>
      d.candles.filter(([ts,,h,l])=>ts.slice(0,10)<today && h>=l && l>0)
        .sort((a,b)=>b[0].localeCompare(a[0]))[0], 300000),
    read('margin','/user/margins',d=>d.equity,5000),
    read('NIFTY P&L','/portfolio/positions', d =>
      numeric(d.day.filter(nifty).reduce((sum,p)=>sum+p.pnl,0)), 3000),
    read('NIFTY trades','/trades', d => new Set(d.filter(nifty)
      .filter(t=>t.transaction_type==='BUY').map(t=>t.order_id)).size, 5000)
  ])
  const balance = equity?.available
  const cash = numeric(balance?.live_balance ?? balance?.cash)
  const available = cash == null ? null : numeric(cash + (balance.collateral ?? 0))
  const total = numeric(equity?.net)
  if (equity && (available == null || total == null)) unavailable.push('margin')
  return {niftyLtp,pdh:previous?.[2] ?? null,pdl:previous?.[3] ?? null,pdhDate:previous?.[0].slice(0,10),
    funds:{available,total}, kiteDayPnl, tradeCount, unavailable}
}

export function reader(key, access) {
  const cache = new Map()
  return (path, ttl) => {
    const hit = cache.get(path)
    if (hit && hit.until > Date.now()) return hit.value
    const value = fetch('https://api.kite.trade'+path,{
      headers:{'X-Kite-Version':'3',Authorization:'token '+key+':'+access},
      signal:AbortSignal.timeout(8000)
    }).then(async res=>{
      const body = await res.json()
      if (body.error_type === 'TokenException') throw Object.assign(Error('Expired'),{expired:true})
      if (!res.ok || body.status !== 'success') throw Error('Unavailable')
      return body.data
    })
    cache.set(path,{until:Date.now()+ttl,value})
    return value
  }
}
