import {c6 as c} from './targetRegistry.js'
import {tables} from './targetRules.js'
import {lotRule} from './lotSizing.js'
const morning='±'+c.early+'%',late='±'+c.late+'%',reaction=c.reactionPercent+'%'
const candles=[[25180,25130],[25175,25140],[25190,25135],[25165,25145],[25185,25125],[25170,25150]]
export const c6Rules=[
  ['A · Strategy summary',['Setting','Rule'],[
    ['Instrument','NIFTY 50 ATM options · nearest expiry'],['Direction','Buy CE or PE · one active position'],
    ['Reference data','Previous session · five-minute NIFTY 50 spot'],
    ['Common range',c.groupSize+' consecutive candles'],['Minimum reaction',reaction+' within '+c.confirmationSize*5+' minutes'],
    ['Morning zone',morning],['From '+c.reduce,late],['Entry cutoff',c.cutoff],['Mandatory square-off',c.squareOffTime]]],
  ['B · Reference levels',['Reference','When eligible'],[
    ['PDH','Previous completed daily high'],['PDL','Previous completed daily low'],
    ['Historical untouched highs and lows','Gap opens only · past year'],
    ['C6-R3 resistance','Confirmed lowest high strictly between PDL and PDH'],
    ['C6-R3 support','Confirmed highest low strictly between PDL and PDH'],
    ['Day high and low','If still strictly inside with no selection at '+c.fallback+', freeze the range at '+c.noon]],
    'A gap above PDH or below PDL disables C6-R3 for the day. Otherwise use an opening zone or the first level touched. Simultaneous matches favour PDH or PDL, then the nearest intermediate price to the open or prior tick, then the lower price. Keep the selected reference for re-entry.'],
  ['C · Common price and reaction',['Test','Requirement'],[
    ['Source','Previous session · rolling five-minute groups including wicks'],
    ['Resistance','Lowest high'],['Support','Highest low'],['Overlap','Highest low ≤ lowest high'],
    ['Resistance confirmation','Low falls at least '+reaction+' from resistance'],
    ['Support confirmation','High rises at least '+reaction+' from support'],
    ['Window','Next six consecutive bars, up to 30 minutes within the session'],
    ['Previously broken levels','Eligible · one candidate per exact price']]],
  ['C · Worked example',['Candle','High','Low'],candles.map(([h,l],i)=>[i+1,h,l]),
    'The common range is 25,150 to 25,165. A low at or below 25,127.2525 confirms resistance. A high at or above 25,187.725 confirms support. Either or both can qualify.'],
  ['G3 – Gap-Day First-Hour Range Fallback',['Opening condition','Time','Eligible reference levels'],[
    ['Non-gap','All windows','PDH, PDL, C6-R3 and the normal noon fallback'],
    ['Gap up','Before noon','PDH, PDL and untouched historical levels'],
    ['Gap down','Before noon','PDH, PDL and untouched historical levels'],
    ['Gap with existing reference',c.noon,'Keep the original selection even without a trade'],
    ['Gap without a reference',c.noon,'Use only G3 High and G3 Low if no prior trade, pending order or risk block']],
    'On a gap-up or gap-down day, the strategy records and freezes the first one-hour NIFTY high and low at 10:15 AM. If no PDH, PDL or eligible historical reference has been activated before noon, the strategy uses these frozen levels as additional trading references from 12 PM. Both levels use ±0.13% zones and the existing breakout, stop-loss and profit protection mechanisms.'],
  ['G3 timeline',['Time window','Behaviour'],[
    [c.marketOpenTime+'–'+c.reduce,'Monitor original references and record the first 12 five-minute bars including wicks'],
    [c.reduce,'Freeze the first hour, excluding the bar starting now'],
    [c.reduce+'–'+c.noon,'Only original references can activate'],
    [c.noon,'Evaluate G3 once. Incomplete history or F7 below '+c.threshold+'% blocks G3.'],
    [c.noon+'–'+c.cutoff,'Watch both zones until one is entered, then retain it'],
    ['From '+c.cutoff,'Manage existing positions only'],[c.squareOffTime,'Mandatory square-off']]],
  ['G3 entries and exits',['Reference','Zone','CE entry','PE entry','CE initial SL','PE initial SL','Dynamic SL','SL allowance'],
    ['G3 High','G3 Low'].map(name=>[name,late,'Green close above upper','Red close below lower','Lower edge','Upper edge','O1 and V2','Up to two shared afternoon stops']),
    'Enter the zone at or after noon. No centre touch is needed. A completed five-minute directional close triggers entry on the next executable price before 14:00. After the stop candle closes, R2 requires a fresh inside tick and full breakout. L11 applies on eligible sessions. Profit ends trading.'],
  ['G3 worked example',['Reference','Price','Lower','Upper'],[['G3 High','25,250','25,217.18','25,282.83'],['G3 Low','25,070','25,037.41','25,102.59']],
    'With PDH 25,000, PDL 24,800 and an open of 25,100, both frozen zones can produce either a CE or a PE after noon. Later extremes and stops never change these levels.'],
  ['D · Entry and zone rules',['Trading window','Zone width','CE entry','PE entry','Initial SL','Confirmation'],[
    ['09:15–09:20 outside',morning,'+'+c.accelerated+'%','−'+c.accelerated+'%','Adverse extreme','Touch then cross'],
    ['09:15–09:20 inside',morning,'Above upper','Below lower','Opposite edge','Immediate'],
    ['09:20–10:15',morning,'Above upper','Below lower','Opposite edge','Immediate'],
    ['10:15–14:00',late,'Green above upper','Red below lower','Opposite edge','Completed five-minute bar then executable tick'],
    ['From 14:00','—','Closed','Closed','Manage open trades','No new entries']],
    'At 25,000 the morning range is 24,962.50–25,037.50 and the reduced range is 24,967.50–25,032.50. Accelerated triggers are 24,988.75 and 25,011.25. Either side can break from either reference type. Contraction alone never triggers an entry.'],
  ['E · Stop-loss and dynamic protection',['Mechanism','Qualification','CE SL','PE SL','Timing'],[
    ['Initial','Standard breakout','Lower edge','Upper edge','Entry'],
    ['Opening extreme','Accelerated entry','Observed low','Observed high','Before 09:20'],
    ['Extended','Extreme beyond '+c.extreme+'%',c.fraction*100+'% toward low',c.fraction*100+'% toward high','Opening entry'],
    ['Temporary','Stop within 60 minutes and prior boundary candle','Adverse low','Adverse high','Re-entry'],
    ['O1 reference','All six close favourably outside','Reference','Reference','First six full bars once'],
    ['O1 inside','Any close inside','Reduced lower','Reduced upper','Same evaluation'],
    ['V2','After favourable movement, six consecutive bodies overlap zone','Reduced lower','Reduced upper','Rolling five-minute bars'],
    ['Temporary expiry','After '+c.duration/60000+' minutes','Higher of permanent and lower edge','Lower of permanent and upper edge','First eligible tick']],
    'C6-R3 uses yesterday’s candles. O1 and V2 use completed bars after the fill. Permanent changes only tighten. A tighter temporary stop stays active until expiry, when protection can return to the best permanent or normal stop.'],
  ['F · SL count and re-entry',...tables[4].slice(1),
    'Count stops on confirmed exits. Up to three before noon and one after noon plus one unused morning stop, at most four daily. After a stop, require a fresh inside tick, then an immediate full breakout on either side without another centre touch or close confirmation. For a quick stop use the last completed boundary-intersecting candle before the stop candle.'],
  ['G · F7 volatility filter',...tables[1].slice(1),
    'Average (high − low) ÷ open × 100 over five completed daily candles. Apply only to the first signal. Missing data blocks entries.'],
  ['H · L11 premium protection',['Session after expiry','Activation','Protected profit','Exit condition'],[
    ...c.locks.map(([gain,floor],i)=>[i+1,gain+'%',floor+'%','Premium at or below floor']),
    ['Expiry or other','None','None','Index and manual exits remain active']],
    'With a ₹100 entry in session one, reaching ₹150 activates a ₹110 floor.'],
  ['I · Capital management and live controls',['Setting','Behaviour'],[
    ['Starting capital','₹'+c.startingCapital.toLocaleString('en-IN')+' · paper balance carries forward'],
    ['Sizing',lotRule],
    ['Maximum',c.maxLots+' lots subject to contract size, available margin, realised capital, protected ask and charges'],
    ['AUTO','Live entry requires AUTO and broker checks. Paper uses simulated funds.'],
    ['HOLD','Unavailable for F7'],['SELL','Confirmed app or Kite exit at a loss or breakeven uses one SL if NIFTY moved at least halfway from entry toward the initial stop. Otherwise keep the allowance. Require a fresh zone visit and breakout. Profit or unverified exit ends trading for the day.'],
    ['Termination','Positive gross realised profit ends trading. Square off at '+c.squareOffTime+' IST.']]]
]
