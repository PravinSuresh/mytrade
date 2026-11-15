"""
9% and 10% targets | Jan-Sep 2026 | WITH FCE
Max SL = 1 / 2 / 3 | Dual SL | Expiry 10% cap / 20% target | Compounding from Rs 30,000
FCE: 09:15 candle straddles PDH/PDL → enter; max 2 FCE SLs (independent of main day SLs)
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

def run_compound(target_pct, max_sl, enable_fce=True):
    cap = START_CAP
    monthly = []
    for ym in month_keys:
        m_days = months_map[ym]
        res = bt.run_backtest_target(
            day_candles, day_ohlc, day_optlkp, m_days,
            target_pct=target_pct, max_sl=max_sl, dual_sl=DUAL_SL,
            cap_per_trade=cap, expiry_cap_pct=EXPIRY_CAP_PCT,
            expiry_target_pct=EXPIRY_TARGET_PCT, enable_fce=enable_fce,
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
            'worst': worst,
        })
    return monthly


def fmtcap(v): return f"Rs {v:>9,}"
def fmtpnl(v):
    sign = '+' if v >= 0 else ''
    return f"{sign}Rs {v:>8,}"
def fmtavg(v, has_loss):
    return f"Rs {v:,.0f}" if has_loss else "          —"

SEP = "=" * 110

for target_pct in [0.09, 0.10]:
    tgt_lbl = f"{int(target_pct*100)}%"
    print()
    print(SEP)
    print(f"  TARGET {tgt_lbl}  |  Dual SL  |  FCE ON  |  Expiry 10%/20%  |  Compounding from Rs {START_CAP:,}")
    print(SEP)

    results_by_sl = {}
    for max_sl in [1, 2, 3]:
        print(f"  Running {tgt_lbl} / max {max_sl} SL ...", flush=True)
        results_by_sl[max_sl] = run_compound(target_pct, max_sl, enable_fce=True)

    HDR = f"  {'Month':8} {'Cap':>9} {'Days':>5} {'Hit':>5} {'Loss':>5}  {'Month P&L':>11}  {'New Cap':>9}  {'Avg Loss':>10}  {'Worst Day'}"
    DIV = f"  {'-'*8} {'-'*9} {'-'*5} {'-'*5} {'-'*5}  {'-'*11}  {'-'*9}  {'-'*10}  {'-'*30}"

    for max_sl in [1, 2, 3]:
        monthly = results_by_sl[max_sl]
        print(f"\n  --- Max {max_sl} SL ---")
        print(HDR); print(DIV)
        for m in monthly:
            worst_str = (f"{m['worst']['date']} [{m['worst']['day_type']}] Rs {m['worst']['pnl']:,}"
                         if m['worst'] else "—")
            avg_str   = fmtavg(m['avg_loss'], m['loss'] > 0)
            print(f"  {m['ym']}  {fmtcap(m['cap_before'])}  {m['tradeable']:>5}  {m['hit']:>5}  {m['loss']:>5}  "
                  f"{fmtpnl(m['month_pnl'])}  {fmtcap(m['cap_after'])}  {avg_str:>10}  {worst_str}")
        totals_pnl = sum(m['month_pnl'] for m in monthly)
        total_hit  = sum(m['hit'] for m in monthly)
        total_loss = sum(m['loss'] for m in monthly)
        total_days = sum(m['tradeable'] for m in monthly)
        all_loss_pnl = [m['month_pnl'] for m in monthly if m['loss'] > 0]
        worst_m = min(monthly, key=lambda m: m['worst']['pnl'] if m['worst'] else 0, default=None)
        worst_overall = worst_m['worst'] if worst_m and worst_m['worst'] else None
        worst_str_tot = (f"{worst_overall['date']} [{worst_overall['day_type']}] Rs {worst_overall['pnl']:,}"
                         if worst_overall else "—")
        all_loss_days = []
        for m in monthly:
            if m['loss'] > 0:
                all_loss_days.append(m['avg_loss'] * m['loss'])
        avg_loss_tot = (sum(all_loss_days) / sum(m['loss'] for m in monthly if m['loss'] > 0)) if any(m['loss'] > 0 for m in monthly) else 0
        print(f"  {'TOTAL':8}  {' ':9}  {total_days:>5}  {total_hit:>5}  {total_loss:>5}  "
              f"{fmtpnl(totals_pnl)}  {fmtcap(monthly[-1]['cap_after'])}  {fmtavg(avg_loss_tot, total_loss > 0):>10}  {worst_str_tot}")

    # Side-by-side table
    print(f"\n  --- Side-by-side: Max 1 / 2 / 3 SLs for {tgt_lbl} target (with FCE) ---")
    print(f"  {'Month':8}  {'1SL Hit':>7} {'1SL Loss':>8} {'1SL AvgL':>10} {'1SL P&L':>9}"
          f"  {'2SL Hit':>7} {'2SL Loss':>8} {'2SL AvgL':>10} {'2SL P&L':>9}"
          f"  {'3SL Hit':>7} {'3SL Loss':>8} {'3SL AvgL':>10} {'3SL P&L':>9}")
    print(f"  {'-'*8}  {'-'*7} {'-'*8} {'-'*10} {'-'*9}"
          f"  {'-'*7} {'-'*8} {'-'*10} {'-'*9}"
          f"  {'-'*7} {'-'*8} {'-'*10} {'-'*9}")
    for ym in month_keys:
        row = f"  {ym}"
        for max_sl in [1, 2, 3]:
            m = next(x for x in results_by_sl[max_sl] if x['ym'] == ym)
            avg_l = f"Rs {m['avg_loss']:>8,.0f}" if m['loss'] > 0 else "         —"
            sign  = '+' if m['month_pnl'] >= 0 else ''
            row += f"  {m['hit']:>7} {m['loss']:>8} {avg_l:>10} {sign}Rs {m['month_pnl']:>6,}"
        print(row)
    # Totals row
    row = f"  {'TOTAL':8}"
    for max_sl in [1, 2, 3]:
        total_hit  = sum(m['hit'] for m in results_by_sl[max_sl])
        total_loss = sum(m['loss'] for m in results_by_sl[max_sl])
        total_pnl  = sum(m['month_pnl'] for m in results_by_sl[max_sl])
        loss_sum   = sum(m['avg_loss'] * m['loss'] for m in results_by_sl[max_sl] if m['loss'] > 0)
        loss_cnt   = sum(m['loss'] for m in results_by_sl[max_sl])
        avg_l_tot  = (f"Rs {loss_sum/loss_cnt:>8,.0f}" if loss_cnt > 0 else "         —")
        sign       = '+' if total_pnl >= 0 else ''
        row += f"  {total_hit:>7} {total_loss:>8} {avg_l_tot:>10} {sign}Rs {total_pnl:>6,}"
    print(row)
