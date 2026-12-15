/**
 * Flagship 6-Chain Reference Application — Sovereign Multi-Chain Treasury Guard
 *
 * Demonstrates custom deterministic business logic running inside HotPocket BFT consensus
 * over live cryptographically verified state from:
 *   - Ethereum Mainnet (a16z Helios v0.12.2 BLS12-381 Sync Committee + MPT eth_getProof)
 *   - Midnight (Substrate SCALE Blake2b-256 finalized stateRoot)
 *   - Cardano Mainnet (IOG Mithril SPO STM certificate chain)
 *   - Bitcoin (bitcoind v28.1 P2P + double-SHA256 PoW)
 *   - Stellar (XDR SHA-256 quorum) & Xahau (UNL validated ledger)
 */

const path = require("node:path");
const { defineMeshApp } =
  globalThis.__SOVEREIGN_MESH_SDK__ || require(path.resolve(__dirname, "../../sdk/core.cjs"));

module.exports = defineMeshApp({
  name: "sovereign-multichain-treasury-guard",
  version: "2.0.0",
  description:
    "Deterministic BFT policy engine verifying Ethereum Helios BLS/MPT proofs + Midnight Blake2b-256 + Cardano Mithril + Bitcoin PoW before authorizing cross-chain treasury releases.",
  initialState: {
    policy: {
      requiredChains: ["ethereum", "midnight", "cardano", "bitcoin"],
      requireEthereumMptProof: true,
      maxReleaseAmount: 1000000,
    },
    totalAuthorized: 0,
    cumulativeAmount: 0,
    releases: [],
  },
  actions: {
    configure_policy(ctx) {
      const reqChains = Array.isArray(ctx.params.requiredChains) && ctx.params.requiredChains.length > 0
        ? [...new Set(ctx.params.requiredChains.map((c) => String(c).trim().toLowerCase()))].sort()
        : ctx.state.policy.requiredChains;
      const maxAmt = Number(ctx.params.maxReleaseAmount ?? ctx.state.policy.maxReleaseAmount);
      if (!Number.isFinite(maxAmt) || maxAmt <= 0) {
        return { ok: false, error: "invalid_max_release_amount" };
      }
      const nextPolicy = {
        requiredChains: reqChains,
        requireEthereumMptProof:
          ctx.params.requireEthereumMptProof !== undefined
            ? Boolean(ctx.params.requireEthereumMptProof)
            : Boolean(ctx.state.policy.requireEthereumMptProof),
        maxReleaseAmount: maxAmt,
      };
      return {
        state: {
          ...ctx.state,
          policy: nextPolicy,
        },
        result: {
          updatedAtLclSeq: ctx.lclSeqNo,
          policy: nextPolicy,
        },
        emitCertificate: true,
      };
    },

    authorize_multichain_release(ctx) {
      const amount = Number(ctx.params.amount ?? 0);
      const recipient = String(ctx.params.recipient || "").trim();
      const targetChain = String(ctx.params.targetChain || "xahau").trim().toLowerCase();
      const memo = String(ctx.params.memo || "Multi-chain verified treasury release").trim();

      if (!Number.isFinite(amount) || amount <= 0) {
        return { ok: false, error: "invalid_amount" };
      }
      if (amount > Number(ctx.state.policy.maxReleaseAmount || 1000000)) {
        return { ok: false, error: "exceeds_policy_limit", details: { max: ctx.state.policy.maxReleaseAmount } };
      }
      if (!recipient) {
        return { ok: false, error: "missing_recipient" };
      }

      const requiredChains = Array.isArray(ctx.state.policy?.requiredChains)
        ? ctx.state.policy.requiredChains
        : ["ethereum", "midnight", "cardano", "bitcoin"];
      const missingChains = requiredChains.filter((c) => !ctx.verifiedChains?.[c]?.verified);
      if (missingChains.length > 0) {
        return {
          ok: false,
          error: "required_chains_unverified",
          details: { missingChains },
        };
      }

      if (
        ctx.state.policy?.requireEthereumMptProof &&
        requiredChains.includes("ethereum") &&
        !ctx.verifiedChains?.ethereum?.mptProofVerified
      ) {
        return { ok: false, error: "ethereum_mpt_proof_missing" };
      }

      const nextId = Number(ctx.state.totalAuthorized || 0) + 1;
      const proofAnchors = {};
      for (const c of requiredChains) {
        const info = ctx.verifiedChains[c];
        if (c === "ethereum") {
          proofAnchors.ethereum = {
            height: info.height,
            finalizedHeight: info.finalizedHeight,
            blockHash: info.blockHash,
            stateRoot: info.stateRoot,
            depositContractEth: info.depositContractEth,
            mptProofVerified: info.mptProofVerified,
          };
        } else if (c === "bitcoin") {
          proofAnchors.bitcoin = { height: info.height, headers: info.headers, bestHash: info.bestHash };
        } else if (c === "cardano") {
          proofAnchors.cardano = { epoch: info.epoch, certificateHash: info.certificateHash };
        } else if (c === "midnight") {
          proofAnchors.midnight = { height: info.height, finalizedHash: info.finalizedHash, stateRoot: info.stateRoot };
        } else if (c === "stellar") {
          proofAnchors.stellar = { sequence: info.sequence, hash: info.hash };
        } else if (c === "xahau") {
          proofAnchors.xahau = { ledgerIndex: info.ledgerIndex, ledgerHash: info.ledgerHash };
        }
      }

      const releaseRecord = {
        releaseId: nextId,
        targetChain,
        recipient,
        amount,
        memo,
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        proofAnchors,
      };

      return {
        state: {
          ...ctx.state,
          totalAuthorized: nextId,
          cumulativeAmount: Number((Number(ctx.state.cumulativeAmount || 0) + amount).toFixed(4)),
          releases: [releaseRecord, ...(Array.isArray(ctx.state.releases) ? ctx.state.releases : [])].slice(0, 20),
        },
        result: releaseRecord,
        emitCertificate: true,
      };
    },
  },
});
