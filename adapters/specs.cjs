/**
 * Deterministic Chain Adapter Specifications Registry (CJS — zero external dependencies).
 *
 * Shared cleanly by both the HotPocket BFT smart contract (`contract/index.js`, CJS)
 * and the ESM container supervisor, CLI, and developer SDK.
 *
 * Developers can register additional chain adapter specifications via `registerChainSpec(spec)`.
 */

const HEX32_0X_RE = /^0x[0-9a-f]{64}$/i;

const BUILTIN_CHAIN_IDS = [
  "bitcoin",
  "ethereum",
  "cardano",
  "stellar",
  "midnight",
  "xahau",
  "xrpl",
  "litecoin",
  "dogecoin",
  "algorand",
  "solana",
  "zcash",
];

const registry = new Map();

function hasHeightHashConflict(reports, heightKey, hashKey) {
  const seen = new Map();
  for (const r of reports) {
    const h = Number(r.data?.[heightKey] || 0);
    const digest = String(r.data?.[hashKey] || "").toLowerCase();
    if (!h || !digest) continue;
    if (seen.has(h) && seen.get(h) !== digest) {
      return true;
    }
    seen.set(h, digest);
  }
  return false;
}

/**
 * Compute the tightest contiguous quorum-sized height/slot/round spread over `sorted` (descending).
 * Prevents 1 slightly lagging honest node in an N-node report from vetoing M-of-N tightly synced nodes.
 */
