#!/usr/bin/env bash
# Build & launch a real 3-node networked HotPocket BFT Sovereign Mesh cluster locally in Podman.
#
# Creates:
#   - Podman bridge network: evernode-mesh-net
#   - 3 isolated containers: sovereign-mesh-1 (18181), sovereign-mesh-2 (18182), sovereign-mesh-3 (18183)
#   - Each container runs its own bitcoind v28.1 P2P node, Cardano Mithril verifier, Stellar XDR verifier,
#     Midnight Blake2b-256 verifier, Xahau UNL verifier, and HotPocket hpcore validator.
#   - Executes the owner-signed POST /mesh/bootstrap ceremony to join all 3 into a 66% BFT UNL cluster.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
IMAGE_TAG="${IMAGE_TAG:-localhost/evernode-sovereign-mesh:local}"
NET_NAME="evernode-mesh-net"
STATE_DIR="${REPO_ROOT}/.local-mesh"
BITCOIN_NETWORK="${BITCOIN_NETWORK:-signet}"

cd "${REPO_ROOT}"

echo "=== 1. Building ${IMAGE_TAG} ==="
podman build -t "${IMAGE_TAG}" .

echo "=== 2. Cleaning previous local 3-node mesh (if any) ==="
for i in 1 2 3; do
  podman rm -f "sovereign-mesh-${i}" >/dev/null 2>&1 || true
done
podman network rm "${NET_NAME}" >/dev/null 2>&1 || true
rm -rf "${STATE_DIR}"
mkdir -p "${STATE_DIR}"
podman network create "${NET_NAME}" >/dev/null

echo "=== 3. Generating owner keypair & initializing 3 HotPocket contract directories ==="
OWNER_JSON="$(node --input-type=module -e 'import { generateHpKeypair } from "./container/crypto-primitives.mjs"; console.log(JSON.stringify(generateHpKeypair()));')"
OWNER_PUB="$(echo "${OWNER_JSON}" | jq -r .publicKeyHex)"
OWNER_PRIV="$(echo "${OWNER_JSON}" | jq -r .privateKeyHex)"
CONTRACT_ID="$(node -e 'console.log(require("node:crypto").randomUUID())')"

for i in 1 2 3; do
  podman run --rm --entrypoint /usr/local/bin/hotpocket/hpcore \
    -v "${STATE_DIR}:/mesh-init:Z" \
    "${IMAGE_TAG}" new "/mesh-init/node-${i}" >/dev/null
done

echo "=== 4. Launching 3 networked HotPocket BFT validator containers ==="
for i in 1 2 3; do
  NODE_DIR="${STATE_DIR}/node-${i}"
  HOST_HTTP_PORT=$((18180 + i))
  HOST_HP_PORT=$((18080 + i))
  podman run -d \
    --name "sovereign-mesh-${i}" \
    --network "${NET_NAME}" \
    --device /dev/fuse \
    --cap-add SYS_ADMIN \
    --security-opt label=disable \
    -p "127.0.0.1:${HOST_HTTP_PORT}:8088" \
    -p "127.0.0.1:${HOST_HP_PORT}:8080" \
    -e MESH_CLUSTER_WAIT=true \
    -e MESH_NODE_LABEL="sovereign-mesh-${i}" \
    -e OWNER_PUBKEY="${OWNER_PUB}" \
    -e BITCOIN_NETWORK="${BITCOIN_NETWORK}" \
    -e GP_TCP_PORT_1=8088 \
    -e VERIFIER_INTERVAL_MS=12000 \
    -e QUORUM_SYNC_INTERVAL_MS=10000 \
    -v "${NODE_DIR}:/contract:Z" \
    "${IMAGE_TAG}" >/dev/null
  echo "  Started sovereign-mesh-${i} -> http://127.0.0.1:${HOST_HTTP_PORT}"
done

echo "=== 5. Waiting for HTTP gateways & running owner-signed /mesh/bootstrap UNL ceremony ==="
OWNER_PRIV="${OWNER_PRIV}" CONTRACT_ID="${CONTRACT_ID}" node --input-type=module -e '
import { canonicalJson, signWithHpKey } from "./container/crypto-primitives.mjs";

const ownerPriv = process.env.OWNER_PRIV;
const contractId = process.env.CONTRACT_ID;
const nodes = [
  { idx: 1, hostUrl: "http://127.0.0.1:18181", internalUrl: "http://sovereign-mesh-1:8088", meshAddr: "sovereign-mesh-1:22860" },
  { idx: 2, hostUrl: "http://127.0.0.1:18182", internalUrl: "http://sovereign-mesh-2:8088", meshAddr: "sovereign-mesh-2:22860" },
  { idx: 3, hostUrl: "http://127.0.0.1:18183", internalUrl: "http://sovereign-mesh-3:8088", meshAddr: "sovereign-mesh-3:22860" },
];

for (const n of nodes) {
  for (let a = 1; a <= 30; a++) {
    try {
      const info = await fetch(`${n.hostUrl}/mesh/node-info`, { signal: AbortSignal.timeout(2000) }).then(r => r.json());
      if (info.nodePublicKey) {
        n.nodePublicKey = info.nodePublicKey;
        break;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  if (!n.nodePublicKey) throw new Error(`Failed reading node-info from ${n.hostUrl}`);
  console.log(`  Node ${n.idx} pubkey: ${n.nodePublicKey}`);
}

const unl = nodes.map(n => n.nodePublicKey).sort();
for (const n of nodes) {
  const payload = {
    contractId,
    unl,
    knownPeers: nodes.filter(o => o.idx !== n.idx).map(o => o.meshAddr),
    peerHttpUrls: nodes.filter(o => o.idx !== n.idx).map(o => o.internalUrl),
    threshold: 66,
    roundtime: 2000,
  };
  const signature = signWithHpKey(canonicalJson(payload), ownerPriv);
  const res = await fetch(`${n.hostUrl}/mesh/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ payload, signature }),
  });
  const body = await res.json();
  if (!res.ok || !body.ok) throw new Error(`Bootstrap failed on node ${n.idx}: ${JSON.stringify(body)}`);
  console.log(`  Bootstrapped node ${n.idx}: unlCount=${body.unlCount}, peers=${body.knownPeers.join(",")}`);
}
'

echo ""
echo "3-Node Sovereign Mesh is running!"
echo "  Node 1 X-Ray Dashboard: http://127.0.0.1:18181"
echo "  Node 2 X-Ray Dashboard: http://127.0.0.1:18182"
echo "  Node 3 X-Ray Dashboard: http://127.0.0.1:18183"
echo "Run ./scripts/verify-3node-mesh.sh next to verify live 5-chain BFT convergence & 3-of-3 settlement."
