#!/usr/bin/env bash
# End-to-end verification of the local 3-node HotPocket BFT Sovereign Mesh cluster.
# Verifies:
#   1. All 3 HotPocket BFT nodes converge on lclSeqNo >= 5 with 3-node UNL.
#   2. All 5 real chain verifiers (Bitcoin P2P, Cardano Mithril, Stellar XDR, Midnight Blake2b-256, Xahau UNL)
#      reach verified=true on all 3 nodes.
#   3. Live POST /api/coordinate commits a 3-of-3 (or >=2-of-3) Ed25519-signed Cross-Chain Execution Certificate
#      replicated identically across all 3 containers.

set -euo pipefail

echo "=== 1. Waiting for 3-Node HotPocket BFT convergence & 5/5 real chain verifications (up to 150s) ==="
CONVERGED=0
for attempt in $(seq 1 30); do
  H1="$(curl -fsS http://127.0.0.1:18181/health 2>/dev/null || echo '{}')"
  H2="$(curl -fsS http://127.0.0.1:18182/health 2>/dev/null || echo '{}')"
  H3="$(curl -fsS http://127.0.0.1:18183/health 2>/dev/null || echo '{}')"

  L1="$(echo "$H1" | jq -r '.lclSeqNo // 0')"
  L2="$(echo "$H2" | jq -r '.lclSeqNo // 0')"
  L3="$(echo "$H3" | jq -r '.lclSeqNo // 0')"
  V1="$(echo "$H1" | jq -r '.localVerifiedCount // 0')"
  V2="$(echo "$H2" | jq -r '.localVerifiedCount // 0')"
  V3="$(echo "$H3" | jq -r '.localVerifiedCount // 0')"
  Q1="$(echo "$H1" | jq -r '.quorumChainsVerified // 0')"

  echo "  [poll ${attempt}/30] LCL=(${L1},${L2},${L3}) | localVerified=(${V1}/5,${V2}/5,${V3}/5) | quorumVerified=${Q1}/5"
  if [[ "$L1" -ge 5 && "$L2" -ge 5 && "$L3" -ge 5 && "$V1" -eq 5 && "$V2" -eq 5 && "$V3" -eq 5 && "$Q1" -eq 5 ]]; then
    CONVERGED=1
    break
  fi
  sleep 5
done

echo ""
echo "=== 2. Health summary across all 3 nodes ==="
for p in 18181 18182 18183; do
  echo "--- Node port ${p} ---"
  curl -fsS "http://127.0.0.1:${p}/health" | jq .
done

if [[ "${CONVERGED}" -ne 1 ]]; then
  echo "ERROR: Cluster did not reach full 5/5 verification + 3-node BFT quorum within timeout!" >&2
  exit 1
fi
echo "All 3 HotPocket BFT nodes converged with 5/5 real cryptographic chain verifications!"

echo ""
echo "=== 3. Checking HTML Consensus X-Ray dashboard & Prometheus /metrics ==="
curl -fsS http://127.0.0.1:18181/ | grep -q "Evernode Sovereign Mesh"
echo "Dashboard HTML: 200 OK"
curl -fsS http://127.0.0.1:18181/metrics | grep -E "sovereign_mesh_(chain_verified|quorum_verified|unl_size|lcl_seq)"

echo ""
echo "=== 4. Executing live 3-node Cross-Chain BFT Settlement Intent (POST /api/coordinate) ==="
COORD_RES="$(curl -fsS -X POST http://127.0.0.1:18181/api/coordinate \
  -H 'Content-Type: application/json' \
  -d '{
    "sourceChain": "midnight",
    "targetChain": "xahau",
    "action": "zk_private_cross_chain_release",
    "amount": "250.00",
    "recipient": "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ",
    "zkCondition": "Midnight Blake2b-256 finalized state + Cardano Mithril SPO certificate + Bitcoin Signet P2P PoW"
  }')"
echo "${COORD_RES}" | jq .

CERT_OK="$(echo "${COORD_RES}" | jq -r '.ok')"
CERT_ID="$(echo "${COORD_RES}" | jq -r '.certificate.certificateId')"
SIGNERS="$(echo "${COORD_RES}" | jq -r '.certificate.verifiedSignerCount')"

if [[ "${CERT_OK}" != "true" || -z "${CERT_ID}" || "${SIGNERS}" -lt 2 ]]; then
  echo "ERROR: Cross-chain BFT settlement failed! ok=${CERT_OK} signers=${SIGNERS}" >&2
  exit 1
fi

echo ""
echo "=== 5. Confirming certificateId=${CERT_ID} replicated across ALL 3 independent HotPocket nodes ==="
sleep 4
for p in 18181 18182 18183; do
  FOUND="$(curl -fsS "http://127.0.0.1:${p}/api/status" | jq -r --arg cid "${CERT_ID}" '.consensus.settlements[]? | select(.certificateId == $cid) | .certificateId' | head -n1)"
  echo "  Node :${p} -> replicated certificateId=${FOUND:-MISSING}"
  if [[ "${FOUND}" != "${CERT_ID}" ]]; then
    echo "ERROR: Certificate ${CERT_ID} missing on node :${p}!" >&2
    exit 1
  fi
done

echo ""
echo "SUCCESS! Verified 3-node HotPocket BFT consensus, 5/5 live cryptographic L1 verifications, and ${SIGNERS}/3 Ed25519 cross-chain certificate replicated across all 3 nodes!"
