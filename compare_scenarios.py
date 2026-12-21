import pandas as pd
import numpy as np
import os
from collections import defaultdict

DATA_PATH = "E:/tradinghelp/src/historicaldata/OptionsData_Order127_Part3_of_3_NIFTY_Options_2026/NIFTY/OPT_1min/"
CAPITAL = 100_000
LOT_SIZE = 75
SL_INDEX_POINTS = 25
STRIKE_INTERVAL = 50
MAX_SLS_PER_DAY = 3

SCENARIOS = [
    {"label": "No limits (original)", "loss_cap": None,   "profit_target": None},
    {"label": "Cap -10% / Win +10%",  "loss_cap": 10_000, "profit_target": 10_000},
    {"label": "Cap -10% / Win +20%",  "loss_cap": 10_000, "profit_target": 20_000},
    {"label": "Cap -10% / Win +30%",  "loss_cap": 10_000, "profit_target": 30_000},
]

MONTH_NAMES = {
    "2026-01": "January", "2026-02": "February", "2026-03": "March",
    "2026-04": "April",   "2026-05": "May",       "2026-06": "June",
    "2026-07": "July",    "2026-08": "August",    "2026-09": "September",
}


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


def simulate_day(df, trade_date, loss_cap, profit_target):
    """
    loss_cap: stop if total MTM P&L drops below -loss_cap (e.g. 10000 means stop at -10k)
    profit_target: stop if total MTM P&L reaches +profit_target
    Both None = run uncapped until EOD or 3 SLs
    """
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
    post_spot = spot[
        (spot.index >= td.replace(hour=9, minute=30)) &
        (spot.index <= td.replace(hour=15, minute=29))
    ]
    if post_spot.empty:
        return {"date": trade_date, "daily_pnl": 0, "trades": 0, "sls": 0,
                "hit_loss_cap": False, "hit_profit_target": False}

    n_sl = 0
    daily_pnl = 0.0
    remaining_cap = CAPITAL
    in_position = False
    position = None
    n_trades = 0
    hit_loss_cap = False
    hit_profit_target = False
    prev_spot = or_spot.iloc[-1]
    ts_list = list(post_spot.index)

    for i, ts in enumerate(ts_list):
        curr_spot = post_spot[ts]
        is_last = i == len(ts_list) - 1

        # --- MTM check (only relevant when caps are active) ---
        if in_position and (loss_cap is not None or profit_target is not None):
            curr_opt = get_price(ts, position["type"], position["strike"])
            if curr_opt is None:
                curr_opt = position["entry_price"]
            open_mtm = (curr_opt - position["entry_price"]) * position["lots"] * LOT_SIZE
            total_pnl = daily_pnl + open_mtm

            cap_exit = False
            if loss_cap is not None and total_pnl <= -loss_cap:
                cap_exit = True
                hit_loss_cap = True
            elif profit_target is not None and total_pnl >= profit_target:
                cap_exit = True
                hit_profit_target = True

            if cap_exit:
                # Exit at current price
                xp = curr_opt
                trade_pnl = (xp - position["entry_price"]) * position["lots"] * LOT_SIZE
                daily_pnl += trade_pnl
                in_position = False
                position = None
                break  # stop trading for the day

        # --- Index SL / EOD exit ---
        if in_position:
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

                # After closing, check daily caps before allowing re-entry
                if not is_last:
                    if loss_cap is not None and daily_pnl <= -loss_cap:
                        hit_loss_cap = True
                        break
                    if profit_target is not None and daily_pnl >= profit_target:
                        hit_profit_target = True
                        break

        # --- New entry ---
        elif not in_position and n_sl < MAX_SLS_PER_DAY:
            # Don't enter if caps already breached
            if (loss_cap is not None and daily_pnl <= -loss_cap):
                break
            if (profit_target is not None and daily_pnl >= profit_target):
                break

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
                        position = {"type": signal, "strike": strike, "entry_price": ep,
                                    "lots": lots, "sl_level": sl_level}

        prev_spot = curr_spot

    return {
        "date": trade_date,
        "daily_pnl": daily_pnl,
        "trades": n_trades,
        "sls": n_sl,
        "hit_loss_cap": hit_loss_cap,
        "hit_profit_target": hit_profit_target,
    }


