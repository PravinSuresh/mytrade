import json

with open('backtest_results_2026.json', 'r') as f:
    data = json.load(f)

TRADING_DAYS = 93
DAYS_PER_MONTH = 21
MONTHS = TRADING_DAYS / DAYS_PER_MONTH   # 4.43 months

def stats(results, cap):
    td       = [r for r in results if r['day_type'] not in ('no_data', 'no_prev', 'no_trade', 'none')]
    hits     = sum(1 for r in td if r.get('achieved_target'))
    losses   = [r for r in td if r['pnl'] < 0]
    total    = sum(r['pnl'] for r in td)
    avg_loss = sum(r['pnl'] for r in losses) / len(losses) if losses else 0
    monthly  = total / MONTHS
    return hits, len(losses), avg_loss, total, monthly

print(f"Period: Jun–Oct 2026  |  {TRADING_DAYS} tradeable days  |  {MONTHS:.2f} months (@ {DAYS_PER_MONTH} days/month)")
print()

# ── Monthly comparison table ─────────────────────────────────────────────────
for section_label, keys_caps in [
    ("25-pt SL  |  Rs 15,000/trade", [
        ('sl1_3pct','3%',1,15000), ('sl1_4pct','4%',1,15000), ('sl1_5pct','5%',1,15000),
        ('sl2_3pct','3%',2,15000), ('sl2_4pct','4%',2,15000), ('sl2_5pct','5%',2,15000),
        ('sl3_3pct','3%',3,15000), ('sl3_4pct','4%',3,15000), ('sl3_5pct','5%',3,15000),
    ]),
    ("Dual SL  |  Rs 15,000/trade", [
        ('dual_sl1_3pct','3%',1,15000), ('dual_sl1_4pct','4%',1,15000), ('dual_sl1_5pct','5%',1,15000),
        ('dual_sl2_3pct','3%',2,15000), ('dual_sl2_4pct','4%',2,15000), ('dual_sl2_5pct','5%',2,15000),
        ('dual_sl3_3pct','3%',3,15000), ('dual_sl3_4pct','4%',3,15000), ('dual_sl3_5pct','5%',3,15000),
    ]),
    ("Dual SL  |  Rs 30,000/trade", [
        ('c30_dual_sl1_3pct','3%',1,30000), ('c30_dual_sl1_4pct','4%',1,30000), ('c30_dual_sl1_5pct','5%',1,30000),
        ('c30_dual_sl2_3pct','3%',2,30000), ('c30_dual_sl2_4pct','4%',2,30000), ('c30_dual_sl2_5pct','5%',2,30000),
        ('c30_dual_sl3_3pct','3%',3,30000), ('c30_dual_sl3_4pct','4%',3,30000), ('c30_dual_sl3_5pct','5%',3,30000),
    ]),
]:
    print("=" * 80)
    print(f"  {section_label}")
    print("=" * 80)
    print(f"  {'Target':6} {'MaxSL':6} {'Hit':>5} {'Loss':>5} {'AvgLoss/Day':>13} {'Total P&L':>12} {'Monthly P&L':>13} {'Monthly%':>9}")
    print(f"  {'-'*6} {'-'*6} {'-'*5} {'-'*5} {'-'*13} {'-'*12} {'-'*13} {'-'*9}")
    for key, pct, msl, cap in keys_caps:
        if key not in data: continue
        hits, n_loss, avg_loss, total, monthly = stats(data[key], cap)
        monthly_pct = monthly / cap * 100   # monthly as % of trading capital
        print(f"  {pct:6} max={msl}  {hits:>5}  {n_loss:>5}  "
              f"Rs {avg_loss:>8,.0f}  Rs {total:>8,.0f}  "
              f"Rs {monthly:>9,.0f}  {monthly_pct:>7.1f}%")
    print()
