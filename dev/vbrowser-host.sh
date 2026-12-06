#!/bin/bash
# Bootstrap script for 2-tier bin-packing VBrowser host VMs.
# Used by HetznerBinPack.updateSnapshot() to build a reusable host snapshot image.
set -euo pipefail

# Disable unattended upgrades so hosts don't stall on apt locks
apt-get remove -y unattended-upgrades || true

# Install Node.js 22 if not present (for vbrowser-host-agent.mjs)
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# Ensure Docker is installed and running
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

# Pre-pull the vbrowser image so on-demand containers start in ~2-5 seconds
docker pull howardc93/vbrowser

cat <<'EOF' > /usr/local/bin/vbrowser-host-agent.mjs
{VBROWSER_HOST_AGENT_SOURCE}
EOF
chmod +x /usr/local/bin/vbrowser-host-agent.mjs

cat <<EOF > /etc/systemd/system/vbrowser-host-agent.service
[Unit]
Description=WatchParty VBrowser Bin-Packing Host Agent
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=simple
Environment=VBROWSER_ADMIN_KEY={VBROWSER_ADMIN_KEY}
Environment=BINPACK_HOST_AGENT_PORT=4000
ExecStart=/usr/bin/node /usr/local/bin/vbrowser-host-agent.mjs
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now vbrowser-host-agent.service