function minQuorumWindowSpread(sorted, key, required) {
  const win = Math.max(1, Math.min(sorted.length, Number(required || sorted.length)));
  if (sorted.length <= 1 || win <= 1) return 0;
  let best = Infinity;
  for (let i = 0; i <= sorted.length - win; i++) {
    const d = Number(sorted[i].data?.[key] || 0) - Number(sorted[i + win - 1].data?.[key] || 0);
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : 0;
}

const BUILTIN_SPECS = [
  {
    id: "bitcoin",
    title: "Bitcoin",
    icon: "₿",
    requiresDaemon: "bitcoind",
    defaultNetwork: "signet",
    defaultProofMethod: "bitcoind-v32.1-p2p+double-sha256-pow",
    trustSummary: "Local bitcoind v32.1 pruned P2P node + 80-byte raw header double-SHA256 & compact nBits PoW verification",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        localDaemon: c?.localDaemon !== undefined ? Boolean(c.localDaemon) : true,
        network: String(c?.network || "signet"),
        daemonSubversion: c?.daemonSubversion ? String(c.daemonSubversion) : undefined,
        height: Number(c?.height || 0),
        headers: Number(c?.headers || 0),
        bestHash: String(c?.bestHash || ""),
        p2pPeers: Number(c?.p2pPeers || 0),
        powValid: Boolean(c?.powValid),
        pruned: c?.pruned !== undefined ? Boolean(c.pruned) : undefined,
        assumeUtxoActive: c?.assumeUtxoActive !== undefined ? Boolean(c.assumeUtxoActive) : undefined,
        chainstateValidated: c?.chainstateValidated !== undefined ? Boolean(c.chainstateValidated) : undefined,
        historicalValidationPending:
          c?.historicalValidationPending !== undefined ? Boolean(c.historicalValidationPending) : undefined,
        fullySynced: c?.fullySynced !== undefined ? Boolean(c.fullySynced) : undefined,
        assumeValidDisabled: c?.assumeValidDisabled !== undefined ? Boolean(c.assumeValidDisabled) : undefined,
        blockSyncPct: c?.blockSyncPct !== undefined ? Number(c.blockSyncPct) : undefined,
        proofMethod: String(c?.proofMethod || "bitcoind-v32.1-p2p+double-sha256-pow"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.headers || 0) - Number(a.data.headers || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "headers", required);
      const conflict = hasHeightHashConflict(sorted, "height", "bestHash");
      const ok = spread <= 4 && !conflict && sorted.every((r) => Boolean(r.data.powValid));
      const chainstateValidatedNodes = reports.filter((r) => Boolean(r.data.chainstateValidated)).length;
      const assumeValidDisabledNodes = reports.filter((r) => Boolean(r.data.assumeValidDisabled)).length;
      return {
        quorumVerified: ok,
        verifyingNodes: reports.length,
        requiredNodes: required,
        localDaemonNodes: reports.filter((r) => r.data.localDaemon !== false).length,
        fullySyncedNodes: reports.filter((r) => Boolean(r.data.fullySynced)).length,
        chainstateValidatedNodes,
        assumeValidDisabledNodes,
        network: sorted[0].data.network || "signet",
        daemonSubversion: sorted[0].data.daemonSubversion || undefined,
        height: Number(sorted[0].data.height || 0),
        headers: Number(sorted[0].data.headers || 0),
        bestHash: String(sorted[0].data.bestHash || ""),
        pruned: sorted[0].data.pruned,
        assumeUtxoActive: sorted[0].data.assumeUtxoActive,
        chainstateValidated: chainstateValidatedNodes >= required,
        historicalValidationPending: reports.filter((r) => Boolean(r.data.historicalValidationPending)).length > reports.length - required,
        assumeValidDisabled: assumeValidDisabledNodes >= required,
        fullySynced: reports.filter((r) => Boolean(r.data.fullySynced)).length >= required,
        spreadHeaders: spread,
        proofMethod: sorted[0].data.proofMethod || "bitcoind-v32.1-p2p+double-sha256-pow",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "ethereum",
    title: "Ethereum",
    icon: "⟠",
    requiresDaemon: "helios",
    defaultNetwork: "mainnet",
    defaultProofMethod: "helios-v0.12.2-bls12-381-sync-committee+mpt-proof",
    trustSummary:
      "Local a16z Helios v0.12.2 Rust light client verifying Beacon BLS12-381 Sync Committee (>=2/3 of 512 validators) + eth_getProof MPT verification against stateRoot",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        chainId: Number(c?.chainId || 1),
        height: Number(c?.height || 0),
        finalizedHeight: Number(c?.finalizedHeight || 0),
        blockHash: String(c?.blockHash || ""),
        stateRoot: String(c?.stateRoot || ""),
        depositContractEth: c?.depositContractEth != null ? String(c.depositContractEth) : null,
        mptProofVerified: Boolean(c?.mptProofVerified),
        checkpointSlot: Number(c?.checkpointSlot || 0),
        proofMethod: String(c?.proofMethod || "helios-v0.12.2-bls12-381-sync-committee+mpt-proof"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.height || 0) - Number(a.data.height || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "height", required);
      const conflict = hasHeightHashConflict(sorted, "height", "blockHash");
      const allValidHeaders = sorted.every(
        (r) =>
          Number(r.data.chainId || 0) === 1 &&
          Number(r.data.height || 0) > 0 &&
          HEX32_0X_RE.test(String(r.data.blockHash || "")) &&
          HEX32_0X_RE.test(String(r.data.stateRoot || ""))
      );
      const allMpt = sorted.every((r) => Boolean(r.data.mptProofVerified));
      const ok = spread <= 10 && !conflict && allValidHeaders && allMpt;
      return {
        quorumVerified: ok,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet",
        chainId: Number(sorted[0].data.chainId || 1),
        height: Number(sorted[0].data.height || 0),
        finalizedHeight: Number(sorted[0].data.finalizedHeight || 0),
        blockHash: String(sorted[0].data.blockHash || ""),
        stateRoot: String(sorted[0].data.stateRoot || ""),
        depositContractEth: sorted[0].data.depositContractEth ?? null,
        mptProofVerified: allMpt,
        spreadBlocks: spread,
        proofMethod: sorted[0].data.proofMethod || "helios-v0.12.2-bls12-381-sync-committee+mpt-proof",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "cardano",
    title: "Cardano",
    icon: "₳",
    requiresDaemon: null,
    defaultNetwork: "mainnet",
    defaultProofMethod: "mithril-v0.13.9-spo-stm-genesis-vk",
    trustSummary: "Local IOG mithril-client v0.13.9 verifying Cardano Mainnet SPO STM certificate chain to GENESIS_VERIFICATION_KEY",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        epoch: Number(c?.epoch || 0),
        artifactHash: String(c?.artifactHash || ""),
        certificateHash: String(c?.certificateHash || ""),
        signerCount: c?.signerCount ?? null,
        localDaemon: Boolean(c?.localDaemon),
        relayBlock: Number(c?.relayBlock || 0),
        relaySlot: Number(c?.relaySlot || 0),
        relayHash: String(c?.relayHash || ""),
        relaySyncProgress: c?.relaySyncProgress != null ? String(c.relaySyncProgress) : null,
        proofMethod: String(c?.proofMethod || "mithril-v0.13.9-spo-stm-genesis-vk"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const relayReports = reports.filter((r) => Boolean(r.data.localDaemon) && Number(r.data.relayBlock || 0) > 0);
      if (relayReports.length >= required) {
        const sorted = relayReports
          .slice()
          .sort(
            (a, b) => Number(b.data.relayBlock || 0) - Number(a.data.relayBlock || 0) || a.nodePubkey.localeCompare(b.nodePubkey)
          );
        const spread = minQuorumWindowSpread(sorted, "relayBlock", required);
        const conflict = hasHeightHashConflict(sorted, "relayBlock", "relayHash");
        const ok = spread <= 25 && !conflict;
        return {
          quorumVerified: ok,
          verifyingNodes: relayReports.length,
          requiredNodes: required,
          localDaemonNodes: relayReports.length,
          localDaemon: true,
          network: sorted[0].data.network || "preview",
          epoch: Number(sorted[0].data.epoch || 0),
          relayBlock: Number(sorted[0].data.relayBlock || 0),
          relaySlot: Number(sorted[0].data.relaySlot || 0),
          relayHash: String(sorted[0].data.relayHash || ""),
          relaySyncProgress: sorted[0].data.relaySyncProgress || null,
          certificateHash: String(sorted[0].data.certificateHash || ""),
          artifactHash: String(sorted[0].data.artifactHash || ""),
          spreadBlocks: spread,
          proofMethod: sorted[0].data.proofMethod || "cardano-node-v11.1.3-ouroboros-p2p-relay+mithril-spo-stm",
          signers: sorted.map((r) => r.nodePubkey).sort(),
        };
      }
      const buckets = new Map();
      for (const r of reports) {
        const key = `${r.data.epoch}:${r.data.certificateHash}:${r.data.artifactHash}`;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(r);
      }
      let winner = null;
      let winnerKey = "";
      for (const [key, arr] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (!winner || arr.length > winner.length || (arr.length === winner.length && key < winnerKey)) {
          winner = arr;
          winnerKey = key;
        }
      }
      const ok = Boolean(winner && winner.length >= required && winner[0].data.certificateHash);
      return {
        quorumVerified: ok,
        verifyingNodes: winner ? winner.length : 0,
        requiredNodes: required,
        localDaemonNodes: reports.filter((r) => Boolean(r.data.localDaemon)).length,
        localDaemon: false,
        network: winner?.[0]?.data.network || "mainnet",
        epoch: Number(winner?.[0]?.data.epoch || 0),
        certificateHash: String(winner?.[0]?.data.certificateHash || ""),
        artifactHash: String(winner?.[0]?.data.artifactHash || ""),
        proofMethod: winner?.[0]?.data.proofMethod || "mithril-v0.13.9-spo-stm-genesis-vk",
        signers: (winner || []).map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "stellar",
    title: "Stellar",
    icon: "✦",
    requiresDaemon: null,
    defaultNetwork: "pubnet",
    defaultProofMethod: "stellar-xdr-sha256+multi-validator-quorum",
    trustSummary: "Multi-validator Horizon cross-check + local SHA-256 recomputation over raw binary XDR LedgerHeader",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "pubnet"),
        sequence: Number(c?.sequence || 0),
        hash: String(c?.hash || ""),
        ledgerVersion: Number(c?.ledgerVersion || 0),
        quorumSources: Number(c?.quorumSources || 0),
        localDaemon: Boolean(c?.localDaemon),
        proofMethod: String(c?.proofMethod || "stellar-xdr-sha256+multi-validator-quorum"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.sequence || 0) - Number(a.data.sequence || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "sequence", required);
      const conflict = hasHeightHashConflict(sorted, "sequence", "hash");
      const localDaemonNodes = reports.filter((r) => Boolean(r.data.localDaemon)).length;
      return {
        quorumVerified: spread <= 10 && !conflict,
        verifyingNodes: reports.length,
        requiredNodes: required,
        localDaemonNodes,
        localDaemon: localDaemonNodes >= required,
        network: sorted[0].data.network || "pubnet",
        sequence: Number(sorted[0].data.sequence || 0),
        hash: String(sorted[0].data.hash || ""),
        ledgerVersion: Number(sorted[0].data.ledgerVersion || 0),
        spreadLedgers: spread,
        proofMethod: sorted[0].data.proofMethod || "stellar-xdr-sha256+multi-validator-quorum",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "midnight",
    title: "Midnight",
    icon: "🌙",
    requiresDaemon: null,
    defaultNetwork: "preview",
    defaultProofMethod: "substrate-scale-blake2b256-finality",
    trustSummary: "Multi-endpoint Substrate finalized header + local SCALE encoding & RFC-7693 Blake2b-256 hash verification",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "preview"),
        height: Number(c?.height || 0),
        finalizedHash: String(c?.finalizedHash || ""),
        stateRoot: String(c?.stateRoot || ""),
        quorumSources: Number(c?.quorumSources || 0),
        localDaemon: Boolean(c?.localDaemon),
        localIndexer: Boolean(c?.localIndexer),
        localDbSync: Boolean(c?.localDbSync),
        dbSyncBlockNo: Number(c?.dbSyncBlockNo || 0),
        indexedHeight: Number(c?.indexedHeight || 0),
        indexedHash: c?.indexedHash ? String(c.indexedHash) : undefined,
        proofMethod: String(c?.proofMethod || "substrate-scale-blake2b256-finality"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.height || 0) - Number(a.data.height || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "height", required);
      const conflict = hasHeightHashConflict(sorted, "height", "finalizedHash");
      const localDaemonNodes = reports.filter((r) => Boolean(r.data.localDaemon)).length;
      const localIndexerNodes = reports.filter((r) => Boolean(r.data.localIndexer)).length;
      const localDbSyncNodes = reports.filter((r) => Boolean(r.data.localDbSync)).length;
      return {
        quorumVerified: spread <= 10 && !conflict,
        verifyingNodes: reports.length,
        requiredNodes: required,
        localDaemonNodes,
        localIndexerNodes,
        localDbSyncNodes,
        localDaemon: localDaemonNodes >= required,
        localIndexer: localIndexerNodes >= required,
        localDbSync: localDbSyncNodes >= required,
        dbSyncBlockNo: Number(sorted[0].data.dbSyncBlockNo || 0),
        network: sorted[0].data.network || "preview",
        height: Number(sorted[0].data.height || 0),
        finalizedHash: String(sorted[0].data.finalizedHash || ""),
        stateRoot: String(sorted[0].data.stateRoot || ""),
        indexedHeight: Number(sorted[0].data.indexedHeight || 0),
        spreadBlocks: spread,
        proofMethod: sorted[0].data.proofMethod || "substrate-scale-blake2b256-finality",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "xahau",
    title: "Xahau",
    icon: "✕",
    requiresDaemon: null,
    defaultNetwork: "mainnet",
    defaultProofMethod: "xahau-unl-validated-ledger-quorum",
    trustSummary: "Independent Mainnet Xahau peers validated UNL ledger index & hash quorum check",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        ledgerIndex: Number(c?.ledgerIndex || 0),
        ledgerHash: String(c?.ledgerHash || ""),
        quorumSources: Number(c?.quorumSources || 0),
        localDaemon: Boolean(c?.localDaemon),
        proofMethod: String(c?.proofMethod || "xahau-unl-validated-ledger-quorum"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.ledgerIndex || 0) - Number(a.data.ledgerIndex || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "ledgerIndex", required);
      const conflict = hasHeightHashConflict(sorted, "ledgerIndex", "ledgerHash");
      const localDaemonNodes = reports.filter((r) => Boolean(r.data.localDaemon)).length;
      return {
        quorumVerified: spread <= 10 && !conflict,
        verifyingNodes: reports.length,
        requiredNodes: required,
        localDaemonNodes,
        localDaemon: localDaemonNodes >= required,
        network: sorted[0].data.network || "mainnet",
        ledgerIndex: Number(sorted[0].data.ledgerIndex || 0),
        ledgerHash: String(sorted[0].data.ledgerHash || ""),
        spreadLedgers: spread,
        proofMethod: sorted[0].data.proofMethod || "xahau-unl-validated-ledger-quorum",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "xrpl",
    title: "XRP Ledger",
    icon: "✕",
    requiresDaemon: null,
    defaultNetwork: "mainnet",
    defaultProofMethod: "xrpl-unl-validated-ledger-quorum",
    trustSummary:
      "Local rippled P2P tracking node (online_delete=256) or independent XRPL Foundation/Ripple validated UNL ledger quorum",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        ledgerIndex: Number(c?.ledgerIndex || 0),
        ledgerHash: String(c?.ledgerHash || ""),
        transactionHash: String(c?.transactionHash || ""),
        quorumSources: Number(c?.quorumSources || 0),
        localDaemon: Boolean(c?.localDaemon),
        proofMethod: String(c?.proofMethod || "xrpl-unl-validated-ledger-quorum"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.ledgerIndex || 0) - Number(a.data.ledgerIndex || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "ledgerIndex", required);
      const conflict = hasHeightHashConflict(sorted, "ledgerIndex", "ledgerHash");
      return {
        quorumVerified: spread <= 10 && !conflict,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet",
        ledgerIndex: Number(sorted[0].data.ledgerIndex || 0),
        ledgerHash: String(sorted[0].data.ledgerHash || ""),
        spreadLedgers: spread,
        proofMethod: sorted[0].data.proofMethod || "xrpl-unl-validated-ledger-quorum",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "litecoin",
    title: "Litecoin",
    icon: "Ł",
    requiresDaemon: null,
    defaultNetwork: "mainnet",
    defaultProofMethod: "litecoin-direct-p2p-scrypt-pow",
    trustSummary:
      "Local litecoind (-prune=550) OR direct raw TCP P2P getheaders across DNS-seeded Litecoin peers with local scrypt(1024,1,1) PoW verification",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        height: Number(c?.height || 0),
        bestHash: String(c?.bestHash || ""),
        powHash: String(c?.powHash || ""),
        p2pPeers: Number(c?.p2pPeers || 0),
        powValid: Boolean(c?.powValid),
        localDaemon: Boolean(c?.localDaemon),
        proofMethod: String(c?.proofMethod || "litecoin-direct-p2p-scrypt-pow"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.height || 0) - Number(a.data.height || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "height", required);
      const conflict = hasHeightHashConflict(sorted, "height", "bestHash");
      const ok = spread <= 6 && !conflict && sorted.every((r) => Boolean(r.data.powValid));
      return {
        quorumVerified: ok,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet",
        height: Number(sorted[0].data.height || 0),
        bestHash: String(sorted[0].data.bestHash || ""),
        spreadBlocks: spread,
        proofMethod: sorted[0].data.proofMethod || "litecoin-direct-p2p-scrypt-pow",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "dogecoin",
    title: "Dogecoin",
    icon: "Ð",
    requiresDaemon: null,
    defaultNetwork: "mainnet",
    defaultProofMethod: "dogecoin-direct-p2p-auxpow-scrypt",
    trustSummary:
      "Local dogecoind (-prune=2200) OR direct raw TCP P2P getheaders across DNS-seeded Dogecoin peers verifying AuxPoW parent coinbase Merkle branch + parent scrypt(1024,1,1) PoW",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        height: Number(c?.height || 0),
        bestHash: String(c?.bestHash || ""),
        powHash: String(c?.powHash || ""),
        p2pPeers: Number(c?.p2pPeers || 0),
        powValid: Boolean(c?.powValid),
        auxPowValid: Boolean(c?.auxPowValid ?? c?.powValid),
        localDaemon: Boolean(c?.localDaemon),
        proofMethod: String(c?.proofMethod || "dogecoin-direct-p2p-auxpow-scrypt"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.height || 0) - Number(a.data.height || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "height", required);
      const conflict = hasHeightHashConflict(sorted, "height", "bestHash");
      const ok = spread <= 10 && !conflict && sorted.every((r) => Boolean(r.data.powValid));
      return {
        quorumVerified: ok,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet",
        height: Number(sorted[0].data.height || 0),
        bestHash: String(sorted[0].data.bestHash || ""),
        spreadBlocks: spread,
        proofMethod: sorted[0].data.proofMethod || "dogecoin-direct-p2p-auxpow-scrypt",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "algorand",
    title: "Algorand",
    icon: "Ⱥ",
    requiresDaemon: null,
    defaultNetwork: "mainnet",
    defaultProofMethod: "algorand-multi-node-round+stateproof-anchor",
    trustSummary:
      "Local non-archival algod Fast-Catchup daemon or multi-provider Algorand Mainnet round, block seed & State Proof anchor verification",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        round: Number(c?.round || 0),
        blockHash: String(c?.blockHash || ""),
        latestStateProofRound: Number(c?.latestStateProofRound || 0),
        quorumSources: Number(c?.quorumSources || 0),
        localDaemon: Boolean(c?.localDaemon),
        proofMethod: String(c?.proofMethod || "algorand-multi-node-round+stateproof-anchor"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.round || 0) - Number(a.data.round || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "round", required);
      const conflict = hasHeightHashConflict(sorted, "round", "blockHash");
      return {
        quorumVerified: spread <= 25 && !conflict,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet",
        round: Number(sorted[0].data.round || 0),
        blockHash: String(sorted[0].data.blockHash || ""),
        spreadRounds: spread,
        proofMethod: sorted[0].data.proofMethod || "algorand-multi-node-round+stateproof-anchor",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "solana",
    title: "Solana",
    icon: "◎",
    requiresDaemon: null,
    defaultNetwork: "mainnet-beta",
    defaultProofMethod: "solana-multi-rpc-finalized-bankhash-quorum",
    trustSummary:
      "Multi-provider Solana finalized (>=2/3 supermajority rooted) slot & blockhash cross-verification (light quorum; full agave validator cannot fit in Sashimono containers)",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet-beta"),
        slot: Number(c?.slot || 0),
        blockHeight: Number(c?.blockHeight || 0),
        epoch: Number(c?.epoch || 0),
        blockHash: String(c?.blockHash || ""),
        quorumSources: Number(c?.quorumSources || 0),
        localDaemon: false,
        proofMethod: String(c?.proofMethod || "solana-multi-rpc-finalized-bankhash-quorum"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.slot || 0) - Number(a.data.slot || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "slot", required);
      const conflict = hasHeightHashConflict(sorted, "slot", "blockHash");
      return {
        quorumVerified: spread <= 150 && !conflict,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet-beta",
        slot: Number(sorted[0].data.slot || 0),
        blockHeight: Number(sorted[0].data.blockHeight || 0),
        blockHash: String(sorted[0].data.blockHash || ""),
        spreadSlots: spread,
        proofMethod: sorted[0].data.proofMethod || "solana-multi-rpc-finalized-bankhash-quorum",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
  {
    id: "zcash",
    title: "Zcash",
    icon: "ⓩ",
    requiresDaemon: null,
    defaultNetwork: "mainnet",
    defaultProofMethod: "zcash-equihash-200-9-pow+commitment-root",
    trustSummary:
      "Local 1,487-byte Equihash (n=200, k=9) Wagner binary-tree ZcashPoW Blake2b collision proof + compact nBits PoW & finalSaplingRoot shielded commitment verification",
    compact(c) {
      return {
        verified: Boolean(c?.verified),
        network: String(c?.network || "mainnet"),
        height: Number(c?.height || 0),
        blockHash: String(c?.blockHash || ""),
        finalSaplingRoot: String(c?.finalSaplingRoot || ""),
        powValid: Boolean(c?.powValid),
        localDaemon: Boolean(c?.localDaemon),
        proofMethod: String(c?.proofMethod || "zcash-equihash-200-9-pow+commitment-root"),
      };
    },
    evaluateQuorum(reports, required) {
      if (reports.length < required) {
        return {
          quorumVerified: false,
          verifyingNodes: reports.length,
          requiredNodes: required,
          signers: reports.map((r) => r.nodePubkey).sort(),
        };
      }
      const sorted = reports
        .slice()
        .sort((a, b) => Number(b.data.height || 0) - Number(a.data.height || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
      const spread = minQuorumWindowSpread(sorted, "height", required);
      const conflict = hasHeightHashConflict(sorted, "height", "blockHash");
      const ok = spread <= 60 && !conflict && sorted.every((r) => Boolean(r.data.powValid));
      return {
        quorumVerified: ok,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet",
        height: Number(sorted[0].data.height || 0),
        blockHash: String(sorted[0].data.blockHash || ""),
        finalSaplingRoot: String(sorted[0].data.finalSaplingRoot || ""),
        spreadBlocks: spread,
        proofMethod: sorted[0].data.proofMethod || "zcash-equihash-200-9-pow+commitment-root",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    },
  },
];

function registerChainSpec(spec) {
  if (!spec || typeof spec !== "object") {
    throw new Error("Chain spec must be an object");
  }
  const id = String(spec.id || "").trim().toLowerCase();
  if (!/^[a-z][a-z0-9-_]{1,31}$/.test(id)) {
    throw new Error(`Invalid chain adapter id: "${spec.id}"`);
  }
  if (typeof spec.compact !== "function" || typeof spec.evaluateQuorum !== "function") {
    throw new Error(`Chain spec "${id}" must implement compact(c) and evaluateQuorum(reports, requiredNodes)`);
  }
  const normalized = {
    id,
    title: String(spec.title || id),
    icon: String(spec.icon || "⛓"),
    requiresDaemon: spec.requiresDaemon || null,
    defaultNetwork: String(spec.defaultNetwork || "mainnet"),
    defaultProofMethod: String(spec.defaultProofMethod || `${id}-custom-verifier`),
    trustSummary: String(spec.trustSummary || "Custom chain verifier adapter"),
    compact: spec.compact,
    evaluateQuorum: spec.evaluateQuorum,
  };
  registry.set(id, normalized);
  return normalized;
}

for (const spec of BUILTIN_SPECS) {
  registerChainSpec(spec);
}

function getChainSpec(id) {
  return registry.get(String(id || "").trim().toLowerCase()) || null;
}

function listChainSpecs() {
  return [...registry.values()];
}

function listRegisteredChainIds() {
  return [...registry.keys()];
}

function compactChainData(chainId, rawChain) {
  if (!rawChain) return { verified: false };
  const spec = getChainSpec(chainId);
  if (spec) return spec.compact(rawChain);
  return {
    verified: Boolean(rawChain.verified),
    network: String(rawChain.network || "mainnet"),
    height: Number(rawChain.height || rawChain.sequence || rawChain.ledgerIndex || 0),
    hash: String(rawChain.hash || rawChain.blockHash || rawChain.bestHash || rawChain.finalizedHash || ""),
    proofMethod: String(rawChain.proofMethod || `${chainId}-custom`),
  };
}

function compactLocalChains(localData, chainIds = null) {
  const src = localData?.chains || {};
  const list = Array.isArray(chainIds) && chainIds.length > 0 ? chainIds : BUILTIN_CHAIN_IDS;
  const out = {};
  for (const id of list) {
    const normId = String(id).trim().toLowerCase();
    out[normId] = compactChainData(normId, src[normId]);
  }
  return out;
}

function evaluateGenericChainQuorum(reports, required) {
  if (reports.length < required) {
    return {
      quorumVerified: false,
      verifyingNodes: reports.length,
      requiredNodes: required,
      signers: reports.map((r) => r.nodePubkey).sort(),
    };
  }
  const sorted = reports
    .slice()
    .sort((a, b) => Number(b.data.height || 0) - Number(a.data.height || 0) || a.nodePubkey.localeCompare(b.nodePubkey));
  const spread = Number(sorted[0].data.height || 0) - Number(sorted[sorted.length - 1].data.height || 0);
  return {
    quorumVerified: spread <= 10,
    verifyingNodes: reports.length,
    requiredNodes: required,
    network: sorted[0].data.network || "mainnet",
    height: Number(sorted[0].data.height || 0),
    hash: String(sorted[0].data.hash || ""),
    spread,
    proofMethod: sorted[0].data.proofMethod || "custom",
    signers: reports.map((r) => r.nodePubkey).sort(),
  };
}

module.exports = {
  BUILTIN_CHAIN_IDS,
  registerChainSpec,
  getChainSpec,
  listChainSpecs,
  listRegisteredChainIds,
  compactChainData,
  compactLocalChains,
  evaluateGenericChainQuorum,
};
