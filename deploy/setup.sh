#!/bin/sh
# One-shot setup for a fresh Ubuntu 22.04/24.04 server (2 GB RAM recommended).
#   scp -r server.py requirements.txt docs deploy root@SERVER:/tmp/larain/
#   ssh root@SERVER 'sh /tmp/larain/deploy/setup.sh api.example.org'
set -eu
HOSTNAME_ARG="${1:?usage: setup.sh <api hostname>}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"

apt-get update -q
apt-get install -y -q python3-venv debian-keyring debian-archive-keyring apt-transport-https curl gnupg
# Caddy (automatic HTTPS)
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -y -q caddy
fi
# 2 GB swap as a safety net
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
id larain >/dev/null 2>&1 || useradd --system --home /opt/larain --shell /usr/sbin/nologin larain
mkdir -p /opt/larain
cp -r "$SRC/server.py" "$SRC/requirements.txt" "$SRC/docs" /opt/larain/
[ -d /opt/larain/.venv ] || python3 -m venv /opt/larain/.venv
/opt/larain/.venv/bin/pip install -q --upgrade pip
/opt/larain/.venv/bin/pip install -q -r /opt/larain/requirements.txt
chown -R larain:larain /opt/larain

cp "$SRC/deploy/larain.service" /etc/systemd/system/larain.service
sed "s/api.example.org/$HOSTNAME_ARG/" "$SRC/deploy/Caddyfile" > /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now larain
systemctl restart larain caddy
echo "Done. Check: curl https://$HOSTNAME_ARG/api/healthz"
