/**
 * Modular 5-Validator (80% = 4-of-5) Bitcoin Signet -> Native Xahau Testnet + Stellar Testnet App.
 *
 * Written purely on top of the Sovereign Mesh SDK (`defineMeshApp` + `sdk.settlement`) —
 * zero hardcoded bridge logic inside HotPocket or the container supervisor.
 *
 * How it works:
 *   1. `configure_vaults` registers the non-custodial 4-of-5 Xahau Testnet (`SignerListSet` +
 *      `asfDisableMaster`) and 4-of-5 Stellar Testnet (`masterWeight=0`) vault accounts and initial
 *      L1 sequence numbers in deterministic HotPocket BFT state.
 *   2. `execute_bitcoin_dual_settlement` consumes a `ctx.verifiedSourceTx` independently verified
 *      against every validator's local 100%-synced `-assumevalid=0` Bitcoin Signet node, parses the
 *      78-byte `SMESH1` `OP_RETURN` cross-chain trigger committed on Bitcoin L1, enforces strict
 *      BFT replay protection (`settledBitcoinTxs` + `usedNonces`), advances monotonic L1 sequences,
 *      and emits deterministic canonical unsigned Xahau + Stellar `settlementPayloads` inside the
 *      committed 4-of-5 BFT certificate for validator co-signing via `/mesh/cosign-settlement`.
 */

const path = require("node:path");
const sdkCore =
  globalThis.__SOVEREIGN_MESH_SDK__ || require(path.resolve(__dirname, "../../sdk/core.cjs"));

const { defineMeshApp, settlement } = sdkCore;

