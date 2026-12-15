#!/usr/bin/env bash
set -euo pipefail

CONTRACT_DIR="/contract"
if [[ "${1:-}" == "run" && -n "${2:-}" ]]; then
  CONTRACT_DIR="$2"
elif [[ -n "${1:-}" && -d "${1:-}" ]]; then
  CONTRACT_DIR="$1"
fi

exec /usr/bin/node /opt/sovereign-mesh/container/supervisor.mjs "${CONTRACT_DIR}"
