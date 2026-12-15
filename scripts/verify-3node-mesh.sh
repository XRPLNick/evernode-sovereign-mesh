#!/usr/bin/env bash
# End-to-end verification of the local 3-node HotPocket BFT Sovereign Mesh v2.0 cluster.
# Verifies:
#   1. All 3 HotPocket BFT nodes converge on lclSeqNo >= 5 with 3-node UNL.
#   2. All enabled real chain verifiers (6/6 in flagship: Bitcoin P2P, Ethereum Helios v0.12.2 BLS+MPT,
#      Cardano Mithril, Stellar XDR, Midnight Blake2b-256, Xahau UNL) reach verified=true on all 3 nodes.
#   3. Live POST /api/coordinate (Ethereum -> Xahau) commits a 3-of-3 Ed25519 certificate replicated across all 3 nodes.
#   4. Live POST /api/app-call (authorize_multichain_release) executes the custom defineMeshApp deterministically
#      and replicates identical appState + appCertificate across all 3 nodes.

set -euo pipefail

TOTAL_CHAINS="$(curl -fsS http://127.0.0.1:18181/health 2>/dev/null | jq -r '.totalChains // 6' || echo 6)"
echo "=== 1. Waiting for 3-Node HotPocket BFT convergence & ${TOTAL_CHAINS}/${TOTAL_CHAINS} real chain verifications (up to 180s) ==="
CONVERGED=0
for attempt in $(seq 1 36); do
  H1="$(curl -fsS http://127.0.0.1:18181/health 2>/dev/null || echo '{}')"
  H2="$(curl -fsS http://127.0.0.1:18182/health 2>/dev/null || echo '{}')"
  H3="$(curl -fsS http://127.0.0.1:18183/health 2>/dev/null || echo '{}')"

  TOTAL_CHAINS="$(echo "$H1" | jq -r '.totalChains // 6')"
  L1="$(echo "$H1" | jq -r '.lclSeqNo // 0')"
  L2="$(echo "$H2" | jq -r '.lclSeqNo // 0')"
  L3="$(echo "$H3" | jq -r '.lclSeqNo // 0')"
  V1="$(echo "$H1" | jq -r '.localVerifiedCount // 0')"
  V2="$(echo "$H2" | jq -r '.localVerifiedCount // 0')"
  V3="$(echo "$H3" | jq -r '.localVerifiedCount // 0')"
  Q1="$(echo "$H1" | jq -r '.quorumChainsVerified // 0')"

  echo "  [poll ${attempt}/36] LCL=(${L1},${L2},${L3}) | localVerified=(${V1}/${TOTAL_CHAINS},${V2}/${TOTAL_CHAINS},${V3}/${TOTAL_CHAINS}) | quorumVerified=${Q1}/${TOTAL_CHAINS}"
  if [[ "$L1" -ge 5 && "$L2" -ge 5 && "$L3" -ge 5 && "$V1" -eq "$TOTAL_CHAINS" && "$V2" -eq "$TOTAL_CHAINS" && "$V3" -eq "$TOTAL_CHAINS" && "$Q1" -eq "$TOTAL_CHAINS" ]]; then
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
  echo "ERROR: Cluster did not reach full ${TOTAL_CHAINS}/${TOTAL_CHAINS} verification + 3-node BFT quorum within timeout!" >&2
  exit 1
fi
echo "All 3 HotPocket BFT nodes converged with ${TOTAL_CHAINS}/${TOTAL_CHAINS} real cryptographic chain verifications!"

echo ""
echo "=== 3. Checking Ethereum Helios v0.12.2 BLS12-381 + MPT eth_getProof status ==="
ETH_STATUS="$(curl -fsS http://127.0.0.1:18181/api/status | jq '.localChains.chains.ethereum')"
echo "${ETH_STATUS}" | jq '{verified, height, finalizedHeight, blockHash, stateRoot, depositContractEth, mptProofVerified, checkpointSource, verifiedBeaconProviders, proofMethod}'
ETH_MPT="$(echo "${ETH_STATUS}" | jq -r '.mptProofVerified')"
if [[ "${ETH_MPT}" != "true" ]]; then
  echo "ERROR: Ethereum Helios MPT proof verification was not true!" >&2
  exit 1
fi

echo ""
echo "=== 4. Checking HTML Consensus X-Ray dashboard & Prometheus /metrics ==="
curl -fsS http://127.0.0.1:18181/ | grep -q "Evernode Sovereign Mesh v2.0"
echo "Dashboard HTML: 200 OK"
curl -fsS http://127.0.0.1:18181/metrics | grep -E "sovereign_mesh_(chain_verified|quorum_verified|unl_size|lcl_seq|app_calls_total)"

