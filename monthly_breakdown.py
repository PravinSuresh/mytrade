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
    df = pd.read_parquet(filepath)
    if "timestamp" in df.columns:
        df["timestamp"] = pd.to_datetime(df["timestamp"])
        df["strike"] = df["strike"].astype(int)
    else:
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
    ce_df = df[df["option_type"] == "CE"][["timestamp", "strike", "close"]].rename(columns={"close": "ce"})
    pe_df = df[df["option_type"] == "PE"][["timestamp", "strike", "close"]].rename(columns={"close": "pe"})
    merged = ce_df.merge(pe_df, on=["timestamp", "strike"])
    merged["syn"] = merged["strike"] + merged["ce"] - merged["pe"]
    spot = merged.groupby("timestamp")["syn"].median()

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

    or_start = td.replace(hour=9, minute=15)
    or_end = td.replace(hour=9, minute=29)
    or_spot = spot[(spot.index >= or_start) & (spot.index <= or_end)]
    if len(or_spot) < 10:
        return None

    orh = or_spot.max()
    orl = or_spot.min()
    post_spot = spot[(spot.index >= td.replace(hour=9, minute=30)) & (spot.index <= td.replace(hour=15, minute=29))]
    if post_spot.empty:
        return {"date": trade_date, "daily_pnl": 0, "trades": 0, "sls": 0}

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

    return {"date": trade_date, "daily_pnl": daily_pnl, "trades": n_trades, "sls": n_sl}


day_to_file = build_file_index()
daily_results = []
for trade_date, filename in sorted(day_to_file.items()):
    try:
        df = load_normalize(DATA_PATH + filename)
        result = simulate_day(df, trade_date)
        if result:
            daily_results.append(result)
    except Exception:
        pass

df_res = pd.DataFrame(daily_results)
df_res["date_dt"] = pd.to_datetime(df_res["date"])
df_res["month"] = df_res["date_dt"].dt.to_period("M")

MONTH_NAMES = {
    "2026-01": "January", "2026-02": "February", "2026-03": "March",
    "2026-04": "April",   "2026-05": "May",       "2026-06": "June",
    "2026-07": "July",    "2026-08": "August",    "2026-09": "September",
}

monthly = df_res.groupby("month").agg(
    days=("daily_pnl", "count"),
    profit_days=("daily_pnl", lambda x: (x > 0).sum()),
    loss_days=("daily_pnl", lambda x: (x < 0).sum()),
    net_pnl=("daily_pnl", "sum"),
    avg_pnl=("daily_pnl", "mean"),
    best_day=("daily_pnl", "max"),
    worst_day=("daily_pnl", "min"),
    days_10pct=("daily_pnl", lambda x: (x >= 10000).sum()),
    days_20pct=("daily_pnl", lambda x: (x >= 20000).sum()),
    days_30pct=("daily_pnl", lambda x: (x >= 30000).sum()),
).reset_index()

print()
print("=" * 100)
print("MONTH-WISE BREAKDOWN  |  ORH/ORL Strategy  |  Jan-Sep 2026")
print("=" * 100)
hdr = f"{'Month':<11} {'Days':>5} {'Win':>5} {'Loss':>5}  {'Net P&L (Rs.)':>15}  {'Avg/Day':>11}  {'Best Day':>11}  {'Worst Day':>12}  >=10% >=20% >=30%"
print(hdr)
print("-" * 100)

cumulative = 0
for _, r in monthly.iterrows():
    cumulative += r["net_pnl"]
    month_str = MONTH_NAMES.get(str(r["month"]), str(r["month"]))
    sign = "+" if r["net_pnl"] >= 0 else ""
    cum_sign = "+" if cumulative >= 0 else ""
    print(
        f"{month_str:<11} {r['days']:>5} {r['profit_days']:>5} {r['loss_days']:>5}  "
        f"{sign}{r['net_pnl']:>14,.0f}  "
        f"{r['avg_pnl']:>+11,.0f}  "
        f"{r['best_day']:>+11,.0f}  "
        f"{r['worst_day']:>+12,.0f}  "
        f"{r['days_10pct']:>5} {r['days_20pct']:>5} {r['days_30pct']:>5}"
    )

print("-" * 100)
tot_pnl = monthly["net_pnl"].sum()
sign = "+" if tot_pnl >= 0 else ""
print(
    f"{'TOTAL':<11} {monthly['days'].sum():>5} {monthly['profit_days'].sum():>5} {monthly['loss_days'].sum():>5}  "
    f"{sign}{tot_pnl:>14,.0f}  "
    f"{'':>11}  {'':>11}  {'':>12}  "
    f"{monthly['days_10pct'].sum():>5} {monthly['days_20pct'].sum():>5} {monthly['days_30pct'].sum():>5}"
)
print("=" * 100)
print()
print("Columns: Days = trading days | Win/Loss = profit/loss days | Net P&L = sum of daily P&L")
print("         >=10%/20%/30% = days where daily gain exceeded Rs.10k/20k/30k")
