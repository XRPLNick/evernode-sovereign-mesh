/**
 * All-12-Chains Evernode Mainnet Systematic Validator & Tri-Chain MultiSig App (`v3.1.0`).
 *
 * Written purely on top of the modular Sovereign Mesh SDK (`defineMeshApp` + `sdk.settlement`):
 *   1. `attest_all_12_chains` — Requires all 12/12 built-in chains (`bitcoin`, `ethereum`, `cardano`,
 *      `stellar`, `midnight`, `xahau`, `xrpl`, `litecoin`, `dogecoin`, `algorand`, `solana`, `zcash`)
 *      to be cryptographically verified by the BFT quorum, captures every chain's live anchor +
 *      Bitcoin Core `daemonSubversion`, and commits a deterministic signed BFT certificate.
 *   2. `configure_trichain_vaults` — Registers non-custodial M-of-N vaults (master keys disabled)
 *      on XRPL Testnet, Xahau Testnet, and Stellar Testnet with initial monotonic L1 sequences.
 *   3. `authorize_trichain_testnet_settlement` — Gated on ALL 12/12 chains verified + strict BFT
 *      replay protection (`settledTriggers`), atomically emits deterministic native M-of-N
 *      `settlementPayloads` for XRPL + Xahau + Stellar simultaneously for validator co-signing.
 */

const path = require("node:path");
const sdkCore =
  globalThis.__SOVEREIGN_MESH_SDK__ || require(path.resolve(__dirname, "../../sdk/core.cjs"));

const { BUILTIN_CHAIN_IDS, defineMeshApp, settlement } = sdkCore;

function summarize12ChainAnchors(verifiedChains) {
  const out = {};
  for (const id of BUILTIN_CHAIN_IDS) {
    const c = verifiedChains?.[id] || {};
    out[id] = {
      verified: Boolean(c.verified),
      network: String(c.network || ""),
      proofMethod: String(c.proofMethod || ""),
      height: Number(c.height ?? c.sequence ?? c.ledgerIndex ?? c.round ?? c.slot ?? c.epoch ?? 0),
      digest: String(
        c.bestHash ||
          c.blockHash ||
          c.certificateHash ||
          c.hash ||
          c.finalizedHash ||
          c.ledgerHash ||
          c.blockhash ||
          c.finalSaplingRoot ||
          ""
      ),
      ...(id === "bitcoin" && c.daemonSubversion ? { daemonSubversion: String(c.daemonSubversion) } : {}),
      ...(id === "ethereum" ? { mptProofVerified: Boolean(c.mptProofVerified) } : {}),
      ...(id === "zcash" ? { equihashValid: Boolean(c.equihashValid) } : {}),
    };
  }
  return out;
}

