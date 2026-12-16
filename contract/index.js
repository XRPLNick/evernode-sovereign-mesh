/**
 * Evernode Sovereign Mesh v2.0 — Programmable HotPocket BFT + NPL Multi-Chain Contract
 *
 * Executes across an N-node HotPocket UNL cluster on Evernode:
 *   1. Loads the active declarative `mesh.json` manifest (chains, consensus threshold, deployment mode)
 *      and optional developer-defined deterministic application (`defineMeshApp`).
 *   2. In every consensus round (!ctx.readonly), each UNL validator reads its OWN local
 *      `/contract/mesh/local-chains.json` (only for chains enabled in `mesh.json`), signs it with
 *      its HotPocket Ed25519 validator key, and broadcasts it over HotPocket's encrypted
 *      Node Party Line (`ctx.unl.send` / `ctx.unl.onMessage`).
 *   3. Peer NPL attestations are saved outside `contract_fs` (`/contract/mesh/peer-attestations.json`)
 *      so transient network timing jitter on NPL NEVER causes a `stateHash` fork.
 *   4. Deterministic consensus inputs (`sync_quorum`, `coordinate_intent`, `app_call`) carry signed
 *      validator attestations/shares; ALL UNL nodes independently verify every Ed25519 signature
 *      against `ctx.unl.list()`, enforce the configured BFT quorum threshold, execute custom
 *      deterministic application logic, and commit canonical sorted JSON into `mesh-consensus.json`.
 */

const fs = require("node:fs");
const path = require("node:path");
const {
  canonicalJson,
  sha256Hex,
  signWithHpKey,
  verifyWithHpPubkey,
} = require("./crypto.cjs");
const { ensureBundleDaemon } = require("./ensure-bundle-daemon.cjs");
const sdkCore = require("../sdk/core.cjs");
const specs = require("../adapters/specs.cjs");

const {
  DEFAULT_MESH_CONFIG,
  quorumNeeded,
  validateMeshConfig,
  defineMeshApp,
} = sdkCore;

const {
  BUILTIN_CHAIN_IDS,
  compactLocalChains,
  getChainSpec,
  evaluateGenericChainQuorum,
} = specs;

const MESH_LOCAL_DIR = process.env.MESH_LOCAL_DIR || "/contract/mesh";
const LOCAL_CHAINS_FILE = path.join(MESH_LOCAL_DIR, "local-chains.json");
const PEER_ATTESTATIONS_FILE = path.join(MESH_LOCAL_DIR, "peer-attestations.json");
const ACTIVE_MESH_CONFIG_FILE = path.join(MESH_LOCAL_DIR, "mesh.json");
const CUSTOM_APP_FILE = path.join(MESH_LOCAL_DIR, "custom-app.cjs");
const PEERS_SYNCED_FILE = path.join(MESH_LOCAL_DIR, "peers-synced.json");
const HP_CFG_PATH = process.env.HP_CFG_PATH || "/contract/cfg/hp.cfg";

const LEGACY_5_CHAINS = ["bitcoin", "cardano", "stellar", "midnight", "xahau"];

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

function loadActiveMeshConfig() {
  const candidates = [
    ACTIVE_MESH_CONFIG_FILE,
    path.resolve(__dirname, "../mesh.json"),
  ];
  for (const p of candidates) {
    const raw = readJsonSafe(p, null);
    if (raw) {
      const checked = validateMeshConfig(raw);
      if (checked.valid && checked.config) {
        return checked.config;
      }
    }
  }
  return DEFAULT_MESH_CONFIG;
}

const FALLBACK_APP = defineMeshApp({
  name: "sovereign-mesh-default-app",
  version: "2.0.0",
  description: "Built-in deterministic fallback application",
  initialState: { callCount: 0, records: [] },
  actions: {
    record_attestation(ctx) {
      const nextCount = Number(ctx.state.callCount || 0) + 1;
      const entry = {
        id: nextCount,
        note: String(ctx.params?.note || "attestation"),
        lclSeqNo: ctx.lclSeqNo,
        verifiedChainCount: Object.values(ctx.verifiedChains || {}).filter((c) => c?.verified).length,
      };
      return {
        state: {
          callCount: nextCount,
          records: [entry, ...(Array.isArray(ctx.state.records) ? ctx.state.records : [])].slice(0, 20),
        },
        result: entry,
        emitCertificate: true,
      };
    },
  },
});

