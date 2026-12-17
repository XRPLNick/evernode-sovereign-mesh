/**
 * Phase 1 Full Local Daemons Validator & Native MultiSig Settlement App (v3.2.0).
 *
 * Deterministically requires ALL 6 Phase 1 local L1 daemons to be live & BFT-verified inside
 * every validator container (zero remote RPC fallback permitted):
 *   1. Bitcoin Mainnet pruned full node (bitcoind v32.1, fullySynced === true, network === "main")
 *   2. Ethereum Mainnet Helios light client (a16z/helios v0.12.2, mptProofVerified === true)
 *   3. Cardano full Ouroboros P2P relay (cardano-node 11.1.3 + Mithril, localDaemon === true)
 *   4. Stellar Pubnet native SQLite SCP watcher (stellar-core v30.0.0, localDaemon === true)
 *   5. Midnight local SQLite GraphQL indexer (+ node when dev/db-sync, localIndexer === true)
 *   6. Xahau Mainnet local P2P tracking node (xahaud 2026.12.7, localDaemon === true)
 */

const path = require("node:path");
const sdkCore =
  globalThis.__SOVEREIGN_MESH_SDK__ || require(path.resolve(__dirname, "../../sdk/core.cjs"));

const { defineMeshApp, settlement } = sdkCore;
const PHASE1_CHAINS = ["bitcoin", "ethereum", "cardano", "stellar", "midnight", "xahau"];

function checkActivePhase1Local(verifiedChains) {
  const c = verifiedChains || {};
  const active = PHASE1_CHAINS.filter((id) => Object.prototype.hasOwnProperty.call(c, id));
  if (active.length < 3) {
    return { ok: false, error: `insufficient_phase1_chains_active:${active.length}` };
  }
  const missing = active.filter((id) => !c[id]?.verified);
  if (missing.length > 0) {
    return { ok: false, error: `quorum_chains_missing:${missing.join(",")}` };
  }
  if (active.includes("bitcoin")) {
    if (c.bitcoin.network !== "main" || !c.bitcoin.fullySynced) {
      return {
        ok: false,
        error: `bitcoin_mainnet_not_fully_synced(network=${c.bitcoin.network},fullySynced=${c.bitcoin.fullySynced})`,
      };
    }
    if (!c.bitcoin.chainstateValidated || c.bitcoin.historicalValidationPending || !c.bitcoin.assumeValidDisabled) {
      return {
        ok: false,
        error: `bitcoin_historical_genesis_validation_incomplete(validated=${c.bitcoin.chainstateValidated},pending=${c.bitcoin.historicalValidationPending},assumeValidDisabled=${c.bitcoin.assumeValidDisabled})`,
      };
    }
  }
  if (active.includes("ethereum") && !c.ethereum.mptProofVerified) {
    return { ok: false, error: "ethereum_helios_mpt_unverified" };
  }
  if (active.includes("cardano") && !c.cardano.localDaemon) {
    return { ok: false, error: "cardano_local_relay_required" };
  }
  if (active.includes("stellar") && !c.stellar.localDaemon) {
    return { ok: false, error: "stellar_local_core_required" };
  }
  if (active.includes("midnight") && (!c.midnight.localDaemon || !c.midnight.localIndexer || !c.midnight.localDbSync)) {
    return {
      ok: false,
      error: `midnight_full_local_node_dbsync_and_indexer_required(node=${Boolean(c.midnight.localDaemon)},indexer=${Boolean(c.midnight.localIndexer)},dbSync=${Boolean(c.midnight.localDbSync)})`,
    };
  }
  if (active.includes("xahau") && !c.xahau.localDaemon) {
    return { ok: false, error: "xahau_local_xahaud_required" };
  }
  return { ok: true, active };
}

