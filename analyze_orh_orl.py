import pandas as pd
import numpy as np
import os
from collections import defaultdict

DATA_PATH = "E:/tradinghelp/src/historicaldata/OptionsData_Order127_Part3_of_3_NIFTY_Options_2026/NIFTY/OPT_1min/"
CAPITAL = 100_000
LOT_SIZE = 75
SL_INDEX_POINTS = 25
STRIKE_INTERVAL = 50


def round_to_strike(value):
    return int(round(value / STRIKE_INTERVAL) * STRIKE_INTERVAL)


def load_normalize(filepath):
    """Load parquet and normalize to common schema: timestamp, open, high, low, close, strike, option_type."""
    df = pd.read_parquet(filepath)
    if "timestamp" in df.columns:
        # Standard format
        df["timestamp"] = pd.to_datetime(df["timestamp"])
        df["strike"] = df["strike"].astype(int)
    else:
        # Other format: datetime / right / strike_price
        df = df.rename(columns={"datetime": "timestamp", "right": "option_type", "strike_price": "strike"})
        df["timestamp"] = pd.to_datetime(df["timestamp"])
        df["strike"] = df["strike"].astype(int)
        df["option_type"] = df["option_type"].map({"Call": "CE", "Put": "PE"})
    return df[["timestamp", "open", "high", "low", "close", "strike", "option_type"]]


def build_file_index():
    files = [f for f in os.listdir(DATA_PATH) if f.endswith(".parquet")]
    records = []
    for f in files:
        parts = f.replace(".parquet", "").split("_")
        records.append({"file": f, "trade_date": parts[3], "exp_date": parts[4][3:]})
    df_f = pd.DataFrame(records)
    df_f["trade_dt"] = pd.to_datetime(df_f["trade_date"])
    df_f["exp_dt"] = pd.to_datetime(df_f["exp_date"])
    df_f = df_f[(df_f["trade_dt"] >= "2026-01-01") & (df_f["trade_dt"] <= "2026-09-30")].copy()

    day_to_file = {}
    for td, grp in df_f.groupby("trade_date"):
        td_dt = grp["trade_dt"].iloc[0]
        future = grp[grp["exp_dt"] >= td_dt]
        if not future.empty:
            day_to_file[td] = future.loc[future["exp_dt"].idxmin(), "file"]
    return day_to_file


