"""
NIFTY autotrade backtest: June–October 2026
Capital: Rs 1,00,000 | Max 3 SLs/day | OTM=1 | SL=20 pts | Lot=65
Day types: gap (Gap&Go), range (Range Day), pdhl (PDH/PDL), none (no trade)
Derives NIFTY spot from put-call parity using parquet options data.
"""

import os, sys, json, traceback, io
# Force UTF-8 output on Windows
if hasattr(sys.stdout, 'buffer'):
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
from math import log, sqrt, exp, ceil, floor
from datetime import date, timedelta
import pandas as pd
import numpy as np

try:
    from scipy.stats import norm as _norm
    def ndcdf(x): return float(_norm.cdf(x))
except ImportError:
    import math
    def ndcdf(x):
        return 0.5 * (1 + math.erf(x / math.sqrt(2)))

# ── Constants ──────────────────────────────────────────────────────────────
DATA_DIR   = os.path.join(os.path.dirname(__file__), 'src', 'historicaldata')
CAPITAL    = 100_000
LOT_SIZE   = 65     # 2026 NIFTY lot size
SL_PTS     = 20     # index SL in NIFTY points
OTM        = 0      # ATM for all day types
SI         = 50     # NIFTY strike interval
IV         = 0.15
RF         = 0.065
TRAIL_TRIG = 160
TRAIL_SL   = 150
MAX_SL_PDHL = 3     # user constraint
MAX_SL_RANGE = 2    # range day intraday phase
MAX_SL_GAP   = 4    # gap & go

# Capital allocation per trade (app defaults from OptionsPnLRules.jsx)
# Default: 15% normal day, 10% gap day, 5% expiry day
CAP_PDHL  = int(CAPITAL * 0.15)   # Rs 15,000 per trade for PDH/PDL
CAP_RANGE = int(CAPITAL * 0.15)   # Rs 15,000 per trade for Range
CAP_GAP   = int(CAPITAL * 0.15)   # Rs 15,000 per trade for Gap

# ── Date helpers ───────────────────────────────────────────────────────────
def get_weekly_expiry(date_str):
    """Next Tuesday on or after date (NIFTY weekly expiry from Sep-2025)."""
    y, m, d = map(int, date_str.split('-'))
    dt = date(y, m, d)
    days = (1 - dt.weekday()) % 7   # Monday=0, Tuesday=1
    return (dt + timedelta(days=days)).strftime('%Y-%m-%d')

def get_next_expiry_or_later(date_str):
    """
    For expiry-day trading, use NEXT week's expiry (more liquid).
    If not expiry day, use this week's expiry.
    """
    exp = get_weekly_expiry(date_str)
    if exp == date_str:
        # today is expiry — use next week's
        y, m, d = map(int, date_str.split('-'))
        return (date(y, m, d) + timedelta(days=7)).strftime('%Y-%m-%d')
    return exp

# ── Parquet file loader ────────────────────────────────────────────────────
PARTS = [
    'OptionsData_Order127_Part2_of_3_NIFTY_Options_2025',
    'OptionsData_Order127_Part3_of_3_NIFTY_Options_2026',
]

def find_parquet(date_str, expiry_str):
    for part in PARTS:
        p = os.path.join(DATA_DIR, part, 'NIFTY', 'OPT_1min',
                         f'NIFTY_OPT_1min_{date_str}_exp{expiry_str}.parquet')
        if os.path.exists(p):
            return p
    return None

def load_opts(date_str, expiry_str):
    path = find_parquet(date_str, expiry_str)
    if not path:
        return None
    df = pd.read_parquet(path)
    if 'datetime' in df.columns:
        df = df.rename(columns={'datetime': 'timestamp', 'strike_price': 'strike', 'right': 'option_type'})
        df['option_type'] = df['option_type'].map({'Call': 'CE', 'Put': 'PE'})
    df['timestamp'] = pd.to_datetime(df['timestamp'])
    # Keep trading hours only
    mins = df['timestamp'].dt.hour * 60 + df['timestamp'].dt.minute
    df = df[(mins >= 9*60+15) & (mins <= 15*60+30)].copy()
    return df

# ── NIFTY spot from put-call parity ───────────────────────────────────────
def derive_nifty_1min(df_opts):
    """Synthetic spot = K + CE - PE per 1-min timestamp (median over strikes)."""
    if df_opts is None or df_opts.empty:
        return None
    ce = df_opts[df_opts['option_type'] == 'CE'][['timestamp', 'strike', 'close']].copy()
    pe = df_opts[df_opts['option_type'] == 'PE'][['timestamp', 'strike', 'close']].copy()
    m = ce.merge(pe, on=['timestamp', 'strike'], suffixes=('_ce', '_pe'))
    m = m[(m['close_ce'] > 0.5) & (m['close_pe'] > 0.5)]
    if m.empty:
        return None
    m['syn'] = m['strike'] + m['close_ce'] - m['close_pe']
    spot = m.groupby('timestamp')['syn'].median().reset_index()
    spot.columns = ['timestamp', 'spot']
    return spot.sort_values('timestamp').reset_index(drop=True)

