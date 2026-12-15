#!/usr/bin/env node
/**
 * Evernode Sovereign Mesh — Multi-Chain Node Supervisor & Cluster Gateway
 *
 * Runs inside each Evernode Sashimono (or local Podman) container and manages:
 *   1. bitcoind v28.1       — Real P2P Bitcoin validating node (-signet/-mainnet -prune=550) on 127.0.0.1:38332
 *   2. 5-Chain Verifiers    — Bitcoin PoW, Cardano Mithril SPO STM, Stellar XDR SHA-256, Midnight SCALE Blake2b-256, Xahau UNL
 *   3. hpcore               — HotPocket BFT consensus + encrypted NPL mesh (held at Ledger #0 until signed /mesh/bootstrap when MESH_CLUSTER_WAIT=true)
 *   4. HTTP + X-Ray Gateway — Serves Consensus X-Ray dashboard, /health, /api/status, /metrics, /mesh/bootstrap, /mesh/sign-intent, /api/coordinate
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import HotPocket from "hotpocket-js-client";
import {
  canonicalJson,
  sha256Hex,
  signWithHpKey,
  verifyWithHpPubkey,
} from "./crypto-primitives.mjs";
import { runAllChainVerifiers } from "./verifiers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = process.argv[2] || process.env.CONTRACT_DIR || "/contract";
const MESH_DIR = path.join(CONTRACT_DIR, "mesh");
const BITCOIN_DATA_DIR = path.join(MESH_DIR, "bitcoin");
const MITHRIL_DATA_DIR = path.join(MESH_DIR, "mithril");
const LOGS_DIR = path.join(MESH_DIR, "logs");
const SECRETS_DIR = path.join(MESH_DIR, "secrets");
const LOCAL_CHAINS_FILE = path.join(MESH_DIR, "local-chains.json");
const PEER_ATTESTATIONS_FILE = path.join(MESH_DIR, "peer-attestations.json");
const CLUSTER_READY_FILE = path.join(MESH_DIR, "cluster-ready.json");
const HP_CFG_PATH = path.join(CONTRACT_DIR, "cfg", "hp.cfg");
const ENV_VARS_FILE = path.join(CONTRACT_DIR, "env.vars");
const DASHBOARD_HTML_PATH = path.join(__dirname, "dashboard.html");
const CONTRACT_JS_PATH = path.resolve(__dirname, "../contract/index.js");

const BITCOIN_RPC_PORT = Number(process.env.BITCOIN_RPC_PORT || 38332);
const BITCOIN_NETWORK = String(process.env.BITCOIN_NETWORK || "signet").trim().toLowerCase();
const NODE_LABEL = String(process.env.MESH_NODE_LABEL || process.env.HOSTNAME || "evernode-mesh-node").trim();
const MESH_CLUSTER_WAIT = String(process.env.MESH_CLUSTER_WAIT || "false").trim().toLowerCase() === "true";
const VERIFIER_INTERVAL_MS = Math.max(5000, Number(process.env.VERIFIER_INTERVAL_MS || 15000));
const QUORUM_SYNC_INTERVAL_MS = Math.max(5000, Number(process.env.QUORUM_SYNC_INTERVAL_MS || 15000));

function log(level, msg) {
  console.log(`[${new Date().toISOString()}] [mesh-supervisor] [${level.toUpperCase()}] ${msg}`);
}

function readJsonSafe(p, fallback = null) {
  try {
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(p, obj, mode = 0o664) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode });
  fs.renameSync(tmp, p);
}

function parseEnvVarsFile(filePath) {
  const out = {};
  try {
    if (!fs.existsSync(filePath)) return out;
    for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
  } catch {
    // ignore
  }
  return out;
}

function ensureDirs() {
  for (const dir of [MESH_DIR, BITCOIN_DATA_DIR, MITHRIL_DATA_DIR, LOGS_DIR, SECRETS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  try {
    fs.chmodSync(SECRETS_DIR, 0o700);
  } catch {
    // ignore
  }
}

function getOrCreateSecret(name) {
  const p = path.join(SECRETS_DIR, name);
  if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
  const val = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(p, `${val}\n`, { mode: 0o600 });
  return val;
}

function getCgroupMemory() {
  try {
    if (fs.existsSync("/sys/fs/cgroup/memory.current")) {
      const used = Number(fs.readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim()) || 0;
      const maxRaw = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
      const limit = maxRaw === "max" ? 0 : Number(maxRaw) || 0;
      return { memoryUsedBytes: used, memoryLimitBytes: limit };
    }
  } catch {
    // ignore
  }
  const rss = process.memoryUsage().rss;
  return { memoryUsedBytes: rss, memoryLimitBytes: 0 };
}

function getDirBytes(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return 0;
    const out = execFileSync("du", ["-sb", dirPath], { encoding: "utf8", timeout: 3000 });
    return Number(out.split(/\s+/)[0]) || 0;
  } catch {
    return 0;
  }
}

function compactLocalChains(localData) {
  const src = localData?.chains || {};
  const out = {};
  for (const name of ["bitcoin", "cardano", "stellar", "midnight", "xahau"]) {
    const c = src[name];
    if (!c) {
      out[name] = { verified: false };
      continue;
    }
    if (name === "bitcoin") {
      out.bitcoin = {
        verified: Boolean(c.verified),
        network: c.network || BITCOIN_NETWORK,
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

class ManagedProcess {
  constructor(name, buildSpec) {
    this.name = name;
    this.buildSpec = buildSpec;
    this.child = null;
    this.stopping = false;
    this.restartCount = 0;
    this.startedAt = null;
    this.lastExit = null;
    this.restartTimer = null;
  }

  start() {
    if (this.child && this.child.exitCode === null) return;
    this.stopping = false;
    const spec = this.buildSpec();
    if (!spec) return;
    const safeCmdLog = spec.args.map((a) => (a.startsWith("-rpcpassword=") ? "-rpcpassword=***" : a)).join(" ");
    log("info", `[${this.name}] starting: ${spec.cmd} ${safeCmdLog}`);
    const logStream = fs.createWriteStream(path.join(LOGS_DIR, `${this.name}.log`), { flags: "a" });
    this.startedAt = new Date().toISOString();
    this.child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd || "/",
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (d) => logStream.write(d));
    this.child.stderr.on("data", (d) => logStream.write(d));
    this.child.on("exit", (code, signal) => {
      logStream.end();
      this.lastExit = { code, signal, at: new Date().toISOString() };
      this.child = null;
      if (this.stopping) return;
      this.restartCount += 1;
      const delayMs = Math.min(20000, 2000 * Math.pow(2, Math.min(this.restartCount - 1, 3)));
      log("warn", `[${this.name}] exited unexpectedly (code=${code}, sig=${signal}); restarting in ${delayMs}ms`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopping) this.start();
      }, delayMs);
    });
  }

  async stop(signal = "SIGTERM", timeoutMs = 15000) {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.child) return;
    const proc = this.child;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, timeoutMs);
      proc.once("exit", finish);
      try {
        proc.kill(signal);
      } catch {
        finish();
      }
    });
  }

  summary() {
    return {
      running: Boolean(this.child && this.child.exitCode === null),
      pid: this.child ? this.child.pid : null,
      startedAt: this.startedAt,
      restartCount: this.restartCount,
      lastExit: this.lastExit,
    };
  }
}

function wireHpCfg() {
  if (!fs.existsSync(HP_CFG_PATH)) return null;
  const hpCfg = readJsonSafe(HP_CFG_PATH, {});
  hpCfg.contract = hpCfg.contract || {};
  hpCfg.contract.environment = hpCfg.contract.environment || {};

  // Preserve Evernode Sashimono owner pubkey before replacing bootstrap_contract
  const existingArgs = String(hpCfg.contract.bin_args || "").trim();
  if (
    hpCfg.contract.bin_path === "bootstrap_contract" &&
    /^[0-9a-fA-F]{64,66}$/.test(existingArgs) &&
    !hpCfg.contract.environment.OWNER_PUBKEY
  ) {
    hpCfg.contract.environment.OWNER_PUBKEY = existingArgs.toLowerCase();
  }
  if (process.env.OWNER_PUBKEY && !hpCfg.contract.environment.OWNER_PUBKEY) {
    hpCfg.contract.environment.OWNER_PUBKEY = process.env.OWNER_PUBKEY.trim().toLowerCase();
  }

  hpCfg.contract.bin_path = "/usr/bin/node";
  hpCfg.contract.bin_args = CONTRACT_JS_PATH;
  hpCfg.contract.environment.MESH_LOCAL_DIR = MESH_DIR;
  hpCfg.contract.environment.HP_CFG_PATH = HP_CFG_PATH;
  hpCfg.contract.consensus = hpCfg.contract.consensus || {};
  hpCfg.contract.consensus.roundtime = Number(hpCfg.contract.consensus.roundtime || 2000);
  if (hpCfg.contract.consensus.roundtime < 1500) {
    hpCfg.contract.consensus.roundtime = 2000;
  }
  hpCfg.contract.npl = hpCfg.contract.npl || { mode: "private" };

  fs.writeFileSync(HP_CFG_PATH, JSON.stringify(hpCfg, null, 2), "utf8");
  return hpCfg;
}

function getOwnerPubkey(hpCfg) {
  return String(
    process.env.OWNER_PUBKEY || hpCfg?.contract?.environment?.OWNER_PUBKEY || ""
  )
    .trim()
    .toLowerCase();
}

function readHttpBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function createLocalHpClient(userPort) {
  HotPocket.setLogLevel(1);
  const keys = await HotPocket.generateKeys();
  const url = `wss://127.0.0.1:${userPort}`;
  const hpc = await HotPocket.createClient([url], keys, {
    protocol: HotPocket.protocols.json,
    connectionTimeoutMs: 6000,
  });
  const ok = await hpc.connect();
  if (!ok) throw new Error(`Cannot connect to local hpcore at ${url}`);
  return hpc;
}

async function submitHpConsensus(hpc, payload, timeoutMs = 20000) {
  return new Promise(async (resolve, reject) => {
    const timer = setTimeout(() => {
      hpc.removeListener?.(HotPocket.events.contractOutput, onOutput);
      reject(new Error(`HotPocket consensus timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    const onOutput = (r) => {
      if (r.outputs && r.outputs.length > 0) {
        clearTimeout(timer);
        hpc.removeListener?.(HotPocket.events.contractOutput, onOutput);
        resolve(r.outputs[r.outputs.length - 1]);
      }
    };

    hpc.on(HotPocket.events.contractOutput, onOutput);
    try {
      const input = await hpc.submitContractInput(JSON.stringify(payload));
      const status = await input.submissionStatus;
      if (status?.status !== "accepted") {
        clearTimeout(timer);
        hpc.removeListener?.(HotPocket.events.contractOutput, onOutput);
        reject(new Error(`HotPocket input rejected: ${JSON.stringify(status)}`));
      }
    } catch (err) {
      clearTimeout(timer);
      hpc.removeListener?.(HotPocket.events.contractOutput, onOutput);
      reject(err);
    }
  });
}

function formatMetrics(state) {
  const lines = [
    "# HELP sovereign_mesh_chain_verified 1 when local cryptographic L1 verifier reports verified",
    "# TYPE sovereign_mesh_chain_verified gauge",
  ];
  for (const chain of ["bitcoin", "cardano", "stellar", "midnight", "xahau"]) {
    lines.push(
      `sovereign_mesh_chain_verified{chain="${chain}"} ${state.localChains?.chains?.[chain]?.verified ? 1 : 0}`
    );
  }
  lines.push(
    "# HELP sovereign_mesh_quorum_verified 1 when >=66% HotPocket UNL quorum agrees on chain proof",
    "# TYPE sovereign_mesh_quorum_verified gauge"
  );
  for (const chain of ["bitcoin", "cardano", "stellar", "midnight", "xahau"]) {
    lines.push(
      `sovereign_mesh_quorum_verified{chain="${chain}"} ${state.consensus?.quorum?.chains?.[chain]?.quorumVerified ? 1 : 0}`
    );
  }
  lines.push(
    "# HELP sovereign_mesh_unl_size Number of validators in HotPocket UNL",
    "# TYPE sovereign_mesh_unl_size gauge",
    `sovereign_mesh_unl_size ${Number(state.hotpocket?.unl?.length || 0)}`,
    "# HELP sovereign_mesh_lcl_seq Current HotPocket BFT last closed ledger sequence",
    "# TYPE sovereign_mesh_lcl_seq counter",
    `sovereign_mesh_lcl_seq ${Number(state.hotpocket?.lclSeqNo || 0)}`,
    "# HELP sovereign_mesh_settlements_total Total finalized BFT cross-chain certificates",
    "# TYPE sovereign_mesh_settlements_total counter",
    `sovereign_mesh_settlements_total ${Number(state.consensus?.totalSettlements || 0)}`,
    "# HELP sovereign_mesh_memory_used_bytes Container memory usage in bytes",
    "# TYPE sovereign_mesh_memory_used_bytes gauge",
    `sovereign_mesh_memory_used_bytes ${Number(state.resources?.memoryUsedBytes || 0)}`
  );
  return `${lines.join("\n")}\n`;
}

async function main() {
  ensureDirs();
  const sashiVars = parseEnvVarsFile(ENV_VARS_FILE);
  const httpPort = Number(
    process.env.GP_TCP_PORT_1 ||
      sashiVars.INTERNAL_GPTCP1_PORT ||
      sashiVars.EXTERNAL_GPTCP1_PORT ||
      8088
  );
  const btcRpcPass = getOrCreateSecret("bitcoin_rpc_pass");
  const bootTime = Date.now();
  let shuttingDown = false;

  let hpCfg = wireHpCfg();
  let clusterReady = !MESH_CLUSTER_WAIT || fs.existsSync(CLUSTER_READY_FILE);
  let clusterMeta = readJsonSafe(CLUSTER_READY_FILE, { peerHttpUrls: [] });

  // 1. Real Bitcoin Core v28.1 P2P validating node
  const bitcoindProc = new ManagedProcess("bitcoind", () => {
    if (!fs.existsSync("/usr/local/bin/bitcoind")) {
      log("warn", "bitcoind binary not found; skipping local bitcoind");
      return null;
    }
    const args = [
      `-datadir=${BITCOIN_DATA_DIR}`,
      "-prune=550",
      "-dbcache=128",
      "-maxconnections=8",
      "-server=1",
      "-listen=0",
      "-txindex=0",
      "-disablewallet=1",
      `-rpcbind=127.0.0.1`,
      `-rpcallowip=127.0.0.1`,
      `-rpcport=${BITCOIN_RPC_PORT}`,
      "-rpcuser=mesh",
      `-rpcpassword=${btcRpcPass}`,
      "-printtoconsole=1",
    ];
    if (BITCOIN_NETWORK === "signet") args.unshift("-signet");
    else if (BITCOIN_NETWORK === "testnet4") args.unshift("-testnet4");
    else if (BITCOIN_NETWORK === "testnet") args.unshift("-testnet");
    return {
      cmd: "/usr/local/bin/bitcoind",
      args,
      cwd: BITCOIN_DATA_DIR,
      env: { PATH: process.env.PATH, HOME: "/tmp" },
    };
  });

  // 2. Real HotPocket Core (hpcore) BFT + NPL engine
  const hpcoreProc = new ManagedProcess("hpcore", () => {
    if (!fs.existsSync(HP_CFG_PATH)) {
      log("warn", `${HP_CFG_PATH} missing; hpcore will not start`);
      return null;
    }
    if (!clusterReady) {
      log("info", "MESH_CLUSTER_WAIT=true: holding hpcore at genesis Ledger #0 awaiting signed /mesh/bootstrap");
      return null;
    }
    return {
      cmd: "/usr/local/bin/hotpocket/hpcore",
      args: ["run", CONTRACT_DIR],
      cwd: CONTRACT_DIR,
      env: { ...process.env },
    };
  });

  bitcoindProc.start();
  if (clusterReady) {
    hpcoreProc.start();
  }

  // 3. Periodic 5-chain independent cryptographic verifier loop
  const mithrilCache = { lastResult: null, lastCheckedAt: 0 };
  let latestLocalChains = readJsonSafe(LOCAL_CHAINS_FILE, {
    updatedAt: null,
    verifiedCount: 0,
    totalChains: 5,
    allVerified: false,
    chains: {},
  });
  let verifying = false;

  async function refreshVerifiers() {
    if (verifying || shuttingDown) return;
    verifying = true;
    try {
      const result = await runAllChainVerifiers({
        bitcoin: {
          rpcPort: BITCOIN_RPC_PORT,
          rpcUser: "mesh",
          rpcPass: btcRpcPass,
          network: BITCOIN_NETWORK,
        },
        cardano: {
          mithrilBin: "/usr/local/bin/mithril-client",
          dataDir: MITHRIL_DATA_DIR,
          cache: mithrilCache,
          refreshIntervalMs: 180000,
        },
      });
      latestLocalChains = result;
      writeJsonAtomic(LOCAL_CHAINS_FILE, result);
      log(
        "info",
        `Verified ${result.verifiedCount}/5 chains (btc=${result.chains.bitcoin.verified} ada=${result.chains.cardano.verified} xlm=${result.chains.stellar.verified} night=${result.chains.midnight.verified} xah=${result.chains.xahau.verified})`
      );
    } catch (err) {
      log("warn", `Verifier loop error: ${err.message}`);
    } finally {
      verifying = false;
    }
  }

  // Kick off immediately and then every VERIFIER_INTERVAL_MS
  refreshVerifiers();
  const verifierTimer = setInterval(refreshVerifiers, VERIFIER_INTERVAL_MS);

  // 4. HotPocket status polling + automatic deterministic quorum sync loop
  let latestHpStatus = {
    connected: false,
    lclSeqNo: 0,
    lclHash: "",
    peerCount: 0,
    roundTime: 0,
    unl: (hpCfg?.contract?.unl || []).map((k) => k.toLowerCase()).sort(),
  };
  let latestConsensusState = null;

  async function pollHotPocket() {
    if (!clusterReady || !hpcoreProc.summary().running || shuttingDown) return;
    hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
    const userPort = Number(hpCfg?.user?.port || 8080);
    let hpc = null;
    try {
      hpc = await createLocalHpClient(userPort);
      const stat = await hpc.getStatus();
      const lclSeqNo = Number(stat?.ledgerSeqNo ?? stat?.ledger?.seqNo ?? stat?.lclSeqNo ?? 0);
      const lclHash = String(stat?.ledgerHash ?? stat?.ledger?.hash ?? stat?.lclHash ?? "");
      const readRes = await hpc.submitContractReadRequest(JSON.stringify({ cmd: "status" }));
      if (readRes?.ok && readRes.consensusState) {
        latestConsensusState = readRes.consensusState;
      }
      latestHpStatus = {
        connected: true,
        lclSeqNo: lclSeqNo || Number(latestConsensusState?.lastQuorumSyncLcl || 0),
        lclHash,
        voteStatus: String(stat?.voteStatus || "unknown"),
        weaklyConnected: Boolean(stat?.weaklyConnected),
        peerCount: Array.isArray(stat?.peers) ? stat.peers.length : Number(stat?.peerCount || 0),
        roundTime: Number(stat?.roundTime || hpCfg?.contract?.consensus?.roundtime || 2000),
        unl: (stat?.currentUnl || readRes?.unl || hpCfg?.contract?.unl || []).map((k) => k.toLowerCase()).sort(),
      };

      // Leader (or fallback if stale) commits verified NPL peer attestations into consensus state
      const myPubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
      const sortedUnl = latestHpStatus.unl;
      const peerFile = readJsonSafe(PEER_ATTESTATIONS_FILE, null);
      const peerList = Object.values(peerFile?.peers || {}).map((p) => ({
        attestation: p.attestation,
        signature: p.signature,
      }));
      const needed = sortedUnl.length <= 1 ? 1 : Math.ceil(sortedUnl.length * 0.66);
      const isLeader = sortedUnl[0] === myPubkey;
      const isStale = lclSeqNo - Number(latestConsensusState?.lastQuorumSyncLcl || 0) >= 12;

      if (peerList.length >= needed && (isLeader || isStale)) {
        try {
          const syncRes = await submitHpConsensus(hpc, { cmd: "sync_quorum", attestations: peerList }, 15000);
          if (syncRes?.ok) {
            const refreshed = await hpc.submitContractReadRequest(JSON.stringify({ cmd: "status" }));
            if (refreshed?.ok && refreshed.consensusState) {
              latestConsensusState = refreshed.consensusState;
            }
          }
        } catch (err) {
          log("warn", `sync_quorum skipped/failed: ${err.message}`);
        }
      }
    } catch (err) {
      latestHpStatus.connected = false;
      latestHpStatus.error = err.message;
    } finally {
      if (hpc) {
        try {
          await hpc.close();
        } catch {
          // ignore
        }
      }
    }
  }

  const hpPollTimer = setInterval(pollHotPocket, QUORUM_SYNC_INTERVAL_MS);
  setTimeout(pollHotPocket, 5000);

  // Build unified status payload
  function buildFullStatus() {
    hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
    const peerData = readJsonSafe(PEER_ATTESTATIONS_FILE, { peers: {} });
    const mem = getCgroupMemory();
    const diskBytes = getDirBytes(MESH_DIR);
    const quotaKb = Number(sashiVars.DISK_QUOTA_BYTES || 0);
    const diskQuotaBytes = quotaKb > 0 ? (quotaKb < 10_000_000_000 ? quotaKb * 1024 : quotaKb) : 0;

    return {
      service: "evernode-sovereign-mesh",
      nodeLabel: NODE_LABEL,
      nodePublicKey: String(hpCfg?.node?.public_key || "").toLowerCase(),
      contractId: String(hpCfg?.contract?.id || ""),
      customDomain: sashiVars.CUSTOM_DOMAIN_ADDRESS || null,
      clusterReady,
      uptimeSeconds: Math.floor((Date.now() - bootTime) / 1000),
      hotpocket: latestHpStatus,
      consensus: latestConsensusState,
      localChains: latestLocalChains,
      nplPeers: peerData?.peers || {},
      peerHttpUrls: clusterMeta?.peerHttpUrls || [],
      processes: {
        bitcoind: bitcoindProc.summary(),
        hpcore: hpcoreProc.summary(),
      },
      resources: {
        meshDiskMb: Number((diskBytes / 1048576).toFixed(1)),
        diskQuotaBytes,
        diskUsedPct: diskQuotaBytes > 0 ? Number(((diskBytes / diskQuotaBytes) * 100).toFixed(1)) : null,
        memoryUsedBytes: mem.memoryUsedBytes,
        memoryUsedMb: Number((mem.memoryUsedBytes / 1048576).toFixed(1)),
      },
    };
  }

  // Simple per-IP rate limiter for POST endpoints (30 req/min)
  const ipBuckets = new Map();
  function checkRateLimit(ip) {
    const now = Date.now();
    const entry = ipBuckets.get(ip) || { count: 0, resetAt: now + 60000 };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + 60000;
    }
    entry.count += 1;
    ipBuckets.set(ip, entry);
    return entry.count <= 60;
  }

  // Local validator intent signing helper
  function signIntentLocally(intent) {
    hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
    const nodePubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
    const nodePrivkey = String(hpCfg?.node?.private_key || "");
    if (!nodePubkey || !nodePrivkey) {
      throw new Error("HotPocket validator keys unavailable");
    }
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
    const verifiedChains = compactLocalChains(latestLocalChains);
    const signable = canonicalJson({ intentHash, nodePubkey, verifiedChains });
    const signature = signWithHpKey(signable, nodePrivkey);
    return { ok: true, nodePubkey, intentHash, verifiedChains, signature };
  }

  const dashboardHtml = fs.existsSync(DASHBOARD_HTML_PATH)
    ? fs.readFileSync(DASHBOARD_HTML_PATH, "utf8")
    : "<h1>Evernode Sovereign Mesh</h1>";

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const ip = req.socket.remoteAddress || "unknown";

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.statusCode = 200;
        res.end(dashboardHtml);
        return;
      }

      if (req.method === "GET" && url.pathname === "/metrics") {
        res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        res.statusCode = 200;
        res.end(formatMetrics(buildFullStatus()));
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        const st = buildFullStatus();
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            status: st.clusterReady && st.hotpocket.connected ? "ok" : "bootstrapping",
            nodeLabel: st.nodeLabel,
            nodePublicKey: st.nodePublicKey,
            clusterReady: st.clusterReady,
            lclSeqNo: st.hotpocket.lclSeqNo,
            lclHash: st.hotpocket.lclHash,
            unlSize: st.hotpocket.unl.length,
            localVerifiedCount: st.localChains.verifiedCount,
            quorumChainsVerified: st.consensus?.quorum?.quorumChainsVerified ?? 0,
            chains: Object.fromEntries(
              Object.entries(st.localChains.chains || {}).map(([k, v]) => [k, Boolean(v?.verified)])
            ),
          })
        );
        return;
      }

      if (req.method === "GET" && (url.pathname === "/api/status" || url.pathname === "/status")) {
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(JSON.stringify(buildFullStatus(), null, 2));
        return;
      }

      if (req.method === "GET" && url.pathname === "/mesh/node-info") {
        hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            nodeLabel: NODE_LABEL,
            nodePublicKey: String(hpCfg?.node?.public_key || "").toLowerCase(),
            ownerPublicKey: getOwnerPubkey(hpCfg),
            contractId: String(hpCfg?.contract?.id || ""),
            clusterReady,
            userPort: Number(hpCfg?.user?.port || 8080),
            meshPort: Number(hpCfg?.mesh?.port || 22860),
            httpPort,
          })
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/mesh/bootstrap") {
        const raw = await readHttpBody(req, 64 * 1024);
        const body = JSON.parse(raw);
        hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
        const ownerPubkey = getOwnerPubkey(hpCfg);
        if (!ownerPubkey) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "owner_pubkey_not_configured" }));
          return;
        }
        const payload = body?.payload;
        const signature = String(body?.signature || "");
        if (!payload || !verifyWithHpPubkey(canonicalJson(payload), signature, ownerPubkey)) {
          res.statusCode = 401;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "invalid_owner_signature" }));
          return;
        }

        const myPubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
        const unl = (Array.isArray(payload.unl) ? payload.unl : []).map((k) => String(k).toLowerCase());
        const knownPeers = Array.isArray(payload.knownPeers) ? payload.knownPeers.map(String) : [];
        const peerHttpUrls = Array.isArray(payload.peerHttpUrls) ? payload.peerHttpUrls.map(String) : [];

        hpCfg.contract.id = String(payload.contractId || hpCfg.contract.id);
        hpCfg.contract.unl = unl;
        hpCfg.contract.consensus = hpCfg.contract.consensus || {};
        hpCfg.contract.consensus.threshold = Number(payload.threshold || 66);
        hpCfg.contract.consensus.roundtime = Number(payload.roundtime || 2000);
        hpCfg.contract.npl = { mode: "private" };
        hpCfg.mesh = hpCfg.mesh || {};
        hpCfg.mesh.known_peers = knownPeers;
        fs.writeFileSync(HP_CFG_PATH, JSON.stringify(hpCfg, null, 2), "utf8");

        clusterMeta = {
          bootstrappedAt: new Date().toISOString(),
          contractId: hpCfg.contract.id,
          unl,
          knownPeers,
          peerHttpUrls,
        };
        writeJsonAtomic(CLUSTER_READY_FILE, clusterMeta);
        clusterReady = true;

        // Start (or restart if already running) hpcore cleanly from genesis Ledger #0
        await hpcoreProc.stop("SIGINT", 8000);
        hpcoreProc.start();
        setTimeout(pollHotPocket, 4000);

        log("info", `Cluster bootstrapped! node=${myPubkey.slice(0, 12)}... unl=${unl.length} peers=${knownPeers.length}`);
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, nodePublicKey: myPubkey, unlCount: unl.length, knownPeers }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/mesh/sign-intent") {
        if (!checkRateLimit(ip)) {
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "rate_limited" }));
          return;
        }
        const raw = await readHttpBody(req, 64 * 1024);
        const body = JSON.parse(raw);
        const share = signIntentLocally(body.intent || body);
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(JSON.stringify(share));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/coordinate") {
        if (!checkRateLimit(ip)) {
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "rate_limited" }));
          return;
        }
        if (!clusterReady || !hpcoreProc.summary().running) {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "cluster_not_ready" }));
          return;
        }

        const raw = await readHttpBody(req, 64 * 1024);
        const body = raw.trim() ? JSON.parse(raw) : {};
        const intent = {
          action: String(body.action || "zk_private_cross_chain_release"),
          amount: String(body.amount || "250.00"),
          nonce: String(body.nonce || crypto.randomUUID()),
          recipient: String(body.recipient || "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ"),
          sourceChain: String(body.sourceChain || "midnight").toLowerCase(),
          targetChain: String(body.targetChain || "xahau").toLowerCase(),
          zkCondition: String(
            body.zkCondition || "Midnight Compact ZK solvency proof + Cardano Mithril SPO finality"
          ),
        };

        // 1. Collect own local Ed25519 signature share after verifying local 5-chain proofs
        const localShare = signIntentLocally(intent);
        const shares = [localShare];

        // 2. Fan out to sibling HotPocket UNL peers so each independently validates its own 127.0.0.1 chains & co-signs
        const peerUrls = Array.isArray(clusterMeta?.peerHttpUrls) ? clusterMeta.peerHttpUrls : [];
        const peerResults = await Promise.allSettled(
          peerUrls.map(async (peerBase) => {
            const resp = await fetch(`${peerBase.replace(/\/+$/, "")}/mesh/sign-intent`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ intent }),
              signal: AbortSignal.timeout(6000),
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            return resp.json();
          })
        );
        for (const r of peerResults) {
          if (r.status === "fulfilled" && r.value?.ok) {
            shares.push(r.value);
          }
        }

        // 3. Submit into local HotPocket BFT consensus (all 3 nodes verify every Ed25519 share independently)
        hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
        const userPort = Number(hpCfg?.user?.port || 8080);
        const hpc = await createLocalHpClient(userPort);
        try {
          const reply = await submitHpConsensus(
            hpc,
            { cmd: "coordinate_intent", intent, peerIntentSignatures: shares },
            25000
          );
          const refreshed = await hpc.submitContractReadRequest(JSON.stringify({ cmd: "status" }));
          if (refreshed?.ok && refreshed.consensusState) {
            latestConsensusState = refreshed.consensusState;
          }
          res.setHeader("Content-Type", "application/json");
          res.statusCode = reply?.ok ? 200 : 422;
          res.end(JSON.stringify(reply, null, 2));
        } finally {
          await hpc.close();
        }
        return;
      }

      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });

  await new Promise((resolve) => server.listen(httpPort, "0.0.0.0", resolve));
  log("info", `Sovereign Mesh gateway listening on http://0.0.0.0:${httpPort} (node=${NODE_LABEL})`);

  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(verifierTimer);
    clearInterval(hpPollTimer);
    log("info", `Received ${sig}; stopping services cleanly...`);
    server.close();
    await hpcoreProc.stop("SIGINT", 8000);
    await bitcoindProc.stop("SIGTERM", 12000);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[mesh-supervisor] Fatal:", err);
  process.exit(1);
});
