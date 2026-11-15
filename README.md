# MyTrade — Nifty Options Strategy Tracker

A React + Node.js web app for simulating and live-trading Nifty options strategies based on Previous Day High/Low (PDH/PDL) breakouts, with Zerodha Kite integration for auto-trading.

---

## Features

- PDH/PDL breakout strategy simulation and backtesting
- First Candle Exception (FCE) logic for 09:15–09:19 entries
- Target mode: auto-calculates lots from 30% of available margin
- Live auto-trading via Zerodha Kite Connect API
- PM2-managed Node.js server with Nginx reverse proxy

---

## Prerequisites

- Node.js 18+
- A [Zerodha Kite Connect](https://kite.trade/) developer account (separate from your trading account)
- Your Zerodha trading account credentials

---

## Setup

### 1. Clone and install dependencies

```bash
git clone https://github.com/PrawinSuresh/mytrade.git
cd mytrade
npm install
```

### 2. Create your environment file

```bash
cp .env.example .env
```

Open `.env` and fill in your values:

```
ANTHROPIC_API_KEY=your_anthropic_api_key_here
ZERODHA_API_KEY=your_api_key_here
ZERODHA_API_SECRET=your_api_secret_here
ZERODHA_ACCESS_TOKEN=leave_blank_use_web_login
PORT=3001
```

### 3. Get your Zerodha API credentials

1. Log in to [developers.kite.trade](https://developers.kite.trade/)
2. Create a new app — set the **Redirect URL** to `http://localhost:3001/zerodha/callback` (or your server URL)
3. Copy the **API Key** and **API Secret** into your `.env` file

> The access token is generated fresh each trading day via OAuth login — you do not need to set it manually.

### 4. Daily login (get today's access token)

Each morning before trading, open the app in your browser and click the **Zerodha Login** button. This redirects you through Kite's OAuth flow and stores the session automatically. The app will not place orders until this step is done.

### 5. Run in development

```bash
npm run dev        # starts the Vite frontend
node server.js     # starts the Express backend (separate terminal)
```

Visit `http://localhost:5173` in your browser.

---

## Production Deployment (Linux server with PM2 + Nginx)

### Install PM2

```bash
npm install -g pm2
```

### Start the server

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup   # follow the printed command to auto-start on reboot
```

### Nginx config

A sample `nginx.conf` is included. It proxies `https://yourdomain.com` → `localhost:3001` and serves the built frontend.

```bash
npm run build                      # builds the React frontend into /dist
sudo cp nginx.conf /etc/nginx/sites-available/mytrade
sudo ln -s /etc/nginx/sites-available/mytrade /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

### Restart after code changes

```bash
pm2 restart tradinghelp
```

---

## Environment Variables Reference

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key (used for AI features) |
| `ZERODHA_API_KEY` | Kite Connect app API key |
| `ZERODHA_API_SECRET` | Kite Connect app API secret |
| `ZERODHA_ACCESS_TOKEN` | Leave blank — generated daily via web login |
| `PORT` | Port the Express server listens on (default: 3001) |

---

## Important Notes

- **Never commit your `.env` file** — it contains your API keys
- **Never commit `zerodha_session.json`** — it contains your live session token
- Both files are already listed in `.gitignore`
- Historical data files (`src/historicaldata/`) are excluded from the repo due to size

---

## License

For personal use only. Not affiliated with Zerodha or Anthropic.
