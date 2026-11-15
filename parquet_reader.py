import sys, json
import pandas as pd

items = json.loads(sys.stdin.read())
result = {}

RIGHT_MAP = {'Call': 'CE', 'Put': 'PE'}

for item in items:
    try:
        df = pd.read_parquet(item['file'])

        # Normalise column names across schema variants
        if 'datetime' in df.columns:
            df = df.rename(columns={'datetime': 'timestamp', 'strike_price': 'strike', 'right': 'option_type'})
            df['option_type'] = df['option_type'].map(RIGHT_MAP)

        df = df[['timestamp', 'strike', 'option_type', 'close']]

        lookup = {}
        for row in df.itertuples(index=False):
            ts = row.timestamp
            try:
                time_str = ts.strftime('%H:%M')
            except Exception:
                time_str = str(ts)[11:16]
            key = f"{int(row.strike)}_{row.option_type}_{time_str}"
            lookup[key] = float(row.close)

        result[f"{item['date']}_{item['expiry']}"] = lookup
    except Exception:
        pass  # skip unreadable files

print(json.dumps(result))