module.exports = defineMeshApp({
  name: "btc-signet-xahau-stellar-dual-settlement",
  version: "2.2.0",
  description:
    "Single Bitcoin Signet trigger (78-byte SMESH1 OP_RETURN OR pre-committed BFT Settlement Intent) -> deterministic 4-of-5 native multi-signature settlements across both Xahau Testnet and Stellar Testnet with double-layer replay protection.",
  initialState: {
    vaults: null,
    registeredIntents: {},
    settledBitcoinTxs: {},
    usedTriggerNonces: {},
    totalDualReleases: 0,
    releases: [],
  },
  actions: {
    configure_vaults(ctx) {
      const xahauVaultAddress = String(ctx.params.xahauVaultAddress || "").trim();
      const stellarVaultPublicKey = String(ctx.params.stellarVaultPublicKey || "").trim();
      const xahauNextSequence = Number(ctx.params.xahauNextSequence || 0);
      const stellarNextSequence = String(ctx.params.stellarNextSequence || "").trim();
      const xahauNetworkId = Number(ctx.params.xahauNetworkId ?? settlement.XAHAU_TESTNET_NETWORK_ID);
      const stellarNetworkPassphrase = String(
        ctx.params.stellarNetworkPassphrase || settlement.STELLAR_TESTNET_PASSPHRASE
      );

      if (!xahauVaultAddress || !stellarVaultPublicKey) {
        return { ok: false, error: "missing_vault_addresses" };
      }
      if (!Number.isInteger(xahauNextSequence) || xahauNextSequence <= 0) {
        return { ok: false, error: "invalid_xahau_sequence" };
      }
      if (!/^\d+$/.test(stellarNextSequence) || BigInt(stellarNextSequence) <= 0n) {
        return { ok: false, error: "invalid_stellar_sequence" };
      }

      // Validate both addresses decode cleanly via canonical SDK codecs
      try {
        settlement.decodeXahauClassicAddress(xahauVaultAddress);
        settlement.decodeStellarStrKey(stellarVaultPublicKey, 6 << 3);
      } catch (err) {
        return { ok: false, error: "invalid_vault_address_encoding", details: err.message };
      }

      const vaults = {
        xahauVaultAddress,
        xahauNetworkId,
        xahauNextSequence,
        stellarVaultPublicKey,
        stellarNetworkPassphrase,
        stellarNextSequence,
        configuredAtLclSeq: ctx.lclSeqNo,
      };
      return {
        state: {
          ...ctx.state,
          vaults,
        },
        result: { vaults },
        emitCertificate: true,
      };
    },

    register_bitcoin_settlement_intent(ctx) {
      const vaults = ctx.state.vaults;
      if (!vaults) {
        return { ok: false, error: "vaults_not_configured" };
      }

      const txid = String(ctx.params.bitcoinTxid || "").trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(txid)) {
        return { ok: false, error: "invalid_bitcoin_txid" };
      }
      if (ctx.state.settledBitcoinTxs && ctx.state.settledBitcoinTxs[txid]) {
        return { ok: false, error: "replay_detected_bitcoin_tx_already_settled" };
      }
      if (ctx.state.registeredIntents && ctx.state.registeredIntents[txid]) {
        return { ok: false, error: "intent_already_registered_for_bitcoin_tx" };
      }

      const triggerNonce = Number(ctx.params.triggerNonce || 0);
      if (!Number.isInteger(triggerNonce) || triggerNonce <= 0) {
        return { ok: false, error: "invalid_trigger_nonce" };
      }
      const nonceKey = String(triggerNonce);
      if (ctx.state.usedTriggerNonces && ctx.state.usedTriggerNonces[nonceKey]) {
        return { ok: false, error: "replay_detected_nonce_already_used" };
      }

      const xahauDestination = String(ctx.params.xahauDestination || "").trim();
      const stellarDestination = String(ctx.params.stellarDestination || "").trim();
      const xahauAmountDrops = String(ctx.params.xahauAmountDrops || "0").trim();
      const stellarAmountStroops = String(ctx.params.stellarAmountStroops || "0").trim();

      try {
        settlement.decodeXahauClassicAddress(xahauDestination);
        settlement.decodeStellarStrKey(stellarDestination, 6 << 3);
      } catch (err) {
        return { ok: false, error: "invalid_destination_address_encoding", details: err.message };
      }
      if (!/^\d+$/.test(xahauAmountDrops) || BigInt(xahauAmountDrops) <= 0n) {
        return { ok: false, error: "non_positive_xahau_amount" };
      }
      if (!/^\d+$/.test(stellarAmountStroops) || BigInt(stellarAmountStroops) <= 0n) {
        return { ok: false, error: "non_positive_stellar_amount" };
      }

      const intent = {
        bitcoinTxid: txid,
        triggerNonce,
        xahauDestination,
        stellarDestination,
        xahauAmountDrops,
        stellarAmountStroops,
        registeredAtLclSeq: ctx.lclSeqNo,
        registeredAtTimestamp: ctx.timestamp,
      };
      return {
        state: {
          ...ctx.state,
          registeredIntents: {
            ...(ctx.state.registeredIntents || {}),
            [txid]: intent,
          },
          usedTriggerNonces: {
            ...(ctx.state.usedTriggerNonces || {}),
            [nonceKey]: txid,
          },
        },
        result: { intent },
        emitCertificate: true,
      };
    },

    execute_bitcoin_dual_settlement(ctx) {
      const vaults = ctx.state.vaults;
      if (!vaults) {
        return { ok: false, error: "vaults_not_configured" };
      }

      const src = ctx.verifiedSourceTx;
      if (!src || src.verified !== true || src.chain !== "bitcoin" || !src.minConfirmationsMet) {
        return { ok: false, error: "bitcoin_source_tx_not_verified_by_quorum" };
      }

      const txid = String(src.txid || "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(txid)) {
        return { ok: false, error: "invalid_bitcoin_txid" };
      }

      // Layer 1A Replay Protection: Bitcoin TXID can NEVER be settled twice in BFT state
      if (ctx.state.settledBitcoinTxs && ctx.state.settledBitcoinTxs[txid]) {
        return {
          ok: false,
          error: "replay_detected_bitcoin_tx_already_settled",
          details: ctx.state.settledBitcoinTxs[txid],
        };
      }

      // Mode A: 78-byte SMESH1 OP_RETURN committed directly on Bitcoin Signet L1
      // Mode B: Pre-committed 4-of-5 BFT Settlement Intent (memo-less / zero-faucet Bitcoin trigger)
      let triggerMode = "op_return_smesh1";
      let decoded = settlement.decodeSmesh1OpReturn(src.opReturnHex);
      if (!decoded) {
        const reg = ctx.state.registeredIntents?.[txid];
        if (reg) {
          triggerMode = "bft_registered_intent";
          decoded = {
            triggerNonce: reg.triggerNonce,
            xahauDestination: reg.xahauDestination,
            stellarDestination: reg.stellarDestination,
            xahauAmountDrops: reg.xahauAmountDrops,
            stellarAmountStroops: reg.stellarAmountStroops,
          };
        }
      }
      if (!decoded) {
        return {
          ok: false,
          error: "invalid_or_missing_smesh1_op_return_or_registered_intent",
          details: { opReturnHex: src.opReturnHex || null },
        };
      }

      const nonceKey = String(decoded.triggerNonce);
      // Layer 1B Replay Protection: Trigger nonce can NEVER be reused across distinct Bitcoin TXs
      const existingNonceTx = ctx.state.usedTriggerNonces?.[nonceKey];
      if (triggerMode === "op_return_smesh1" && existingNonceTx) {
        return {
          ok: false,
          error: "replay_detected_nonce_already_used",
          details: { triggerNonce: decoded.triggerNonce, existingTxid: existingNonceTx },
        };
      }
      if (triggerMode === "bft_registered_intent" && existingNonceTx && existingNonceTx !== txid) {
        return {
          ok: false,
          error: "replay_detected_nonce_already_used",
          details: { triggerNonce: decoded.triggerNonce, existingTxid: existingNonceTx },
        };
      }

      const xahauDrops = BigInt(decoded.xahauAmountDrops);
      const stellarStroops = BigInt(decoded.stellarAmountStroops);
      if (xahauDrops <= 0n || stellarStroops <= 0n) {
        return { ok: false, error: "non_positive_settlement_amount" };
      }

      const xahauSeq = Number(vaults.xahauNextSequence);
      const stellarSeq = BigInt(vaults.stellarNextSequence);

      // Deterministically construct BOTH native L1 unsigned multi-sig payloads inside BFT consensus
      const xahauSettlement = settlement.buildDeterministicXahauPayment({
        account: vaults.xahauVaultAddress,
        destination: decoded.xahauDestination,
        amountDrops: xahauDrops.toString(),
        feeDrops: "1000",
        sequence: xahauSeq,
        networkId: vaults.xahauNetworkId,
        memoTypeUtf8: "btc_signet_trigger",
        memoDataUtf8: `${txid}@${src.blockHeight}`,
      });

      const stellarSettlement = settlement.buildDeterministicStellarPayment({
        sourceAccount: vaults.stellarVaultPublicKey,
        destination: decoded.stellarDestination,
        amountStroops: stellarStroops.toString(),
        feeStroops: 1000,
        sequenceNumber: stellarSeq.toString(),
        memoText: `BTC:${txid.slice(0, 24)}`,
        networkPassphrase: vaults.stellarNetworkPassphrase,
      });

      const releaseId = Number(ctx.state.totalDualReleases || 0) + 1;
      const settlementRecord = {
        releaseId,
        triggerMode,
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        triggerNonce: decoded.triggerNonce,
        bitcoinSource: {
          txid,
          blockHash: src.blockHash,
          blockHeight: src.blockHeight,
          merkleRoot: src.merkleRoot,
        },
        xahau: {
          account: xahauSettlement.account,
          destination: xahauSettlement.destination,
          amountDrops: xahauSettlement.amountDrops,
          sequence: xahauSettlement.sequence,
        },
        stellar: {
          sourceAccount: stellarSettlement.sourceAccount,
          destination: stellarSettlement.destination,
          amountStroops: stellarSettlement.amountStroops,
          sequenceNumber: stellarSettlement.sequenceNumber,
          expectedTxHash: stellarSettlement.expectedTxHash,
        },
      };

      const remainingIntents = { ...(ctx.state.registeredIntents || {}) };
      delete remainingIntents[txid];

      const nextState = {
        ...ctx.state,
        vaults: {
          ...vaults,
          xahauNextSequence: xahauSeq + 1,
          stellarNextSequence: (stellarSeq + 1n).toString(),
        },
        registeredIntents: remainingIntents,
        settledBitcoinTxs: {
          ...(ctx.state.settledBitcoinTxs || {}),
          [txid]: {
            releaseId,
            triggerMode,
            lclSeqNo: ctx.lclSeqNo,
            xahauSequence: xahauSeq,
            stellarSequence: stellarSeq.toString(),
          },
        },
        usedTriggerNonces: {
          ...(ctx.state.usedTriggerNonces || {}),
          [nonceKey]: txid,
        },
        totalDualReleases: releaseId,
        releases: [settlementRecord, ...(Array.isArray(ctx.state.releases) ? ctx.state.releases : [])].slice(0, 20),
      };

      return {
        state: nextState,
        result: {
          ...settlementRecord,
          settlementPayloads: [xahauSettlement, stellarSettlement],
        },
        emitCertificate: true,
      };
    },
  },
});
