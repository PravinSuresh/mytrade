# MyTrade — Nifty Options Strategy Tracker

A React and Node.js application for C-H NIFTY options trading with Zerodha Kite.

## Features

- Analysis with live bot status, Chart View and Weekly Target
- P&L Rules with paper trades and the active C-H rule set
- Historical untouched levels from completed Kite daily candles
- C-H live entries use 1 lot through ₹60,000 available margin, 2 above ₹60,000 and below ₹1,00,000, then 3 at ₹1,00,000 plus 1 per further ₹50,000 (maximum 25). Each new entry is sized independently. The dropdown controls paper trades only. Both retain margin checks and weekly protection.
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
ZERODHA_API_KEY=your_api_key_here
ZERODHA_API_SECRET=your_api_secret_here
ZERODHA_ACCESS_TOKEN=leave_blank_use_web_login
PORT=3001
```

### 3. Get your Zerodha API credentials

1. Log in to [developers.kite.trade](https://developers.kite.trade/)
2. Keep the existing Kite app and its production **Redirect URL** `https://pravintrading.duckdns.org/api/zerodha/callback`. Login establishes a session on production only.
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
| `ZERODHA_API_KEY` | Kite Connect app API key |
| `ZERODHA_API_SECRET` | Kite Connect app API secret |
| `ZERODHA_ACCESS_TOKEN` | Leave blank — generated daily via web login |
| `PORT` | Port the Express server listens on (default: 3001) |

---

## Important Notes

- **Never commit your `.env` file** — it contains your API keys
- **Never commit `zerodha_session.json`** — it contains your live session token
- Both files are already listed in `.gitignore`

---

## License

For personal use only. Not affiliated with Zerodha.
