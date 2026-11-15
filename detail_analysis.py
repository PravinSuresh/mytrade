"""
Detailed stats for 7% and 8% targets | May-Sep 2026
Comparison: max_sl = 1, 2, 3
Dual SL | Expiry: 10% cap / 20% target | Compounding from Rs 30,000
"""

import analyze_2026 as bt
from collections import defaultdict

day_candles, day_ohlc, day_optlkp, trading_days = bt.load_data_range(
    trade_start='2026-01-01', trade_end='2026-09-30', seed_start='2025-12-01',
)

months_map = defaultdict(list)
for dt in trading_days:
    months_map[dt[:7]].append(dt)
month_keys = sorted(months_map.keys())

DUAL_SL           = True
EXPIRY_CAP_PCT    = 0.10
EXPIRY_TARGET_PCT = 0.20
START_CAP         = 30_000
FOCUS_MONTHS      = ['2026-05','2026-06','2026-07','2026-08','2026-09']

def run_compound(target_pct, max_sl):
    cap = START_CAP
    monthly = []
    for ym in month_keys:
        m_days = months_map[ym]
        res = bt.run_backtest_target(
            day_candles, day_ohlc, day_optlkp, m_days,
            target_pct=target_pct, max_sl=max_sl, dual_sl=DUAL_SL,
            cap_per_trade=cap, expiry_cap_pct=EXPIRY_CAP_PCT,
            expiry_target_pct=EXPIRY_TARGET_PCT,
        )
        tradeable  = [r for r in res if r['day_type'] not in ('no_data','no_prev','no_trade','none')]
        hit_days   = [r for r in tradeable if r.get('achieved_target')]
        loss_days  = [r for r in tradeable if r['pnl'] < 0]
        month_pnl  = sum(r['pnl'] for r in res)
        cap_before = cap
        if month_pnl > 0:
            cap = round(cap + month_pnl * 0.50)

        avg_loss = (sum(r['pnl'] for r in loss_days) / len(loss_days)) if loss_days else 0
        worst    = min(loss_days, key=lambda r: r['pnl']) if loss_days else None
        monthly.append({
            'ym': ym, 'cap_before': cap_before, 'cap_after': cap,
            'tradeable': len(tradeable),
            'hit': len(hit_days), 'loss': len(loss_days),
            'month_pnl': month_pnl, 'avg_loss': avg_loss,
            'worst': worst, 'res': res,
        })
    return monthly

# ── Print per-target, per-max_sl detail for May-Sep ──────────────────────────
for target_pct in [0.07, 0.08]:
    tgt_lbl = f"{int(target_pct*100)}%"
    print()
    print("=" * 90)
    print(f"  TARGET {tgt_lbl}  |  Dual SL  |  Expiry 10%/20%  |  Compounding from Rs {START_CAP:,}")
    print("=" * 90)

    # Collect results for all three max_sl
    results_by_sl = {}
    for max_sl in [1, 2, 3]:
        results_by_sl[max_sl] = run_compound(target_pct, max_sl)

    for max_sl in [1, 2, 3]:
        monthly = results_by_sl[max_sl]
        print(f"\n  --- Max {max_sl} SL/day ---")
        print(f"  {'Month':8} {'Cap':>9} {'Days':>5} {'Hit':>5} {'Loss':>5} "
              f"{'Month P&L':>11} {'Avg Loss':>10} {'Worst Day':>24}")
        print(f"  {'-'*8} {'-'*9} {'-'*5} {'-'*5} {'-'*5} "
              f"{'-'*11} {'-'*10} {'-'*24}")
        total_pnl = 0
        for m in monthly:
            if m['ym'] not in FOCUS_MONTHS:
                total_pnl += m['month_pnl']
                continue
            total_pnl += m['month_pnl']
            worst_str = (f"{m['worst']['date']} [{m['worst']['day_type']}] Rs {m['worst']['pnl']:,}"
                         if m['worst'] else '—')
            avg_str   = f"Rs {m['avg_loss']:,.0f}" if m['loss'] > 0 else '—'
            sign      = '+' if m['month_pnl'] >= 0 else ''
            print(f"  {m['ym']}  Rs {m['cap_before']:>7,}  {m['tradeable']:>5}  {m['hit']:>5}  {m['loss']:>5}"
                  f"  {sign}Rs {m['month_pnl']:>8,}  {avg_str:>10}  {worst_str}")
        print(f"  Cumul P&L (Jan-Sep): Rs {total_pnl:,}  |  Final cap: Rs {monthly[-1]['cap_after']:,}")

    # Side-by-side comparison for focus months
    print(f"\n  --- Side-by-side: Max 1 / 2 / 3 SLs for {tgt_lbl} target (May–Sep only) ---")
    print(f"  {'Month':8}  {'1SL Hit':>7} {'1SL Loss':>8} {'1SL AvgLoss':>12} {'1SL P&L':>9}"
          f"  {'2SL Hit':>7} {'2SL Loss':>8} {'2SL AvgLoss':>12} {'2SL P&L':>9}"
          f"  {'3SL Hit':>7} {'3SL Loss':>8} {'3SL AvgLoss':>12} {'3SL P&L':>9}")
    print(f"  {'-'*8}  {'-'*7} {'-'*8} {'-'*12} {'-'*9}"
          f"  {'-'*7} {'-'*8} {'-'*12} {'-'*9}"
          f"  {'-'*7} {'-'*8} {'-'*12} {'-'*9}")
    for ym in FOCUS_MONTHS:
        row = f"  {ym}"
        for max_sl in [1, 2, 3]:
            m = next(x for x in results_by_sl[max_sl] if x['ym'] == ym)
            avg_l = f"Rs {m['avg_loss']:,.0f}" if m['loss'] > 0 else '—'
            sign  = '+' if m['month_pnl'] >= 0 else ''
            row += f"  {m['hit']:>7} {m['loss']:>8} {avg_l:>12} {sign}Rs {m['month_pnl']:>6,}"
        print(row)

    # Overall net P&L comparison
    print(f"\n  {'Net P&L':8}", end='')
    for max_sl in [1, 2, 3]:
        total = sum(m['month_pnl'] for m in results_by_sl[max_sl])
        final = results_by_sl[max_sl][-1]['cap_after']
        print(f"  Max{max_sl}SL: Rs {total:,} (cap Rs {final:,})", end='   ')
    print()