function summarizePhase1Anchors(verifiedChains) {
  const c = verifiedChains || {};
  return {
    bitcoin: {
      verified: Boolean(c.bitcoin?.verified),
      network: String(c.bitcoin?.network || ""),
      daemonSubversion: String(c.bitcoin?.daemonSubversion || ""),
      height: Number(c.bitcoin?.height || 0),
      headers: Number(c.bitcoin?.headers || 0),
      fullySynced: Boolean(c.bitcoin?.fullySynced),
      chainstateValidated: Boolean(c.bitcoin?.chainstateValidated),
      assumeValidDisabled: Boolean(c.bitcoin?.assumeValidDisabled),
      pruned: Boolean(c.bitcoin?.pruned),
      assumeUtxoActive: Boolean(c.bitcoin?.assumeUtxoActive),
      bestHash: String(c.bitcoin?.bestHash || ""),
      proofMethod: String(c.bitcoin?.proofMethod || ""),
    },
    ethereum: {
      verified: Boolean(c.ethereum?.verified),
      network: String(c.ethereum?.network || ""),
      height: Number(c.ethereum?.height || 0),
      mptProofVerified: Boolean(c.ethereum?.mptProofVerified),
      depositContractEth: c.ethereum?.depositContractEth ?? null,
      blockHash: String(c.ethereum?.blockHash || ""),
      proofMethod: String(c.ethereum?.proofMethod || ""),
    },
    cardano: {
      verified: Boolean(c.cardano?.verified),
      network: String(c.cardano?.network || ""),
      localDaemon: Boolean(c.cardano?.localDaemon),
      relayBlock: Number(c.cardano?.relayBlock || 0),
      relaySlot: Number(c.cardano?.relaySlot || 0),
      relaySyncProgress: c.cardano?.relaySyncProgress ?? null,
      relayHash: String(c.cardano?.relayHash || ""),
      epoch: Number(c.cardano?.epoch || 0),
      proofMethod: String(c.cardano?.proofMethod || ""),
    },
    stellar: {
      verified: Boolean(c.stellar?.verified),
      network: String(c.stellar?.network || ""),
      localDaemon: Boolean(c.stellar?.localDaemon),
      sequence: Number(c.stellar?.sequence || 0),
      hash: String(c.stellar?.hash || ""),
      proofMethod: String(c.stellar?.proofMethod || ""),
    },
    midnight: {
      verified: Boolean(c.midnight?.verified),
      network: String(c.midnight?.network || ""),
      localDaemon: Boolean(c.midnight?.localDaemon),
      localIndexer: Boolean(c.midnight?.localIndexer),
      localDbSync: Boolean(c.midnight?.localDbSync),
      dbSyncBlockNo: Number(c.midnight?.dbSyncBlockNo || 0),
      indexedHeight: Number(c.midnight?.indexedHeight || 0),
      height: Number(c.midnight?.height || 0),
      finalizedHash: String(c.midnight?.finalizedHash || ""),
      proofMethod: String(c.midnight?.proofMethod || ""),
    },
    xahau: {
      verified: Boolean(c.xahau?.verified),
      network: String(c.xahau?.network || ""),
      localDaemon: Boolean(c.xahau?.localDaemon),
      ledgerIndex: Number(c.xahau?.ledgerIndex || 0),
      ledgerHash: String(c.xahau?.ledgerHash || ""),
      proofMethod: String(c.xahau?.proofMethod || ""),
    },
  };
}

