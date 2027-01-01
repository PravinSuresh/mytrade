import {useEffect,useMemo,useRef,useState} from 'react'
import {createChart,ColorType,LineStyle} from 'lightweight-charts'
import {dateIST,clock} from '../../strategies/ch.js'
import {SEMI_STOP_LIMIT} from '../../strategies/chartSemi.js'
import {isC6} from '../../strategies/targetRegistry.js'
import {asCandle,candleTime,chartSession,levelColor,levelSession,submitChartLevels} from '../liveChart.js'

const fmt=n=>n.toLocaleString('en-IN',{maximumFractionDigits:2,minimumFractionDigits:2})
const market=at=>clock(at)>='09:15' && clock(at)<'15:30'

function orderMarkers(tm,date) {
  if (!tm || tm.date!==date) return []
  const markers=[]
  for (const t of [...(tm.tradeHistory??[]),tm.trade]) {
    if (!t?.filledAt || !t.bought || dateIST(t.filledAt)!==date) continue
    markers.push({time:candleTime(t.filledAt),text:'BUY '+t.type,shape:'arrowUp',position:'belowBar',color:'#42eba7'})
    if (t.exitFilledAt && dateIST(t.exitFilledAt)===date)
      markers.push({time:candleTime(t.exitFilledAt),text:'EXIT',shape:'arrowDown',position:'aboveBar',color:'#fb7185'})
  }
  return markers.sort((a,b)=>a.time-b.time)
}