def simulate_day(df, trade_date):
    td = pd.Timestamp(trade_date)

    # Reconstruct NIFTY spot via put-call parity
    ce_df = df[df["option_type"] == "CE"][["timestamp", "strike", "close"]].rename(columns={"close": "ce"})
    pe_df = df[df["option_type"] == "PE"][["timestamp", "strike", "close"]].rename(columns={"close": "pe"})
    merged = ce_df.merge(pe_df, on=["timestamp", "strike"])
    merged["syn"] = merged["strike"] + merged["ce"] - merged["pe"]
    spot = merged.groupby("timestamp")["syn"].median()

    # Build price lookup
    price_dict = {}
    strikes_by_ts_ot = defaultdict(list)
    for row in df.itertuples(index=False):
        key = (row.timestamp, row.option_type, int(row.strike))
        price_dict[key] = row.close
        strikes_by_ts_ot[(row.timestamp, row.option_type)].append(int(row.strike))

    def get_price(ts, ot, strike):
        v = price_dict.get((ts, ot, strike))
        if v is not None:
            return v
        avail = strikes_by_ts_ot.get((ts, ot), [])
        if not avail:
            return None
        nearest = min(avail, key=lambda s: abs(s - strike))
        return price_dict.get((ts, ot, nearest))

    # Opening Range: 9:15–9:29
    or_start = td.replace(hour=9, minute=15)
    or_end = td.replace(hour=9, minute=29)
    post_start = td.replace(hour=9, minute=30)
    day_end = td.replace(hour=15, minute=29)

    or_spot = spot[(spot.index >= or_start) & (spot.index <= or_end)]
    if len(or_spot) < 10:
        return None

    orh = or_spot.max()
    orl = or_spot.min()

    post_spot = spot[(spot.index >= post_start) & (spot.index <= day_end)]
    if post_spot.empty:
        return {"date": trade_date, "daily_pnl": 0, "trades": 0, "sls": 0, "orh": round(orh, 2), "orl": round(orl, 2), "or_range": round(orh - orl, 2)}

    # Simulate
    n_sl = 0
    daily_pnl = 0.0
    remaining_cap = CAPITAL
    in_position = False
    position = None
    n_trades = 0
    prev_spot = or_spot.iloc[-1]
    ts_list = list(post_spot.index)

    for i, ts in enumerate(ts_list):
        curr_spot = post_spot[ts]
        is_last = i == len(ts_list) - 1

        if not in_position and n_sl < 3:
            signal = None
            entry_ref = None
            if prev_spot <= orh and curr_spot > orh:
                signal = "CE"
                entry_ref = orh
            elif prev_spot >= orl and curr_spot < orl:
                signal = "PE"
                entry_ref = orl

            if signal is not None:
                strike = round_to_strike(entry_ref)
                ep = get_price(ts, signal, strike)
                if ep and ep > 0:
                    lots = int(remaining_cap // (ep * LOT_SIZE))
                    if lots > 0:
                        sl_level = (entry_ref - SL_INDEX_POINTS) if signal == "CE" else (entry_ref + SL_INDEX_POINTS)
                        in_position = True
                        n_trades += 1
                        position = {"type": signal, "strike": strike, "entry_price": ep, "lots": lots, "sl_level": sl_level}

        elif in_position:
            sl_hit = (position["type"] == "CE" and curr_spot <= position["sl_level"]) or \
                     (position["type"] == "PE" and curr_spot >= position["sl_level"])

            if sl_hit or is_last:
                xp = get_price(ts, position["type"], position["strike"])
                if xp is None:
                    xp = max(0.05, position["entry_price"] * 0.3)
                trade_pnl = (xp - position["entry_price"]) * position["lots"] * LOT_SIZE
                daily_pnl += trade_pnl
                remaining_cap = CAPITAL + daily_pnl
                in_position = False
                if sl_hit:
                    n_sl += 1
                position = None

        prev_spot = curr_spot

    return {"date": trade_date, "daily_pnl": daily_pnl, "trades": n_trades, "sls": n_sl,
            "orh": round(orh, 2), "orl": round(orl, 2), "or_range": round(orh - orl, 2)}


# ── Main ──────────────────────────────────────────────────────────────────────
day_to_file = build_file_index()
print(f"Trading days found: {len(day_to_file)}")

daily_results = []
errors = []

for trade_date, filename in sorted(day_to_file.items()):
    filepath = DATA_PATH + filename
    try:
        df = load_normalize(filepath)
        result = simulate_day(df, trade_date)
        if result:
            daily_results.append(result)
    except Exception as e:
        errors.append((trade_date, str(e)))

if errors:
    print(f"\nErrors on {len(errors)} days:")
    for td, e in errors[:5]:
        print(f"  {td}: {e}")

# ── Output ────────────────────────────────────────────────────────────────────
df_res = pd.DataFrame(daily_results).sort_values("date").reset_index(drop=True)

print("\n" + "="*72)
print("DAY-BY-DAY RESULTS")
print("="*72)
print(f"{'Date':<12} {'P&L (Rs.)':>12} {'Trades':>7} {'SLs':>5} {'ORH':>8} {'ORL':>8} {'OR Rng':>7}")
print("-"*72)
for _, r in df_res.iterrows():
    star = ""
    if r["daily_pnl"] >= 30000:
        star = " ***"
    elif r["daily_pnl"] >= 20000:
        star = " **"
    elif r["daily_pnl"] >= 10000:
        star = " *"
    print(f"{r['date']:<12} {r['daily_pnl']:>12,.0f} {r['trades']:>7} {r['sls']:>5} "
          f"{r['orh']:>8.1f} {r['orl']:>8.1f} {r['or_range']:>7.1f}{star}")

total = len(df_res)
trade_days = int((df_res["trades"] > 0).sum())

print("\n" + "="*72)
print("SUMMARY  |  ORH/ORL Strategy  |  Jan-Sep 2026")
print(f"Capital Rs.{CAPITAL:,}  |  Lot {LOT_SIZE}  |  SL +-{SL_INDEX_POINTS} index pts  |  Max 3 SLs/day")
print("="*72)
print(f"Total trading days:            {total}")
print(f"Days with >=1 trade:           {trade_days}")
print(f"Days with no breakout:         {total - trade_days}")
print()

for pct, rupees in [(10, 10_000), (20, 20_000), (30, 30_000)]:
    days = int((df_res["daily_pnl"] >= rupees).sum())
    pct_all = days / total * 100
    pct_tr = days / trade_days * 100 if trade_days else 0
    print(f">={pct}% profit  (>=Rs.{rupees:,}):  {days:3d}/{total}  ({pct_all:.1f}% all days | {pct_tr:.1f}% trade days)")

print()
loss_days = int((df_res["daily_pnl"] < 0).sum())
zero_days = int((df_res["daily_pnl"] == 0).sum())
print(f"Loss days:                     {loss_days}")
print(f"Zero P&L (no trade):           {zero_days}")
print(f"Avg P&L (all days):            Rs.{df_res['daily_pnl'].mean():,.0f}")
print(f"Avg P&L (trade days only):     Rs.{df_res[df_res['trades']>0]['daily_pnl'].mean():,.0f}")
best_i = df_res["daily_pnl"].idxmax()
worst_i = df_res["daily_pnl"].idxmin()
print(f"Best day:                      Rs.{df_res.loc[best_i,'daily_pnl']:,.0f}  ({df_res.loc[best_i,'date']})")
print(f"Worst day:                     Rs.{df_res.loc[worst_i,'daily_pnl']:,.0f}  ({df_res.loc[worst_i,'date']})")
print(f"Avg OR range:                  {df_res['or_range'].mean():.1f} pts")
print(f"Max SLs in a day:              {df_res['sls'].max()}")
