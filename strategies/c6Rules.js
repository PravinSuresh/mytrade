// The Options P&L checkbox remains the authority for allocation and premium exits.
export const c6Rules=[
  ['Trading windows',['Time window IST','Zone per side','Entry trigger','Confirmation','Initial stop-loss','Re-entry'],[
    ['09:15–09:20 · inside','0.15%','Cross upper or lower edge','Immediate','Opposite edge','Fresh visit, full breakout'],
    ['09:15–09:20 · outside','0.15%','Touch centre, then cross ±0.045%','Immediate','Observed extreme with 65% adjustment','Fresh visit, full breakout'],
    ['09:20–10:15','0.15%','Cross upper or lower edge','Immediate','Opposite edge','Fresh visit, full breakout'],
    ['10:15–14:00','0.13%','Close beyond edge','Completed green CE or red PE candle','Opposite edge','Immediate full breakout after fresh visit'],
    ['14:00–15:15','0.13%','No entries','Monitor existing positions','Keep active protection','Closed']
  ],'At 25,000 the early edges are 24,962.50 and 25,037.50. Accelerated triggers are 24,988.75 and 25,011.25. From 10:15 the edges are 24,967.50 and 25,032.50. Contraction alone does not move an open stop.'],
  ['Level identification',['Level type','Identification method','Confirmation','Invalidation','Applicable day type'],[
    ['PDH / PDL','Previous completed session high / low','Daily candle','Superseded next session','All'],
    ['C6-R3','Six overlapping candle ranges','0.15% rejection within next six bars','No reaction before deadline or close','Normal'],
    ['SR2 resistance','Strict high above two neighbours each side','Untouched through previous close','Any later high ≥ pivot','Normal'],
    ['SR2 support','Strict low below two neighbours each side','Untouched through previous close','Any later low ≤ pivot','Normal'],
    ['Historical','Prior year daily extremes','No later session traded there','Later range covers price','Gap'],
    ['G3','09:15–10:15 high and low','Available at noon','Prior activation or failed eligibility','Gap'],
    ['Day range','Pre-noon high and low','Zone visit after noon','Previous selection before fallback','Normal']
  ]],
  ['SL mechanisms',['SL type','Activation condition','CE stop-loss','PE stop-loss','Duration or adjustment rule'],[
    ['Initial','Full breakout','Lower edge','Upper edge','Until tightened or exited'],
    ['Opening','Accelerated breakout','Observed low','Observed high','Reduce excess distance as described below'],
    ['O1','Six favourable closes outside','Reference','Reference','First six complete candles only'],
    ['O1 inside','At least one inside close','Lower edge','Upper edge','Tighten only'],
    ['V2','Six consecutive intersecting bodies','24,967.50','25,032.50','Rolling after favourable movement at 25,000'],
    ['Temporary','Early stop and valid prior boundary candle','Candle low','Candle high','Up to 60 minutes, preserve tighter stops']
  ]]
]

export const sr9Sections=[
  ['Strategy overview','Buy one NIFTY ATM call on an upward breakout or put on a downward breakout. Use the nearest available expiry and contract lot size. No simultaneous positions or averaging. All times are IST.'],
  ['PDH and PDL','Use the last completed trading session across weekends and holidays. An open on either boundary is normal.'],
  ['C6-R3 common price rejection','Slide six five-minute candles forward one bar at a time. Include wicks. The maximum low must not exceed the minimum high. From the minimum high require a 0.15% fall for resistance. From the maximum low require a 0.15% rise for support. Either or both can qualify in the next six candles, including a shorter end-of-session window. Later retests are allowed.'],
  ['SR2 untouched swings','Compare a pivot with two completed candles on each side. Equal extremes fail. A single later wick at the pivot disqualifies it through the previous close. Today a touch activates the level. No rejection percentage applies.'],
  ['SR9 selection','Combine both sources strictly inside PDL and PDH. Keep overlapping zones separate and combine provenance at identical prices. Inside an opening zone, arm immediately. Otherwise wait for spot to touch or cross the centre. On simultaneous activation prefer PDH or PDL, then the nearest intermediate to the preceding price, then the lower price. Either direction can trade. AUTO starts a fresh live search while flat before the first trade.'],
  ['G3 gap-day logic','Outside the previous range, monitor PDH, PDL and untouched historical prices. Exclude SR9 intermediates and overnight crossings. Freeze the first hour at 10:15. Keep watching original references until noon. Without an earlier activation, eligible gap days can use either frozen zone. On normal days still strictly inside the range and unselected at 11:30, freeze pre-noon extremes at noon. Entering a fallback zone suffices.'],
  ['F7 low-range filter','Average 100 × (high − low) / open over five prior sessions. Below 0.85%, the first qualifying signal at 09:20–10:15 or 12:00–14:00 skips the day. Other first-entry periods remain eligible. Re-entries are exempt.'],
  ['Entry rules','A zone visit includes either edge. Breakouts must go strictly beyond it. From 10:15 the first entry needs a completed five-minute close above the upper edge and above its open for CE, or below the lower edge and its open for PE. Wicks and dojis fail. Execute on the next available price before 14:00.'],
  ['Initial SL','Use the opposite edge at entry. A single spot tick at or beyond the stop requests an immediate exit, including a wick. Reject stops on the wrong side of entry.'],
  ['Opening 65% adjustment','Use only the observed opening extreme through entry. Beyond 0.35% from the reference retain 65% of that distance. At 25,000 a PE high of 25,100 gives 25,065. A CE low of 24,900 gives 24,935.'],
  ['O1 dynamic SL','Evaluate the first six full five-minute bars starting at or after the fill. Compare each close with its own time-specific zone. Six favourable outside closes tighten to the reference. Any inside close permits tightening to the applicable opposite edge at evaluation. Otherwise retain the stop.'],
  ['V2 rolling SL','After spot first moves favourably beyond entry, count only candles starting afterwards. Each real body must intersect the zone. A wick alone resets the count. Six consecutive intersections tighten to the opposite 0.13% edge. Never undo tighter O1 protection.'],
  ['Temporary re-entry SL','For a stop within 60 minutes use the latest completed trade candle that touched either edge, excluding the stop candle. Use its adverse extreme once, if valid. After 60 minutes revert to the opposite edge or a tighter permanent stop. Keep and log stronger protection if a reset would widen risk.'],
  ['Re-entry conditions','After a confirmed stop keep the selected level. Wait for a fresh inside tick and then an immediate full breakout in either direction. No exact retouch, reversal on exit or five-minute delay. This also applies after 10:15.'],
  ['Exit and square-off','Index stops, authorised manual exits, broker risk controls and mandatory 15:15 square-off remain active. A positive gross exit ends trading even if the day is negative.'],
  ['Daily SL allocation','With the checkbox checked, four confirmed stops share the entire window. Rejected buys consume none. Verified manual losses or breakeven exits count at 50% or more of initial adverse spot risk. Unchecking restores the existing session allowances and premium protection.'],
  ['Lot sizing','Historical estimates start at ₹30,000. One lot below ₹1,00,000, two at ₹1,00,000, three at ₹1,30,000 and one more per ₹30,000 up to 80. Recalculate after losses. Live sizing retains the configured ₹1,00,001 second tier and broker limits. Reduce for cost and charges, skip if one lot is unaffordable.'],
  ['Expiry and non-expiry','Use the same entry window and spot protection on both. With the checkbox checked, premium gains are informational on both.']
]