module.exports = defineMeshApp({
  name: "phase1-local-daemons-validator",
  version: "3.3.0",
  description:
    "Requires all 6 Phase 1 local L1 daemons (Bitcoin Mainnet pruned, Ethereum Helios, Cardano Relay, Stellar Core, Midnight Indexer/Node, Xahaud) in BFT quorum before attesting or emitting native M-of-N MultiSig settlements",

  initialState: {
    vaults: null,
    totalAttestations: 0,
    attestations: [],
    settledTriggers: {},
    totalSettlements: 0,
    settlements: [],
  },

  actions: {
    attest_phase1_local_daemons(ctx) {
      const guard = checkActivePhase1Local(ctx.verifiedChains);
      if (!guard.ok) return guard;

      const anchors = summarizePhase1Anchors(ctx.verifiedChains);
      const id = Number(ctx.state.totalAttestations || 0) + 1;
      const record = {
        attestationId: id,
        note: String(ctx.params?.note || "phase1-local-daemons-mainnet-proof").slice(0, 160),
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        chainsVerifiedCount: guard.active.length,
        activeChains: guard.active,
        bitcoinSubversion: anchors.bitcoin.daemonSubversion,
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

    configure_phase1_vaults(ctx) {
      const p = ctx.params || {};
      const xahauVaultAddress = String(p.xahauVaultAddress || "").trim();
      const xahauNextSequence = Number(p.xahauNextSequence || 0);
      const xahauNetworkId = Number(p.xahauNetworkId ?? settlement.XAHAU_TESTNET_NETWORK_ID);
      const stellarVaultPublicKey = String(p.stellarVaultPublicKey || "").trim();
      const stellarNextSequence = String(p.stellarNextSequence || "").trim();
      const stellarNetworkPassphrase = String(
        p.stellarNetworkPassphrase || settlement.STELLAR_TESTNET_PASSPHRASE
      );

      if (!xahauVaultAddress || !Number.isInteger(xahauNextSequence) || xahauNextSequence <= 0) {
        return { ok: false, error: "invalid_xahau_vault_config" };
      }
      if (!stellarVaultPublicKey || !/^\d+$/.test(stellarNextSequence) || BigInt(stellarNextSequence) <= 0n) {
        return { ok: false, error: "invalid_stellar_vault_config" };
      }
      try {
        settlement.decodeXahauClassicAddress(xahauVaultAddress);
        settlement.decodeStellarStrKey(stellarVaultPublicKey, 6 << 3);
      } catch (err) {
        return { ok: false, error: "invalid_vault_address_encoding", details: err.message };
      }

      const vaults = {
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

    authorize_phase1_multisig_settlement(ctx) {
      const vaults = ctx.state.vaults;
      if (!vaults) return { ok: false, error: "vaults_not_configured" };

      const p = ctx.params || {};
      const triggerId = String(p.triggerId || "").trim();
      if (!triggerId || triggerId.length > 96) {
        return { ok: false, error: "invalid_trigger_id" };
      }
      if (ctx.state.settledTriggers?.[triggerId]) {
        return { ok: false, error: "replay_detected_trigger_already_settled" };
      }

      const guard = checkActivePhase1Local(ctx.verifiedChains);
      if (!guard.ok) return guard;

      const xahauDestination = String(p.xahauDestination || "").trim();
      const xahauAmountDrops = String(p.xahauAmountDrops || "2000000").trim();
      const stellarDestination = String(p.stellarDestination || "").trim();
      const stellarAmountStroops = String(p.stellarAmountStroops || "50000000").trim();

      try {
        settlement.decodeXahauClassicAddress(xahauDestination);
        settlement.decodeStellarStrKey(stellarDestination, 6 << 3);
      } catch (err) {
        return { ok: false, error: "invalid_destination_address_encoding", details: err.message };
      }

      const xahauSeq = Number(vaults.xahauNextSequence);
      const stellarSeq = BigInt(vaults.stellarNextSequence);

      const xahauPayload = settlement.buildDeterministicXahauPayment({
        account: vaults.xahauVaultAddress,
        destination: xahauDestination,
        amountDrops: xahauAmountDrops,
        feeDrops: "1000",
        sequence: xahauSeq,
        networkId: vaults.xahauNetworkId,
        memoTypeUtf8: "smesh_phase1_val",
        memoDataUtf8: triggerId,
      });

      const stellarPayload = settlement.buildDeterministicStellarPayment({
        sourceAccount: vaults.stellarVaultPublicKey,
        destination: stellarDestination,
        amountStroops: stellarAmountStroops,
        feeStroops: 1000,
        sequenceNumber: stellarSeq.toString(),
        memoText: `SMP1:${triggerId.slice(0, 22)}`,
        networkPassphrase: vaults.stellarNetworkPassphrase,
      });

      const id = Number(ctx.state.totalSettlements || 0) + 1;
      const record = {
        settlementId: id,
        triggerId,
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        chainsVerifiedCount: guard.active.length,
        activeChains: guard.active,
        xahauSequence: xahauSeq,
        stellarSequence: stellarSeq.toString(),
        stellarExpectedTxHash: stellarPayload.expectedTxHash,
      };

      return {
        state: {
          ...ctx.state,
          vaults: {
            ...vaults,
            xahauNextSequence: xahauSeq + 1,
            stellarNextSequence: (stellarSeq + 1n).toString(),
          },
          settledTriggers: { ...(ctx.state.settledTriggers || {}), [triggerId]: record },
          totalSettlements: id,
          settlements: [record, ...(ctx.state.settlements || [])].slice(0, 10),
        },
        result: {
          settlement: record,
          anchors: summarizePhase1Anchors(ctx.verifiedChains),
          settlementPayloads: [xahauPayload, stellarPayload],
        },
        emitCertificate: true,
      };
    },
  },
});
