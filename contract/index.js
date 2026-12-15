/**
 * Evernode Sovereign Mesh — HotPocket BFT + NPL Multi-Chain Coordination Contract
 *
 * Executes across a 3+ node HotPocket UNL cluster on Evernode:
 *   1. In every consensus round (!ctx.readonly), each UNL validator reads its OWN local
 *      `/contract/mesh/local-chains.json` (Bitcoin P2P bitcoind, Cardano Mithril SPO STM,
 *      Stellar XDR SHA-256, Midnight SCALE Blake2b-256, Xahau UNL quorum), signs it with
 *      its HotPocket Ed25519 validator key, and broadcasts it over HotPocket's encrypted
 *      Node Party Line (`ctx.unl.send` / `ctx.unl.onMessage`).
 *   2. Peer NPL attestations are saved outside `contract_fs` (`/contract/mesh/peer-attestations.json`)
 *      so transient network timing jitter on NPL NEVER causes a `stateHash` fork.
 *   3. Deterministic consensus inputs (`sync_quorum` and `coordinate_intent`) carry signed
 *      validator attestations/shares; ALL UNL nodes independently verify every Ed25519 signature
 *      against `ctx.unl.list()`, enforce >=66% BFT quorum, and commit canonical sorted JSON
 *      into `mesh-consensus.json` inside `contract_fs`.
 */

const fs = require("node:fs");
const path = require("node:path");
const {
  canonicalJson,
  sha256Hex,
  signWithHpKey,
  verifyWithHpPubkey,
} = require("./crypto.cjs");

const MESH_LOCAL_DIR = process.env.MESH_LOCAL_DIR || "/contract/mesh";
const LOCAL_CHAINS_FILE = path.join(MESH_LOCAL_DIR, "local-chains.json");
const PEER_ATTESTATIONS_FILE = path.join(MESH_LOCAL_DIR, "peer-attestations.json");
const HP_CFG_PATH = process.env.HP_CFG_PATH || "/contract/cfg/hp.cfg";

const SUPPORTED_CHAINS = ["bitcoin", "cardano", "stellar", "midnight", "xahau"];

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, obj, mode = 0o664) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2), { mode });
  fs.renameSync(tmp, filePath);
}

function parseContractMessage(msg) {
  const raw = Buffer.isBuffer(msg) || msg instanceof Uint8Array ? Buffer.from(msg).toString("utf8") : msg;
  let parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (typeof parsed === "string") parsed = JSON.parse(parsed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_payload");
  }
  return parsed;
}

function compactLocalChains(localData) {
  const src = localData?.chains || {};
  const out = {};
  for (const name of SUPPORTED_CHAINS) {
    const c = src[name];
    if (!c) {
      out[name] = { verified: false };
      continue;
    }
    if (name === "bitcoin") {
      out.bitcoin = {
        verified: Boolean(c.verified),
        network: c.network || "signet",
        height: Number(c.height || 0),
        headers: Number(c.headers || 0),
        bestHash: c.bestHash || "",
        p2pPeers: Number(c.p2pPeers || 0),
        powValid: Boolean(c.powValid),
        proofMethod: c.proofMethod || "bitcoind-v28.1-p2p+double-sha256-pow",
      };
    } else if (name === "cardano") {
      out.cardano = {
        verified: Boolean(c.verified),
        network: c.network || "mainnet",
        epoch: Number(c.epoch || 0),
        artifactHash: c.artifactHash || "",
        certificateHash: c.certificateHash || "",
        signerCount: c.signerCount ?? null,
        proofMethod: c.proofMethod || "mithril-v0.13.9-spo-stm-genesis-vk",
      };
    } else if (name === "stellar") {
      out.stellar = {
        verified: Boolean(c.verified),
        network: c.network || "pubnet",
        sequence: Number(c.sequence || 0),
        hash: c.hash || "",
        ledgerVersion: Number(c.ledgerVersion || 0),
        quorumSources: Number(c.quorumSources || 0),
        proofMethod: c.proofMethod || "stellar-xdr-sha256+multi-validator-quorum",
      };
    } else if (name === "midnight") {
      out.midnight = {
        verified: Boolean(c.verified),
        network: c.network || "preview",
        height: Number(c.height || 0),
        finalizedHash: c.finalizedHash || "",
        stateRoot: c.stateRoot || "",
        quorumSources: Number(c.quorumSources || 0),
        proofMethod: c.proofMethod || "substrate-scale-blake2b256-finality",
      };
    } else if (name === "xahau") {
      out.xahau = {
        verified: Boolean(c.verified),
        network: c.network || "mainnet",
        ledgerIndex: Number(c.ledgerIndex || 0),
        ledgerHash: c.ledgerHash || "",
        quorumSources: Number(c.quorumSources || 0),
        proofMethod: c.proofMethod || "xahau-unl-validated-ledger-quorum",
      };
    }
  }
  return out;
}

