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

const sdk = globalThis.__SOVEREIGN_MESH_SDK__ || require("../../sdk/core.cjs");
const { defineMeshApp, settlement } = sdk;

function checkAllSixPhase1Local(quorum) {
  const chains = quorum?.chains || {};
  const required = ["bitcoin", "ethereum", "cardano", "stellar", "midnight", "xahau"];
  const missing = required.filter((c) => !chains[c]?.quorumVerified);
  if (missing.length > 0) {
    return { ok: false, error: `quorum_chains_missing: ${missing.join(",")}` };
  }
  if (chains.bitcoin.network !== "main" || !chains.bitcoin.fullySynced) {
    return {
      ok: false,
      error: `bitcoin_mainnet_not_fully_synced (network=${chains.bitcoin.network}, fullySynced=${chains.bitcoin.fullySynced})`,
    };
  }
  if (!chains.ethereum.mptProofVerified) {
    return { ok: false, error: "ethereum_helios_mpt_unverified" };
  }
  if (!chains.cardano.localDaemon) {
    return { ok: false, error: "cardano_local_relay_required" };
  }
  if (!chains.stellar.localDaemon) {
    return { ok: false, error: "stellar_local_core_required" };
  }
  if (!chains.midnight.localIndexer && !chains.midnight.localDaemon) {
    return { ok: false, error: "midnight_local_indexer_or_node_required" };
  }
  if (!chains.xahau.localDaemon) {
    return { ok: false, error: "xahau_local_xahaud_required" };
  }
  return { ok: true };
}