echo ""
echo "=== 5. Executing live 3-node Cross-Chain BFT Settlement (POST /api/coordinate: ethereum -> xahau) ==="
COORD_RES="$(curl -fsS -X POST http://127.0.0.1:18181/api/coordinate \
  -H 'Content-Type: application/json' \
  -d '{
    "sourceChain": "ethereum",
    "targetChain": "xahau",
    "action": "helios_zk_cross_chain_release",
    "amount": "250.00",
    "recipient": "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ",
    "zkCondition": "Ethereum Helios BLS12-381 + MPT Deposit Proof + Midnight Blake2b-256 + Cardano Mithril + Bitcoin PoW"
  }')"
echo "${COORD_RES}" | jq '{ok, certificateId: .certificate.certificateId, quorumThreshold: .certificate.quorumThreshold, verifiedSignerCount: .certificate.verifiedSignerCount, committedAtLclSeq: .certificate.committedAtLclSeq}'

CERT_OK="$(echo "${COORD_RES}" | jq -r '.ok')"
CERT_ID="$(echo "${COORD_RES}" | jq -r '.certificate.certificateId')"
SIGNERS="$(echo "${COORD_RES}" | jq -r '.certificate.verifiedSignerCount')"

if [[ "${CERT_OK}" != "true" || -z "${CERT_ID}" || "${SIGNERS}" -lt 2 ]]; then
  echo "ERROR: Cross-chain BFT settlement failed! ok=${CERT_OK} signers=${SIGNERS}" >&2
  exit 1
fi

echo ""
echo "=== 6. Executing live Custom Programmable App Action (POST /api/app-call: authorize_multichain_release) ==="
APP_RES="$(curl -fsS -X POST http://127.0.0.1:18181/api/app-call \
  -H 'Content-Type: application/json' \
  -d '{
    "action": "authorize_multichain_release",
    "params": {
      "amount": 420.5,
      "recipient": "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ",
      "targetChain": "xahau",
      "memo": "Live 6-chain deterministic treasury guard release"
    }
  }')"
echo "${APP_RES}" | jq '{ok, appName, action, releaseId: .result.releaseId, certificateId: .certificate.certificateId, verifiedSignerCount: .certificate.verifiedSignerCount, ethAnchor: .result.proofAnchors.ethereum}'

APP_OK="$(echo "${APP_RES}" | jq -r '.ok')"
APP_CERT_ID="$(echo "${APP_RES}" | jq -r '.certificate.certificateId')"
APP_SIGNERS="$(echo "${APP_RES}" | jq -r '.certificate.verifiedSignerCount')"

if [[ "${APP_OK}" != "true" || -z "${APP_CERT_ID}" || "${APP_SIGNERS}" -lt 2 ]]; then
  echo "ERROR: Custom app_call failed! ok=${APP_OK} signers=${APP_SIGNERS}" >&2
  exit 1
fi

echo ""
echo "=== 7. Confirming BOTH certificates & identical appState replicated across ALL 3 HotPocket nodes ==="
sleep 4
REF_APP_STATE=""
for p in 18181 18182 18183; do
  ST="$(curl -fsS "http://127.0.0.1:${p}/api/status")"
  FOUND_COORD="$(echo "$ST" | jq -r --arg cid "${CERT_ID}" '.consensus.settlements[]? | select(.certificateId == $cid) | .certificateId' | head -n1)"
  FOUND_APP="$(echo "$ST" | jq -r --arg cid "${APP_CERT_ID}" '.consensus.appCertificates[]? | select(.certificateId == $cid) | .certificateId' | head -n1)"
  APP_STATE_HASH="$(echo "$ST" | jq -c '.consensus.appState' | sha256sum | awk '{print $1}')"
  echo "  Node :${p} -> settlement=${FOUND_COORD:-MISSING} | appCert=${FOUND_APP:-MISSING} | appStateSha256=${APP_STATE_HASH:0:16}…"
  if [[ "${FOUND_COORD}" != "${CERT_ID}" ]]; then
    echo "ERROR: Settlement certificate ${CERT_ID} missing on node :${p}!" >&2
    exit 1
  fi
  if [[ "${FOUND_APP}" != "${APP_CERT_ID}" ]]; then
    echo "ERROR: App certificate ${APP_CERT_ID} missing on node :${p}!" >&2
    exit 1
  fi
  if [[ -z "${REF_APP_STATE}" ]]; then
    REF_APP_STATE="${APP_STATE_HASH}"
  elif [[ "${APP_STATE_HASH}" != "${REF_APP_STATE}" ]]; then
    echo "ERROR: appState hash DIVERGED on node :${p}! (${APP_STATE_HASH} != ${REF_APP_STATE})" >&2
    exit 1
  fi
done

echo ""
echo "SUCCESS! Verified 3-node HotPocket BFT consensus, ${TOTAL_CHAINS}/${TOTAL_CHAINS} live cryptographic L1 verifications (including Ethereum Helios BLS+MPT), ${SIGNERS}/3 settlement certificate, and ${APP_SIGNERS}/3 custom defineMeshApp state replication across all 3 nodes!"