function quorumNeeded(unlSize) {
  if (unlSize <= 1) return 1;
  return Math.ceil(unlSize * 0.66);
}

/**
 * Pure deterministic BFT quorum evaluator over signed UNL chain attestations.
 */
function evaluateQuorumAttestations(attestations, unlPubkeys) {
  const unlSet = new Set(unlPubkeys.map((k) => String(k).trim().toLowerCase()));
  const required = quorumNeeded(unlSet.size);
  const validByNode = new Map();

  for (const item of Array.isArray(attestations) ? attestations : []) {
    const att = item?.attestation;
    const sig = item?.signature;
    const pk = String(att?.nodePubkey || "").trim().toLowerCase();
    if (!pk || !unlSet.has(pk) || !sig) continue;
    if (!verifyWithHpPubkey(canonicalJson(att), sig, pk)) continue;

    const existing = validByNode.get(pk);
    if (!existing || Number(att.lclSeqNo || 0) >= Number(existing.attestation.lclSeqNo || 0)) {
      validByNode.set(pk, { attestation: att, signature: sig });
    }
  }

  const validSigners = [...validByNode.keys()].sort();
  const chainConsensus = {};

  for (const chain of SUPPORTED_CHAINS) {
    const reports = validSigners
      .map((pk) => ({
        nodePubkey: pk,
        data: validByNode.get(pk).attestation?.chains?.[chain] || { verified: false },
      }))
      .filter((r) => r.data.verified === true);

    if (reports.length < required) {
      chainConsensus[chain] = {
        quorumVerified: false,
        verifyingNodes: reports.length,
        requiredNodes: required,
        signers: reports.map((r) => r.nodePubkey),
      };
      continue;
    }

    if (chain === "cardano") {
      // Exact SPO certificate_hash + epoch agreement required across quorum
      const buckets = new Map();
      for (const r of reports) {
        const key = `${r.data.epoch}:${r.data.certificateHash}:${r.data.artifactHash}`;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(r);
      }
      let winner = null;
      for (const arr of buckets.values()) {
        if (!winner || arr.length > winner.length) winner = arr;
      }
      const ok = Boolean(winner && winner.length >= required && winner[0].data.certificateHash);
      chainConsensus.cardano = {
        quorumVerified: ok,
        verifyingNodes: winner ? winner.length : 0,
        requiredNodes: required,
        network: winner?.[0]?.data.network || "mainnet",
        epoch: winner?.[0]?.data.epoch || 0,
        certificateHash: winner?.[0]?.data.certificateHash || "",
        artifactHash: winner?.[0]?.data.artifactHash || "",
        proofMethod: winner?.[0]?.data.proofMethod || "mithril-v0.13.9-spo-stm-genesis-vk",
        signers: (winner || []).map((r) => r.nodePubkey).sort(),
      };
    } else if (chain === "bitcoin") {
      const sorted = reports.slice().sort((a, b) => Number(b.data.headers || 0) - Number(a.data.headers || 0));
      const spread = Number(sorted[0].data.headers || 0) - Number(sorted[sorted.length - 1].data.headers || 0);
      const ok = spread <= 4 && sorted.every((r) => r.data.powValid);
      chainConsensus.bitcoin = {
        quorumVerified: ok,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "signet",
        height: sorted[0].data.height,
        headers: sorted[0].data.headers,
        bestHash: sorted[0].data.bestHash,
        spreadHeaders: spread,
        proofMethod: sorted[0].data.proofMethod || "bitcoind-v28.1-p2p+double-sha256-pow",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    } else if (chain === "stellar") {
      const sorted = reports.slice().sort((a, b) => Number(b.data.sequence || 0) - Number(a.data.sequence || 0));
      const spread = Number(sorted[0].data.sequence || 0) - Number(sorted[sorted.length - 1].data.sequence || 0);
      chainConsensus.stellar = {
        quorumVerified: spread <= 10,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "pubnet",
        sequence: sorted[0].data.sequence,
        hash: sorted[0].data.hash,
        ledgerVersion: sorted[0].data.ledgerVersion,
        spreadLedgers: spread,
        proofMethod: sorted[0].data.proofMethod || "stellar-xdr-sha256+multi-validator-quorum",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    } else if (chain === "midnight") {
      const sorted = reports.slice().sort((a, b) => Number(b.data.height || 0) - Number(a.data.height || 0));
      const spread = Number(sorted[0].data.height || 0) - Number(sorted[sorted.length - 1].data.height || 0);
      chainConsensus.midnight = {
        quorumVerified: spread <= 10,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "preview",
        height: sorted[0].data.height,
        finalizedHash: sorted[0].data.finalizedHash,
        stateRoot: sorted[0].data.stateRoot,
        spreadBlocks: spread,
        proofMethod: sorted[0].data.proofMethod || "substrate-scale-blake2b256-finality",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    } else if (chain === "xahau") {
      const sorted = reports.slice().sort((a, b) => Number(b.data.ledgerIndex || 0) - Number(a.data.ledgerIndex || 0));
      const spread = Number(sorted[0].data.ledgerIndex || 0) - Number(sorted[sorted.length - 1].data.ledgerIndex || 0);
      chainConsensus.xahau = {
        quorumVerified: spread <= 10,
        verifyingNodes: reports.length,
        requiredNodes: required,
        network: sorted[0].data.network || "mainnet",
        ledgerIndex: sorted[0].data.ledgerIndex,
        ledgerHash: sorted[0].data.ledgerHash,
        spreadLedgers: spread,
        proofMethod: sorted[0].data.proofMethod || "xahau-unl-validated-ledger-quorum",
        signers: reports.map((r) => r.nodePubkey).sort(),
      };
    }
  }

  const quorumChainsVerified = SUPPORTED_CHAINS.filter((c) => chainConsensus[c]?.quorumVerified).length;
  return {
    unlSize: unlSet.size,
    requiredQuorum: required,
    validSignerCount: validSigners.length,
    validSigners,
    quorumReached: validSigners.length >= required,
    quorumChainsVerified,
    chains: chainConsensus,
    validatorReports: validSigners.map((pk) => ({
      nodePubkey: pk,
      lclSeqNo: validByNode.get(pk).attestation.lclSeqNo,
      signature: validByNode.get(pk).signature,
      chains: validByNode.get(pk).attestation.chains,
    })),
  };
}

/**
 * Pure deterministic evaluator for 2-of-3 / 3-of-3 threshold Ed25519 cross-chain intents.
 */
function evaluateCoordinateIntent({ intent, peerIntentSignatures, unlPubkeys, lclSeqNo, lclHash, timestamp }) {
  if (!intent || typeof intent !== "object" || Array.isArray(intent)) {
    return { ok: false, error: "invalid_intent" };
  }
  const unlSet = new Set(unlPubkeys.map((k) => String(k).trim().toLowerCase()));
  const required = quorumNeeded(unlSet.size);
  const canonicalIntent = {
    action: String(intent.action || "cross_chain_settlement"),
    amount: String(intent.amount || "0"),
    nonce: String(intent.nonce || "0"),
    recipient: String(intent.recipient || ""),
    sourceChain: String(intent.sourceChain || "midnight").toLowerCase(),
    targetChain: String(intent.targetChain || "xahau").toLowerCase(),
    zkCondition: String(intent.zkCondition || ""),
  };
  const intentHash = sha256Hex(canonicalJson(canonicalIntent));

  const requiredChains = new Set();
  if (SUPPORTED_CHAINS.includes(canonicalIntent.sourceChain)) requiredChains.add(canonicalIntent.sourceChain);
  if (SUPPORTED_CHAINS.includes(canonicalIntent.targetChain)) requiredChains.add(canonicalIntent.targetChain);

  const validSharesByNode = new Map();
  const rejectedReasons = [];

  for (const share of Array.isArray(peerIntentSignatures) ? peerIntentSignatures : []) {
    const pk = String(share?.nodePubkey || "").trim().toLowerCase();
    const sig = String(share?.signature || "").trim();
    if (!pk || !unlSet.has(pk)) {
      rejectedReasons.push({ nodePubkey: pk || "unknown", reason: "not_in_unl" });
      continue;
    }
    if (String(share.intentHash || "") !== intentHash) {
      rejectedReasons.push({ nodePubkey: pk, reason: "intent_hash_mismatch" });
      continue;
    }
    const signable = canonicalJson({
      intentHash,
      nodePubkey: pk,
      verifiedChains: share.verifiedChains || {},
    });
    if (!verifyWithHpPubkey(signable, sig, pk)) {
      rejectedReasons.push({ nodePubkey: pk, reason: "invalid_ed25519_signature" });
      continue;
    }

    let chainsOk = true;
    for (const rc of requiredChains) {
      if (!share.verifiedChains?.[rc]?.verified) {
        chainsOk = false;
        rejectedReasons.push({ nodePubkey: pk, reason: `required_chain_unverified:${rc}` });
        break;
      }
    }
    if (!chainsOk) continue;

    validSharesByNode.set(pk, {
      nodePubkey: pk,
      signature: sig,
      verifiedChains: share.verifiedChains || {},
    });
  }

  const sortedSigners = [...validSharesByNode.keys()].sort();
  if (sortedSigners.length < required) {
    return {
      ok: false,
      error: "quorum_not_met",
      validSigners: sortedSigners.length,
      requiredQuorum: required,
      unlSize: unlSet.size,
      rejectedReasons,
    };
  }

  const verifiedChainProofs = {};
  for (const chain of SUPPORTED_CHAINS) {
    const proofs = sortedSigners
      .map((pk) => validSharesByNode.get(pk).verifiedChains?.[chain])
      .filter((c) => c && c.verified);
    if (proofs.length > 0) {
      verifiedChainProofs[chain] = {
        attestedBy: proofs.length,
        sample: proofs[0],
      };
    }
  }

  const certificateId = sha256Hex(`${lclSeqNo}:${intentHash}:${sortedSigners.join(",")}`).slice(0, 24);
  const certificate = {
    certificateId,
    committedAtLclSeq: Number(lclSeqNo || 0),
    committedAtLclHash: String(lclHash || ""),
    committedAtTimestamp: Number(timestamp || 0),
    quorumThreshold: `${sortedSigners.length}/${unlSet.size} (required >= ${required})`,
    verifiedSignerCount: sortedSigners.length,
    unlSize: unlSet.size,
    intentHash,
    intent: canonicalIntent,
    verifiedChainProofs,
    validatorSignatures: sortedSigners.map((pk) => ({
      nodePubkey: pk,
      signature: validSharesByNode.get(pk).signature,
    })),
  };

  return { ok: true, certificate };
}

function getDefaultConsensusState(unlPubkeys) {
  return {
    version: "1.0.0",
    unl: unlPubkeys.slice().sort(),
    lastQuorumSyncLcl: 0,
    lastQuorumSyncTimestamp: 0,
    quorum: null,
    totalSettlements: 0,
    settlements: [],
  };
}

function readNodePrivKey(ctx) {
  if (ctx.privateKey && typeof ctx.privateKey === "string" && ctx.privateKey.length >= 64) {
    return ctx.privateKey;
  }
  const hpCfg = readJsonSafe(HP_CFG_PATH, {});
  return String(hpCfg?.node?.private_key || "");
}

async function runNplExchange(ctx, unlPubkeys) {
  const localChains = readJsonSafe(LOCAL_CHAINS_FILE, null);
  const nodePrivKey = readNodePrivKey(ctx);
  if (!localChains || !nodePrivKey || !ctx.publicKey) return;

  const myPubkey = String(ctx.publicKey).trim().toLowerCase();
  const unlSet = new Set(unlPubkeys);
  const attestation = {
    nodePubkey: myPubkey,
    lclSeqNo: Number(ctx.lclSeqNo || 0),
    timestamp: Number(ctx.timestamp || 0),
    chains: compactLocalChains(localChains),
  };
  const signature = signWithHpKey(canonicalJson(attestation), nodePrivKey);
  const myPacket = { type: "chain_attestation", attestation, signature };

  const collected = new Map();
  collected.set(myPubkey, { attestation, signature, receivedVia: "local" });

  // Merge existing cached peer attestations so peers don't drop out on 1-round jitter
  const prevPeerData = readJsonSafe(PEER_ATTESTATIONS_FILE, { peers: {} });
  for (const [pk, entry] of Object.entries(prevPeerData?.peers || {})) {
    const normPk = pk.toLowerCase();
    if (normPk !== myPubkey && unlSet.has(normPk) && entry?.attestation && entry?.signature) {
      if (verifyWithHpPubkey(canonicalJson(entry.attestation), entry.signature, normPk)) {
        collected.set(normPk, entry);
      }
    }
  }

  if (ctx.unl && typeof ctx.unl.onMessage === "function" && typeof ctx.unl.send === "function" && unlSet.size > 1) {
    let resolveDone;
    const allReceived = new Promise((r) => {
      resolveDone = r;
    });
    let freshPeers = 1; // self

    ctx.unl.onMessage((node, msgBuf) => {
      try {
        const senderPk = String(node?.publicKey || "").trim().toLowerCase();
        if (!unlSet.has(senderPk)) return;
        const msg = JSON.parse(Buffer.from(msgBuf).toString("utf8"));
        if (msg?.type !== "chain_attestation" || !msg.attestation || !msg.signature) return;
        const attPk = String(msg.attestation.nodePubkey || "").trim().toLowerCase();
        if (attPk !== senderPk) return;
        if (!verifyWithHpPubkey(canonicalJson(msg.attestation), msg.signature, senderPk)) return;
        const alreadyFresh = collected.get(senderPk)?.lclRound === Number(ctx.lclSeqNo || 0);
        collected.set(senderPk, {
          attestation: msg.attestation,
          signature: msg.signature,
          receivedVia: "hotpocket-npl",
          lclRound: Number(ctx.lclSeqNo || 0),
        });
        if (!alreadyFresh && senderPk !== myPubkey) {
          freshPeers += 1;
          if (freshPeers >= unlSet.size) resolveDone();
        }
      } catch {
        // ignore malformed NPL packet
      }
    });

    let nplTimer = null;
    try {
      await ctx.unl.send(Buffer.from(JSON.stringify(myPacket)));
    } catch {
      // ignore send failure if single-node or peer disconnected
    }

    await Promise.race([
      allReceived,
      new Promise((r) => {
        nplTimer = setTimeout(r, 350);
      }),
    ]);
    if (nplTimer) clearTimeout(nplTimer);
  }

  // Persist outside contract_fs/mnt so NPL timing jitter never affects HotPocket stateHash
  try {
    const peersObj = {};
    for (const pk of [...collected.keys()].sort()) {
      peersObj[pk] = collected.get(pk);
    }
    writeJsonAtomic(PEER_ATTESTATIONS_FILE, {
      updatedAtLclSeq: Number(ctx.lclSeqNo || 0),
      nodePubkey: myPubkey,
      unlSize: unlSet.size,
      peers: peersObj,
    });
  } catch {
    // non-fatal
  }
}

const sovereignMeshContract = async (ctx) => {
  const stateFile = path.join(process.cwd(), "mesh-consensus.json");
  let unlList =
    !ctx.readonly && ctx.unl && typeof ctx.unl.list === "function"
      ? ctx.unl.list().map((n) => String(n.publicKey || "").trim().toLowerCase()).filter(Boolean).sort()
      : [];

  let state = readJsonSafe(stateFile, null);
  if (unlList.length === 0) {
    if (Array.isArray(state?.unl) && state.unl.length > 0) {
      unlList = state.unl.slice().sort();
    } else {
      const hpCfg = readJsonSafe(HP_CFG_PATH, {});
      unlList = (hpCfg?.contract?.unl || [ctx.publicKey || ""])
        .map((k) => String(k).trim().toLowerCase())
        .filter(Boolean)
        .sort();
    }
  }

  // 1. Exchange signed 5-chain observations over HotPocket encrypted NPL in every consensus round
  if (!ctx.readonly) {
    await runNplExchange(ctx, unlList);
  }

  if (!state) state = getDefaultConsensusState(unlList);
  if (!ctx.readonly && unlList.length > 0) {
    state.unl = unlList;
  }
  let stateDirty = false;

  // 2. Process deterministic user inputs (read-only OR consensus)
  for (const user of ctx.users.list()) {
    for (const input of user.inputs) {
      let req;
      try {
        const rawMsg = typeof ctx.users.read === "function" ? await ctx.users.read(input) : input;
        req = parseContractMessage(rawMsg);
      } catch {
        await user.send({ ok: false, error: "invalid_json" });
        continue;
      }

      const cmd = String(req.cmd || "status").toLowerCase();

      if (cmd === "status") {
        await user.send({
          ok: true,
          cmd: "status",
          readonly: Boolean(ctx.readonly),
          nodePublicKey: String(ctx.publicKey || "").toLowerCase(),
          lclSeqNo: Number(ctx.lclSeqNo || 0),
          lclHash: String(ctx.lclHash || ""),
          timestamp: Number(ctx.timestamp || 0),
          unl: unlList,
          consensusState: state,
        });
        continue;
      }

      if (ctx.readonly) {
        await user.send({
          ok: false,
          error: "readonly_mode",
          message: `Command '${cmd}' requires a consensus input.`,
        });
        continue;
      }

      if (cmd === "sync_quorum") {
        const quorum = evaluateQuorumAttestations(req.attestations, unlList);
        if (!quorum.quorumReached) {
          await user.send({
            ok: false,
            cmd: "sync_quorum",
            error: "quorum_not_met",
            validSignerCount: quorum.validSignerCount,
            requiredQuorum: quorum.requiredQuorum,
            unlSize: quorum.unlSize,
          });
          continue;
        }
        state.lastQuorumSyncLcl = Number(ctx.lclSeqNo || 0);
        state.lastQuorumSyncTimestamp = Number(ctx.timestamp || 0);
        state.quorum = quorum;
        stateDirty = true;
        await user.send({
          ok: true,
          cmd: "sync_quorum",
          lclSeqNo: Number(ctx.lclSeqNo || 0),
          quorumChainsVerified: quorum.quorumChainsVerified,
          validSignerCount: quorum.validSignerCount,
          unlSize: quorum.unlSize,
        });
        continue;
      }

      if (cmd === "coordinate_intent") {
        const result = evaluateCoordinateIntent({
          intent: req.intent,
          peerIntentSignatures: req.peerIntentSignatures,
          unlPubkeys: unlList,
          lclSeqNo: ctx.lclSeqNo,
          lclHash: ctx.lclHash,
          timestamp: ctx.timestamp,
        });
        if (!result.ok) {
          await user.send({ cmd: "coordinate_intent", ...result });
          continue;
        }
        state.totalSettlements = Number(state.totalSettlements || 0) + 1;
        state.settlements = [result.certificate, ...(Array.isArray(state.settlements) ? state.settlements : [])].slice(
          0,
          25
        );
        stateDirty = true;
        await user.send({
          ok: true,
          cmd: "coordinate_intent",
          certificate: result.certificate,
        });
        continue;
      }

      await user.send({
        ok: false,
        error: "unknown_command",
        supported: ["status", "sync_quorum", "coordinate_intent"],
      });
    }
  }

  // Write canonical sorted JSON into contract_fs ONLY on deterministic state updates
  if (!ctx.readonly && stateDirty) {
    writeJsonAtomic(stateFile, canonicalJson(state), 0o664);
  }
};

if (require.main === module) {
  const HotPocket = require("hotpocket-nodejs-contract");
  const hpc = new HotPocket.Contract();
  // forceTerminate=true ensures Node exits cleanly after nplChannel.close() finishes
  hpc.init(sovereignMeshContract, HotPocket.clientProtocols.json, true);
}

module.exports = {
  sovereignMeshContract,
  evaluateQuorumAttestations,
  evaluateCoordinateIntent,
  parseContractMessage,
  compactLocalChains,
  quorumNeeded,
};