module.exports = defineMeshApp({
  name: "phase1-local-daemons-validator",
  version: "3.2.0",
  description:
    "Requires all 6 Phase 1 local L1 daemons (Bitcoin Mainnet pruned, Ethereum Helios, Cardano Relay, Stellar Core, Midnight Indexer/Node, Xahaud) in BFT quorum before attesting or emitting native M-of-N MultiSig settlements",

  initialState: {
    attestations: [],
    vaults: {
      xahau: null,
      stellar: null,
    },
    settledTriggers: {},
    settlements: [],
  },

  actions: {
    attest_phase1_local_daemons(ctx) {
      const guard = checkAllSixPhase1Local(ctx.quorum);
      if (!guard.ok) return guard;

      const c = ctx.quorum.chains;
      const summary = {
        certificateId: ctx.certificateId,
        lclSeqNo: ctx.lclSeqNo,
        signers: ctx.signers.length,
        note: String(ctx.params?.note || "phase1-6of6-local-daemons-mainnet-proof"),
        bitcoin: {
          network: c.bitcoin.network,
          subversion: c.bitcoin.daemonSubversion,
          height: c.bitcoin.height,
          headers: c.bitcoin.headers,
          fullySynced: c.bitcoin.fullySynced,
          pruned: c.bitcoin.pruned,
          assumeUtxoActive: c.bitcoin.assumeUtxoActive,
          localDaemonNodes: c.bitcoin.localDaemonNodes,
        },
        ethereum: {
          height: c.ethereum.height,
          mptProofVerified: c.ethereum.mptProofVerified,
          depositContractEth: c.ethereum.depositContractEth,
        },
        cardano: {
          network: c.cardano.network,
          localDaemon: c.cardano.localDaemon,
          localDaemonNodes: c.cardano.localDaemonNodes,
          relayBlock: c.cardano.relayBlock,
          relaySyncProgress: c.cardano.relaySyncProgress,
          epoch: c.cardano.epoch,
        },
        stellar: {
          network: c.stellar.network,
          localDaemon: c.stellar.localDaemon,
          localDaemonNodes: c.stellar.localDaemonNodes,
          sequence: c.stellar.sequence,
          proofMethod: c.stellar.proofMethod,
        },
        midnight: {
          network: c.midnight.network,
          localDaemon: c.midnight.localDaemon,
          localIndexer: c.midnight.localIndexer,
          localIndexerNodes: c.midnight.localIndexerNodes,
          indexedHeight: c.midnight.indexedHeight,
          height: c.midnight.height,
          proofMethod: c.midnight.proofMethod,
        },
        xahau: {
          network: c.xahau.network,
          localDaemon: c.xahau.localDaemon,
          localDaemonNodes: c.xahau.localDaemonNodes,
          ledgerIndex: c.xahau.ledgerIndex,
          proofMethod: c.xahau.proofMethod,
        },
      };
      ctx.state.attestations.push(summary);
      if (ctx.state.attestations.length > 20) {
        ctx.state.attestations = ctx.state.attestations.slice(-20);
      }
      return { ok: true, result: summary };
    },

    configure_phase1_vaults(ctx) {
      const p = ctx.params || {};
      if (p.xahauVaultAccount) {
        ctx.state.vaults.xahau = {
          account: String(p.xahauVaultAccount),
          nextSequence: Number(p.xahauNextSequence || 1),
          networkId: Number(p.xahauNetworkId || 21338),
          quorum: Number(p.quorum || ctx.requiredQuorum || 2),
        };
      }
      if (p.stellarVaultAccount) {
        ctx.state.vaults.stellar = {
          account: String(p.stellarVaultAccount),
          nextSequence: String(p.stellarNextSequence || "1"),
          networkPassphrase: String(p.stellarNetworkPassphrase || settlement.STELLAR_TESTNET_PASSPHRASE),
          quorum: Number(p.quorum || ctx.requiredQuorum || 2),
        };
      }
      return { ok: true, result: { vaults: ctx.state.vaults } };
    },

    authorize_phase1_multisig_settlement(ctx) {
      const guard = checkAllSixPhase1Local(ctx.quorum);
      if (!guard.ok) return guard;

      const p = ctx.params || {};
      const triggerId = String(p.triggerId || "").trim();
      if (!triggerId) return { ok: false, error: "missing_triggerId" };
      if (ctx.state.settledTriggers[triggerId]) {
        return { ok: false, error: "replay_detected_trigger_already_settled" };
      }

      const xVault = ctx.state.vaults.xahau;
      const sVault = ctx.state.vaults.stellar;
      if (!xVault || !sVault) {
        return { ok: false, error: "vaults_not_configured" };
      }

      const xahauDest = String(p.xahauDestination || "").trim();
      const stellarDest = String(p.stellarDestination || "").trim();
      if (!xahauDest || !stellarDest) {
        return { ok: false, error: "missing_destination_accounts" };
      }

      const xahauDrops = String(p.xahauDrops || "1000000");
      const stellarStroops = String(p.stellarStroops || "10000000");
      const xahauFeeDrops = String(p.xahauFeeDrops || "2000");
      const stellarFeeStroops = Number(p.stellarFeeStroops || 1000);
      const xahauLastLedger = Number(p.xahauLastLedgerSequence || 0);
      const memoText = `SMESH-P1:${triggerId.slice(0, 18)}`;

      const xahauTx = settlement.buildXahauMultiSignPayment({
        account: xVault.account,
        destination: xahauDest,
        amountDrops: xahauDrops,
        sequence: xVault.nextSequence,
        feeDrops: xahauFeeDrops,
        networkId: xVault.networkId,
        lastLedgerSequence: xahauLastLedger > 0 ? xahauLastLedger : undefined,
        memoText,
      });

      const stellarTx = settlement.buildStellarMultiSigPayment({
        sourceAccount: sVault.account,
        destination: stellarDest,
        amountStroops: stellarStroops,
        sequence: sVault.nextSequence,
        feeStroops: stellarFeeStroops,
        networkPassphrase: sVault.networkPassphrase,
        memoText: memoText.slice(0, 28),
      });

      xVault.nextSequence += 1;
      sVault.nextSequence = (BigInt(sVault.nextSequence) + 1n).toString();

      const l1Settlements = [
        {
          chain: "xahau",
          network: "testnet",
          account: xVault.account,
          destination: xahauDest,
          amountDrops: xahauDrops,
          sequence: xahauTx.txJson.Sequence,
          quorum: xVault.quorum,
          txJson: xahauTx.txJson,
          txBlobHex: xahauTx.unsignedTxBlobHex,
          signingPrefixHex: xahauTx.signingPrefixHex,
        },
        {
          chain: "stellar",
          network: "testnet",
          account: sVault.account,
          destination: stellarDest,
          amountStroops: stellarStroops,
          sequence: stellarTx.sequence,
          quorum: sVault.quorum,
          txBodyHex: stellarTx.txBodyHex,
          digestHex: stellarTx.digestHex,
          networkPassphrase: sVault.networkPassphrase,
        },
      ];

      const rec = {
        triggerId,
        certificateId: ctx.certificateId,
        lclSeqNo: ctx.lclSeqNo,
        signers: ctx.signers.length,
        l1Settlements,
      };
      ctx.state.settledTriggers[triggerId] = { certificateId: ctx.certificateId, lclSeqNo: ctx.lclSeqNo };
      ctx.state.settlements.push(rec);
      return { ok: true, result: rec, l1Settlements };
    },
  },
});
