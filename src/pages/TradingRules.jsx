import './TradingRules.css'

const SECTIONS = [
  {
    id: 'watchlist',
    title: 'Watchlist Appearance',
    subtitle: 'All conditions must be true simultaneously for a stock to appear in the watchlist',
    rules: [
      {
        tag: 'TIME',
        tagClass: 'tag--time',
        title: 'Trading window active',
        detail: 'Monday–Friday, 9:15 AM – 3:00 PM IST, excluding NSE market holidays. Outside this window the watchlist is hidden entirely.',
      },
      {
        tag: 'DATA',
        tagClass: 'tag--data',
        title: 'At least 20 five-minute candles available',
        detail: 'The MA20 calculation requires a minimum of 20 completed 5-minute bars for the current trading session. Stocks without sufficient data are excluded.',
      },
      {
        tag: 'PROXIMITY',
        tagClass: 'tag--prox',
        title: 'LTP within ±0.75% of MA20',
        detail: 'The stock\'s live price must be no more than 0.75% away (above or below) from the 20-period simple moving average of 5-minute closes. This ensures the stock is actionable near the MA, not extended.',
        formula: '|LTP − MA20| / MA20 × 100 ≤ 0.75%',
      },
      {
        tag: 'TREND',
        tagClass: 'tag--trend',
        title: 'Clear bullish or bearish trend — all sub-conditions required',
        detail: null,
        subRules: [
          {
            label: 'Bullish trend',
            items: [
              'MA20 > MA55 — short-term average above long-term average (uptrend structure)',
              'Last 2 candles both close above MA20. A single candle closing below is tolerated — if the next 2+ consecutive candles have BOTH open and close above MA20 the stock recovers eligibility. However, if any candle body (open or close) crosses below MA20 within the next 1 hour after recovery, the stock is permanently excluded for the rest of the day.',
              'If 2 or more consecutive candles have their open or close below MA20, the stock is permanently removed from the watchlist for the rest of the day — a single crossing candle is tolerated (wicks are ignored)',
              'Current close must exceed the highest closing price of the last 4 candles. If it does not, the stock exits the watchlist and can only re-enter after the price makes a new day\'s high, followed by 4 consecutive candles each closing higher than the previous.',
              'Close above the higher of the opening candle\'s open and close — body breakout above first candle',
              'Price movement (Path A): close ≥ 1.4% above previous day\'s close',
              'Price movement (Path B, alternate): close ≥ 1% above previous day\'s close AND the last 3 five-minute candles are all green with each successive candle having a higher close AND higher open than the one before',
            ],
          },
          {
            label: 'Bearish trend',
            items: [
              'MA20 < MA55 — short-term average below long-term average (downtrend structure)',
              'Last 2 candles both close below MA20. A single candle closing above is tolerated — if the next 2+ consecutive candles have BOTH open and close below MA20 the stock recovers eligibility. However, if any candle body (open or close) crosses above MA20 within the next 1 hour after recovery, the stock is permanently excluded for the rest of the day.',
              'If 2 or more consecutive candles have their open or close above MA20, the stock is permanently removed from the watchlist for the rest of the day — a single crossing candle is tolerated (wicks are ignored)',
              'Current close must be below the lowest closing price of the last 4 candles. If it is not, the stock exits the watchlist and can only re-enter after the price makes a new day\'s low, followed by 4 consecutive candles each closing lower than the previous.',
              'Close below the lower of the opening candle\'s open and close — body breakout below first candle',
              'Price movement (Path A): close ≥ 1.4% below previous day\'s close',
              'Price movement (Path B, alternate): close ≥ 1% below previous day\'s close AND the last 3 five-minute candles are all red with each successive candle having a lower close AND lower open than the one before',
            ],
          },
        ],
      },
      {
        tag: 'WHIPSAW',
        tagClass: 'tag--whip',
        title: 'At most 1 confirmed MA20 side-reversal today',
        detail: 'Counts how many times the stock has definitively flipped from one side of the MA20 to the other during today\'s session. A "confirmed" reversal requires 3+ consecutive candles fully on the new side (touching candles are ignored). Stocks with 2 or more reversals are choppy and filtered out.',
        formula: 'ma20Crosses ≤ 1',
      },
      {
        tag: 'STICKY',
        tagClass: 'tag--sticky',
        title: '10-minute hold: stays in the watchlist once it has qualified for 10 minutes',
        detail: 'If a stock continuously meets all the above conditions for 10 minutes, it becomes "sticky." After that, it stays visible even if the price moves beyond ±0.75% from MA20 (i.e., it starts trending in the signal direction). This prevents the stock from disappearing from the list just as it starts to move. Sticky stocks are marked with a HELD badge.',
        formula: 'sticky = entryTime exists and (now − entryTime) ≥ 10 min',
      },
      {
        tag: 'REVERSAL EXIT',
        tagClass: 'tag--whip',
        title: 'Sticky stock removed when price crosses MA20 to the wrong side by >0.1%',
        detail: 'A sticky stock is removed from the watchlist if the trend reverses: for a bullish stock, the price must drop more than 0.1% below MA20; for a bearish stock, the price must rise more than 0.1% above MA20. Exception: if there is an active option trade for that stock, it remains visible until the trade is closed.',
        subRules: [
          {
            label: 'Bullish reversal (remove)',
            items: [
              '(LTP − MA20) / MA20 < −0.1%',
              'Price has crossed below MA20 by more than 0.1%',
              'Unless a CE option trade is currently active for this stock',
            ],
          },
          {
            label: 'Bearish reversal (remove)',
            items: [
              '(LTP − MA20) / MA20 > +0.1%',
              'Price has crossed above MA20 by more than 0.1%',
              'Unless a PE option trade is currently active for this stock',
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'sorting',
    title: 'Watchlist Order',
    subtitle: null,
    rules: [
      {
        tag: 'SORT',
        tagClass: 'tag--sort',
        title: 'Sorted by proximity to MA20 (closest first)',
        detail: 'Stocks that qualify are ranked by how close their LTP is to the MA20 as a percentage. The stock nearest to the MA appears at the top — it is the most likely to react off the level.',
        formula: 'rank = |LTP − MA20| / MA20 (ascending)',
      },
    ],
  },
  {
    id: 'pullback',
    title: 'Pullback Detection',
    subtitle: 'A counter-trend move detected within a watchlist stock that sets up the entry',
    rules: [
      {
        tag: 'BULL PB',
        tagClass: 'tag--trend',
        title: 'Bullish pullback starts when (after at least one green candle):',
        detail: null,
        subRules: [
          {
            label: 'Either trigger',
            items: [
              'A red candle forms (close < open)',
              'A green candle closes below the previous green candle\'s close',
            ],
          },
        ],
      },
      {
        tag: 'BEAR PB',
        tagClass: 'tag--loss',
        title: 'Bearish pullback starts when (after at least one red candle):',
        detail: null,
        subRules: [
          {
            label: 'Either trigger',
            items: [
              'A green candle forms (close > open)',
              'A red candle closes above the previous red candle\'s close',
            ],
          },
        ],
      },
      {
        tag: 'CANCEL',
        tagClass: 'tag--whip',
        title: 'Pullback is cancelled if',
        detail: null,
        subRules: [
          {
            label: 'Bull pullback cancellation',
            items: [
              'A candle closes more than 0.2% below MA20',
              '3 or more consecutive red candles all close fully below MA20',
            ],
          },
          {
            label: 'Bear pullback cancellation (mirror)',
            items: [
              'A candle closes more than 0.2% above MA20',
              '3 or more consecutive green candles all close fully above MA20',
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'buy-signal',
    title: 'BUY Signal Trigger',
    subtitle: 'Candle-close-based — fires when the pullback resolution conditions are met',
    rules: [
      {
        tag: 'BULL BUY',
        tagClass: 'tag--trend',
        title: 'Bullish BUY signal — either condition:',
        detail: null,
        subRules: [
          {
            label: 'Condition 1 — breakout candle',
            items: [
              'A green candle closes above the trigger candle\'s open (if the trigger candle was red)',
              'A green candle closes above the trigger candle\'s close (if the trigger candle was green)',
            ],
          },
          {
            label: 'Condition 2 — momentum confirmation',
            items: [
              '2 or more consecutive green candles with higher highs form during the pullback',
              'The second green candle\'s close falls between the trigger candle\'s open and close (inside its body)',
            ],
          },
        ],
      },
      {
        tag: 'BEAR BUY',
        tagClass: 'tag--loss',
        title: 'Bearish SELL signal — mirror of bullish:',
        detail: null,
        subRules: [
          {
            label: 'Condition 1 — breakdown candle',
            items: [
              'A red candle closes below the trigger candle\'s open (if the trigger candle was green)',
              'A red candle closes below the trigger candle\'s close (if the trigger candle was red)',
            ],
          },
          {
            label: 'Condition 2 — momentum confirmation',
            items: [
              '2 or more consecutive red candles with lower lows form during the pullback',
              'The second red candle\'s close falls between the trigger candle\'s open and close (inside its body)',
            ],
          },
        ],
      },
      {
        tag: 'MUTE',
        tagClass: 'tag--one',
        title: 'TTS alarm is muted for stocks with an active trade',
        detail: 'The stock name is spoken 5 times via TTS when a BUY signal fires. This is suppressed if the stock already has an open option position — the signal still shows visually but makes no sound.',
      },
    ],
  },
  {
    id: 'buy',
    title: 'BUY Button Eligibility',
    subtitle: 'All conditions must be met for the BUY button to be enabled',
    rules: [
      {
        tag: 'TRADE COUNT',
        tagClass: 'tag--count',
        title: 'Fewer than 3 trades completed today',
        detail: 'Maximum 3 trades per day (confirmed by Zerodha order history where available, otherwise app-tracked). This includes manual trades placed directly in Zerodha.',
      },
      {
        tag: 'LOSS LIMIT',
        tagClass: 'tag--loss',
        title: 'App daily loss below 3% of available funds',
        detail: 'The running P&L tracked by the app must not have reached −3% of your available capital. Calculated as net exit P&L across all trades today.',
        formula: 'netPnlToday > −(funds × 0.03)',
      },
      {
        tag: 'ZK LOSS',
        tagClass: 'tag--loss',
        title: 'Zerodha account loss below 5% of funds',
        detail: 'Zerodha\'s reported day P&L (including all manual trades and positions) must not have reached −5% of available capital. Checked every 2 seconds via live position data.',
        formula: 'zkDayNetPnl > −(funds × 0.05)',
      },
      {
        tag: 'ONE TRADE',
        tagClass: 'tag--one',
        title: 'No other trade active simultaneously',
        detail: 'Only one open position is allowed at a time. The BUY button on all other watchlist rows is disabled while any row has an active trade.',
      },
      {
        tag: 'OPTIONS',
        tagClass: 'tag--data',
        title: 'Option chain data available',
        detail: 'Current OTM1 option premium, strike, and tradingsymbol must be loaded. Lot size must be non-zero. If the options API has not returned data yet, the button stays disabled.',
      },
      {
        tag: 'NO DUPE',
        tagClass: 'tag--dupe',
        title: 'No open Zerodha position for the same underlying',
        detail: 'Checked live against Zerodha positions immediately before placing the order. Prevents a double-buy if the app state is momentarily stale (up to 2s sync lag).',
      },
      {
        tag: 'MARKET',
        tagClass: 'tag--time',
        title: 'Market is open (9:15 AM – 3:29 PM IST)',
        detail: 'Standard NSE trading session. The BUY button is disabled outside market hours regardless of other conditions.',
      },
    ],
  },
  {
    id: 'options',
    title: 'Which Option Is Traded',
    subtitle: null,
    rules: [
      {
        tag: 'CE / PE',
        tagClass: 'tag--trend',
        title: 'Bullish trend → OTM1 Call (CE) · Bearish trend → OTM1 Put (PE)',
        detail: 'The app always trades the first out-of-the-money strike in the direction of the signal. CE for a bullish setup (price rising above MA20), PE for a bearish setup (price falling below MA20). NFO exchange, NRML product.',
      },
      {
        tag: 'LOTS',
        tagClass: 'tag--count',
        title: 'Lot size determined by your chosen capital allocation',
        detail: 'You pick a capital percentage per trade (5%, 10%, 15%, 25%) or fixed 1-lot. The app calculates the maximum whole number of lots that fit within that allocation at the current premium.',
        formula: 'lots = floor(funds × pct% / (premium × lotSize))',
      },
    ],
  },
  {
    id: 'exit',
    title: 'Automatic Exit Rules',
    subtitle: null,
    rules: [
      {
        tag: '+80% TARGET',
        tagClass: 'tag--trail',
        title: 'Auto-sell when option premium gains 80% from buy price',
        detail: 'If the live premium reaches 1.80× the buy price (80% gain), a sell order is placed automatically. This is the only automated exit — no stop-loss orders are placed.',
        formula: 'curPremium ≥ buyPremium × 1.80 → SELL',
      },
    ],
  },
  {
    id: 'autoclose',
    title: 'Time-Based Auto-Close',
    subtitle: null,
    rules: [
      {
        tag: '3 PM',
        tagClass: 'tag--time',
        title: 'All open trades auto-closed at 3:00 PM IST',
        detail: 'Any position still open at 3:00 PM is automatically sold to avoid being held into the closing auction. A sell order is sent to Zerodha and retried every second (up to 5 attempts) until the position confirms as closed.',
      },
      {
        tag: 'ZK SYNC',
        tagClass: 'tag--zk',
        title: 'Position detected as closed by Zerodha → app syncs within 2s',
        detail: 'If you close a position manually in Zerodha, the app detects the quantity drop to 0 within 2 seconds and updates its state. The actual fill price from the order is used for P&L, not the cached LTP.',
      },
    ],
  },
]

export default function TradingRules() {
  return (
    <div className="rules">
      <div className="rules__header">
        <h1 className="rules__title">Trading Rules</h1>
        <p className="rules__sub">How stocks qualify for the watchlist and how trades are managed</p>
      </div>

      {SECTIONS.map(section => (
        <section key={section.id} className="rules__section">
          <div className="rules__section-header">
            <h2 className="rules__section-title">{section.title}</h2>
            {section.subtitle && <p className="rules__section-sub">{section.subtitle}</p>}
          </div>

          <div className="rules__cards">
            {section.rules.map((rule, i) => (
              <div key={i} className="rules__card">
                <div className="rules__card-top">
                  <span className={`rules__tag ${rule.tagClass}`}>{rule.tag}</span>
                  <span className="rules__card-title">{rule.title}</span>
                </div>

                {rule.detail && <p className="rules__card-detail">{rule.detail}</p>}

                {rule.formula && (
                  <div className="rules__formula">{rule.formula}</div>
                )}

                {rule.subRules && (
                  <div className="rules__sub-rules">
                    {rule.subRules.map((sub, j) => (
                      <div key={j} className="rules__sub-group">
                        <div className="rules__sub-label">{sub.label}</div>
                        <ul className="rules__sub-list">
                          {sub.items.map((item, k) => (
                            <li key={k}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
