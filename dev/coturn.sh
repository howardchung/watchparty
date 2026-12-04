#!/bin/bash
set -euo pipefail

# install docker
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi

# coturn
docker rm -f coturn 2>/dev/null || true
docker run -d --network=host --name=coturn coturn/coturn \
  -n --log-file=stdout \
  --lt-cred-mech \
  --user=username:password \
  --realm=watchparty.me
