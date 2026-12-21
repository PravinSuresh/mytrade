"""
Target Mode (TM) Strategy Backtest — Jan 2026 to Sep 2026

Strategy (from live server implementation):
  Zone:    level ± floor(level × 0.0012)  — 0.12% of level
  Entry:   NIFTY breaks above/below zone → buy ATM CE/PE
  SL:      floor(entrySpot × 0.0013) pts from entrySpot (non-expiry)
  Lock:    single ratchet — 100pt move → SL shifts to entry ± 50pt (non-expiry only)
  Expiry:  exit when livePnl / capital ≤ -25%
  Rules:   max 2 SLs/day → day done; any profitable exit → day done
           after SL, re-entry requires NIFTY returning to zone first
  Timing:  before 10:15 → watch PDH/PDL; after 10:15 (if no touch) → use day H/L

Capital: BASE_CAPITAL = 5,00,000
  Non-expiry: 30% per trade | Expiry: 10% per trade
  LOT_SIZE = 75 (NIFTY lot size as of 2026)

NIFTY spot: reconstructed per-minute from put-call parity (K + CE - PE)
"""

import os
import math
import glob
import pandas as pd
from collections import defaultdict

DATA_2025 = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part2_of_3_NIFTY_Options_2025/NIFTY/OPT_1min/"
DATA_2026 = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part3_of_3_NIFTY_Options_2026/NIFTY/OPT_1min/"

LOT_SIZE     = 75
BASE_CAPITAL = 500_000
STRIKE_INT   = 50


def round_atm(spot):
    return int(round(spot / STRIKE_INT) * STRIKE_INT)


# ── File index ────────────────────────────────────────────────────────────────

def build_day_file_map():
    """Map each trading date -> (folder, filename, nearest-expiry-date)."""
    day_map = {}
    for folder in [DATA_2025, DATA_2026]:
        if not os.path.exists(folder):
            continue
        for f in sorted(os.listdir(folder)):
            if not f.endswith(".parquet"):
                continue
            parts = f.replace(".parquet", "").split("_")
            td, exp = parts[3], parts[4][3:]   # strip "exp" prefix
            day_map.setdefault(td, []).append((exp, folder, f))

    result = {}
    for td, entries in day_map.items():
        entries.sort(key=lambda x: x[0])
        upcoming = [(e, fo, fn) for e, fo, fn in entries if e >= td]
        if upcoming:
            exp, fol, fn = upcoming[0]
            result[td] = (fol, fn, exp)
    return result


# ── Data loaders ──────────────────────────────────────────────────────────────

def _normalise_df(df):
    """Normalise both schema variants to: timestamp, option_type (CE/PE), strike, close."""
    if "datetime" in df.columns:
        # Aug-Sep 2026 schema
        df = df.rename(columns={"datetime": "timestamp", "strike_price": "strike"})
        df["option_type"] = df["right"].map({"Call": "CE", "Put": "PE"})
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df["strike"] = df["strike"].astype(int)
    return df[["timestamp", "option_type", "strike", "close"]]


def load_spot_1min(folder, fname):
    """Reconstruct NIFTY 1-min spot series using put-call parity (K + CE - PE)."""
    df = _normalise_df(pd.read_parquet(folder + fname))
    ce = df[df.option_type == "CE"][["timestamp", "strike", "close"]].rename(columns={"close": "ce"})
    pe = df[df.option_type == "PE"][["timestamp", "strike", "close"]].rename(columns={"close": "pe"})
    merged = ce.merge(pe, on=["timestamp", "strike"])
    merged = merged[(merged["ce"] > 0) & (merged["pe"] > 0)]
    merged["syn"] = merged["strike"] + merged["ce"] - merged["pe"]
    return merged.groupby("timestamp")["syn"].median()


def load_price_dict(folder, fname):
    """Load all option premiums as {(ts, opt_type, strike): close_price}."""
    df = _normalise_df(pd.read_parquet(folder + fname))
    d = {}
    for row in df.itertuples(index=False):
        if row.close > 0:
            d[(row.timestamp, row.option_type, int(row.strike))] = row.close
    return d


def get_opt_price(pd_dict, ts, ot, strike):
    """Look up premium; try ±50/100 strike if ATM is missing."""
    p = pd_dict.get((ts, ot, strike))
    if p:
        return p
    for d in [50, -50, 100, -100]:
        p = pd_dict.get((ts, ot, strike + d))
        if p:
            return p
    return None


# ── Core TM day simulation ────────────────────────────────────────────────────

