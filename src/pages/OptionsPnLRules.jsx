import { targetModeConfig as ch } from '../../strategies/ch.js'
import './OptionsPnLRules.css'

function Comparison({ title, columns, rows }) {
  return <table>
    <caption>{title}</caption>
    <thead><tr>{columns.map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody>{rows.map(([label, ...values]) => <tr key={label}>
      <th scope="row">{label}</th>
      {values.map((value,i) => <td key={columns[i+1]}>{value}</td>)}
    </tr>)}</tbody>
  </table>
}

function expiryLock(peak) {
  const steps = Math.floor(peak / ch.expiryStep)
  if (!steps) return 'None'
  const lock = steps < 3 ? steps * ch.expiryLockStep : ch.expiryThirdLock + (steps-3) * ch.expiryLockStep
  return '+' + lock + '%'
}

export default function OptionsPnLRules() {
  return <article className="ch-rules">
    <header>
      <span>{ch.strategy} &middot; Live AUTO and paper trading</span>
      <h1>P&amp;L rules</h1>
      <p>All times are IST. Entry windows exclude the end time. The engine requests square-off at <strong>{ch.squareOffTime}</strong>.</p>
    </header>
    <div className="ch-rules__grid">
      <section>
        <Comparison title="Trading windows" columns={['Day','Morning','Afternoon']} rows={[
          ['Non-expiry',<>{ch.marketOpenTime} to {ch.openingStrategyEndTime}<br/>{ch.openingStrategyEndTime} to {ch.levelSelectionCutoff}</>,ch.afternoonSessionStart+' to '+ch.afternoonEntryEnd],
          ['Expiry',ch.marketOpenTime+' to '+ch.afternoonSessionStart,ch.afternoonSessionStart+' to '+ch.expiryEntryEnd],
        ]}/>
        <p>On non-expiry days the two morning windows share {ch.maxSLBeforeNoon} stops. Monitor only from {ch.levelSelectionCutoff} until noon. Expiry trading runs continuously through noon. Breakouts outside a window expire. Open positions keep their protection.</p>
        <h2>Entry levels</h2>
        <p>Watch the previous session high and low. If NIFTY opens outside that range, include untouched daily highs and lows from the past year. The first level touched before {ch.levelSelectionCutoff} sets the zone. A wick counts, an overnight gap does not.</p>
        <p>If no level qualifies by {ch.levelSelectionCutoff}, freeze the morning high and low. On expiry days, use both zones immediately and rebuild them after a stop.</p>
        <p>On non-expiry days, keep watching the previous high and low. The first one touched takes priority unless a frozen zone was already entered after noon. Finish that setup first. After a stop, use the selected previous level or keep the original frozen zones. Require an afternoon zone entry and a fresh breakout before {ch.afternoonEntryEnd}.</p>
        <p>After a zone touch, an upward breakout buys an ATM call (CE). A downward breakout buys an ATM put (PE).</p>
      </section>
      <section>
        <Comparison title="Stop losses" columns={['Entry time','Zone width per side','Spot SL']} rows={[
          ['Before '+ch.openingStrategyEndTime,ch.openingZonePercentage+'%',ch.openingSLPercentage+'%'],
          ['From '+ch.openingStrategyEndTime,ch.regularZonePercentage+'%',ch.regularSLPercentage+'%'],
        ]}/>
        <p>The stop stays fixed below the entry index for calls and above it for puts. A wider zone does not move an existing stop.</p>
        <h2>SL counts and re-entry</h2>
        <p>Allow <strong>{ch.maxSLBeforeNoon} stops before {ch.afternoonSessionStart}</strong> and <strong>{ch.maxSLAfterNoon} from {ch.afternoonSessionStart}</strong>. The exit fill time determines which allowance applies.</p>
        <p>One immediate reversal is possible after a confirmed opening stop before {ch.openingStrategyEndTime}. Otherwise, wait for a return to the zone and a fresh breakout.</p>
        <p>Booking a profit ends expiry trading. On other days, one extra breakout before {ch.openingStrategyEndTime} can use a remaining morning allowance. It counts once on purchase, even if it wins. Trading ends when it closes.</p>
      </section>
      <section>
        <Comparison title="Non-expiry premium gains" columns={['Day','Peak → floor','Book profit']}
          rows={Object.values(ch.weekdays).map(r=>[r.day,r.locks.map(([p,f])=>p+'% → '+f+'%').join(', '),(r.strict?'Above ':'At or above ')+r.target+'%'])}/>
        <Comparison title="Other premium locks" columns={['Peak gain','Non-expiry Tuesday floor','Expiry floor']}
          rows={ch.intermediate.map(([peak,lock])=>['+'+peak+'%','+'+lock+'%',expiryLock(peak)])}/>
        <p>Gains are relative to the entry premium. The highest milestone reached sets the floor. An exit triggers when the premium falls to or below it. The fill price can differ.</p>
        <p>Above +{ch.expiryStep*3}%, the expiry floor rises by {ch.expiryLockStep} percentage points per full {ch.expiryStep}-point gain. Expiry rules take priority on any weekday.</p>
      </section>
      <section>
        <h2>Live controls and sizing</h2>
        <p>Enable AUTO each trading day for live entries. Turning AUTO off blocks new entries and keeps monitoring open positions.</p>
        <p><strong>HOLD</strong> replaces the usual stop and premium locks with an exit on a return to the entry index. Square-off still applies. <strong>SELL</strong> requests an exit.</p>
        <p>Paper trading starts with &#8377;{ch.startingCapital.toLocaleString('en-IN')} and carries realised results forward. Live sizing uses Kite’s net available margin.</p>
        <p>Start with one lot and add one per &#8377;{ch.milestone.toLocaleString('en-IN')}, up to {ch.maxLots} lots. Live orders are reduced to fit the protected price and quantity limit. Broker approval still applies.</p>
      </section>
    </div>
  </article>
}
