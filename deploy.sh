#!/bin/bash
# Run this on the Hetzner server each time you deploy an update
# Usage: bash deploy.sh

set -e
cd ~/tradinghelp

echo "=== Installing dependencies ==="
npm install --omit=dev

echo "=== Building frontend ==="
npm run build

echo "=== Starting/reloading app with PM2 ==="
mkdir -p logs
pm2 startOrReload ecosystem.config.cjs --update-env
pm2 save

echo "=== Configuring Nginx ==="
sudo cp nginx.conf /etc/nginx/sites-available/tradinghelp
sudo ln -sf /etc/nginx/sites-available/tradinghelp /etc/nginx/sites-enabled/tradinghelp
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx

echo ""
echo "=== Deployed! ==="
echo "Visit: http://$(curl -s ifconfig.me)"