def simulate_day_tm(trade_date, prev_pdh, prev_pdl, folder, fname, exp_date):
    td        = pd.Timestamp(trade_date)
    is_expiry = (trade_date == exp_date)

    t915  = td.replace(hour=9,  minute=15)
    t1015 = td.replace(hour=10, minute=15)
    t1515 = td.replace(hour=15, minute=15)

    spot_1min  = load_spot_1min(folder, fname)
    price_dict = load_price_dict(folder, fname)

    day_spot = spot_1min[(spot_1min.index >= t915) & (spot_1min.index <= t1515)]
    if len(day_spot) < 20:
        return None

    # Pre-compute PDH/PDL zone widths
    pdh_zone = math.floor(prev_pdh * 0.0012)
    pdl_zone = math.floor(prev_pdl * 0.0012)

    # Phase 5A state
    touched_level  = None
    touched_zone   = None
    post1015_done  = False
    post1015_hi    = None
    post1015_lo    = None
    p_hi_z         = None
    p_lo_z         = None

    # Trade state
    active         = None
    sl_count       = 0
    profit_booked  = False
    wait_reentry   = False
    day_done       = False
    closed_trades  = []

    day_hi = float('-inf')
    day_lo = float('inf')

    for ts, ltp in day_spot.items():
        ltp = float(ltp)
        if day_done:
            break

        if ltp > day_hi: day_hi = ltp
        if ltp < day_lo: day_lo = ltp

        is_eod = (ts >= t1515)

        # ── Phase 5A: snapshot post-10:15 levels ─────────────────────────
        if not post1015_done and ts >= t1015:
            if touched_level is None:
                post1015_done = True
                post1015_hi   = day_hi
                post1015_lo   = day_lo
                p_hi_z        = math.floor(post1015_hi * 0.0012)
                p_lo_z        = math.floor(post1015_lo * 0.0012)

        # ── Phase 5A: watch for first zone touch ──────────────────────────
        if touched_level is None:
            if not post1015_done:
                # Before 10:15: watch PDH / PDL
                if abs(ltp - prev_pdh) <= pdh_zone:
                    touched_level, touched_zone = prev_pdh, pdh_zone
                elif abs(ltp - prev_pdl) <= pdl_zone:
                    touched_level, touched_zone = prev_pdl, pdl_zone
            elif post1015_hi is not None:
                # After 10:15: watch snapshotted day H/L
                if abs(ltp - post1015_hi) <= p_hi_z:
                    touched_level, touched_zone = post1015_hi, p_hi_z
                elif abs(ltp - post1015_lo) <= p_lo_z:
                    touched_level, touched_zone = post1015_lo, p_lo_z

        # ── Manage active position ────────────────────────────────────────
        if active is not None:
            curr_prem = get_opt_price(price_dict, ts, active["type"], active["strike"])
            if curr_prem is None:
                curr_prem = active["entry_prem"]   # stale price fallback

            reason = None

            if not is_expiry:
                # Profit lock ratchet: 100pt favourable → SL to entry ± 50
                fav = (ltp - active["entry_spot"]) if active["type"] == "CE" else (active["entry_spot"] - ltp)
                if fav >= 100 and active["locked_pts"] == 0:
                    active["locked_pts"] = 50
                    active["sl_level"] = (active["entry_spot"] + 50
                                          if active["type"] == "CE"
                                          else active["entry_spot"] - 50)

                if active["type"] == "CE" and ltp <= active["sl_level"]:
                    reason = "sl"
                elif active["type"] == "PE" and ltp >= active["sl_level"]:
                    reason = "sl"
            else:
                # Expiry: 25% of trade capital
                live_pnl = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
                if live_pnl / active["capital"] <= -0.25:
                    reason = "sl"

            if is_eod and reason is None:
                reason = "eod"

            if reason:
                pnl = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
                closed_trades.append({
                    "type":        active["type"],
                    "strike":      active["strike"],
                    "entry_spot":  active["entry_spot"],
                    "entry_prem":  active["entry_prem"],
                    "entry_time":  str(active["entry_time"]),
                    "sl_level":    active["sl_level"],
                    "locked_pts":  active["locked_pts"],
                    "lots":        active["lots"],
                    "capital":     active["capital"],
                    "exit_spot":   round(ltp, 2),
                    "exit_prem":   round(curr_prem, 2),
                    "exit_time":   str(ts),
                    "reason":      reason,
                    "pnl":         round(pnl, 2),
                })
                active = None

                if pnl > 0 and reason != "eod":
                    # Profitable SL hit (ratcheted) → day done
                    profit_booked = True
                    day_done = True
                elif pnl > 0 and reason == "eod":
                    profit_booked = True
                    day_done = True
                elif reason == "sl":
                    sl_count += 1
                    if sl_count >= 2:
                        day_done = True
                    else:
                        wait_reentry = True
                elif reason == "eod":
                    day_done = True

                continue

        if day_done:
            break

        # ── Phase 5B: Entry (simulated AUTO always on) ────────────────────
        if (active is None
                and touched_level is not None
                and not day_done
                and not profit_booked
                and sl_count < 2):

            if wait_reentry:
                # Must come back into zone before next entry
                if abs(ltp - touched_level) <= touched_zone:
                    wait_reentry = False
                continue   # skip entry until zone re-entry confirmed

            opt_type = None
            if ltp > touched_level + touched_zone:
                opt_type = "CE"
            elif ltp < touched_level - touched_zone:
                opt_type = "PE"

            if opt_type:
                strike = round_atm(ltp)
                ep = get_opt_price(price_dict, ts, opt_type, strike)
                if ep and ep > 0:
                    cap_pct = 0.10 if is_expiry else 0.30
                    capital = BASE_CAPITAL * cap_pct
                    lots    = max(1, int(capital // (ep * LOT_SIZE)))
                    sl_pts  = math.floor(ltp * 0.0013)
                    sl_lvl  = (ltp - sl_pts) if opt_type == "CE" else (ltp + sl_pts)
                    active  = {
                        "type":        opt_type,
                        "strike":      strike,
                        "entry_prem":  round(ep, 2),
                        "entry_spot":  round(ltp, 2),
                        "entry_time":  ts,
                        "sl_level":    round(sl_lvl, 2),
                        "locked_pts":  0,
                        "lots":        lots,
                        "capital":     capital,
                    }

    total_pnl = sum(t["pnl"] for t in closed_trades)
    return {
        "date":           trade_date,
        "is_expiry":      is_expiry,
        "pdh":            round(prev_pdh, 2),
        "pdl":            round(prev_pdl, 2),
        "touched_level":  round(touched_level, 2) if touched_level else None,
        "sl_count":       sl_count,
        "profit_booked":  profit_booked,
        "trade_count":    len(closed_trades),
        "total_pnl":      round(total_pnl, 2),
        "trades":         closed_trades,
    }


# ── Main ──────────────────────────────────────────────────────────────────────

print("Building file index...")
day_map    = build_day_file_map()
all_dates  = sorted(day_map.keys())
print(f"Dates in index: {len(all_dates)}")

print("Computing daily H/L (PDH/PDL) from spot data...")
pdh_pdl = {}
for td in all_dates:
    folder, fname, _ = day_map[td]
    try:
        s     = load_spot_1min(folder, fname)
        td_ts = pd.Timestamp(td)
        t915  = td_ts.replace(hour=9,  minute=15)
        t1515 = td_ts.replace(hour=15, minute=15)
        day_s = s[(s.index >= t915) & (s.index <= t1515)]
        if len(day_s) >= 10:
            pdh_pdl[td] = (round(float(day_s.max()), 2), round(float(day_s.min()), 2))
    except Exception as e:
        pass

print(f"PDH/PDL computed for {len(pdh_pdl)} days")

target_dates = [d for d in all_dates if "2026-01-01" <= d <= "2026-09-30"]
print(f"\nSimulating {len(target_dates)} trading days (Jan–Sep 2026)...\n")

results = []
errors  = []

for td in target_dates:
    idx = all_dates.index(td)
    if idx == 0:
        continue
    prev_td = all_dates[idx - 1]
    if prev_td not in pdh_pdl:
        continue
    prev_pdh, prev_pdl = pdh_pdl[prev_td]
    folder, fname, exp_date = day_map[td]
    try:
        r = simulate_day_tm(td, prev_pdh, prev_pdl, folder, fname, exp_date)
        if r:
            results.append(r)
    except Exception as e:
        errors.append((td, str(e)))

# ── Print day-by-day results ──────────────────────────────────────────────────

df = pd.DataFrame(results).sort_values("date").reset_index(drop=True)

print(f"{'Date':<12} {'Exp':3} {'Level':>7} {'SLs':>3} {'PnL':>10} {'Trades':<6} {'Detail'}")
print("-" * 95)
for _, r in df.iterrows():
    detail = "  ".join(
        f"{t['type']}@{t['entry_spot']:.0f}→{t['exit_spot']:.0f} "
        f"[{t['entry_prem']:.1f}→{t['exit_prem']:.1f}] {t['reason']} ₹{t['pnl']:,.0f}"
        for t in r["trades"]
    )
    lev = f"{r['touched_level']:.0f}" if r["touched_level"] else "none"
    print(f"{r['date']:<12} {'Y' if r['is_expiry'] else 'N':3} {lev:>7} "
          f"{r['sl_count']:>3} {r['total_pnl']:>10,.0f} {r['trade_count']:<6} {detail}")

# ── Monthly breakdown ─────────────────────────────────────────────────────────

df["month"] = df["date"].str[:7]

monthly = (df.groupby("month")
             .agg(days=("date", "count"),
                  trade_days=("trade_count", lambda x: (x > 0).sum()),
                  total_trades=("trade_count", "sum"),
                  total_pnl=("total_pnl", "sum"),
                  win_days=("total_pnl", lambda x: (x > 0).sum()),
                  loss_days=("total_pnl", lambda x: (x < 0).sum()),
                  flat_days=("total_pnl", lambda x: (x == 0).sum()),
                  best_day=("total_pnl", "max"),
                  worst_day=("total_pnl", "min"))
             .reset_index())

print("\n" + "=" * 80)
print("MONTHLY SUMMARY")
print("=" * 80)
print(f"{'Month':<10} {'Days':>5} {'Traded':>7} {'Trades':>7} {'PnL':>12} "
      f"{'Wins':>5} {'Loss':>5} {'Flat':>5} {'Best':>10} {'Worst':>10}")
print("-" * 80)

running_pnl = 0
for _, m in monthly.iterrows():
    running_pnl += m.total_pnl
    print(f"{m.month:<10} {m.days:>5} {m.trade_days:>7} {m.total_trades:>7} "
          f"{m.total_pnl:>12,.0f} {m.win_days:>5} {m.loss_days:>5} {m.flat_days:>5} "
          f"{m.best_day:>10,.0f} {m.worst_day:>10,.0f}")

# ── Overall summary ───────────────────────────────────────────────────────────

total_days   = len(df)
trade_days   = int((df["trade_count"] > 0).sum())
no_signal    = total_days - trade_days
win_days     = int((df["total_pnl"] > 0).sum())
loss_days_n  = int((df["total_pnl"] < 0).sum())
flat_days_n  = int((df["total_pnl"] == 0).sum())
total_pnl    = df["total_pnl"].sum()
avg_win      = df[df["total_pnl"] > 0]["total_pnl"].mean() if win_days else 0
avg_loss     = df[df["total_pnl"] < 0]["total_pnl"].mean() if loss_days_n else 0
max_loss     = df["total_pnl"].min()
max_gain     = df["total_pnl"].max()
profit_factor = (df[df["total_pnl"] > 0]["total_pnl"].sum() /
                 abs(df[df["total_pnl"] < 0]["total_pnl"].sum())
                 if loss_days_n else float("inf"))

win_rate = win_days / trade_days * 100 if trade_days else 0

expiry_df = df[df["is_expiry"]]
non_exp_df = df[~df["is_expiry"]]

print("\n" + "=" * 80)
print("OVERALL SUMMARY  (Base capital: ₹5,00,000 | Lot size: 75)")
print("=" * 80)
print(f"Trading days analysed       : {total_days}")
print(f"Days with trade signal      : {trade_days}  ({100*trade_days/total_days:.1f}%)")
print(f"Days with no level touch    : {no_signal}")
print()
print(f"Win days                    : {win_days}  ({win_rate:.1f}% of trade days)")
print(f"Loss days                   : {loss_days_n}")
print(f"Flat / no-trade days        : {flat_days_n}")
print()
print(f"Avg win day P&L             : ₹{avg_win:>10,.0f}")
print(f"Avg loss day P&L            : ₹{avg_loss:>10,.0f}")
print(f"Best single day             : ₹{max_gain:>10,.0f}")
print(f"Worst single day            : ₹{max_loss:>10,.0f}")
print(f"Profit factor               : {profit_factor:.2f}")
print()
print(f"Total P&L (Jan–Sep 2026)    : ₹{total_pnl:>12,.0f}")
print(f"Cumulative on ₹5L capital   : {total_pnl/BASE_CAPITAL*100:.1f}%")
print()
print(f"Expiry days  : {len(expiry_df)} days | P&L: ₹{expiry_df['total_pnl'].sum():,.0f}")
print(f"Non-expiry   : {len(non_exp_df)} days | P&L: ₹{non_exp_df['total_pnl'].sum():,.0f}")

# Profit-booked vs SL-out breakdown
pb_days = int(df["profit_booked"].sum())
print(f"\nProfit-booked exits         : {pb_days} days")
print(f"2-SL days (day done)        : {int((df['sl_count'] >= 2).sum())} days")

if errors:
    print(f"\nErrors on {len(errors)} days:")
    for td, e in errors[:10]:
        print(f"  {td}: {e}")
