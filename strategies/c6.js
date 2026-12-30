import {dateIST,ist,clock} from './ch.js'
import {c6} from './targetRegistry.js'

const step=300000
function normalize(rows,session) {
  const byTime=new Map()
  for (const row of rows) {
    if (!Array.isArray(row)) continue
    const [timestamp,o,h,l,close]=row
    if (typeof timestamp!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(timestamp)) continue
    const at=Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(timestamp)?timestamp:timestamp+'+05:30')
    if (!Number.isFinite(at) || dateIST(at)!==session || at%60000 ||
        ![o,h,l,close].every(Number.isFinite) || l<=0 || l>Math.min(o,close) || h<Math.max(o,close)) continue
    if (at%step || clock(at)<'09:15') continue
    if (!byTime.has(at)) byTime.set(at,{at,h,l})
  }
  return [...byTime.values()].sort((a,b)=>a.at-b.at)
}

export function identifyC6R3Levels(rows,{pdh,pdl,pdhDate},date) {
  const bars=pdhDate<date?normalize(rows,pdhDate):[]
  const result={session:pdhDate,retrieved:rows.length,count:bars.length,groups:0,levels:[],available:false,invalidated:[]}
  const prices=new Map()
  function add(price,source) {
    const level=Number(price.toFixed(2))
    if (!(pdl<level && level<pdh)) return
    const {type,side,origin}=source
    const name=origin+' '+side
    if (!prices.has(level)) prices.set(level,{level,date:pdhDate,type,name,sources:[]})
    const ref=prices.get(level)
    if (origin==='C6-R3' && type!==ref.type) ref.name='C6-R3 Support / Resistance'
    if (origin==='SR2' && !ref.name.includes(name)) ref.name+=' + '+name
    ref.sources.push({...source,date:pdhDate,level})
  }
  const {groupSize,confirmationSize,reactionPercent}=c6
  for (let i=0;i+groupSize<=bars.length;i++) {
    const group=bars.slice(i,i+groupSize)
    const first=group[0].at,last=group.at(-1).at
    if (!group.every((b,j)=>b.at===first+j*step)) continue
    const resistance=Math.min(...group.map(b=>b.h))
    const support=Math.max(...group.map(b=>b.l))
    const next=[]
    for (let j=1;j<=confirmationSize;j++) {
      const b=bars[i+groupSize+j-1]
      if (b?.at!==last+j*step) break
      next.push(b)
    }
    if (next.length) result.available=true
    if (support>resistance) continue
    result.groups++
    for (const side of ['Resistance','Support']) {
      const down=side==='Resistance',level=down?resistance:support
      if (!(pdl<level && level<pdh)) continue
      const move=b=>100*(down?level-b.l:b.h-level)/level
      const hit=next.find(b=>move(b)+1e-12>=reactionPercent)
      if (!hit) continue
      const type='C6_R3_'+side.toUpperCase()
      add(level,{type,side,origin:'C6-R3',untouchedRequired:false,untouchedPassed:null,
        support,resistance,formationStart:ist(first),formationEnd:ist(last),
        confirmationTime:ist(hit.at),reactionPercent:move(hit)})
    }
  }
  // A missing bar after a pivot could hide a retest. Verify the complete suffix.
  const close=Date.parse(pdhDate+'T15:30:00+05:30')
  const session=bars.filter(b=>b.at<close)
  result.swingCoverage=session.length===75
  for (let i=2;i<session.length-2;i++) {
    if (session[i-2].at+(session.length-i+2)*step!==close) continue
    result.available=true
    for (const [key,side,sign] of [['h','Resistance',1],['l','Support',-1]]) {
      const level=session[i][key]
      if (!(level>pdl && level<pdh)) continue
      const touched=b=>sign*(b[key]-level)>=0
      if ([-2,-1,1,2].some(offset=>touched(session[i+offset]))) continue
      const hit=session.slice(i+3).find(touched)
      const formationStart=ist(session[i].at)
      if (hit) {
        result.invalidated.push({level,side,formationStart,touch:ist(hit.at)})
        continue
      }
      add(level,{origin:'SR2',type:'SR2_SWING_'+side.toUpperCase(),side,
        formationStart,formationEnd:formationStart,pivotConfirmed:ist(session[i+2].at+step),
        confirmationTime:ist(close),untouchedRequired:true,untouchedPassed:true})
    }
  }
  result.levels=[...prices.values()].sort((a,b)=>a.level-b.level)
  return result
}

// Share the in-flight request across engines and subsequent strategy switches.
export function createC6Loader(fetchRows) {
  let key,pending
  return (date,instrument,levels)=>{
    const session=levels.pdhDate
    const id=[c6.strategy,date,instrument,session].join('/')
    if (key!==id) {
      key=id
      pending=Promise.resolve().then(()=>fetchRows(instrument,session))
        .then(rows=>identifyC6R3Levels(rows,levels,date))
        .catch(()=>identifyC6R3Levels([],levels,date))
    }
    return pending
  }
}