# ── Run all scenarios ─────────────────────────────────────────────────────────
day_to_file = build_file_index()
print(f"Trading days: {len(day_to_file)}  |  Running {len(SCENARIOS)} scenarios...\n")

all_results = {}
for sc in SCENARIOS:
    results = []
    for trade_date, filename in sorted(day_to_file.items()):
        try:
            df = load_normalize(DATA_PATH + filename)
            r = simulate_day(df, trade_date, sc["loss_cap"], sc["profit_target"])
            if r:
                r["month"] = str(pd.Timestamp(trade_date).to_period("M"))
                results.append(r)
        except Exception:
            pass
    all_results[sc["label"]] = pd.DataFrame(results)
    print(f"  Done: {sc['label']}")

# ── Print comparison ──────────────────────────────────────────────────────────
months = [f"2026-{m:02d}" for m in range(1, 10)]

print()
print("=" * 110)
print("MONTH-WISE NET P&L COMPARISON  (Rs.)")
print("=" * 110)
header = f"{'Month':<11}" + "".join(f"  {sc['label']:>26}" for sc in SCENARIOS)
print(header)
print("-" * 110)

totals = {sc["label"]: 0 for sc in SCENARIOS}
for m in months:
    mname = MONTH_NAMES.get(m, m)
    row = f"{mname:<11}"
    for sc in SCENARIOS:
        df_m = all_results[sc["label"]]
        df_m2 = df_m[df_m["month"] == m]
        net = df_m2["daily_pnl"].sum()
        totals[sc["label"]] += net
        sign = "+" if net >= 0 else ""
        row += f"  {sign}{net:>25,.0f}"
    print(row)

print("-" * 110)
row = f"{'TOTAL':<11}"
for sc in SCENARIOS:
    t = totals[sc["label"]]
    sign = "+" if t >= 0 else ""
    row += f"  {sign}{t:>25,.0f}"
print(row)
print("=" * 110)

# ── Detailed stats per scenario ───────────────────────────────────────────────
print()
print("=" * 110)
print("SCENARIO STATISTICS  (all 185 days)")
print("=" * 110)

stat_labels = [
    ("Total Net P&L (Rs.)",       lambda df: f"{df['daily_pnl'].sum():+,.0f}"),
    ("Avg daily P&L (Rs.)",       lambda df: f"{df['daily_pnl'].mean():+,.0f}"),
    ("Win days",                  lambda df: f"{(df['daily_pnl'] > 0).sum()}"),
    ("Loss days",                 lambda df: f"{(df['daily_pnl'] < 0).sum()}"),
    ("Days >= +10% (Rs.10k)",     lambda df: f"{(df['daily_pnl'] >= 10_000).sum()}"),
    ("Days >= +20% (Rs.20k)",     lambda df: f"{(df['daily_pnl'] >= 20_000).sum()}"),
    ("Days >= +30% (Rs.30k)",     lambda df: f"{(df['daily_pnl'] >= 30_000).sum()}"),
    ("Days loss cap hit",         lambda df: f"{df['hit_loss_cap'].sum()}"),
    ("Days profit target hit",    lambda df: f"{df['hit_profit_target'].sum()}"),
    ("Best day (Rs.)",            lambda df: f"{df['daily_pnl'].max():+,.0f}"),
    ("Worst day (Rs.)",           lambda df: f"{df['daily_pnl'].min():+,.0f}"),
    ("Avg trades/day",            lambda df: f"{df['trades'].mean():.1f}"),
]

print(f"{'Metric':<30}" + "".join(f"  {sc['label']:>26}" for sc in SCENARIOS))
print("-" * 110)
for label, fn in stat_labels:
    row = f"{label:<30}"
    for sc in SCENARIOS:
        row += f"  {fn(all_results[sc['label']]):>26}"
    print(row)

print("=" * 110)
print()
print("Note: 'Days loss cap hit' and 'Days profit target hit' are 0 for 'No limits' scenario by design.")