module.exports = defineMeshApp({
  name: "all-12-chains-mainnet-validator",
  version: "3.1.0",
  description:
    "Systematic 12-chain BFT verifier & tri-chain native M-of-N MultiSig settlement app spanning Bitcoin v32.1, portable Ethereum Helios v0.12.2, Cardano Mithril, Stellar, Midnight, Xahau, XRPL, Litecoin, Dogecoin, Algorand, Solana, and Zcash.",
  initialState: {
    vaults: null,
    totalAttestations: 0,
    attestations: [],
    settledTriggers: {},
    totalTriChainSettlements: 0,
    triChainSettlements: [],
  },
  actions: {
    attest_all_12_chains(ctx) {
      const unverified = BUILTIN_CHAIN_IDS.filter((id) => !ctx.verifiedChains?.[id]?.verified);
      if (unverified.length > 0) {
        return {
          ok: false,
          error: "not_all_12_chains_verified",
          details: { verifiedCount: BUILTIN_CHAIN_IDS.length - unverified.length, unverified },
        };
      }

      const anchors = summarize12ChainAnchors(ctx.verifiedChains);
      const id = Number(ctx.state.totalAttestations || 0) + 1;
      const record = {
        attestationId: id,
        note: String(ctx.params.note || "all-12-chains-verified").slice(0, 160),
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        chainsVerifiedCount: BUILTIN_CHAIN_IDS.length,
        bitcoinSubversion: anchors.bitcoin?.daemonSubversion || "",
        anchors,
      };

      return {
        state: {
          ...ctx.state,
          totalAttestations: id,
          attestations: [record, ...(ctx.state.attestations || [])].slice(0, 10),
        },
        result: { attestation: record },
        emitCertificate: true,
      };
    },

    configure_trichain_vaults(ctx) {
      const xrplVaultAddress = String(ctx.params.xrplVaultAddress || "").trim();
      const xrplNextSequence = Number(ctx.params.xrplNextSequence || 0);
      const xahauVaultAddress = String(ctx.params.xahauVaultAddress || "").trim();
      const xahauNextSequence = Number(ctx.params.xahauNextSequence || 0);
      const xahauNetworkId = Number(ctx.params.xahauNetworkId ?? settlement.XAHAU_TESTNET_NETWORK_ID);
      const stellarVaultPublicKey = String(ctx.params.stellarVaultPublicKey || "").trim();
      const stellarNextSequence = String(ctx.params.stellarNextSequence || "").trim();
      const stellarNetworkPassphrase = String(
        ctx.params.stellarNetworkPassphrase || settlement.STELLAR_TESTNET_PASSPHRASE
      );

      if (!xrplVaultAddress || !Number.isInteger(xrplNextSequence) || xrplNextSequence <= 0) {
        return { ok: false, error: "invalid_xrpl_vault_config" };
      }
      if (!xahauVaultAddress || !Number.isInteger(xahauNextSequence) || xahauNextSequence <= 0) {
        return { ok: false, error: "invalid_xahau_vault_config" };
      }
      if (!stellarVaultPublicKey || !/^\d+$/.test(stellarNextSequence) || BigInt(stellarNextSequence) <= 0n) {
        return { ok: false, error: "invalid_stellar_vault_config" };
      }

      try {
        settlement.decodeXahauClassicAddress(xrplVaultAddress);
        settlement.decodeXahauClassicAddress(xahauVaultAddress);
        settlement.decodeStellarStrKey(stellarVaultPublicKey, 6 << 3);
      } catch (err) {
        return { ok: false, error: "invalid_vault_address_encoding", details: err.message };
      }

      const vaults = {
        xrplVaultAddress,
        xrplNextSequence,
        xahauVaultAddress,
        xahauNextSequence,
        xahauNetworkId,
        stellarVaultPublicKey,
        stellarNextSequence,
        stellarNetworkPassphrase,
        configuredAtLclSeq: ctx.lclSeqNo,
      };
      return {
        state: { ...ctx.state, vaults },
        result: { vaults },
        emitCertificate: true,
      };
    },

    authorize_trichain_testnet_settlement(ctx) {
      const vaults = ctx.state.vaults;
      if (!vaults) return { ok: false, error: "vaults_not_configured" };

      const triggerId = String(ctx.params.triggerId || "").trim();
      if (!triggerId || triggerId.length > 96) {
        return { ok: false, error: "invalid_trigger_id" };
      }
      if (ctx.state.settledTriggers?.[triggerId]) {
        return { ok: false, error: "replay_detected_trigger_already_settled" };
      }

      const unverified = BUILTIN_CHAIN_IDS.filter((id) => !ctx.verifiedChains?.[id]?.verified);
      if (unverified.length > 0) {
        return {
          ok: false,
          error: "not_all_12_chains_verified",
          details: { verifiedCount: BUILTIN_CHAIN_IDS.length - unverified.length, unverified },
        };
      }

      const xrplDestination = String(ctx.params.xrplDestination || "").trim();
      const xrplAmountDrops = String(ctx.params.xrplAmountDrops || "12000000").trim();
      const xahauDestination = String(ctx.params.xahauDestination || "").trim();
      const xahauAmountDrops = String(ctx.params.xahauAmountDrops || "2000000").trim();
      const stellarDestination = String(ctx.params.stellarDestination || "").trim();
      const stellarAmountStroops = String(ctx.params.stellarAmountStroops || "50000000").trim();

      try {
        settlement.decodeXahauClassicAddress(xrplDestination);
        settlement.decodeXahauClassicAddress(xahauDestination);
        settlement.decodeStellarStrKey(stellarDestination, 6 << 3);
      } catch (err) {
        return { ok: false, error: "invalid_destination_address_encoding", details: err.message };
      }
      if (!/^\d+$/.test(xrplAmountDrops) || BigInt(xrplAmountDrops) <= 0n) {
        return { ok: false, error: "non_positive_xrpl_amount" };
      }
      if (!/^\d+$/.test(xahauAmountDrops) || BigInt(xahauAmountDrops) <= 0n) {
        return { ok: false, error: "non_positive_xahau_amount" };
      }
      if (!/^\d+$/.test(stellarAmountStroops) || BigInt(stellarAmountStroops) <= 0n) {
        return { ok: false, error: "non_positive_stellar_amount" };
      }

      const xrplSeq = Number(vaults.xrplNextSequence);
      const xahauSeq = Number(vaults.xahauNextSequence);
      const stellarSeq = BigInt(vaults.stellarNextSequence);

      const xrplPayload = settlement.buildDeterministicXrplPayment({
        account: vaults.xrplVaultAddress,
        destination: xrplDestination,
        amountDrops: xrplAmountDrops,
        feeDrops: "1000",
        sequence: xrplSeq,
        memoTypeUtf8: "smesh_12chain_val",
        memoDataUtf8: triggerId,
      });

      const xahauPayload = settlement.buildDeterministicXahauPayment({
        account: vaults.xahauVaultAddress,
        destination: xahauDestination,
        amountDrops: xahauAmountDrops,
        feeDrops: "1000",
        sequence: xahauSeq,
        networkId: vaults.xahauNetworkId,
        memoTypeUtf8: "smesh_12chain_val",
        memoDataUtf8: triggerId,
      });

      const stellarPayload = settlement.buildDeterministicStellarPayment({
        sourceAccount: vaults.stellarVaultPublicKey,
        destination: stellarDestination,
        amountStroops: stellarAmountStroops,
        feeStroops: 1000,
        sequenceNumber: stellarSeq.toString(),
        memoText: `SM12:${triggerId.slice(0, 22)}`,
        networkPassphrase: vaults.stellarNetworkPassphrase,
      });

      const id = Number(ctx.state.totalTriChainSettlements || 0) + 1;
      const record = {
        settlementId: id,
        triggerId,
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        chainsVerifiedCount: BUILTIN_CHAIN_IDS.length,
        xrplSequence: xrplSeq,
        xahauSequence: xahauSeq,
        stellarSequence: stellarSeq.toString(),
        stellarExpectedTxHash: stellarPayload.expectedTxHash,
      };

      return {
        state: {
          ...ctx.state,
          vaults: {
            ...vaults,
            xrplNextSequence: xrplSeq + 1,
            xahauNextSequence: xahauSeq + 1,
            stellarNextSequence: (stellarSeq + 1n).toString(),
          },
          settledTriggers: { ...(ctx.state.settledTriggers || {}), [triggerId]: record },
          totalTriChainSettlements: id,
          triChainSettlements: [record, ...(ctx.state.triChainSettlements || [])].slice(0, 10),
        },
        result: {
          settlement: record,
          anchors: summarize12ChainAnchors(ctx.verifiedChains),
          settlementPayloads: [xrplPayload, xahauPayload, stellarPayload],
        },
        emitCertificate: true,
      };
    },
  },
});
