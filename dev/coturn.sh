#!/bin/bash
set -euo pipefail

TURN_USERNAME="${TURN_USERNAME:-username}"
TURN_PASSWORD="${TURN_PASSWORD:-password}"
TURN_REALM="${TURN_REALM:-watchparty}"

# install docker
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi

# coturn
docker rm -f coturn 2>/dev/null || true
docker run -d --restart=unless-stopped --network=host --name=coturn coturn/coturn \
  -n --log-file=stdout \
  --lt-cred-mech --fingerprint \
  --no-multicast-peers --no-cli \
  --no-tlsv1 --no-tlsv1_1 \
  --realm="${TURN_REALM}" \
  --user="${TURN_USERNAME}:${TURN_PASSWORD}"
