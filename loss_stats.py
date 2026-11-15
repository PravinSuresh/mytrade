import json

with open('backtest_results_2026.json', 'r') as f:
    data = json.load(f)

CAPITAL = 100_000
CAP = 15_000   # trading capital per trade

for label, pct_label in [('sl3_3pct', '3%'), ('sl3_4pct', '4%'), ('sl3_5pct', '5%'),
                          ('sl3_20pct', '20%'), ('sl3_30pct', '30%'),
                          ('dual_sl3_3pct', 'DUAL-SL 3%'), ('dual_sl3_4pct', 'DUAL-SL 4%'), ('dual_sl3_5pct', 'DUAL-SL 5%')]:
    if label not in data:
        print(f'{pct_label}: not in results (re-run analyze_2026.py)')
        continue

    results  = data[label]
    tradeable = [r for r in results if r['day_type'] not in ('no_data', 'no_prev', 'no_trade', 'none')]
    loss_days = [r for r in tradeable if r['pnl'] < 0]
    hit_days  = [r for r in tradeable if r.get('achieved_target')]

    actual_losses   = [r['pnl'] for r in loss_days]
    five_digit      = [p for p in actual_losses if p <= -10_000]
    normal_losses   = [p for p in actual_losses if p > -10_000]

    # Normal avg (actual)
    avg_actual = sum(actual_losses) / len(actual_losses) if actual_losses else 0

    # 5-digit replaced with 0, excluded from count
    avg_zeroed_excl = sum(normal_losses) / len(normal_losses) if normal_losses else 0

    # Overall P&L: replace 5-digit day losses with 0
    pnl_all    = [r['pnl'] for r in tradeable]
    pnl_zeroed = [p if p > -10_000 else 0 for p in pnl_all]
    total_actual = sum(pnl_all)
    total_zeroed = sum(pnl_zeroed)

    print(f'--- {pct_label} target (max 3 SLs, SL=25pts, capital Rs 15,000) ---')
    print(f'  Tradeable days           : {len(tradeable)}')
    print(f'  Days hit {pct_label} target  : {len(hit_days)}')
    print(f'  Loss days (actual)       : {len(loss_days)}')
    print(f'  5-digit losses (>=10k)   : {len(five_digit)}  {sorted([round(p) for p in five_digit])}')
    print(f'  Avg loss (actual)        : Rs {avg_actual:,.0f}  ({avg_actual/CAP*100:.1f}% of Rs 15k)')
    print(f'  Avg loss (5-dig->0, excl): Rs {avg_zeroed_excl:,.0f}  ({avg_zeroed_excl/CAP*100:.1f}% of Rs 15k)  [{len(normal_losses)} days]')
    print(f'  Overall P&L (actual)     : Rs {total_actual:,.0f}  ({total_actual/CAPITAL*100:.1f}% of Rs 1L)')
    print(f'  Overall P&L (5-dig->0)   : Rs {total_zeroed:,.0f}  ({total_zeroed/CAPITAL*100:.1f}% of Rs 1L)')
    print()
