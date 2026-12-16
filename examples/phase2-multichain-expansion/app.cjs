/**
 * Phase 2 Multi-Chain Expansion Reference App (`defineMeshApp` + `sdk.settlement`).
 *
 * Coordinates verified state across XRP Ledger, Litecoin (direct P2P scrypt), Dogecoin (direct P2P AuxPoW),
 * Algorand (round + State-Proof anchor), Solana (finalized slot/blockhash quorum), and Zcash (Equihash 200,9
 * + finalSaplingRoot), and emits deterministic native M-of-N MultiSig settlement payloads for BOTH
 * XRP Ledger (`xrpl_multisign_txblob`) and Algorand (`msig` canonical MsgPack) using the same Ed25519 keys.
 */

const path = require("node:path");
const sdkCore =
  globalThis.__SOVEREIGN_MESH_SDK__ || require(path.resolve(__dirname, "../../sdk/core.cjs"));

const { defineMeshApp, settlement } = sdkCore;

module.exports = defineMeshApp({
  name: "phase2-xrpl-algorand-multichain-router",
  version: "3.0.0",
  description:
    "Cross-ecosystem Sovereign Mesh coordinating XRPL, Litecoin, Dogecoin, Algorand, Solana, and Zcash with native M-of-N XRPL + Algorand MultiSig settlements.",
  initialState: {
    vaults: null,
    settledTriggers: {},
    totalSettlements: 0,
    settlements: [],
  },
  actions: {
    configure_phase2_vaults(ctx) {
      const xrplVaultAddress = String(ctx.params.xrplVaultAddress || "").trim();
      const xrplNextSequence = Number(ctx.params.xrplNextSequence || 0);
      const algorandMultisigAddress = String(ctx.params.algorandMultisigAddress || "").trim().toUpperCase();
      const algorandValidatorPubkeys = Array.isArray(ctx.params.algorandValidatorPubkeys)
        ? ctx.params.algorandValidatorPubkeys.map((k) => String(k).toLowerCase())
        : [];
      const algorandThreshold = Number(ctx.params.algorandThreshold || 4);
      const algorandGenesisId = String(ctx.params.algorandGenesisId || "testnet-v1.0");
      const algorandGenesisHashBase64 = String(ctx.params.algorandGenesisHashBase64 || "").trim();

      if (!xrplVaultAddress || !Number.isInteger(xrplNextSequence) || xrplNextSequence <= 0) {
        return { ok: false, error: "invalid_xrpl_vault_config" };
      }
      if (!algorandMultisigAddress || algorandValidatorPubkeys.length < algorandThreshold || !algorandGenesisHashBase64) {
        return { ok: false, error: "invalid_algorand_vault_config" };
      }
      try {
        settlement.decodeXahauClassicAddress(xrplVaultAddress);
        settlement.decodeAlgorandAddress(algorandMultisigAddress);
      } catch (err) {
        return { ok: false, error: "invalid_vault_address_encoding", details: err.message };
      }

      const vaults = {
        xrplVaultAddress,
        xrplNextSequence,
        algorandMultisigAddress,
        algorandValidatorPubkeys,
        algorandThreshold,
        algorandGenesisId,
        algorandGenesisHashBase64,
        configuredAtLclSeq: ctx.lclSeqNo,
      };
      return {
        state: { ...ctx.state, vaults },
        result: { vaults },
        emitCertificate: true,
      };
    },

    execute_xrpl_algorand_settlement(ctx) {
      const vaults = ctx.state.vaults;
      if (!vaults) return { ok: false, error: "vaults_not_configured" };

      const triggerId = String(ctx.params.triggerId || "").trim();
      if (!triggerId) return { ok: false, error: "missing_trigger_id" };
      if (ctx.state.settledTriggers?.[triggerId]) {
        return { ok: false, error: "replay_detected_trigger_already_settled" };
      }

      const requiredChains = Array.isArray(ctx.params.requiredChains) && ctx.params.requiredChains.length > 0
        ? ctx.params.requiredChains
        : ["xrpl", "litecoin", "dogecoin", "algorand"];
      const unverified = requiredChains.filter((c) => !ctx.verifiedChains?.[c]?.verified);
      if (unverified.length > 0) {
        return { ok: false, error: "required_chains_unverified", details: { unverified } };
      }

      const xrplDestination = String(ctx.params.xrplDestination || "").trim();
      const xrplAmountDrops = String(ctx.params.xrplAmountDrops || "1000000").trim();
      const algorandDestination = String(ctx.params.algorandDestination || "").trim().toUpperCase();
      const algorandAmountMicroAlgos = String(ctx.params.algorandAmountMicroAlgos || "100000").trim();
      const firstValid = Number(ctx.params.algorandFirstValid || ctx.verifiedChains?.algorand?.round || 1);
      const lastValid = Number(ctx.params.algorandLastValid || firstValid + 1000);

      const xrplPayload = settlement.buildDeterministicXrplPayment({
        account: vaults.xrplVaultAddress,
        destination: xrplDestination,
        amountDrops: xrplAmountDrops,
        feeDrops: "100",
        sequence: vaults.xrplNextSequence,
        memoTypeUtf8: "smesh_phase2_trigger",
        memoDataUtf8: triggerId,
      });

      const algorandPayload = settlement.buildDeterministicAlgorandPayment({
        multisigAddress: vaults.algorandMultisigAddress,
        validatorHpPubkeys: vaults.algorandValidatorPubkeys,
        threshold: vaults.algorandThreshold,
        destination: algorandDestination,
        amountMicroAlgos: algorandAmountMicroAlgos,
        feeMicroAlgos: 1000,
        firstValid,
        lastValid,
        genesisId: vaults.algorandGenesisId,
        genesisHashBase64: vaults.algorandGenesisHashBase64,
        noteUtf8: `SMESH:${triggerId.slice(0, 32)}`,
      });

      const id = Number(ctx.state.totalSettlements || 0) + 1;
      const record = {
        id,
        triggerId,
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        xrplSequence: vaults.xrplNextSequence,
        algorandExpectedTxId: algorandPayload.expectedTxId,
      };

      return {
        state: {
          ...ctx.state,
          vaults: { ...vaults, xrplNextSequence: vaults.xrplNextSequence + 1 },
          settledTriggers: { ...(ctx.state.settledTriggers || {}), [triggerId]: record },
          totalSettlements: id,
          settlements: [record, ...(ctx.state.settlements || [])].slice(0, 20),
        },
        result: {
          settlement: record,
          settlementPayloads: [xrplPayload, algorandPayload],
        },
        emitCertificate: true,
      };
    },
  },
});
