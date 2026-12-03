#!/bin/bash

# apt-get update
# apt-get install -y curl

# install docker (if not already installed)
# curl -fsSL https://get.docker.com | sh

# install dnsutils and openssl (for per-boot TLS certificate generation)
apt-get install -y dnsutils openssl

# disable unattended-upgrades
# apt-get remove -y unattended-upgrades

# This systemd config starts the vbrowser on reboot (or instances created from a snapshot of this init vm)
cat << 'EOF' > /etc/systemd/system/vbrowser.sh
#!/bin/bash
set -e

mkdir -p /etc/vbrowser
# Generate a fresh ephemeral EC P-256 TLS cert on every boot so no private key is baked into snapshots
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -keyout /etc/vbrowser/key.pem -out /etc/vbrowser/cert.pem \
  -days 365 -nodes -subj "/CN=vbrowser" -addext "subjectAltName=DNS:vbrowser"
chmod 600 /etc/vbrowser/key.pem
chmod 644 /etc/vbrowser/cert.pem

iptables -t nat -A PREROUTING -p tcp --dport 443 -j REDIRECT --to-port 5000

# Optional firewall: restrict TCP 443/5000 to WatchParty server IP(s) (comma-separated IPs/CIDRs)
# WebRTC media (UDP 59000-59100) stays open publicly (DTLS/SRTP encrypted)
ALLOWED_IPS="{VBROWSER_ALLOWED_IP}"
if [ -n "$ALLOWED_IPS" ] && [ "$ALLOWED_IPS" != "{VBROWSER_ALLOWED_IP}" ]; then
  iptables -A INPUT -i lo -j ACCEPT
  IFS=',' read -ra IPS <<< "$ALLOWED_IPS"
  for ip in "${IPS[@]}"; do
    ip=$(echo "$ip" | xargs)
    if [ -n "$ip" ]; then
      iptables -A INPUT -p tcp -s "$ip" --dport 443 -j ACCEPT
      iptables -A INPUT -p tcp -s "$ip" --dport 5000 -j ACCEPT
    fi
  done
  iptables -A INPUT -p tcp --dport 443 -j DROP
  iptables -A INPUT -p tcp --dport 5000 -j DROP
fi

PASSWORD=$(uuidgen)
#RESOLUTION=$(if [ "$(nproc)" -le "2" ]; then echo "1280x720@30"; else echo "1920x1080@30"; fi)
RESOLUTION="1280x720@30"
ADMIN_KEY="{VBROWSER_ADMIN_KEY}"
# docker pull howardc93/vbrowser
docker run -d --rm --name=vbrowser --log-opt max-size=1g --net=host --shm-size=1g --cap-add="SYS_ADMIN" \
  -v /etc/vbrowser:/etc/vbrowser:ro \
  -e DISPLAY=":99.0" \
  -e NEKO_SCREEN=$RESOLUTION \
  -e NEKO_PASSWORD=$PASSWORD \
  -e NEKO_PASSWORD_ADMIN=$PASSWORD \
  -e NEKO_ADMIN_KEY=$ADMIN_KEY \
  -e NEKO_BIND=":5000" \
  -e NEKO_EPR=":59000-59100" \
  -e NEKO_H264="1" \
  -e NEKO_KEY="/etc/vbrowser/key.pem" \
  -e NEKO_CERT="/etc/vbrowser/cert.pem" \
  howardc93/vbrowser
EOF
chmod u+x /etc/systemd/system/vbrowser.sh

cat << 'EOF' > /etc/systemd/system/vbrowser.service
[Unit]
Description=Start VBrowser

[Service]
Type=oneshot
ExecStart=bash /etc/systemd/system/vbrowser.sh

[Install]
WantedBy=multi-user.target
EOF
systemctl enable vbrowser.service

# Pre-pull the image so instances created from this snapshot boot immediately
docker pull howardc93/vbrowser
