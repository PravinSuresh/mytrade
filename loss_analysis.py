import json

with open('backtest_results_2026.json', 'r') as f:
    data = json.load(f)

CAPITAL = 100_000

for label, pct_label in [('sl3_3pct', '3%'), ('sl3_4pct', '4%'), ('sl3_5pct', '5%')]:
    results = data[label]
    tradeable = [r for r in results if r['day_type'] not in ('no_data', 'no_prev', 'no_trade', 'none')]
    loss_days = [r for r in tradeable if r['pnl'] < 0]

    if not loss_days:
        print(f'{pct_label}: no loss days')
        continue

    worst    = min(loss_days, key=lambda x: x['pnl'])
    avg_loss = sum(r['pnl'] for r in loss_days) / len(loss_days)

    print(f'--- {pct_label} target (max 3 SLs, SL=25pts) ---')
    print(f'  Loss days : {len(loss_days)}')
    print(f'  Avg loss  : Rs {avg_loss:,.0f}  ({avg_loss/CAPITAL*100:.2f}%)')
    print(f'  Max loss  : {worst["date"]} [{worst["day_type"]}]  Rs {worst["pnl"]:,}  ({worst["pnl"]/CAPITAL*100:.1f}%)')
    print()