function PriceHandle({api,trade,field,disabled,update}) {
  const node=useRef(null)
  const drag=useRef(null)
  const stop=field==='slLevel'
  const [preview,setPreview]=useState(null)
  const price=preview??trade[field]
  useEffect(()=>{
    let frame
    function place() {
      if (!node.current) return
      const y=api.current?.priceToCoordinate(price)
      node.current.style.visibility=y==null?'hidden':'visible'
      node.current.style.top=y+'px'
      if (!stop) {
        const sl=api.current?.priceToCoordinate(trade.slLevel)
        node.current.firstElementChild.style.right=Math.abs(y-sl)<40?'135px':'0'
      }
      frame=requestAnimationFrame(place)
    }
    place()
    return ()=>cancelAnimationFrame(frame)
  },[api,price,stop,trade.slLevel])
  function move(e) {
    if (drag.current?.id!==e.pointerId) return
    const y=e.clientY-node.current.offsetParent.getBoundingClientRect().top-drag.current.offset
    const p=api.current.coordinateToPrice(y)
    if (p!=null) setPreview(Number(p.toFixed(2)))
  }
  return <div ref={node} className={'chart-level '+(stop?'chart-stop':'chart-target')}>
    <button disabled={disabled} aria-label={stop?'Drag stop loss':'Drag target'}
      onPointerDown={e=>{
        if (!e.isPrimary || e.button!==0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current={id:e.pointerId,offset:e.clientY-node.current.getBoundingClientRect().top}
      }}
      onPointerMove={move}
      onLostPointerCapture={()=>{drag.current=null;setPreview(null)}}
      onPointerUp={e=>{
        if (!disabled && drag.current?.id===e.pointerId && preview!=null && price!==trade[field])
          update('chart-order',{action:'level',at:trade.at,revision:trade.revision,key:field,value:price})
        drag.current=null
        setPreview(null)
      }}>{stop?'SL':'TGT'} {fmt(price)} ↕</button>
  </div>
}

function LevelForm({account,saving,update,session,preview}) {
  const mode=account?.semi
  if (!mode) return null
  const local=mode.local
  const locked=!local && (saving || account.stale || account.readOnly || !account.connected)
  return <form autoComplete="off" className="chart-inputs" key={session+mode.levels.join(',')} onSubmit={event=>{
    event.preventDefault()
    const levels=new FormData(event.currentTarget).getAll('price').filter(Boolean).map(Number)
    submitChartLevels(session,levels,preview,update)
  }}>
    <strong>NIFTY levels · {local?mode.levels.length+' marked on this chart only':mode.levels.length+' saved for '+mode.date}</strong>
    {!local && <span>SEMI MANUAL · {mode.stops}/{SEMI_STOP_LIMIT} stops
      {mode.stops>=SEMI_STOP_LIMIT?' · Entries paused':mode.zone?' · Zone '+mode.zone.low+' – '+mode.zone.high:''}
      {mode.range && ' · Morning range '+mode.range.low+' – '+mode.range.high}</span>}
    {[0,1,2,3].map(i=><input key={i} name="price" type="number" inputMode="decimal" step="0.01"
      min="30.01" aria-label={'NIFTY level '+(i+1)} placeholder={'Level '+(i+1)} defaultValue={mode.levels[i]??''}/>)}
    <button disabled={locked}>Submit</button>
    <button type="button" disabled={locked} onClick={event=>{
      if (!mode.levels.length) event.currentTarget.form.reset()
      submitChartLevels(session,[],preview,update)
    }}>CLEAR</button>
    <span>{local?'Chart only until midnight IST. Levels are not saved or used for trades.':'Saved levels clear daily at 3:30 PM IST.'}</span>
  </form>
}

export default function LiveChart({account,saving,update}) {
  const [period,setPeriod]=useState(()=>levelSession(Date.now()))
  const [marks,preview]=useState(null)
  const display=useMemo(()=>period.endsWith('-local')
    ? {...account,semi:{levels:marks?.session===period?marks.levels:[],local:true}}
    : account,[period,marks,account])
  const api=useRef(null)
  const manual=account?.chartPosition
  const disabled=saving || account?.stale || account?.readOnly || manual?.status!=='active'
  const container=useRef(null)
  const trading=useRef(null)
  const sync=useRef(null)
  const [view,setView]=useState({status:'Loading candles…'})
  useEffect(()=>{
    trading.current=display
    sync.current?.()
  },[display])

  useEffect(()=>{
    const host=container.current
    const chart=createChart(host,{
      width:host.clientWidth,height:host.clientHeight,
      layout:{background:{type:ColorType.Solid,color:'#0f1117'},textColor:'#c9d1d9'},
      grid:{vertLines:{color:'#1c2130'},horzLines:{color:'#1c2130'}},
      rightPriceScale:{borderColor:'#2a2e39'},
      timeScale:{timeVisible:true,secondsVisible:false,rightOffset:5,barSpacing:10}
    })
    const candles=chart.addCandlestickSeries({upColor:'#26a69a',downColor:'#ef5350',
      wickUpColor:'#26a69a',wickDownColor:'#ef5350',borderVisible:false,
      autoscaleInfoProvider:base=>{
        const info=base()
        const t=trading.current?.chartPosition
        for (const price of trading.current?.semi?.levels??[]) if (info?.priceRange) {
          info.priceRange.minValue=Math.min(info.priceRange.minValue,price)
          info.priceRange.maxValue=Math.max(info.priceRange.maxValue,price)
        }
        if (info?.priceRange && t?.confirmedQty && t.slLevel && t.targetLevel) {
          info.priceRange.minValue=Math.min(info.priceRange.minValue,t.slLevel,t.targetLevel)
          info.priceRange.maxValue=Math.max(info.priceRange.maxValue,t.slLevel,t.targetLevel)
        }
        return info
      }})
    api.current=candles
    let resizeFrame
    const resize=new ResizeObserver(()=>{
      cancelAnimationFrame(resizeFrame)
      resizeFrame=requestAnimationFrame(()=>chart.resize(host.clientWidth,host.clientHeight))
    })
    resize.observe(host)
    let disposed=false,source,request,session,day,frame,retry,reconnect,lastAt=0,lastArrival=0
    let queued=[],band,bandKey,lines=[],stop,stopValue,markerKey,active=null
    let status='Loading candles…',extra=[],extraKey,dirty=false

    function drawLevels() {
      for (const line of lines) candles.removePriceLine(line)
      lines=[...session.refs,...extra].map(r=>candles.createPriceLine({
        price:r.level,color:levelColor(r)+'99',lineStyle:LineStyle.Dotted,lineWidth:1,
        axisLabelVisible:['PDH','PDL'].includes(r.name),title:['PDH','PDL'].includes(r.name)?r.name:''
      }))
    }
    let savedLines=[],savedKey=''
    function syncOrders() {
      if (!session) return
      const a=trading.current,tm=a?.tm
      const levels=a?.semi?.local || a?.semi?.date===day?a.semi.levels:[]
      if (levels.join(',')!==savedKey) {
        savedKey=levels.join(',')
        savedLines.forEach(line=>candles.removePriceLine(line))
        savedLines=levels.map(price=>candles.createPriceLine({price,color:'#000000',
          lineStyle:LineStyle.Solid,lineWidth:2,title:'NIFTY'}))
        chart.applyOptions({layout:{background:{type:ColorType.Solid,color:levels.length?'#edf2f7':'#0f1117'},
          textColor:levels.length?'#243040':'#c9d1d9'},grid:{vertLines:{color:levels.length?'#dce3ec':'#1c2130'},
          horzLines:{color:levels.length?'#dce3ec':'#1c2130'}}})
      }
      const t=tm?.date===day?tm.trade:null
      const value=t?.confirmedQty?(t.held?t.entrySpot:t.slLevel):null
      if (value!==stopValue) {
        if (stop) candles.removePriceLine(stop)
        stopValue=value
        stop=value?candles.createPriceLine({price:value,title:'Live SL',color:'#ff506b',
          lineStyle:LineStyle.Dashed,lineWidth:2}):null
      }
      const markers=orderMarkers(tm,day),key=JSON.stringify(markers)
      if (key!==markerKey) {
        candles.setMarkers(markers)
        markerKey=key
      }
      const state=a?.enabled || tm?.trade?tm:a?.paper??tm
      const zones=isC6(state) && state.date===day && clock(Date.now())>='12:00'
        ?state.g3?.active?state.g3.zones:state.fallback?state.frozenZones??state.zones:[]:[]
      const next=(zones??[]).filter(z=>!session.refs.some(r=>r.level===z.level))
      const id=next.map(z=>z.name+z.level).join(',')
      if (id!==extraKey) {
        extra=next
        extraKey=id
        drawLevels()
      }
    }
    sync.current=syncOrders
    function paint() {
      frame=null
      if (disposed || document.hidden) return
      const bars=session?.candles
      const bar=bars?.at(-1)
      const key=active && [active.name,active.level,active.width].join('/')
      if (key!==bandKey) {
        if (band) chart.removeSeries(band)
        band=null
        bandKey=key
        if (active && bar) {
          const color=levelColor(active)
          band=chart.addBaselineSeries({baseValue:{type:'price',price:active.lower},
            baseLineVisible:false,lastValueVisible:false,priceLineVisible:false,crosshairMarkerVisible:false,
            topFillColor1:color+'36',topFillColor2:color+'36',topLineColor:color+'aa'})
          band.setData(bars.map(b=>({time:b.time,value:active.upper})))
        }
      }
      if (dirty && bar) {
        candles.update(bar)
        if (band) band.update({time:bar.time,value:active.upper})
        dirty=false
      }
      const seconds=lastAt?300-Math.floor(Date.now()/1000)%300:0
      setView({day,status,active,price:bar?.close,seconds})
    }
    function schedule() {
      if (!frame && !document.hidden && !disposed) frame=requestAnimationFrame(paint)
    }
    function applyTick(tick) {
      const change=session.push(tick,extra)
      if (!change) return
      // Flush the previous bar before starting another, even in one animation frame.
      if (dirty && lastAt && candleTime(lastAt)!==change.candle.time)
        candles.update(session.candles.at(-2))
      active=change.active
      lastAt=tick.at
      lastArrival=Date.now()
      dirty=true
      status='LIVE'
      schedule()
    }
    function retryLoad(delay=10000) {
      clearTimeout(retry)
      retry=setTimeout(()=>{retry=null;load()},delay)
    }
    async function load() {
      if (disposed || document.hidden || request) return
      clearTimeout(retry)
      retry=null
      const controller=new AbortController()
      request=controller
      const timeout=setTimeout(()=>controller.abort(),15000)
      const today=dateIST(Date.now())
      try {
        const res=await fetch('/api/analysis/chart?live=1&date='+today,{signal:controller.signal,cache:'no-store'})
        const d=await res.json()
        if (disposed || request!==controller) return
        if (!res.ok || !d.connected || !d.c6Overlay || !d.selectedDayCandles?.length)
          throw Error(d.error || 'Connect Kite to load the chart')
        const first=!session || day!==d.date
        day=d.date
        session=chartSession(d)
        active=null
        lastAt=lastArrival=0
        dirty=false
        if (band) chart.removeSeries(band)
        band=bandKey=null
        candles.setData([...d.prevDayCandles.map(asCandle),...session.candles])
        extra=[]
        extraKey=''
        drawLevels()
        syncOrders()
        if (first) chart.timeScale().scrollToRealTime()
        status=day!==today || !market(Date.now())?'Last session':'Waiting for ticks'
        for (const tick of queued) if (tick.at>=Date.now()-5000) applyTick(tick)
        if (day!==today && queued.length) retryLoad()
        queued=[]
      } catch (error) {
        if (request!==controller || disposed) return
        status=error.message
        active=null
        retryLoad()
      } finally {
        clearTimeout(timeout)
        if (request===controller) request=null
        schedule()
      }
    }
    function connect() {
      if (document.hidden || disposed) return
      load()
      source=new EventSource('/api/analysis/spot-stream')
      let recovering=false
      source.onopen=()=>{ if (recovering) load(); recovering=false }
      source.onerror=()=>{
        recovering=true
        active=null
        status='Stream disconnected'
        schedule()
        if (source.readyState===EventSource.CLOSED) {
          clearTimeout(reconnect)
          reconnect=setTimeout(()=>{disconnect();connect()},15000)
        }
      }
      source.onmessage=event=>{
        const tick=JSON.parse(event.data)
        if (Date.now()-tick.at>5000 || tick.at>Date.now()+1500) return
        if (!session || request || dateIST(tick.at)!==day || tick.at-lastAt>15000 && lastAt) {
          queued.push(tick)
          if (queued.length>500) queued.shift()
          if (!request && !retry) load()
          return
        }
        applyTick(tick)
      }
    }
    function disconnect() {
      source?.close()
      source=null
      clearTimeout(reconnect)
      clearTimeout(retry)
      retry=null
      request?.abort()
      request=null
      queued=[]
      active=null
      if (frame) cancelAnimationFrame(frame)
      frame=null
    }
    const visibility=()=>{ setPeriod(levelSession(Date.now())); disconnect(); connect() }
    document.addEventListener('visibilitychange',visibility)
    connect()
    const timer=setInterval(()=>{
      setPeriod(levelSession(Date.now()))
      if (document.hidden) return
      if (status==='LIVE') {
        if (Date.now()-lastArrival>5000 || !market(Date.now())) {
          status=market(Date.now())?'Waiting for fresh ticks':'Session closed'
          active=null
        }
        schedule()
      }
    },1000)
    return ()=>{
      disposed=true
      disconnect()
      clearInterval(timer)
      document.removeEventListener('visibilitychange',visibility)
      resize.disconnect()
      cancelAnimationFrame(resizeFrame)
      sync.current=null
      api.current=null
      chart.remove()
    }
  },[])

  const z=view.active
  return <section className="spot-chart">
    <div className="spot-chart__info">
      <strong>NIFTY 50 · 5m</strong><span>{view.day}</span>
      <b>{view.price!=null?fmt(view.price):'—'}</b>
      <span className={view.status==='LIVE'?'gain':''}>{view.status}</span>
      {view.status==='LIVE' && <span>Next candle {Math.floor(view.seconds/60)}:{String(view.seconds%60).padStart(2,'0')}</span>}
      {z && <strong style={{color:levelColor(z)}}>{z.name} {fmt(z.level)} · {fmt(z.lower)} – {fmt(z.upper)}</strong>}
    </div>
    <div className="chart-pane">
      <div className="spot-chart__canvas" ref={container}/>
      {manual?.confirmedQty>0 && <div key={manual.at+'-'+manual.revision}>
        <PriceHandle field="slLevel" api={api} trade={manual} update={update} disabled={disabled}/>
        {!manual.expiry && <PriceHandle field="targetLevel" api={api} trade={manual} update={update} disabled={disabled}/>}
      </div>}
    </div>
    <LevelForm account={display} session={period} {...{saving,update,preview}}/>
  </section>
}