def build_5min_candles(spot_1min):
    """
    Aggregate 1-min NIFTY spot to 5-min OHLC candles.
    Returns list of [ts_str "YYYY-MM-DDTHH:MM:00", open, high, low, close].
    """
    if spot_1min is None or spot_1min.empty:
        return []
    df = spot_1min.set_index('timestamp').sort_index()
    # 5-min bins aligned to 09:15 market open
    def _bin_key(ts):
        mins = ts.hour * 60 + ts.minute
        market_start = 9 * 60 + 15
        offset = mins - market_start
        if offset < 0:
            return None
        floored = (offset // 5) * 5 + market_start
        return ts.replace(hour=floored // 60, minute=floored % 60, second=0, microsecond=0)

    df = df.reset_index()
    df['bin'] = df['timestamp'].map(_bin_key)
    df = df.dropna(subset=['bin'])
    grp = df.groupby('bin')['spot'].agg(['first', 'max', 'min', 'last'])
    grp.columns = ['open', 'high', 'low', 'close']
    grp = grp.reset_index()
    # Keep 09:15 to 15:25
    grp = grp[(grp['bin'].apply(lambda t: t.hour * 60 + t.minute) >= 9*60+15) &
              (grp['bin'].apply(lambda t: t.hour * 60 + t.minute) <= 15*60+25)]
    result = []
    for _, row in grp.iterrows():
        ts_str = row['bin'].strftime('%Y-%m-%dT%H:%M:00')
        result.append([ts_str, round(row['open'], 2), round(row['high'], 2),
                        round(row['low'], 2), round(row['close'], 2)])
    return result

# ── Option premium lookup ──────────────────────────────────────────────────
def build_opt_lookup(df_opts):
    """Build {f'{strike}_{type}_{HH:MM}': close} from parquet data."""
    if df_opts is None or df_opts.empty:
        return {}
    lkp = {}
    for row in df_opts.itertuples(index=False):
        tm = row.timestamp.strftime('%H:%M')
        key = f"{int(row.strike)}_{row.option_type}_{tm}"
        lkp[key] = float(row.close)
    return lkp

# ── Black-Scholes ──────────────────────────────────────────────────────────
def bs_prem(otype, spot, strike, T, rf=RF, iv=IV):
    if spot <= 0 or strike <= 0 or T <= 0:
        intrinsic = max(0, spot - strike) if otype == 'CE' else max(0, strike - spot)
        return max(0.5, intrinsic)
    d1 = (log(spot / strike) + (rf + 0.5 * iv**2) * T) / (iv * sqrt(T))
    d2 = d1 - iv * sqrt(T)
    if otype == 'CE':
        return max(0.5, spot * ndcdf(d1) - strike * exp(-rf * T) * ndcdf(d2))
    else:
        return max(0.5, strike * exp(-rf * T) * ndcdf(-d2) - spot * ndcdf(-d1))

def opt_T(date_str, time_str, expiry_str):
    """Time to expiry in years from (date, time) to expiry at 15:30."""
    from datetime import datetime
    now_dt = datetime.strptime(f"{date_str} {time_str}", '%Y-%m-%d %H:%M')
    exp_dt = datetime.strptime(f"{expiry_str} 15:30", '%Y-%m-%d %H:%M')
    secs   = max(5 * 60, (exp_dt - now_dt).total_seconds())
    return secs / (365 * 24 * 3600)

def get_prem(lkp, otype, spot, strike, T, time_str):
    key = f"{int(strike)}_{otype}_{time_str}"
    if key in lkp and lkp[key] > 0:
        return max(0.5, lkp[key])
    return max(0.5, bs_prem(otype, spot, strike, T))

# ── Strike selection ───────────────────────────────────────────────────────
def otm_strike(spot, otype, otm=OTM):
    if otm == 0:
        return round(spot / SI) * SI
    if otype == 'CE':
        base = ceil((spot + 0.01) / SI) * SI
        return base + (otm - 1) * SI
    else:
        base = floor((spot - 0.01) / SI) * SI
        return base - (otm - 1) * SI

# ── Candle time helpers ────────────────────────────────────────────────────
def candle_time(candle): return candle[0][11:16]  # "HH:MM"
def candle_mins(candle):
    h, m = map(int, candle_time(candle).split(':'))
    return h * 60 + m

# ── Day type classifier ────────────────────────────────────────────────────
def classify_day(candles_5min, pdh, pdl):
    if not candles_5min or pdh is None or pdl is None:
        return 'none'
    op = candles_5min[0][1]  # open of day
    gap_side = None
    if   op > pdh * 1.0025:
        gap_side = 'up'
    elif op < pdl * 0.9975:
        gap_side = 'down'
    if gap_side:
        or_c = [c for c in candles_5min if '09:15' <= candle_time(c) < '09:30']
        if len(or_c) >= 3:
            valid = True
            for c in or_c:
                if gap_side == 'up'   and c[3] <= pdh * 1.001: valid = False; break
                if gap_side == 'down' and c[2] >= pdl * 0.999: valid = False; break
            if valid:
                return 'gap'
    fhc = [c for c in candles_5min if '09:15' <= candle_time(c) < '10:15']
    if len(fhc) >= 10 and all(c[2] <= pdh and c[3] >= pdl for c in fhc):
        return 'range'
    for c in candles_5min:
        if (c[2] >= pdh and c[3] <= pdh) or (c[2] >= pdl and c[3] <= pdl):
            return 'pdhl'
    return 'none'

# ── PDH/PDL simulation (EOD scenario, max MAX_SL_PDHL SLs) ────────────────
def sim_pdhl(candles, pdh, pdl, date_str, expiry_str, lkp):
    # Find first touch
    si, stype, sspot, slevel = -1, None, None, None
    for i, c in enumerate(candles):
        h, l, cl = c[2], c[3], c[4]
        if h >= pdh and l <= pdh:
            si, stype, sspot, slevel = i, ('CE' if cl >= pdh else 'PE'), cl, pdh
            break
        if h >= pdl and l <= pdl:
            si, stype, sspot, slevel = i, ('PE' if cl <= pdl else 'CE'), cl, pdl
            break
    if si < 0:
        return None, []

    trades = []
    total_pnl = 0
    sl_count  = 0
    idx, otype, spot = si, stype, sspot
    is_near_high = (slevel == pdh)

    for _g in range(10):
        if sl_count >= MAX_SL_PDHL:
            break
        K    = otm_strike(spot, otype)
        tin  = candle_time(candles[idx])
        T0   = opt_T(date_str, tin, expiry_str)
        ep   = get_prem(lkp, otype, spot, K, T0, tin)
        lots = max(1, int(CAP_PDHL / (ep * LOT_SIZE)))

        # SL level
        if is_near_high:
            sl = slevel - SL_PTS if otype == 'CE' else slevel + (SL_PTS // 2)
        else:
            sl = slevel + SL_PTS if otype == 'PE' else slevel - (SL_PTS // 2)

        # Trail
        trail_on   = False
        trail_lvl  = None
        xspot = xprem = None
        why   = 'eod'
        xi    = len(candles) - 1

        for i in range(idx + 1, len(candles)):
            c = candles[i]
            hi, lo, cl = c[2], c[3], c[4]
            tStr = candle_time(c)
            T    = opt_T(date_str, tStr, expiry_str)

            # Trail activation
            if not trail_on:
                trig_lvl = (spot + TRAIL_TRIG) if otype == 'CE' else (spot - TRAIL_TRIG)
                if (otype == 'CE' and hi >= trig_lvl) or (otype == 'PE' and lo <= trig_lvl):
                    trail_on  = True
                    trail_lvl = (spot + TRAIL_SL) if otype == 'CE' else (spot - TRAIL_SL)

            if trail_on:
                if (otype == 'CE' and lo <= trail_lvl) or (otype == 'PE' and hi >= trail_lvl):
                    xspot = trail_lvl; xi = i
                    xprem = get_prem(lkp, otype, xspot, K, T, tStr)
                    why   = 'trail'; break
            else:
                # Candle-close SL
                if (otype == 'CE' and cl <= sl) or (otype == 'PE' and cl >= sl):
                    xspot = cl; xi = i
                    xprem = get_prem(lkp, otype, xspot, K, T, tStr)
                    why   = 'sl'; break

        if xprem is None:
            lc    = candles[-1]
            xspot = lc[4]; xi = len(candles) - 1
            tStr  = candle_time(lc)
            T     = opt_T(date_str, tStr, expiry_str)
            xprem = get_prem(lkp, otype, xspot, K, T, tStr)
            why   = 'eod'

        pnl = round((xprem - ep) * lots * LOT_SIZE)
        total_pnl += pnl
        trades.append({
            'type': otype, 'entry_time': tin, 'exit_time': candle_time(candles[xi]),
            'entry_spot': round(spot, 2), 'exit_spot': round(xspot, 2),
            'strike': K, 'lots': lots,
            'entry_prem': round(ep, 2), 'exit_prem': round(xprem, 2),
            'pnl': pnl, 'why': why,
        })

        if why == 'sl':
            sl_count += 1
            if sl_count >= MAX_SL_PDHL or xi + 1 >= len(candles):
                break
            # Reverse
            otype = 'PE' if otype == 'CE' else 'CE'
            spot  = xspot
            idx   = xi + 1
        else:
            break

    return total_pnl, trades

# ── Gap & Go simulation ────────────────────────────────────────────────────
def sim_gap_go(candles, pdh, pdl, date_str, expiry_str, lkp):
    if not candles:
        return None, []
    op = candles[0][1]
    gap_side = None
    if   op > pdh * 1.0025: gap_side = 'up'
    elif op < pdl * 0.9975: gap_side = 'down'
    if not gap_side:
        return None, []

    or_c = [c for c in candles if '09:15' <= candle_time(c) < '09:30']
    if len(or_c) < 3:
        return None, []
    for c in or_c:
        if gap_side == 'up'   and c[3] <= pdh * 1.001: return None, []
        if gap_side == 'down' and c[2] >= pdl * 0.999: return None, []

    or_high = max(c[2] for c in or_c)
    or_low  = min(c[3] for c in or_c)
    post    = [c for c in candles if candle_time(c) >= '09:30']
    if not post:
        return None, []

    trades, total_pnl, sl_count, day_done = [], 0, 0, False
    reverse_now = None

    for i, c in enumerate(post):
        if day_done:
            break
        hi, lo, cl = c[2], c[3], c[4]
        tStr = candle_time(c)

        # Check active trade exit
        if trades and trades[-1].get('exit_time') is None:
            t    = trades[-1]
            T    = opt_T(date_str, tStr, expiry_str)
            otype = t['type']
            peak  = t.get('peak_move', 0)
            move  = (hi - t['entry_spot']) if otype == 'CE' else (t['entry_spot'] - lo)
            if move > peak:
                t['peak_move'] = move
                peak = move

            lock_floor = None
            if   peak >= 200: lock_floor = t['entry_spot'] + 180 if otype == 'CE' else t['entry_spot'] - 180
            elif peak >= 160: lock_floor = t['entry_spot'] + 140 if otype == 'CE' else t['entry_spot'] - 140
            elif peak >= 130: lock_floor = t['entry_spot'] + 110 if otype == 'CE' else t['entry_spot'] - 110

            sl_hit = (otype == 'CE' and lo <= t['sl']) or (otype == 'PE' and hi >= t['sl'])
            lk_hit = lock_floor and ((otype == 'CE' and lo <= lock_floor) or (otype == 'PE' and hi >= lock_floor))

            if sl_hit or lk_hit:
                xs    = t['sl'] if sl_hit else lock_floor
                xprem = get_prem(lkp, otype, xs, t['strike'], T, tStr)
                pnl   = round((xprem - t['entry_prem']) * t['lots'] * LOT_SIZE)
                total_pnl += pnl
                t.update({'exit_time': tStr, 'exit_spot': xs, 'exit_prem': round(xprem, 2), 'pnl': pnl,
                           'why': 'sl' if sl_hit else 'lock_profit'})
                if sl_hit:
                    sl_count += 1
                    if sl_count >= MAX_SL_GAP:
                        day_done = True
                    else:
                        reverse_now = 'PE' if otype == 'CE' else 'CE'
                else:
                    day_done = True
                continue

        if day_done:
            break

        if reverse_now:
            rtype = reverse_now; reverse_now = None
            K    = otm_strike(cl, rtype, 0)   # Gap&Go uses ATM
            T    = opt_T(date_str, tStr, expiry_str)
            ep   = get_prem(lkp, rtype, cl, K, T, tStr)
            lots = max(1, int(CAP_GAP / (ep * LOT_SIZE)))
            sl   = or_high - 20 if rtype == 'CE' else or_low + 20
            trades.append({'type': rtype, 'entry_time': tStr, 'exit_time': None,
                           'entry_spot': cl, 'sl': sl, 'strike': K, 'lots': lots,
                           'entry_prem': round(ep, 2), 'peak_move': 0})
        elif len(trades) == 0:
            etype = sl = None
            if   cl > or_high:                   etype = 'CE'; sl = or_high - 20
            elif cl < or_low:                    etype = 'PE'; sl = or_low  + 20
            elif hi >= or_high and cl < or_high: etype = 'PE'; sl = or_high + 20
            elif lo <= or_low  and cl > or_low:  etype = 'CE'; sl = or_low  - 20
            if etype:
                K    = otm_strike(cl, etype, 0)
                T    = opt_T(date_str, tStr, expiry_str)
                ep   = get_prem(lkp, etype, cl, K, T, tStr)
                lots = max(1, int(CAP_GAP / (ep * LOT_SIZE)))
                trades.append({'type': etype, 'entry_time': tStr, 'exit_time': None,
                               'entry_spot': cl, 'sl': sl, 'strike': K, 'lots': lots,
                               'entry_prem': round(ep, 2), 'peak_move': 0})

    # EOD close for open trade
    if trades and trades[-1].get('exit_time') is None:
        t    = trades[-1]
        lc   = post[-1]
        tStr = candle_time(lc)
        T    = opt_T(date_str, tStr, expiry_str)
        xprem= get_prem(lkp, t['type'], lc[4], t['strike'], T, tStr)
        pnl  = round((xprem - t['entry_prem']) * t['lots'] * LOT_SIZE)
        total_pnl += pnl
        t.update({'exit_time': tStr, 'exit_spot': lc[4], 'exit_prem': round(xprem, 2), 'pnl': pnl, 'why': 'eod'})

    closed = [t for t in trades if t.get('exit_time') is not None]
    return total_pnl, closed

# ── Range Day simulation ───────────────────────────────────────────────────
def sim_range_day(candles, pdh, pdl, date_str, expiry_str, lkp):
    fhc = [c for c in candles if '09:15' <= candle_time(c) < '10:15']
    if len(fhc) < 10 or any(c[2] > pdh or c[3] < pdl for c in fhc):
        return None, []
    or_c = [c for c in candles if '09:15' <= candle_time(c) < '09:30']
    if len(or_c) < 3:
        return None, []
    or_high = max(c[2] for c in or_c)
    or_low  = min(c[3] for c in or_c)

    tdc = [c for c in candles if candle_time(c) >= '10:15']
    if not tdc:
        return None, []

    trades, total_pnl, sl_count, day_done = [], 0, 0, False
    reverse_now = None

    for i, c in enumerate(tdc):
        if day_done:
            break
        hi, lo, cl = c[2], c[3], c[4]
        tStr = candle_time(c)

        # Exit active trade
        if trades and trades[-1].get('exit_time') is None:
            t     = trades[-1]
            otype = t['type']
            T     = opt_T(date_str, tStr, expiry_str)
            peak  = t.get('peak_move', 0)
            move  = (hi - t['entry_spot']) if otype == 'CE' else (t['entry_spot'] - lo)
            if move > peak:
                t['peak_move'] = move; peak = move

            lock_floor = None
            if   peak >= 200: lock_floor = t['entry_spot'] + 180 if otype == 'CE' else t['entry_spot'] - 180
            elif peak >= 160: lock_floor = t['entry_spot'] + 140 if otype == 'CE' else t['entry_spot'] - 140
            elif peak >= 130: lock_floor = t['entry_spot'] + 110 if otype == 'CE' else t['entry_spot'] - 110

            sl_hit = (otype == 'CE' and lo <= t['sl']) or (otype == 'PE' and hi >= t['sl'])
            lk_hit = lock_floor and ((otype == 'CE' and lo <= lock_floor) or (otype == 'PE' and hi >= lock_floor))

            if sl_hit or lk_hit:
                xs    = t['sl'] if sl_hit else lock_floor
                xprem = get_prem(lkp, otype, xs, t['strike'], T, tStr)
                pnl   = round((xprem - t['entry_prem']) * t['lots'] * LOT_SIZE)
                total_pnl += pnl
                t.update({'exit_time': tStr, 'exit_spot': xs, 'exit_prem': round(xprem, 2), 'pnl': pnl,
                           'why': 'sl' if sl_hit else 'lock_profit'})
                if sl_hit:
                    sl_count += 1
                    if sl_count >= MAX_SL_RANGE:
                        day_done = True
                    else:
                        reverse_now = {'type': 'PE' if otype == 'CE' else 'CE', 'anchor': t['anchor']}
                else:
                    day_done = True
                continue

        if day_done:
            break

        if reverse_now:
            rv = reverse_now; reverse_now = None
            rtype  = rv['type']; anchor = rv['anchor']
            rsl    = anchor - 20 if rtype == 'CE' else anchor + 20
            K      = otm_strike(cl, rtype, 0)   # Range day uses ATM
            T      = opt_T(date_str, tStr, expiry_str)
            ep     = get_prem(lkp, rtype, cl, K, T, tStr)
            lots   = max(1, int(CAP_RANGE / (ep * LOT_SIZE)))
            trades.append({'type': rtype, 'entry_time': tStr, 'exit_time': None,
                           'entry_spot': cl, 'sl': rsl, 'anchor': anchor, 'strike': K,
                           'lots': lots, 'entry_prem': round(ep, 2), 'peak_move': 0})
        elif len(trades) == 0:
            etype = sl = anchor = None
            if   hi >= pdh:    etype = 'CE' if cl >= pdh    else 'PE'; sl = pdh    - 20 if cl >= pdh    else pdh    + 20; anchor = pdh
            elif lo <= pdl:    etype = 'PE' if cl <= pdl    else 'CE'; sl = pdl    + 20 if cl <= pdl    else pdl    - 20; anchor = pdl
            elif hi >= or_high: etype = 'CE' if cl >= or_high else 'PE'; sl = or_high - 20 if cl >= or_high else or_high + 20; anchor = or_high
            elif lo <= or_low:  etype = 'PE' if cl <= or_low  else 'CE'; sl = or_low  + 20 if cl <= or_low  else or_low  - 20; anchor = or_low
            if etype:
                K    = otm_strike(cl, etype, 0)
                T    = opt_T(date_str, tStr, expiry_str)
                ep   = get_prem(lkp, etype, cl, K, T, tStr)
                lots = max(1, int(CAP_RANGE / (ep * LOT_SIZE)))
                trades.append({'type': etype, 'entry_time': tStr, 'exit_time': None,
                               'entry_spot': cl, 'sl': sl, 'anchor': anchor, 'strike': K,
                               'lots': lots, 'entry_prem': round(ep, 2), 'peak_move': 0})

    # EOD close
    if trades and trades[-1].get('exit_time') is None:
        t    = trades[-1]; lc = tdc[-1]
        tStr = candle_time(lc); T = opt_T(date_str, tStr, expiry_str)
        xprem= get_prem(lkp, t['type'], lc[4], t['strike'], T, tStr)
        pnl  = round((xprem - t['entry_prem']) * t['lots'] * LOT_SIZE)
        total_pnl += pnl
        t.update({'exit_time': tStr, 'exit_spot': lc[4], 'exit_prem': round(xprem, 2), 'pnl': pnl, 'why': 'eod'})

    closed = [t for t in trades if t.get('exit_time') is not None]
    return total_pnl, closed

# ── Target-exit simulations ───────────────────────────────────────────────
# SL methodology:
#   Fixed 25 pts from entry spot, checked intraday (candle low for CE, high for PE).
#   On SL hit: exit at SL price, immediate reversal at that price.
#   Target exit: intraday (candle high for CE, candle low for PE).
#   max_sl controls how many SLs are allowed per day (default 3).

SL_PTS_TARGET = 25   # fixed SL distance from entry spot


def _run_trade_loop(candle_list, date_str, expiry_str, lkp, target_rs, max_sl,
                    cap, first_idx, first_otype, first_spot, base_level=None):
    """Shared trade loop for all day types. SL is 25-pts from entry, or if base_level provided,
    tighter of (45-pts from entry) and (20-pts from base level)."""
    trades, total_pnl, sl_count = [], 0, 0
    idx, otype, spot = first_idx, first_otype, first_spot

    for _g in range(max_sl + 1):
        if sl_count >= max_sl:
            break

        K   = otm_strike(spot, otype)
        tin = candle_time(candle_list[idx])
        T0  = opt_T(date_str, tin, expiry_str)
        ep  = get_prem(lkp, otype, spot, K, T0, tin)
        lots = max(1, int(cap / (ep * LOT_SIZE)))
        if base_level is not None:
            # dual SL: tighter of 45-pts from entry OR 20-pts from base level
            if otype == 'CE':
                sl = max(spot - 45, base_level - 20)
            else:
                sl = min(spot + 45, base_level + 20)
        else:
            sl = spot - SL_PTS_TARGET if otype == 'CE' else spot + SL_PTS_TARGET

        xspot = xprem = None; why = 'eod'; xi = len(candle_list) - 1

        for i in range(idx + 1, len(candle_list)):
            c = candle_list[i]; hi, lo, cl = c[2], c[3], c[4]
            tStr = candle_time(c); T = opt_T(date_str, tStr, expiry_str)
            extreme  = hi if otype == 'CE' else lo
            prem_ext = get_prem(lkp, otype, extreme, K, T, tStr)
            # Exit at EXACTLY the target premium, not at the candle extreme
            needed_prem = ep + (target_rs - total_pnl) / (lots * LOT_SIZE)
            if prem_ext >= needed_prem > 0:
                xspot = extreme; xi = i; xprem = needed_prem; why = 'target'; break
            if otype == 'CE' and lo <= sl:
                xspot = sl; xi = i; xprem = get_prem(lkp, otype, sl, K, T, tStr); why = 'sl'; break
            if otype == 'PE' and hi >= sl:
                xspot = sl; xi = i; xprem = get_prem(lkp, otype, sl, K, T, tStr); why = 'sl'; break

        if xprem is None:
            lc = candle_list[-1]; xspot = lc[4]; xi = len(candle_list) - 1
            tStr = candle_time(lc); T = opt_T(date_str, tStr, expiry_str)
            xprem = get_prem(lkp, otype, xspot, K, T, tStr); why = 'eod'

        pnl = round((xprem - ep) * lots * LOT_SIZE); total_pnl += pnl
        trades.append({'type': otype, 'entry_time': tin, 'exit_time': candle_time(candle_list[xi]),
                        'entry_spot': round(spot, 2), 'exit_spot': round(xspot, 2), 'strike': K,
                        'lots': lots, 'entry_prem': round(ep, 2), 'exit_prem': round(xprem, 2),
                        'pnl': pnl, 'why': why})
        if why in ('target', 'eod'):
            break
        sl_count += 1
        if xi + 1 >= len(candle_list):
            break
        otype = 'PE' if otype == 'CE' else 'CE'
        spot  = xspot
        idx   = xi + 1

    return total_pnl, trades


def sim_pdhl_target(candles, pdh, pdl, date_str, expiry_str, lkp, target_rs, max_sl=3, dual_sl=False, cap_per_trade=None):
    si, stype, sspot, sbase = -1, None, None, None
    for i, c in enumerate(candles):
        h, l, cl = c[2], c[3], c[4]
        if h >= pdh and l <= pdh:
            si = i; stype = 'CE' if cl >= pdh else 'PE'; sspot = cl; sbase = pdh; break
        if h >= pdl and l <= pdl:
            si = i; stype = 'PE' if cl <= pdl else 'CE'; sspot = cl; sbase = pdl; break
    if si < 0:
        return None, []
    base_level = sbase if dual_sl else None
    cap = cap_per_trade if cap_per_trade else CAP_PDHL
    return _run_trade_loop(candles, date_str, expiry_str, lkp, target_rs, max_sl,
                           cap, si, stype, sspot, base_level=base_level)


def sim_gap_target(candles, pdh, pdl, date_str, expiry_str, lkp, target_rs, max_sl=3, dual_sl=False, cap_per_trade=None):
    if not candles: return None, []
    op = candles[0][1]
    gap_side = None
    if   op > pdh * 1.0025: gap_side = 'up'
    elif op < pdl * 0.9975: gap_side = 'down'
    if not gap_side: return None, []
    or_c = [c for c in candles if '09:15' <= candle_time(c) < '09:30']
    if len(or_c) < 3: return None, []
    for c in or_c:
        if gap_side == 'up'   and c[3] <= pdh * 1.001: return None, []
        if gap_side == 'down' and c[2] >= pdl * 0.999: return None, []
    or_high = max(c[2] for c in or_c)
    or_low  = min(c[3] for c in or_c)
    post = [c for c in candles if candle_time(c) >= '09:30']
    if not post: return None, []

    ei, etype, espot = -1, None, None
    for j, c in enumerate(post):
        hi, lo, cl = c[2], c[3], c[4]
        if   cl > or_high:                    ei = j; etype = 'CE'; espot = cl; break
        elif cl < or_low:                     ei = j; etype = 'PE'; espot = cl; break
        elif hi >= or_high and cl < or_high:  ei = j; etype = 'PE'; espot = cl; break
        elif lo <= or_low  and cl > or_low:   ei = j; etype = 'CE'; espot = cl; break
    if ei < 0: return None, []
    base_level = (or_high if etype == 'CE' else or_low) if dual_sl else None
    cap = cap_per_trade if cap_per_trade else CAP_GAP
    return _run_trade_loop(post, date_str, expiry_str, lkp, target_rs, max_sl,
                           cap, ei, etype, espot, base_level=base_level)


def sim_range_target(candles, pdh, pdl, date_str, expiry_str, lkp, target_rs, max_sl=3, dual_sl=False, cap_per_trade=None):
    fhc = [c for c in candles if '09:15' <= candle_time(c) < '10:15']
    if len(fhc) < 10 or any(c[2] > pdh or c[3] < pdl for c in fhc):
        return None, []
    or_c = [c for c in candles if '09:15' <= candle_time(c) < '09:30']
    if len(or_c) < 3: return None, []
    or_high = max(c[2] for c in or_c)
    or_low  = min(c[3] for c in or_c)
    tdc = [c for c in candles if candle_time(c) >= '10:15']
    if not tdc: return None, []

    ei, etype, espot, ebase = -1, None, None, None
    for j, c in enumerate(tdc):
        hi, lo, cl = c[2], c[3], c[4]
        if   hi >= pdh:     ei = j; etype = 'CE' if cl >= pdh    else 'PE'; espot = cl; ebase = pdh;     break
        elif lo <= pdl:     ei = j; etype = 'PE' if cl <= pdl    else 'CE'; espot = cl; ebase = pdl;     break
        elif hi >= or_high: ei = j; etype = 'CE' if cl >= or_high else 'PE'; espot = cl; ebase = or_high; break
        elif lo <= or_low:  ei = j; etype = 'PE' if cl <= or_low  else 'CE'; espot = cl; ebase = or_low;  break
    if ei < 0: return None, []
    base_level = ebase if dual_sl else None
    cap = cap_per_trade if cap_per_trade else CAP_RANGE
    return _run_trade_loop(tdc, date_str, expiry_str, lkp, target_rs, max_sl,
                           cap, ei, etype, espot, base_level=base_level)


def sim_fce_target(candles, pdh, pdl, date_str, expiry_str, lkp, target_rs,
                   max_fce_sl=2, dual_sl=True, cap_per_trade=None):
    """FCE: if 09:15 candle straddles PDH or PDL, enter at candle close.
    Returns (pnl, trades, exit_candle_idx) or (None, [], -1) if no trigger."""
    if not candles: return None, [], -1
    c0 = candles[0]
    hi0, lo0, cl0 = c0[2], c0[3], c0[4]
    fce_type, fce_spot, fce_base = None, None, None
    if hi0 >= pdh and lo0 <= pdh:
        fce_type = 'CE' if cl0 >= pdh else 'PE'
        fce_spot = cl0; fce_base = pdh
    elif hi0 >= pdl and lo0 <= pdl:
        fce_type = 'PE' if cl0 <= pdl else 'CE'
        fce_spot = cl0; fce_base = pdl
    if fce_type is None: return None, [], -1
    base_level = fce_base if dual_sl else None
    cap = cap_per_trade if cap_per_trade else CAP_PDHL
    pnl, trades = _run_trade_loop(candles, date_str, expiry_str, lkp, target_rs, max_fce_sl,
                                  cap, 0, fce_type, fce_spot, base_level=base_level)
    exit_idx = 0
    if trades:
        et = trades[-1]['exit_time']
        for i, c in enumerate(candles):
            if candle_time(c) == et:
                exit_idx = i; break
    return pnl, trades, exit_idx


def run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, target_pct, max_sl=3, dual_sl=False, cap_per_trade=None, expiry_cap_pct=1.0, expiry_target_pct=None, enable_fce=False):
    cap_used  = cap_per_trade if cap_per_trade else CAP_PDHL
    results = []
    may_days = sorted(d for d in day_ohlc if d < trading_days[0])
    prev_date = may_days[-1] if may_days else None

    for dt in trading_days:
        if dt not in day_candles:
            results.append({'date': dt, 'day_type': 'no_data', 'pnl': 0,
                            'pnl_pct': 0.0, 'trades': 0, 'pdh': None, 'pdl': None,
                            'achieved_target': False, 'is_expiry': False})
            continue
        candles = day_candles[dt]
        lkp     = day_optlkp[dt]
        exp     = get_weekly_expiry(dt)
        is_expiry     = (exp == dt)
        day_cap       = round(cap_used * expiry_cap_pct) if is_expiry else cap_used
        eff_tgt_pct   = (expiry_target_pct if (is_expiry and expiry_target_pct is not None) else target_pct)
        day_target_rs = day_cap * eff_tgt_pct

        pdh = pdl = None
        if prev_date and prev_date in day_ohlc:
            pdh, pdl = day_ohlc[prev_date][0], day_ohlc[prev_date][1]
        prev_date = dt

        if pdh is None or pdl is None:
            results.append({'date': dt, 'day_type': 'no_prev', 'pnl': 0,
                            'pnl_pct': 0.0, 'trades': 0, 'pdh': None, 'pdl': None,
                            'achieved_target': False})
            continue

        day_type = classify_day(candles, pdh, pdl)
        # FCE phase (pdhl/range days only when enable_fce=True)
        fce_pnl, fce_trades, fce_xi, fce_hit = 0, [], -1, False
        if enable_fce and day_type in ('pdhl', 'range'):
            try:
                _fp, _ft, _fxi = sim_fce_target(candles, pdh, pdl, dt, exp, lkp, day_target_rs,
                                                 max_fce_sl=2, dual_sl=dual_sl, cap_per_trade=day_cap)
                if _fp is not None:
                    fce_pnl, fce_trades, fce_xi = _fp, _ft, _fxi
                    fce_hit = any(t.get('why') == 'target' for t in _ft)
            except Exception as e:
                print(f"  {dt} FCE error: {e}", flush=True)

        pnl = 0; trades = []
        try:
            if fce_hit:
                pass  # target hit in FCE, skip main sim
            elif day_type == 'gap':
                pnl, trades = sim_gap_target(candles, pdh, pdl, dt, exp, lkp, day_target_rs, max_sl, dual_sl=dual_sl, cap_per_trade=day_cap)
                if pnl is None: pnl = 0; day_type = 'no_trade'
            elif day_type == 'range':
                rem_tgt = max(1, day_target_rs - fce_pnl) if fce_trades else day_target_rs
                pnl, trades = sim_range_target(candles, pdh, pdl, dt, exp, lkp, rem_tgt, max_sl, dual_sl=dual_sl, cap_per_trade=day_cap)
                if pnl is None:
                    pnl = 0
                    if not fce_trades: day_type = 'no_trade'
            elif day_type == 'pdhl':
                rem_tgt = max(1, day_target_rs - fce_pnl) if fce_trades else day_target_rs
                mc = candles[fce_xi + 1:] if fce_xi >= 0 else candles
                pnl, trades = sim_pdhl_target(mc, pdh, pdl, dt, exp, lkp, rem_tgt, max_sl, dual_sl=dual_sl, cap_per_trade=day_cap)
                if pnl is None:
                    pnl = 0
                    if not fce_trades: day_type = 'no_trade'
        except Exception as e:
            print(f"  {dt} error: {e}", flush=True)
            pnl = 0; trades = []

        all_trades = fce_trades + trades
        total_pnl  = fce_pnl + pnl
        pnl_pct    = round(total_pnl / cap_used * 100, 2)
        achieved   = fce_hit or any(t.get('why') == 'target' for t in trades)
        sl_hits    = sum(1 for t in all_trades if t.get('why') == 'sl')
        results.append({
            'date': dt, 'day_type': day_type, 'pnl': total_pnl, 'pnl_pct': pnl_pct,
            'trades': len(all_trades), 'sl_hits': sl_hits,
            'pdh': round(pdh, 2), 'pdl': round(pdl, 2),
            'achieved_target': achieved, 'is_expiry': is_expiry,
            'trade_details': [{'pnl': t['pnl'], 'why': t.get('why', 'eod')} for t in all_trades],
        })

    return results


def print_target_summary(results, target_pct, max_sl=3, dual_sl=False):
    tgt_label = f"{int(target_pct*100)}%"
    tradeable = [r for r in results if r['day_type'] not in ('no_data', 'no_prev', 'no_trade', 'none')]
    no_trade  = [r for r in results if r['day_type'] in ('no_trade', 'none')]
    target_hit = [r for r in tradeable if r['achieved_target']]
    loss_days  = [r for r in tradeable if r['pnl'] < 0 and not r['achieved_target']]
    be_days    = [r for r in tradeable if r['pnl'] == 0 and not r['achieved_target']]
    sub_target = [r for r in tradeable if 0 < r['pnl_pct'] < target_pct*100 and not r['achieved_target']]
    avg_sl = sum(r.get('sl_hits', 0) for r in tradeable) / max(1, len(tradeable))

    print(f"\n{'='*70}")
    sl_desc = "min(45pts-entry, 20pts-base)" if dual_sl else f"{SL_PTS_TARGET}pts-from-entry"
    print(f"  TARGET-EXIT BACKTEST: {tgt_label} target | SL={sl_desc} | Max {max_sl} SLs/day | ATM")
    print(f"  Exit as soon as net P&L hits {tgt_label} of Rs 15,000 (trading capital) = Rs {int(CAP_PDHL*target_pct):,}")
    print(f"{'='*70}")
    print(f"  Total trading days                 : {len(tradeable) + len(no_trade)}")
    print(f"  Days with entries                  : {len(tradeable)}")
    print(f"  No-trade days (level never hit)    : {len(no_trade)}")
    print()
    print(f"  DAYS THAT HIT {tgt_label} TARGET              : {len(target_hit):>3}  ({100*len(target_hit)/max(1,len(tradeable)):.1f}%)")
    print(f"  Days with positive but sub-{tgt_label}        : {len(sub_target):>3}  ({100*len(sub_target)/max(1,len(tradeable)):.1f}%)")
    print(f"  Breakeven days                     : {len(be_days):>3}")
    print(f"  Loss days                          : {len(loss_days):>3}  ({100*len(loss_days)/max(1,len(tradeable)):.1f}%)")
    print(f"  Avg SLs hit per trade day          : {avg_sl:.2f}")
    print()
    for dt in ('gap', 'range', 'pdhl'):
        sub = [r for r in tradeable if r['day_type'] == dt]
        if sub:
            win  = [r for r in sub if r['achieved_target']]
            loss = [r for r in sub if r['pnl'] < 0 and not r['achieved_target']]
            avg  = sum(r['pnl'] for r in sub) / len(sub)
            asl  = sum(r.get('sl_hits', 0) for r in sub) / len(sub)
            print(f"  {dt.upper()} days: {len(sub):>3}  | hit: {len(win):>2}  | loss: {len(loss):>2}  | avg P&L: Rs {avg:>8,.0f}  | avg SLs: {asl:.2f}")
    print()
    print(f"  DATE       TYPE      SLs  RESULT        P&L%   P&L(Rs)")
    print(f"  {'-'*60}")
    for r in results:
        if r['day_type'] in ('no_data', 'no_prev'): continue
        sl_c = r['trades'] - (1 if r['achieved_target'] or r['pnl_pct'] >= 0 else 0) if r['trades'] else 0
        result_str = f"TARGET({tgt_label})" if r['achieved_target'] else ("loss" if r['pnl'] < 0 else "profit" if r['pnl'] > 0 else "flat")
        sign = '+' if r['pnl_pct'] >= 0 else ''
        print(f"  {r['date']}  {r['day_type']:8s}  {r['trades']:>2}t  {result_str:14s} {sign}{r['pnl_pct']:5.1f}%  Rs {r['pnl']:>8,}")
    print(f"{'='*70}")


# ── Main backtest loop ─────────────────────────────────────────────────────
def load_data_range(trade_start, trade_end, seed_start):
    """Load candles/ohlc/optlkp for [seed_start, trade_end]. trading_days = [trade_start, trade_end]."""
    import re as _re
    all_dates, seed_dates = set(), set()
    for part in PARTS:
        d = os.path.join(DATA_DIR, part, 'NIFTY', 'OPT_1min')
        if not os.path.exists(d):
            continue
        for f in os.listdir(d):
            m = _re.match(r'^NIFTY_OPT_1min_(\d{4}-\d{2}-\d{2})_exp', f)
            if not m:
                continue
            dt = m.group(1)
            if trade_start <= dt <= trade_end:
                all_dates.add(dt)
            elif seed_start <= dt < trade_start:
                seed_dates.add(dt)

    trading_days = sorted(all_dates)
    all_needed   = sorted(seed_dates | all_dates)
    print(f"Loading {len(trading_days)} trading days ({trade_start} to {trade_end}) + {len(seed_dates)} seed days", flush=True)

    day_candles, day_ohlc, day_optlkp = {}, {}, {}
    for dt in all_needed:
        exp = get_weekly_expiry(dt)
        df  = load_opts(dt, exp)
        if df is None or df.empty:
            y, m2, d2 = map(int, exp.split('-'))
            exp2 = (date(y, m2, d2) + timedelta(days=7)).strftime('%Y-%m-%d')
            df   = load_opts(dt, exp2)
            if df is not None and not df.empty:
                exp = exp2
        if df is None or df.empty:
            continue
        spot_1min = derive_nifty_1min(df)
        if spot_1min is None or spot_1min.empty:
            continue
        candles_5m = build_5min_candles(spot_1min)
        if not candles_5m:
            continue
        day_candles[dt] = candles_5m
        highs = [c[2] for c in candles_5m]; lows = [c[3] for c in candles_5m]
        day_ohlc[dt]   = (max(highs), min(lows), candles_5m[0][1], candles_5m[-1][4])
        day_optlkp[dt] = build_opt_lookup(df)

    print(f"Loaded candles for {len(day_candles)} days.", flush=True)
    return day_candles, day_ohlc, day_optlkp, trading_days


def run_backtest():
    # Collect all trading dates June–October 2026
    all_dates = set()
    for part in PARTS:
        d = os.path.join(DATA_DIR, part, 'NIFTY', 'OPT_1min')
        if not os.path.exists(d):
            continue
        for f in os.listdir(d):
            m = __import__('re').match(r'^NIFTY_OPT_1min_(\d{4}-\d{2}-\d{2})_exp', f)
            if m:
                dt = m.group(1)
                if '2026-06-01' <= dt <= '2026-10-31':
                    all_dates.add(dt)
    trading_days = sorted(all_dates)
    print(f"Found {len(trading_days)} trading days (June–October 2026)", flush=True)

    # Build NIFTY 5-min candles per day (need previous day for PDH/PDL)
    # Include one day before June 1 for PDH/PDL context
    prev_dates = set()
    for part in PARTS:
        d = os.path.join(DATA_DIR, part, 'NIFTY', 'OPT_1min')
        if not os.path.exists(d):
            continue
        for f in os.listdir(d):
            m = __import__('re').match(r'^NIFTY_OPT_1min_(\d{4}-\d{2}-\d{2})_exp', f)
            if m:
                dt = m.group(1)
                if '2026-05-01' <= dt < '2026-06-01':
                    prev_dates.add(dt)

    all_needed = sorted(prev_dates | all_dates)

    # For each day, derive NIFTY candles (use the nearest future expiry)
    print("Building NIFTY spot candles from put-call parity...", flush=True)
    day_candles = {}   # date_str -> list of 5-min candles
    day_ohlc    = {}   # date_str -> (day_high, day_low, day_open, day_close)
    day_optlkp  = {}   # date_str -> option premium lookup

    for dt in all_needed:
        exp = get_weekly_expiry(dt)
        # Try nearest expiry first, then try next expiry
        df = load_opts(dt, exp)
        if df is None or df.empty:
            # Try next Tuesday
            y, m, d = map(int, exp.split('-'))
            exp2 = (date(y, m, d) + timedelta(days=7)).strftime('%Y-%m-%d')
            df   = load_opts(dt, exp2)
            if df is not None and not df.empty:
                exp = exp2

        if df is None or df.empty:
            print(f"  {dt}: no options data found", flush=True)
            continue

        spot_1min = derive_nifty_1min(df)
        if spot_1min is None or spot_1min.empty:
            print(f"  {dt}: could not derive spot", flush=True)
            continue

        candles_5m = build_5min_candles(spot_1min)
        if not candles_5m:
            print(f"  {dt}: no 5-min candles", flush=True)
            continue

        day_candles[dt] = candles_5m
        highs  = [c[2] for c in candles_5m]
        lows   = [c[3] for c in candles_5m]
        day_ohlc[dt]   = (max(highs), min(lows), candles_5m[0][1], candles_5m[-1][4])
        day_optlkp[dt] = build_opt_lookup(df)

    print(f"Loaded candles for {len(day_candles)} days.", flush=True)

    # Run simulation for each June–October trading day
    results = []
    # Seed prev_date from last loaded May day so June-1 gets PDH/PDL
    may_days = sorted(d for d in day_ohlc if d < trading_days[0])
    prev_date = may_days[-1] if may_days else None

    for dt in trading_days:
        if dt not in day_candles:
            results.append({'date': dt, 'day_type': 'no_data', 'pnl': 0, 'pnl_pct': 0.0,
                            'trades': [], 'pdh': None, 'pdl': None})
            continue

        candles = day_candles[dt]
        lkp     = day_optlkp[dt]
        exp     = get_weekly_expiry(dt)

        # Find PDH/PDL from previous trading day
        pdh = pdl = None
        if prev_date and prev_date in day_ohlc:
            pdh, pdl = day_ohlc[prev_date][0], day_ohlc[prev_date][1]

        prev_date = dt

        if pdh is None or pdl is None:
            results.append({'date': dt, 'day_type': 'no_prev', 'pnl': 0, 'pnl_pct': 0.0,
                            'trades': [], 'pdh': None, 'pdl': None})
            continue

        day_type = classify_day(candles, pdh, pdl)

        pnl    = 0
        trades = []

        try:
            if day_type == 'gap':
                pnl, trades = sim_gap_go(candles, pdh, pdl, dt, exp, lkp)
                if pnl is None:
                    pnl = 0; day_type = 'no_trade'
            elif day_type == 'range':
                pnl, trades = sim_range_day(candles, pdh, pdl, dt, exp, lkp)
                if pnl is None:
                    pnl = 0; day_type = 'no_trade'
            elif day_type == 'pdhl':
                pnl, trades = sim_pdhl(candles, pdh, pdl, dt, exp, lkp)
                if pnl is None:
                    pnl = 0; day_type = 'no_trade'
            # 'none' → no trade
        except Exception as e:
            print(f"  {dt} error: {e}", flush=True)
            pnl = 0; trades = []

        pnl_pct = round(pnl / CAPITAL * 100, 2)
        results.append({
            'date': dt,
            'day_type': day_type,
            'pnl': pnl,
            'pnl_pct': pnl_pct,
            'trades': len(trades),
            'pdh': round(pdh, 2) if pdh else None,
            'pdl': round(pdl, 2) if pdl else None,
        })
        status = f"+{pnl_pct:.1f}%" if pnl_pct >= 0 else f"{pnl_pct:.1f}%"
        print(f"  {dt} [{day_type:8s}] PDH={pdh:.0f} PDL={pdl:.0f}  {status}  ({len(trades)} trades)", flush=True)

    return results, day_candles, day_ohlc, day_optlkp, trading_days

def print_summary(results):
    tradeable = [r for r in results if r['day_type'] not in ('no_data', 'no_prev', 'no_trade', 'none')]
    no_trade  = [r for r in results if r['day_type'] in ('no_trade', 'none')]
    no_data   = [r for r in results if r['day_type'] in ('no_data', 'no_prev')]

    above5    = [r for r in tradeable if r['pnl_pct'] >= 5.0]
    below5pos = [r for r in tradeable if 0 < r['pnl_pct'] < 5.0]
    breakeven = [r for r in tradeable if r['pnl_pct'] == 0.0]
    loss_days = [r for r in tradeable if r['pnl_pct'] < 0.0]

    total_pnl = sum(r['pnl'] for r in tradeable)

    print("\n" + "="*70)
    print("  NIFTY AUTOTRADE BACKTEST  |  June - October 2026  |  Rs 1,00,000")
    print("  Strategy: PDH/PDL default mode | OTM=1 | SL=20pts | Max 3 SLs")
    print("  Gap & Go (ATM, 10% capital) | Range Day (ATM) | Trail 160/150pts")
    print("="*70)
    print(f"  Total trading days available : {len(tradeable) + len(no_trade)}")
    print(f"  Days with trades             : {len(tradeable)}")
    print(f"  No-trade days (level not hit): {len(no_trade)}")
    print(f"  Days with no data            : {len(no_data)}")
    print()
    print(f"  {'>=5% profit days':<30}: {len(above5):>4}  ({100*len(above5)/max(1,len(tradeable)):.1f}% of trade days)")
    print(f"  {'0-5% profit days':<30}: {len(below5pos):>4}  ({100*len(below5pos)/max(1,len(tradeable)):.1f}%)")
    print(f"  {'Breakeven (0%) days':<30}: {len(breakeven):>4}")
    print(f"  {'Loss days':<30}: {len(loss_days):>4}  ({100*len(loss_days)/max(1,len(tradeable)):.1f}%)")
    print()
    print(f"  Net P&L over period          : Rs{total_pnl:>10,}")
    print(f"  Net return on Rs1,00,000      : {total_pnl/CAPITAL*100:.1f}%")
    print()

    # Day type breakdown
    for dt in ('gap', 'range', 'pdhl'):
        sub = [r for r in tradeable if r['day_type'] == dt]
        if sub:
            win  = [r for r in sub if r['pnl_pct'] >= 5]
            loss = [r for r in sub if r['pnl_pct'] < 0]
            avg  = sum(r['pnl'] for r in sub) / len(sub)
            print(f"  {dt.upper()} days: {len(sub):>3}  |  >=5%: {len(win)}  |  loss: {len(loss)}  |  avg P&L: Rs{avg:>8,.0f}")

    print()
    print("  Top 10 best days:")
    for r in sorted(tradeable, key=lambda x: -x['pnl'])[:10]:
        print(f"    {r['date']} [{r['day_type']:8s}] {r['pnl_pct']:+.1f}%  Rs{r['pnl']:>8,}")
    print()
    print("  Top 10 worst days:")
    for r in sorted(tradeable, key=lambda x: x['pnl'])[:10]:
        print(f"    {r['date']} [{r['day_type']:8s}] {r['pnl_pct']:+.1f}%  Rs{r['pnl']:>8,}")
    print("="*70)

    # Full daily table
    print("\n  DATE       DAY_TYPE   PDH    PDL    P&L%    P&L(Rs)")
    print("  " + "-"*58)
    for r in results:
        if r['day_type'] in ('no_data', 'no_prev'):
            continue
        sign = '+' if r['pnl_pct'] >= 0 else ''
        print(f"  {r['date']} {r['day_type']:9s}  "
              f"{str(round(r['pdh'])) if r['pdh'] else '—':>6}  "
              f"{str(round(r['pdl'])) if r['pdl'] else '—':>6}  "
              f"{sign}{r['pnl_pct']:5.1f}%  Rs{r['pnl']:>8,}")

if __name__ == '__main__':
    # Original analysis (trail SL + EOD exit)
    print("\n--- Original analysis: trail SL / EOD exit ---")
    results, day_candles, day_ohlc, day_optlkp, trading_days = run_backtest()
    print_summary(results)

    print("\n\n=== MAX 3 SLs / day ===")
    res3_3  = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=3)
    print_target_summary(res3_3, 0.03, max_sl=3)
    res4_3  = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=3)
    print_target_summary(res4_3, 0.04, max_sl=3)
    res5_3  = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=3)
    print_target_summary(res5_3, 0.05, max_sl=3)
    res20_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.20, max_sl=3)
    print_target_summary(res20_3, 0.20, max_sl=3)
    res30_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.30, max_sl=3)
    print_target_summary(res30_3, 0.30, max_sl=3)

    print("\n\n=== MAX 2 SLs / day ===")
    res3_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=2)
    print_target_summary(res3_2, 0.03, max_sl=2)
    res4_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=2)
    print_target_summary(res4_2, 0.04, max_sl=2)
    res5_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=2)
    print_target_summary(res5_2, 0.05, max_sl=2)

    print("\n\n=== MAX 1 SL / day ===")
    res3_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=1)
    print_target_summary(res3_1, 0.03, max_sl=1)
    res4_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=1)
    print_target_summary(res4_1, 0.04, max_sl=1)
    res5_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=1)
    print_target_summary(res5_1, 0.05, max_sl=1)

    print("\n\n=== MAX 3 SLs / day | DUAL SL: tighter of (45pts-entry, 20pts-base) ===")
    resd3_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=3, dual_sl=True)
    print_target_summary(resd3_3, 0.03, max_sl=3, dual_sl=True)
    resd4_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=3, dual_sl=True)
    print_target_summary(resd4_3, 0.04, max_sl=3, dual_sl=True)
    resd5_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=3, dual_sl=True)
    print_target_summary(resd5_3, 0.05, max_sl=3, dual_sl=True)

    print("\n\n=== MAX 2 SLs / day | DUAL SL ===")
    resd3_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=2, dual_sl=True)
    print_target_summary(resd3_2, 0.03, max_sl=2, dual_sl=True)
    resd4_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=2, dual_sl=True)
    print_target_summary(resd4_2, 0.04, max_sl=2, dual_sl=True)
    resd5_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=2, dual_sl=True)
    print_target_summary(resd5_2, 0.05, max_sl=2, dual_sl=True)

    print("\n\n=== MAX 1 SL / day | DUAL SL ===")
    resd3_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=1, dual_sl=True)
    print_target_summary(resd3_1, 0.03, max_sl=1, dual_sl=True)
    resd4_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=1, dual_sl=True)
    print_target_summary(resd4_1, 0.04, max_sl=1, dual_sl=True)
    resd5_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=1, dual_sl=True)
    print_target_summary(resd5_1, 0.05, max_sl=1, dual_sl=True)

    # ── Rs 30,000 capital per trade runs (dual SL, all max_sl variants) ─────────
    C30 = 30_000
    print("\n\n=== Rs 30,000/trade | MAX 3 SLs | DUAL SL ===")
    r30d3_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=3, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d3_3, 0.03, max_sl=3, dual_sl=True)
    r30d4_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=3, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d4_3, 0.04, max_sl=3, dual_sl=True)
    r30d5_3 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=3, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d5_3, 0.05, max_sl=3, dual_sl=True)

    print("\n\n=== Rs 30,000/trade | MAX 2 SLs | DUAL SL ===")
    r30d3_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=2, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d3_2, 0.03, max_sl=2, dual_sl=True)
    r30d4_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=2, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d4_2, 0.04, max_sl=2, dual_sl=True)
    r30d5_2 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=2, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d5_2, 0.05, max_sl=2, dual_sl=True)

    print("\n\n=== Rs 30,000/trade | MAX 1 SL | DUAL SL ===")
    r30d3_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.03, max_sl=1, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d3_1, 0.03, max_sl=1, dual_sl=True)
    r30d4_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.04, max_sl=1, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d4_1, 0.04, max_sl=1, dual_sl=True)
    r30d5_1 = run_backtest_target(day_candles, day_ohlc, day_optlkp, trading_days, 0.05, max_sl=1, dual_sl=True, cap_per_trade=C30)
    print_target_summary(r30d5_1, 0.05, max_sl=1, dual_sl=True)

    out = os.path.join(os.path.dirname(__file__), 'backtest_results_2026.json')
    with open(out, 'w', encoding='utf-8') as f:
        json.dump({'original': results,
                   'sl3_3pct': res3_3,  'sl3_4pct': res4_3,  'sl3_5pct': res5_3,
                   'sl3_20pct': res20_3, 'sl3_30pct': res30_3,
                   'sl2_3pct': res3_2,  'sl2_4pct': res4_2,  'sl2_5pct': res5_2,
                   'sl1_3pct': res3_1,  'sl1_4pct': res4_1,  'sl1_5pct': res5_1,
                   'dual_sl3_3pct': resd3_3, 'dual_sl3_4pct': resd4_3, 'dual_sl3_5pct': resd5_3,
                   'dual_sl2_3pct': resd3_2, 'dual_sl2_4pct': resd4_2, 'dual_sl2_5pct': resd5_2,
                   'dual_sl1_3pct': resd3_1, 'dual_sl1_4pct': resd4_1, 'dual_sl1_5pct': resd5_1,
                   'c30_dual_sl3_3pct': r30d3_3, 'c30_dual_sl3_4pct': r30d4_3, 'c30_dual_sl3_5pct': r30d5_3,
                   'c30_dual_sl2_3pct': r30d3_2, 'c30_dual_sl2_4pct': r30d4_2, 'c30_dual_sl2_5pct': r30d5_2,
                   'c30_dual_sl1_3pct': r30d3_1, 'c30_dual_sl1_4pct': r30d4_1, 'c30_dual_sl1_5pct': r30d5_1},
                  f, indent=2)
    print(f"\nAll results saved to {out}")
