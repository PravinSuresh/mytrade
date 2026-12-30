import {registry,f7 as c,isF7} from './targetRegistry.js'
import {allocation} from './f7Risk.js'

const pct=n=>'±'+n+'%'
const money=n=>'₹'+n.toLocaleString('en-IN')
const boundary='Opposite boundary'
const late=pct(c.late),early=pct(c.early)
import {minimumMargin} from './lotSizing.js'
const periods=[c.marketOpenTime,c.openingStrategyEndTime,c.reduce,c.noon,c.cutoff,c.squareOffTime]
const ranges=periods.slice(1).map((end,i)=>periods[i]+'–'+end)
export const filterWindows=ranges.slice(0,4).map((range,i)=>[range,i%2?'Skip day':'Allow','Allow'])
export const tables=[
  ['Trading windows and entries',['IST','Zone','Confirmation','Initial SL'],[
    [ranges[0],early,'Opening rules','Boundary or observed extreme'],
    [ranges[1],early,'Immediate breakout',boundary],
    ...ranges.slice(2,4).map(r=>[r,late,'Directional 5-minute close',boundary]),
    [ranges[4],'Positions only','No entry','Continue protection'],
    [c.squareOffTime,'—','Mandatory exit','—']]],
  ['F7 first signal',['IST','Below '+c.threshold+'%','At least '+c.threshold+'%'],filterWindows],
  ['Initial stop',['Setup','CE','PE'],[
    ['Open inside','Lower boundary','Upper boundary'],
    ['Outside, then touch before '+c.openingStrategyEndTime,'Observed low','Observed high'],
    ['Extreme beyond '+c.extreme+'%',...Array(2).fill(c.fraction*100+'% of distance')],
    ['Normal','Lower boundary','Upper boundary'],
    ['Special re-entry','Prior candle low','Prior candle high']]],
  ['Dynamic stop',['Condition','CE','PE'],[
    [c.candles+' consecutive overlapping bodies','Lower '+late,'Upper '+late],
    [c.candles+' favourable closes','Reference','Reference'],
    ['O1 includes inside close','Lower '+late,'Upper '+late],
    ['Temporary stop expires','Lower or tighter stop','Upper or tighter stop']]],
  ['S4 allocation',['Morning used','Carry','Afternoon','Total'],
    Array.from({length:c.morning+1},(_,n)=>{
      const {carry,afternoonLeft}=allocation({slCountPreNoon:n,slCountPostNoon:0,slCount:n},c.noon)
      return [n,carry,afternoonLeft,n+afternoonLeft]
    })],
  ['L11 premium gains',['Session after expiry','Trigger','Floor','Target'],[
    ...c.locks.map(([a,b],i)=>[i+1,a+'%',b+'%','None']),
    ...['Expiry','Other'].map(day=>[day,'None','None','None'])]],
  ['R2 re-entry',['Condition','Action'],[
    ['Confirmed stop','Wait for a new tick inside'],['Inside zone','Arm both sides'],
    ['Above upper','Buy CE'],['Below lower','Buy PE'],
    ['Stopped within '+c.duration/60000+' min','Check special candle'],
    ['No allowance','Block entry'],['Gross profit','Stop for day'],[c.cutoff,'Block entry']]],
  ['Available margin',['Lots','Minimum margin'],
    Array.from({length:c.maxLots},(_,i)=>[i+1,money(minimumMargin(i+1))])]
]
function values(r) {
  const f=isF7(r)
  const sr9=r.baseStrategy===c.strategy
  return [r.description,r.marketOpenTime,f?r.cutoff:r.afternoonEntryEnd+' or '+r.expiryEntryEnd+' on expiry',r.squareOffTime,
    (sr9?'SR9 on normal opens. G3 first-hour gap fallback at noon. ':'')+'PDH, PDL and untouched levels. Range fallback at '+(f?r.noon:r.levelSelectionCutoff),
    f?'Gap opens only, 365 days':'Gap opens only, one year',
    f?early:pct(r.openingZonePercentage)+' then '+pct(r.regularZonePercentage),f?late:pct(r.regularZonePercentage),
    f?early+' inside, '+pct(r.accelerated)+' after outside touch':pct(r.openingZonePercentage),
    f?'Immediate, then directional close from '+r.reduce:'Immediate in eligible windows',
    f?'Five sessions, '+r.threshold+'%':'Not applicable',
    f?'Zone or candle':r.openingSLPercentage+'% then '+r.regularSLPercentage+'% from entry',
    f?'V2 and O1':'Fixed',f?'Body overlap and outside closes':'Not applicable',
    sr9?'Fresh zone visit then immediate breakout':'After SL candle closes, fresh inside tick then breakout',
    'No',
    sr9?'Shared 4':f?r.morning:r.maxSLBeforeNoon,sr9?'Shared 4':f?r.base+' plus carry':r.maxSLAfterNoon,f&&!sr9?'Up to one':'None',
    f?r.maxStops:r.maxSLBeforeNoon+r.maxSLAfterNoon,
    f?'None':'Stepped every '+r.expiryStep+'%',sr9?'Off by default':f?'L11 by session':'Hybrid 2 by weekday',
    f?'No':'One eligible non-expiry opening trade',money(r.startingCapital),money(r.milestone),r.maxLots]
}
export const comparison=['Description','Entry start','Last entry before','Mandatory exit','Reference levels','Historical eligibility',
  'Zone before '+c.reduce,'Zone from '+c.reduce,'Opening threshold','Confirmation','Volatility','Initial SL','Dynamic SL',
  '30-minute adjustment','Re-entry','Immediate reversal','Morning SL','Afternoon SL','Carry','Daily SL maximum',
  'Expiry lock','Non-expiry lock','Trade after profit','Starting capital','Lot increment','Maximum lots']
  .map((label,i)=>[label,...registry.map(r=>values(r)[i])])
