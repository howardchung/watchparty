#!/bin/bash
# Setup script for an Intel Hetzner Server Auction / Dedicated box with
# Intel Quick Sync (VA-API / /dev/dri/renderD128) and the WatchParty
# bin-packing host agent.
#
# Usage (run as root on Ubuntu/Debian):
#   VBROWSER_ADMIN_KEY="your-secret-key" ./dev/setup-hetzner-quicksync-host.sh
#
# Optional environment variables:
#   BINPACK_HOST_AGENT_PORT=4000          # Agent HTTP port
#   BINPACK_MAX_SLOTS=64                  # Max concurrent containers on this host
#   BINPACK_VAAPI_DRIVER=iHD              # VA-API driver (iHD for Gen8+, i965 for older)
#   VBROWSER_IMAGE=howardc93/vbrowser     # Docker image to pre-pull
#   VMWORKER_IP=""                        # If set and ufw is active, restrict :4000 to this IP
#   AGENT_SOURCE_URL=""                   # Optional raw URL fallback if script is run outside repo
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: please run as root (e.g. sudo VBROWSER_ADMIN_KEY=... $0)" >&2
  exit 1
fi

if [[ -z "${VBROWSER_ADMIN_KEY:-}" ]]; then
  echo "Error: VBROWSER_ADMIN_KEY must be set" >&2
  exit 1
fi

AGENT_PORT="${BINPACK_HOST_AGENT_PORT:-4000}"
MAX_SLOTS="${BINPACK_MAX_SLOTS:-64}"
VAAPI_DRIVER="${BINPACK_VAAPI_DRIVER:-iHD}"
VBROWSER_IMAGE="${VBROWSER_IMAGE:-howardc93/vbrowser}"
VMWORKER_IP="${VMWORKER_IP:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NEEDS_REBOOT=0

echo "==> [1/6] Checking CPU and disabling unattended-upgrades"
if ! grep -qi "GenuineIntel" /proc/cpuinfo; then
  echo "Warning: non-Intel CPU detected; Intel Quick Sync (/dev/dri) may not be available." >&2
fi
apt-get update -y
apt-get remove -y unattended-upgrades || true

