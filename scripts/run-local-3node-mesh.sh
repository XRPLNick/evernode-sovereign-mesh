#!/usr/bin/env bash
# Build & launch a real 3-node networked HotPocket BFT Sovereign Mesh v2.0 cluster locally in Podman/Docker.
#
# Uses the flagship 6-chain `mesh.json` (Bitcoin Core v28.1, Ethereum Helios v0.12.2,
# Cardano Mithril v0.13.9, Stellar XDR, Midnight Blake2b-256, Xahau UNL) + custom `defineMeshApp`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CONFIG_PATH="${CONFIG_PATH:-${REPO_ROOT}/mesh.json}"
IMAGE_TAG="${IMAGE_TAG:-localhost/evernode-sovereign-mesh:local}"

cd "${REPO_ROOT}"
exec node cli/sovereign-mesh.mjs dev --config "${CONFIG_PATH}" --image "${IMAGE_TAG}" "$@"