function loadActiveMeshApp(meshConfig) {
  globalThis.__SOVEREIGN_MESH_SDK__ = sdkCore;
  const repoRoot = path.resolve(__dirname, "..");
  const candidates = [CUSTOM_APP_FILE];
  if (meshConfig?.app?.entry) {
    candidates.push(path.resolve(repoRoot, meshConfig.app.entry));
  }
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      delete require.cache[candidate];
      const mod = require(candidate);
      const appObj = defineMeshApp(mod?.default || mod);
      const appSha256 = sha256Hex(fs.readFileSync(candidate));
      return { app: appObj, appPath: candidate, appSha256 };
    } catch {
      // fall through to next candidate
    }
  }
  return { app: FALLBACK_APP, appPath: "builtin", appSha256: sha256Hex("builtin-fallback") };
}

/**
 * Pure deterministic BFT quorum evaluator over signed UNL chain attestations.
 */
function evaluateQuorumAttestations(attestations, unlPubkeys, options = {}) {
  const thresholdPct = Number(options.thresholdPct ?? 66);
  const supportedChains =
    Array.isArray(options.chains) && options.chains.length > 0
      ? options.chains.map((c) => String(c).trim().toLowerCase())
      : LEGACY_5_CHAINS;

  const unlSet = new Set(unlPubkeys.map((k) => String(k).trim().toLowerCase()));
  const required = quorumNeeded(unlSet.size, thresholdPct);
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

  for (const chain of supportedChains) {
    const reports = validSigners
      .map((pk) => ({
        nodePubkey: pk,
        data: validByNode.get(pk).attestation?.chains?.[chain] || { verified: false },
      }))
      .filter((r) => r.data.verified === true);

    const spec = getChainSpec(chain);
    chainConsensus[chain] = spec
      ? spec.evaluateQuorum(reports, required)
      : evaluateGenericChainQuorum(reports, required);
  }

  const quorumChainsVerified = supportedChains.filter((c) => chainConsensus[c]?.quorumVerified).length;
  return {
    unlSize: unlSet.size,
    thresholdPct,
    requiredQuorum: required,
    validSignerCount: validSigners.length,
    validSigners,
    quorumReached: validSigners.length >= required,
    quorumChainsVerified,
    totalChains: supportedChains.length,
    enabledChains: supportedChains,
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
 * Pure deterministic evaluator for threshold Ed25519 cross-chain intents.
 */
function evaluateCoordinateIntent({
  intent,
  peerIntentSignatures,
  unlPubkeys,
  lclSeqNo,
  lclHash,
  timestamp,
  supportedChains = null,
  thresholdPct = 66,
}) {
  if (!intent || typeof intent !== "object" || Array.isArray(intent)) {
    return { ok: false, error: "invalid_intent" };
  }
  const chainsList =
    Array.isArray(supportedChains) && supportedChains.length > 0
      ? supportedChains.map((c) => String(c).trim().toLowerCase())
      : BUILTIN_CHAIN_IDS;
  const unlSet = new Set(unlPubkeys.map((k) => String(k).trim().toLowerCase()));
  const required = quorumNeeded(unlSet.size, thresholdPct);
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
  if (chainsList.includes(canonicalIntent.sourceChain)) requiredChains.add(canonicalIntent.sourceChain);
  if (chainsList.includes(canonicalIntent.targetChain)) requiredChains.add(canonicalIntent.targetChain);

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
  for (const chain of chainsList) {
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
    quorumThreshold: `${sortedSigners.length}/${unlSet.size} (required >= ${required}, ${thresholdPct}%)`,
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

/**
 * Pure deterministic evaluator for custom `defineMeshApp` actions executed inside HotPocket BFT.
 */
function evaluateAppCall({
  app,
  appState,
  action,
  params,
  nonce,
  sourceTx = null,
  peerAppSignatures,
  unlPubkeys,
  supportedChains = null,
  thresholdPct = 66,
  quorum = null,
  lclSeqNo = 0,
  lclHash = "",
  timestamp = 0,
}) {
  if (!app || !app.actions || typeof app.actions !== "object") {
    return { ok: false, error: "app_not_loaded" };
  }
  const actionName = String(action || "").trim();
  const handler = app.actions[actionName];
  if (typeof handler !== "function") {
    return {
      ok: false,
      error: "unknown_app_action",
      action: actionName,
      availableActions: Object.keys(app.actions).sort(),
    };
  }

  const chainsList =
    Array.isArray(supportedChains) && supportedChains.length > 0
      ? supportedChains.map((c) => String(c).trim().toLowerCase())
      : BUILTIN_CHAIN_IDS;
  const unlSet = new Set(unlPubkeys.map((k) => String(k).trim().toLowerCase()));
  const required = quorumNeeded(unlSet.size, thresholdPct);

  const safeParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const hasSourceTx = Boolean(sourceTx && typeof sourceTx === "object" && !Array.isArray(sourceTx) && sourceTx.txid);
  const canonicalSourceTx = hasSourceTx
    ? {
        blockHash: String(sourceTx.blockHash || "").trim().toLowerCase(),
        chain: String(sourceTx.chain || "").trim().toLowerCase(),
        minConfirmations: Number(sourceTx.minConfirmations || 1),
        txid: String(sourceTx.txid || "").trim().toLowerCase(),
      }
    : null;

  const callEnvelope = canonicalSourceTx
    ? {
        appName: app.name,
        action: actionName,
        nonce: String(nonce || ""),
        params: safeParams,
        sourceTx: canonicalSourceTx,
      }
    : {
        appName: app.name,
        action: actionName,
        nonce: String(nonce || ""),
        params: safeParams,
      };
  const callHash = sha256Hex(canonicalJson(callEnvelope));

  const validSharesByNode = new Map();
  const rejectedReasons = [];

  for (const share of Array.isArray(peerAppSignatures) ? peerAppSignatures : []) {
    const pk = String(share?.nodePubkey || "").trim().toLowerCase();
    const sig = String(share?.signature || "").trim();
    if (!pk || !unlSet.has(pk)) {
      rejectedReasons.push({ nodePubkey: pk || "unknown", reason: "not_in_unl" });
      continue;
    }
    if (String(share.callHash || "") !== callHash) {
      rejectedReasons.push({ nodePubkey: pk, reason: "call_hash_mismatch" });
      continue;
    }
    const signableObj = canonicalSourceTx
      ? {
          callHash,
          nodePubkey: pk,
          verifiedChains: share.verifiedChains || {},
          verifiedSourceTx: share.verifiedSourceTx || null,
        }
      : {
          callHash,
          nodePubkey: pk,
          verifiedChains: share.verifiedChains || {},
        };
    if (!verifyWithHpPubkey(canonicalJson(signableObj), sig, pk)) {
      rejectedReasons.push({ nodePubkey: pk, reason: "invalid_ed25519_signature" });
      continue;
    }
    validSharesByNode.set(pk, {
      nodePubkey: pk,
      signature: sig,
      verifiedChains: share.verifiedChains || {},
      verifiedSourceTx: share.verifiedSourceTx || null,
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

  // If a source L1 transaction proof was requested, require >= required UNL validators to agree on exact canonical proof
  let agreedSourceTx = null;
  if (canonicalSourceTx) {
    const buckets = new Map();
    for (const pk of sortedSigners) {
      const stx = validSharesByNode.get(pk).verifiedSourceTx;
      if (!stx || stx.verified !== true) continue;
      if (
        String(stx.chain || "").toLowerCase() !== canonicalSourceTx.chain ||
        String(stx.txid || "").toLowerCase() !== canonicalSourceTx.txid
      ) {
        continue;
      }
      const key = canonicalJson(stx);
      if (!buckets.has(key)) buckets.set(key, { count: 0, sample: stx, signers: [] });
      const b = buckets.get(key);
      b.count += 1;
      b.signers.push(pk);
    }
    let winner = null;
    for (const [key, bucket] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!winner || bucket.count > winner.count) winner = bucket;
    }
    if (!winner || winner.count < required) {
      return {
        ok: false,
        error: "source_tx_quorum_not_met",
        agreeingSigners: winner ? winner.count : 0,
        requiredQuorum: required,
        unlSize: unlSet.size,
      };
    }
    agreedSourceTx = JSON.parse(canonicalJson(winner.sample));
  }

  // Synthesize deterministic quorum-verified chain summaries from sorted co-signers
  const consensusVerifiedChains = {};
  const verifiedChainProofs = {};
  for (const chain of chainsList) {
    const reports = sortedSigners
      .map((pk) => ({
        nodePubkey: pk,
        data: validSharesByNode.get(pk).verifiedChains?.[chain] || { verified: false },
      }))
      .filter((r) => r.data && r.data.verified === true);

    const spec = getChainSpec(chain);
    const evaluated = spec
      ? spec.evaluateQuorum(reports, required)
      : evaluateGenericChainQuorum(reports, required);

    consensusVerifiedChains[chain] = {
      ...evaluated,
      verified: Boolean(evaluated.quorumVerified),
    };
    if (reports.length > 0) {
      verifiedChainProofs[chain] = {
        attestedBy: reports.length,
        quorumVerified: Boolean(evaluated.quorumVerified),
        summary: evaluated,
      };
    }
  }

  const clonedState = JSON.parse(
    JSON.stringify(appState !== undefined && appState !== null ? appState : app.initialState || {})
  );
  const detCtx = {
    state: clonedState,
    params: JSON.parse(canonicalJson(safeParams)),
    nonce: callEnvelope.nonce,
    verifiedChains: consensusVerifiedChains,
    verifiedSourceTx: agreedSourceTx,
    quorum: quorum ? JSON.parse(canonicalJson(quorum)) : null,
    lclSeqNo: Number(lclSeqNo || 0),
    lclHash: String(lclHash || ""),
    timestamp: Number(timestamp || 0),
    signers: sortedSigners,
    unlPubkeys: unlPubkeys.map((k) => String(k).trim().toLowerCase()).sort(),
    unlSize: unlSet.size,
    requiredQuorum: required,
    helpers: { canonicalJson, sha256Hex },
  };

  let out;
  try {
    out = handler(detCtx);
  } catch (err) {
    return {
      ok: false,
      error: "app_handler_threw",
      message: err?.message || String(err),
    };
  }

  if (out && typeof out.then === "function") {
    return {
      ok: false,
      error: "async_app_handler_forbidden",
      message: "Custom HotPocket BFT app handlers must be synchronous and deterministic.",
    };
  }
  if (out && out.ok === false) {
    return {
      ok: false,
      error: String(out.error || "app_rejected"),
      details: out.details ?? null,
    };
  }

  let nextState;
  let result;
  try {
    nextState = out && out.state !== undefined ? JSON.parse(canonicalJson(out.state)) : clonedState;
    result = out && out.result !== undefined ? JSON.parse(canonicalJson(out.result)) : {};
  } catch (err) {
    return {
      ok: false,
      error: "non_serializable_app_output",
      message: err?.message || String(err),
    };
  }

  const resultHash = sha256Hex(canonicalJson(result));
  let certificate = null;
  if (out?.emitCertificate !== false) {
    const certificateId = sha256Hex(`${lclSeqNo}:app:${callHash}:${sortedSigners.join(",")}`).slice(0, 24);
    certificate = {
      type: "app_execution_certificate",
      certificateId,
      appName: app.name,
      appVersion: app.version,
      action: actionName,
      nonce: callEnvelope.nonce,
      callHash,
      resultHash,
      result,
      committedAtLclSeq: Number(lclSeqNo || 0),
      committedAtLclHash: String(lclHash || ""),
      committedAtTimestamp: Number(timestamp || 0),
      quorumThreshold: `${sortedSigners.length}/${unlSet.size} (required >= ${required}, ${thresholdPct}%)`,
      verifiedSignerCount: sortedSigners.length,
      unlSize: unlSet.size,
      verifiedChainProofs,
      validatorSignatures: sortedSigners.map((pk) => ({
        nodePubkey: pk,
        signature: validSharesByNode.get(pk).signature,
      })),
    };
  }

  return { ok: true, nextState, result, resultHash, certificate };
}

function getDefaultConsensusState(unlPubkeys, meshConfig, meshApp) {
  return {
    version: "2.0.0",
    meshName: meshConfig?.name || DEFAULT_MESH_CONFIG.name,
    enabledChains: (meshConfig?.chains || BUILTIN_CHAIN_IDS).slice(),
    thresholdPct: Number(meshConfig?.consensus?.threshold ?? 66),
    unl: unlPubkeys.slice().sort(),
    lastQuorumSyncLcl: 0,
    lastQuorumSyncTimestamp: 0,
    quorum: null,
    totalSettlements: 0,
    settlements: [],
    appName: meshApp?.name || FALLBACK_APP.name,
    appState: JSON.parse(JSON.stringify(meshApp?.initialState || {})),
    totalAppCalls: 0,
    appCertificates: [],
  };
}

function readNodePrivKey(ctx) {
  if (ctx.privateKey && typeof ctx.privateKey === "string" && ctx.privateKey.length >= 64) {
    return ctx.privateKey;
  }
  const hpCfg = readJsonSafe(HP_CFG_PATH, {});
  return String(hpCfg?.node?.private_key || "");
}

async function runNplExchange(ctx, unlPubkeys, enabledChains) {
  if (fs.existsSync(path.join(MESH_LOCAL_DIR, "validator-paused.json"))) return;
  const localChains = readJsonSafe(LOCAL_CHAINS_FILE, null);
  const nodePrivKey = readNodePrivKey(ctx);
  if (!localChains || !nodePrivKey || !ctx.publicKey) return;

  const myPubkey = String(ctx.publicKey).trim().toLowerCase();
  const unlSet = new Set(unlPubkeys);
  const attestation = {
    nodePubkey: myPubkey,
    lclSeqNo: Number(ctx.lclSeqNo || 0),
    timestamp: Number(ctx.timestamp || 0),
    chains: compactLocalChains(localChains, enabledChains),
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

function resolveOwnerPubkey() {
  if (process.env.OWNER_PUBKEY) {
    return String(process.env.OWNER_PUBKEY).trim().toLowerCase();
  }
  const bundleSpec = readJsonSafe(path.resolve(process.cwd(), ".sovereign-mesh-bundle", "cluster-nodes.json"), null);
  if (bundleSpec?.ownerPubkey) {
    return String(bundleSpec.ownerPubkey).trim().toLowerCase();
  }
  const nodeEnv = readJsonSafe("/contract/sovereign-mesh/node-env.json", null);
  if (nodeEnv?.ownerPubkey) {
    return String(nodeEnv.ownerPubkey).trim().toLowerCase();
  }
  const hpCfg = readJsonSafe(HP_CFG_PATH, null);
  const envOwner = hpCfg?.contract?.environment?.OWNER_PUBKEY;
  if (envOwner) return String(envOwner).trim().toLowerCase();
  const binArgs = String(hpCfg?.contract?.bin_args || "").trim();
  if (/^ed[0-9a-f]{64}$/i.test(binArgs)) return binArgs.toLowerCase();
  return "";
}

function writeCanonicalPatchCfg({ unl, roundtime, threshold, patchPath = path.resolve(process.cwd(), "../patch.cfg") }) {
  const existing = readJsonSafe(patchPath, {}) || {};
  const sortedUnl = Array.from(
    new Set(unl.map((k) => String(k || "").trim().toLowerCase()).filter((k) => /^ed[0-9a-f]{64}$/.test(k)))
  ).sort();
  if (sortedUnl.length === 0) {
    throw new Error("empty_valid_unl");
  }
  const nextPatch = {
    bin_path: existing.bin_path || "/usr/bin/node",
    bin_args: existing.bin_args || "contract/index.js",
    ...(existing.environment && typeof existing.environment === "object" ? { environment: existing.environment } : {}),
    version: existing.version || "2.2.0",
    max_input_ledger_offset: Number(existing.max_input_ledger_offset || 10),
    unl: sortedUnl,
    consensus: {
      mode: existing.consensus?.mode || "public",
      roundtime: Number(roundtime || existing.consensus?.roundtime || 2000),
      stage_slice: Number(existing.consensus?.stage_slice || 25),
      threshold: Number(threshold),
    },
    npl: {
      mode: existing.npl?.mode || "public",
    },
    ...(existing.round_limits && typeof existing.round_limits === "object"
      ? { round_limits: existing.round_limits }
      : {}),
  };
  fs.writeFileSync(patchPath, JSON.stringify(nextPatch, null, 2), { mode: 0o664 });
  return nextPatch;
}

async function ensureFullMeshPeers(ctx, { force = false } = {}) {
  const bundleSpecPath = path.resolve(process.cwd(), ".sovereign-mesh-bundle", "cluster-nodes.json");
  const clusterSpec = readJsonSafe(bundleSpecPath, null);
  if (!clusterSpec || typeof clusterSpec !== "object") {
    return { skipped: true, reason: "no_cluster_bundle_manifest" };
  }
  const myPk = String(ctx?.publicKey || "").trim().toLowerCase();
  const rawPeers = clusterSpec?.nodesByPubkey?.[myPk]?.knownPeers;
  const knownPeers = Array.isArray(rawPeers)
    ? Array.from(new Set(rawPeers.map((p) => String(p || "").trim()).filter(Boolean))).sort()
    : [];
  if (knownPeers.length === 0) {
    return { skipped: true, reason: "no_known_peers_for_node", nodePublicKey: myPk };
  }
  if (typeof ctx?.updatePeers !== "function") {
    return { skipped: true, reason: "update_peers_unavailable", knownPeers };
  }
  if (!force) {
    const prev = readJsonSafe(PEERS_SYNCED_FILE, null);
    const prevPeers = Array.isArray(prev?.knownPeers) ? prev.knownPeers.slice().sort() : [];
    if (
      prev?.nodePublicKey === myPk &&
      prevPeers.length === knownPeers.length &&
      prevPeers.every((p, i) => p === knownPeers[i])
    ) {
      return { updated: false, alreadySynced: true, knownPeers };
    }
  }
  await ctx.updatePeers(knownPeers, []);
  try {
    writeJsonAtomic(PEERS_SYNCED_FILE, {
      updatedAt: new Date().toISOString(),
      nodePublicKey: myPk,
      knownPeers,
    });
  } catch {
    // non-fatal outside container
  }
  return { updated: true, knownPeers };
}

const sovereignMeshContract = async (ctx) => {
  // Self-heal Native Bundle Mode daemon on follower nodes after HotPocket hpfs state sync
  // (strictly writes outside contract_fs so HotPocket stateHash stays 100% deterministic)
  try {
    ensureBundleDaemon();
  } catch {
    // non-fatal outside Native Bundle Mode
  }
  try {
    await ensureFullMeshPeers(ctx);
  } catch {
    // non-fatal outside Native Bundle Mode or when peer_discovery is enabled
  }

  const meshConfig = loadActiveMeshConfig();
  const { app: meshApp, appSha256 } = loadActiveMeshApp(meshConfig);
  const enabledChains = meshConfig.chains;
  const thresholdPct = Number(meshConfig.consensus?.threshold ?? 66);

  const stateFile = path.join(process.cwd(), "mesh-consensus.json");
  let unlList = [];
  try {
    if (ctx.unl && typeof ctx.unl.list === "function") {
      unlList = ctx.unl
        .list()
        .map((n) => String(n?.publicKey || n || "").trim().toLowerCase())
        .filter(Boolean)
        .sort();
    }
  } catch {
    unlList = [];
  }

  let state = readJsonSafe(stateFile, null);
  if (unlList.length === 0) {
    if (Array.isArray(state?.unl) && state.unl.length > 0) {
      unlList = state.unl.slice().sort();
    } else {
      const patchCfg = readJsonSafe(path.resolve(process.cwd(), "../patch.cfg"), {});
      const hpCfg = readJsonSafe(HP_CFG_PATH, {});
      unlList = (
        (Array.isArray(patchCfg?.unl) && patchCfg.unl.length > 0 ? patchCfg.unl : null) ||
        hpCfg?.contract?.unl ||
        [ctx.publicKey || ""]
      )
        .map((k) => String(k).trim().toLowerCase())
        .filter(Boolean)
        .sort();
    }
  }

  // 1. Exchange signed active-chain observations over HotPocket encrypted NPL in every consensus round
  if (!ctx.readonly) {
    await runNplExchange(ctx, unlList, enabledChains);
  }

  if (!state) {
    state = getDefaultConsensusState(unlList, meshConfig, meshApp);
  }
  if (!ctx.readonly) {
    if (unlList.length > 0) state.unl = unlList;
    state.meshName = meshConfig.name;
    state.enabledChains = enabledChains.slice();
    state.thresholdPct = thresholdPct;
    if (state.appState === undefined) {
      state.appName = meshApp.name;
      state.appState = JSON.parse(JSON.stringify(meshApp.initialState || {}));
      state.totalAppCalls = Number(state.totalAppCalls || 0);
      state.appCertificates = Array.isArray(state.appCertificates) ? state.appCertificates : [];
    }
  }
  let stateDirty = false;

  // Phase C deterministic threshold lock-in across all UNL validators at the exact scheduled ledger heights
  // Supports optional intermediate majority step (e.g. 20% -> 60% -> 80%) so lagging followers sync via majority
  // consensus before supermajority lock-in, preventing 3-vs-2 deadlock splits.
  if (!ctx.readonly && state.pendingThresholdFinalize) {
    const fin = state.pendingThresholdFinalize;
    const curLcl = Number(ctx.lclSeqNo || 0);
    if (
      fin.midThreshold &&
      !fin.midApplied &&
      curLcl >= Number(fin.midAtLcl || 0) &&
      curLcl < Number(fin.activateAtLcl || 0)
    ) {
      writeCanonicalPatchCfg({
        unl: fin.unl,
        roundtime: fin.roundtime,
        threshold: fin.midThreshold,
      });
      state.unl = fin.unl.slice().sort();
      state.activePatchThreshold = Number(fin.midThreshold);
      fin.midApplied = true;
      stateDirty = true;
    } else if (curLcl >= Number(fin.activateAtLcl || 0)) {
      writeCanonicalPatchCfg({
        unl: fin.unl,
        roundtime: fin.roundtime,
        threshold: fin.finalThreshold,
      });
      state.unl = fin.unl.slice().sort();
      state.thresholdPct = Number(fin.finalThreshold);
      state.activePatchThreshold = Number(fin.finalThreshold);
      delete state.pendingThresholdFinalize;
      stateDirty = true;
    }
  }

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
          meshConfig: {
            name: meshConfig.name,
            chains: enabledChains,
            validators: meshConfig.validators,
            consensus: meshConfig.consensus,
            deploymentMode: meshConfig.deployment.mode,
          },
          app: {
            name: meshApp.name,
            version: meshApp.version,
            actions: Object.keys(meshApp.actions).sort(),
            appSha256,
          },
          consensusState: state,
        });
        continue;
      }

      if (cmd === "sync_peers") {
        let peerSync;
        try {
          peerSync = await ensureFullMeshPeers(ctx, { force: true });
        } catch (err) {
          peerSync = { updated: false, error: err?.message || String(err) };
        }
        await user.send({
          ok: !peerSync.error,
          cmd: "sync_peers",
          readonly: Boolean(ctx.readonly),
          nodePublicKey: String(ctx.publicKey || "").toLowerCase(),
          ...peerSync,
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
        const quorum = evaluateQuorumAttestations(req.attestations, unlList, {
          chains: enabledChains,
          thresholdPct,
        });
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
          totalChains: quorum.totalChains,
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
          supportedChains: enabledChains,
          thresholdPct,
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

      if (cmd === "app_call") {
        const result = evaluateAppCall({
          app: meshApp,
          appState: state.appState,
          action: req.action,
          params: req.params,
          nonce: req.nonce,
          sourceTx: req.sourceTx || null,
          peerAppSignatures: req.peerAppSignatures,
          unlPubkeys: unlList,
          supportedChains: enabledChains,
          thresholdPct,
          quorum: state.quorum,
          lclSeqNo: ctx.lclSeqNo,
          lclHash: ctx.lclHash,
          timestamp: ctx.timestamp,
        });
        if (!result.ok) {
          await user.send({ cmd: "app_call", ...result });
          continue;
        }
        state.appName = meshApp.name;
        state.appState = result.nextState;
        state.totalAppCalls = Number(state.totalAppCalls || 0) + 1;
        if (result.certificate) {
          state.appCertificates = [
            result.certificate,
            ...(Array.isArray(state.appCertificates) ? state.appCertificates : []),
          ].slice(0, 25);
        }
        stateDirty = true;
        await user.send({
          ok: true,
          cmd: "app_call",
          appName: meshApp.name,
          action: String(req.action),
          result: result.result,
          appState: state.appState,
          certificate: result.certificate,
        });
        continue;
      }

      if (cmd === "activate_cluster_unl") {
        const ownerPubkey = resolveOwnerPubkey();
        const payload = req.payload;
        const signature = String(req.signature || "");
        if (!ownerPubkey || !payload || typeof payload !== "object") {
          await user.send({ ok: false, cmd: "activate_cluster_unl", error: "missing_owner_or_payload" });
          continue;
        }
        if (!verifyWithHpPubkey(canonicalJson(payload), signature, ownerPubkey)) {
          await user.send({ ok: false, cmd: "activate_cluster_unl", error: "invalid_owner_signature" });
          continue;
        }
        const rawUnl = Array.isArray(payload.unl) ? payload.unl : [];
        const sortedUnl = Array.from(
          new Set(rawUnl.map((k) => String(k || "").trim().toLowerCase()).filter((k) => /^ed[0-9a-f]{64}$/.test(k)))
        ).sort();
        if (sortedUnl.length === 0) {
          await user.send({ ok: false, cmd: "activate_cluster_unl", error: "invalid_unl" });
          continue;
        }
        const finalThreshold = Math.max(1, Math.min(100, Number(payload.finalThreshold || thresholdPct || 80)));
        const tempThreshold =
          sortedUnl.length > 1
            ? Math.max(1, Math.min(finalThreshold, Number(payload.tempThreshold || 20)))
            : finalThreshold;
        const roundtime = Number(payload.roundtime || meshConfig.consensus?.roundtimeMs || 2000);
        const finalizeAfterLedgers = Math.max(2, Number(payload.finalizeAfterLedgers || 6));
        const rawMidThreshold = payload.midThreshold !== undefined ? Number(payload.midThreshold) : 0;
        const hasMidStep =
          sortedUnl.length > 1 && rawMidThreshold > tempThreshold && rawMidThreshold < finalThreshold;
        const midAfterLedgers = hasMidStep
          ? Math.max(2, Math.min(finalizeAfterLedgers - 2, Number(payload.midAfterLedgers || Math.floor(finalizeAfterLedgers / 2))))
          : 0;

        writeCanonicalPatchCfg({
          unl: sortedUnl,
          roundtime,
          threshold: tempThreshold,
        });
        state.unl = sortedUnl;
        state.activePatchThreshold = tempThreshold;
        const baseLcl = Number(ctx.lclSeqNo || 0);
        if (tempThreshold !== finalThreshold) {
          state.pendingThresholdFinalize = {
            unl: sortedUnl,
            finalThreshold,
            roundtime,
            activateAtLcl: baseLcl + finalizeAfterLedgers,
            ...(hasMidStep
              ? {
                  midThreshold: rawMidThreshold,
                  midAtLcl: baseLcl + midAfterLedgers,
                  midApplied: false,
                }
              : {}),
          };
        } else {
          delete state.pendingThresholdFinalize;
        }
        stateDirty = true;
        await user.send({
          ok: true,
          cmd: "activate_cluster_unl",
          unlSize: sortedUnl.length,
          tempThreshold,
          ...(hasMidStep ? { midThreshold: rawMidThreshold, midAtLcl: baseLcl + midAfterLedgers } : {}),
          finalThreshold,
          finalizeAtLcl: state.pendingThresholdFinalize?.activateAtLcl || baseLcl,
        });
        continue;
      }

      await user.send({
        ok: false,
        error: "unknown_command",
        supported: ["status", "sync_peers", "sync_quorum", "coordinate_intent", "app_call", "activate_cluster_unl"],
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
  evaluateAppCall,
  parseContractMessage,
  compactLocalChains,
  quorumNeeded,
  loadActiveMeshConfig,
  loadActiveMeshApp,
  ensureFullMeshPeers,
};