echo "==> [2/6] Enabling Intel i915 kernel driver (Hetzner blacklists it by default)"
# Unblacklist i915 in Hetzner's modprobe configs
for conf in /etc/modprobe.d/*.conf; do
  [[ -e "$conf" ]] || continue
  if grep -Eq '^\s*blacklist\s+(i915|intel_agp)\b' "$conf"; then
    echo "    Unblacklisting i915 in $conf"
    sed -i -E 's/^(\s*blacklist\s+(i915|intel_agp)\b)/# \1/' "$conf"
    NEEDS_REBOOT=1
  fi
done

# Remove nomodeset from GRUB (prevents i915 KMS / /dev/dri initialization)
if [[ -f /etc/default/grub ]] && grep -q 'nomodeset' /etc/default/grub; then
  echo "    Removing nomodeset from /etc/default/grub"
  sed -i -E 's/\bnomodeset\b//g' /etc/default/grub
  update-grub
  NEEDS_REBOOT=1
fi

# Ensure i915 loads automatically on boot
echo "i915" > /etc/modules-load.d/i915.conf

echo "==> [3/6] Installing Intel Quick Sync / VA-API drivers and firmware"
apt-get install -y \
  ca-certificates \
  curl \
  python3 \
  linux-firmware \
  vainfo \
  intel-gpu-tools \
  i965-va-driver || true

# Prefer non-free Intel media driver (full H.264/HEVC encode shaders), fall back to free
apt-get install -y intel-media-va-driver-non-free || apt-get install -y intel-media-va-driver

# Rebuild initramfs if we changed modprobe/grub settings
if [[ "${NEEDS_REBOOT}" -eq 1 ]]; then
  update-initramfs -u
fi

# Try loading i915 immediately in case no reboot is needed
if [[ ! -e /dev/dri/renderD128 ]]; then
  modprobe i915 2>/dev/null || true
fi

# Ensure /dev/dri/renderD128 is accessible to containers
cat <<'EOF' > /etc/udev/rules.d/99-dri-permissions.rules
KERNEL=="renderD*", MODE="0666"
EOF
udevadm control --reload-rules || true
udevadm trigger --subsystem-match=drm || true

echo "==> [4/6] Installing Docker and pre-pulling ${VBROWSER_IMAGE}"
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker
docker pull "${VBROWSER_IMAGE}"

echo "==> [5/6] Installing vbrowser-host-agent.py and systemd service"
if [[ -f "${SCRIPT_DIR}/vbrowser-host-agent.py" ]]; then
  cp "${SCRIPT_DIR}/vbrowser-host-agent.py" /usr/local/bin/vbrowser-host-agent.py
elif [[ -n "${AGENT_SOURCE_URL:-}" ]]; then
  curl -fsSL "${AGENT_SOURCE_URL}" -o /usr/local/bin/vbrowser-host-agent.py
else
  echo "Error: ${SCRIPT_DIR}/vbrowser-host-agent.py not found and AGENT_SOURCE_URL not set" >&2
  exit 1
fi
chmod 755 /usr/local/bin/vbrowser-host-agent.py

cat <<EOF > /etc/systemd/system/vbrowser-host-agent.service
[Unit]
Description=WatchParty VBrowser Bin-Packing Host Agent (Quick Sync)
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=simple
Environment=VBROWSER_ADMIN_KEY=${VBROWSER_ADMIN_KEY}
Environment=BINPACK_HOST_AGENT_PORT=${AGENT_PORT}
Environment=BINPACK_MAX_SLOTS=${MAX_SLOTS}
Environment=BINPACK_QUICKSYNC=auto
Environment=BINPACK_VAAPI_DRIVER=${VAAPI_DRIVER}
Environment=VBROWSER_IMAGE=${VBROWSER_IMAGE}
ExecStart=/usr/bin/python3 /usr/local/bin/vbrowser-host-agent.py
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now vbrowser-host-agent.service

# Configure UFW rules only if UFW is already enabled
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "    Configuring UFW rules for host agent and vbrowser ports"
  if [[ -n "${VMWORKER_IP}" ]]; then
    ufw allow from "${VMWORKER_IP}" to any port "${AGENT_PORT}" proto tcp
  else
    ufw allow "${AGENT_PORT}/tcp"
  fi
  ufw allow 5000:5063/tcp
  ufw allow 59000:65399/udp
fi

echo "==> [6/6] Verifying Quick Sync and host agent"
sleep 1
if [[ -e /dev/dri/renderD128 ]]; then
  echo "    /dev/dri/renderD128 is present!"
  LIBVA_DRIVER_NAME="${VAAPI_DRIVER}" vainfo --display drm --device /dev/dri/renderD128 2>&1 \
    | grep -E "Driver version|VAProfileH264" || true
else
  echo "    /dev/dri/renderD128 is NOT present yet."
  NEEDS_REBOOT=1
fi

echo "    Agent /health response:"
curl -fsS -H "x-admin-key: ${VBROWSER_ADMIN_KEY}" "http://127.0.0.1:${AGENT_PORT}/health" || true
echo ""

PUBLIC_IP="$(curl -fsS -4 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
HOST_ID="$(hostname -s)"

echo ""
echo "============================================================"
echo "Setup complete for host: ${HOST_ID} (${PUBLIC_IP})"
if [[ "${NEEDS_REBOOT}" -eq 1 ]]; then
  echo "ACTION REQUIRED: Reboot this server now so Intel i915 initializes /dev/dri/renderD128:"
  echo "  reboot"
  echo "After reboot, verify with:"
  echo "  LIBVA_DRIVER_NAME=${VAAPI_DRIVER} vainfo --display drm --device /dev/dri/renderD128"
  echo "  curl -H 'x-admin-key: <KEY>' http://127.0.0.1:${AGENT_PORT}/health"
fi
echo ""
echo "To register this static box in a bin-packing cluster (e.g. HetznerBinPackEU):"
echo "  INSERT INTO vbrowser_host(cluster, \"hostId\", ip, state, \"creationTime\")"
echo "  VALUES('HetznerBinPackEU', '${HOST_ID}', '${PUBLIC_IP}', 'staging', NOW())"
echo "  ON CONFLICT(cluster, \"hostId\") DO UPDATE SET ip = EXCLUDED.ip, state = 'staging';"
echo "============================================================"
