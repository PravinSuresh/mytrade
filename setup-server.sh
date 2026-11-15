#!/bin/bash
# Run this ONCE on a fresh Hetzner Ubuntu 22.04 server
# Usage: bash setup-server.sh

set -e

echo "=== Installing Node.js 20 ==="
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

echo "=== Installing Nginx ==="
sudo apt-get install -y nginx apache2-utils

echo "=== Installing PM2 ==="
sudo npm install -g pm2

echo "=== Creating app directory ==="
mkdir -p ~/tradinghelp/logs

echo ""
echo "=== Done! Next steps: ==="
echo "1. Upload your project:  scp -r ./tradinghelp root@YOUR_IP:~/"
echo "2. SSH into server:      ssh root@YOUR_IP"
echo "3. Run:                  bash deploy.sh"
