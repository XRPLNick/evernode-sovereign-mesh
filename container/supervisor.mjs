#!/usr/bin/env node
/**
 * Evernode Sovereign Mesh v2.0 — Programmable Multi-Chain Node Supervisor & Cluster Gateway
 *
 * Runs inside each Evernode Sashimono (or local Podman/Docker) container and manages:
 *   1. Declarative `mesh.json` + custom `defineMeshApp` bundle loading (via env or signed /mesh/bootstrap)
 *   2. Selective local L1 daemons (ONLY started for chains enabled in `mesh.json`):
 *        - `bitcoind` v28.1 (-prune=550) when "bitcoin" is enabled
 *        - `helios` v0.12.2 (BLS12-381 Sync Committee + MPT eth_getProof) when "ethereum" is enabled
 *   3. Selective cryptographic verifiers for active chains (Bitcoin, Ethereum, Cardano Mithril, Stellar, Midnight, Xahau)
 *   4. `hpcore` HotPocket BFT consensus + encrypted NPL mesh
 *   5. HTTP + Consensus X-Ray Gateway (/health, /api/status, /metrics, /mesh/bootstrap,
 *      /mesh/sign-intent, /api/coordinate, /mesh/sign-app-call, /api/app-call)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import HotPocket from "hotpocket-js-client";
import {
  DEFAULT_BEACON_RPCS,
  DEFAULT_EXECUTION_RPC,
  buildHeliosDaemonSpec,
  resolveVerifiedEthereumCheckpoint,
} from "../adapters/ethereum.mjs";
import {
  DEFAULT_MESH_CONFIG,
  compactLocalChains,
  computeBftMath,
  defineMeshApp,
  quorumNeeded,
  validateMeshConfig,
} from "../sdk/index.mjs";
import {
  canonicalJson,
  sha256Hex,
  signWithHpKey,
  verifyWithHpPubkey,
} from "./crypto-primitives.mjs";
import { runSelectedChainVerifiers } from "./verifiers.mjs";

const require = createRequire(import.meta.url);
const sdkCore = require("../sdk/core.cjs");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CONTRACT_DIR = process.argv[2] || process.env.CONTRACT_DIR || "/contract";
const MESH_DIR = path.join(CONTRACT_DIR, "mesh");
const BITCOIN_DATA_DIR = path.join(MESH_DIR, "bitcoin");
const HELIOS_DATA_DIR = path.join(MESH_DIR, "helios");
const MITHRIL_DATA_DIR = path.join(MESH_DIR, "mithril");
const LOGS_DIR = path.join(MESH_DIR, "logs");
const SECRETS_DIR = path.join(MESH_DIR, "secrets");
const LOCAL_CHAINS_FILE = path.join(MESH_DIR, "local-chains.json");
const PEER_ATTESTATIONS_FILE = path.join(MESH_DIR, "peer-attestations.json");
const CLUSTER_READY_FILE = path.join(MESH_DIR, "cluster-ready.json");
const ACTIVE_MESH_CONFIG_FILE = path.join(MESH_DIR, "mesh.json");
const CUSTOM_APP_FILE = path.join(MESH_DIR, "custom-app.cjs");
const HP_CFG_PATH = path.join(CONTRACT_DIR, "cfg", "hp.cfg");
const ENV_VARS_FILE = path.join(CONTRACT_DIR, "env.vars");
const DASHBOARD_HTML_PATH = path.join(__dirname, "dashboard.html");
const CONTRACT_JS_PATH = path.resolve(__dirname, "../contract/index.js");

const BITCOIN_RPC_PORT = Number(process.env.BITCOIN_RPC_PORT || 38332);
const HELIOS_RPC_PORT = Number(process.env.HELIOS_RPC_PORT || 18545);
const ETHEREUM_EXECUTION_RPC = String(process.env.ETHEREUM_EXECUTION_RPC || DEFAULT_EXECUTION_RPC).trim();
const ETHEREUM_BEACON_RPCS = process.env.ETHEREUM_CONSENSUS_RPC
  ? process.env.ETHEREUM_CONSENSUS_RPC.split(",").map((s) => s.trim()).filter(Boolean)
  : DEFAULT_BEACON_RPCS;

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
  fs.writeFileSync(tmp, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2), { mode });
  fs.renameSync(tmp, p);
}

function writeTextAtomic(p, text, mode = 0o664) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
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
  for (const dir of [MESH_DIR, BITCOIN_DATA_DIR, HELIOS_DATA_DIR, MITHRIL_DATA_DIR, LOGS_DIR, SECRETS_DIR]) {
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

function seedFromEnvB64() {
  if (process.env.MESH_CONFIG_B64 && !fs.existsSync(ACTIVE_MESH_CONFIG_FILE)) {
    try {
      const parsed = JSON.parse(Buffer.from(process.env.MESH_CONFIG_B64, "base64").toString("utf8"));
      const checked = validateMeshConfig(parsed);
      if (checked.valid) {
        writeJsonAtomic(ACTIVE_MESH_CONFIG_FILE, checked.config);
        log("info", `Seeded active mesh.json from MESH_CONFIG_B64 (chains=${checked.config.chains.join(",")})`);
      } else {
        log("warn", `Ignoring invalid MESH_CONFIG_B64: ${checked.errors.join("; ")}`);
      }
    } catch (err) {
      log("warn", `Failed decoding MESH_CONFIG_B64: ${err.message}`);
    }
  }

  if (process.env.MESH_APP_B64 && !fs.existsSync(CUSTOM_APP_FILE)) {
    try {
      const source = Buffer.from(process.env.MESH_APP_B64, "base64").toString("utf8");
      if (source.length > 0 && source.length <= 131072) {
        writeTextAtomic(CUSTOM_APP_FILE, source, 0o664);
        log("info", `Seeded custom app bundle from MESH_APP_B64 (${source.length} bytes)`);
      }
    } catch (err) {
      log("warn", `Failed decoding MESH_APP_B64: ${err.message}`);
    }
  }
}

function loadActiveMeshConfig() {
  const candidates = [ACTIVE_MESH_CONFIG_FILE, path.join(REPO_ROOT, "mesh.json")];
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

function loadAppMetadata(meshConfig) {
  globalThis.__SOVEREIGN_MESH_SDK__ = sdkCore;
  const candidates = [CUSTOM_APP_FILE];
  if (meshConfig?.app?.entry) {
    candidates.push(path.resolve(REPO_ROOT, meshConfig.app.entry));
  }
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      delete require.cache[p];
      const mod = require(p);
      const appObj = defineMeshApp(mod?.default || mod);
      return {
        name: appObj.name,
        version: appObj.version,
        description: appObj.description,
        actions: Object.keys(appObj.actions).sort(),
        sourcePath: p === CUSTOM_APP_FILE ? "custom-bundle" : meshConfig.app.entry,
        appSha256: sha256Hex(fs.readFileSync(p)),
      };
    } catch (err) {
      log("warn", `Could not load app module from ${p}: ${err.message}`);
    }
  }
  return {
    name: "sovereign-mesh-default-app",
    version: "2.0.0",
    description: "Built-in fallback app",
    actions: ["record_attestation"],
    sourcePath: "builtin",
    appSha256: sha256Hex("builtin-fallback"),
  };
}

function validateAppBundleSource(source) {
  if (typeof source !== "string" || source.trim().length === 0 || source.length > 131072) {
    throw new Error("appBundleSource must be a non-empty string <= 128 KB");
  }
  globalThis.__SOVEREIGN_MESH_SDK__ = sdkCore;
  const tmpFile = path.join(MESH_DIR, `.validate-app-${process.pid}.cjs`);
  try {
    fs.writeFileSync(tmpFile, source, { mode: 0o600 });
    delete require.cache[tmpFile];
    const mod = require(tmpFile);
    defineMeshApp(mod?.default || mod);
    delete require.cache[tmpFile];
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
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

function wireHpCfg(meshConfig) {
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
  hpCfg.contract.consensus.threshold = Number(
    hpCfg.contract.consensus.threshold || meshConfig?.consensus?.threshold || 66
  );
  hpCfg.contract.consensus.roundtime = Number(
    hpCfg.contract.consensus.roundtime || meshConfig?.consensus?.roundtimeMs || 2000
  );
  if (hpCfg.contract.consensus.roundtime < 1500) {
    hpCfg.contract.consensus.roundtime = 2000;
  }
  hpCfg.contract.npl = hpCfg.contract.npl || { mode: "private" };

  fs.writeFileSync(HP_CFG_PATH, JSON.stringify(hpCfg, null, 2), "utf8");
  return hpCfg;
}

function getOwnerPubkey(hpCfg) {
  return String(process.env.OWNER_PUBKEY || hpCfg?.contract?.environment?.OWNER_PUBKEY || "")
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
  const attemptSubmit = () =>
    new Promise(async (resolve, reject) => {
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
        // Use a 10-ledger window (isOffset=true) so back-to-back submissions never hit max_ledger_expired under daemon load
        const input = await hpc.submitContractInput(JSON.stringify(payload), null, 10, true);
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

  try {
    return await attemptSubmit();
  } catch (err) {
    if (String(err?.message || "").includes("max_ledger_expired")) {
      return attemptSubmit();
    }
    throw err;
  }
}

function formatMetrics(state) {
  const enabledChains = state.meshConfig?.chains || [];
  const lines = [
    "# HELP sovereign_mesh_chain_verified 1 when local cryptographic L1 verifier reports verified",
    "# TYPE sovereign_mesh_chain_verified gauge",
  ];
  for (const chain of enabledChains) {
    lines.push(
      `sovereign_mesh_chain_verified{chain="${chain}"} ${state.localChains?.chains?.[chain]?.verified ? 1 : 0}`
    );
  }
  lines.push(
    "# HELP sovereign_mesh_quorum_verified 1 when configured HotPocket UNL BFT quorum agrees on chain proof",
    "# TYPE sovereign_mesh_quorum_verified gauge"
  );
  for (const chain of enabledChains) {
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
    "# HELP sovereign_mesh_app_calls_total Total finalized BFT custom application calls",
    "# TYPE sovereign_mesh_app_calls_total counter",
    `sovereign_mesh_app_calls_total ${Number(state.consensus?.totalAppCalls || 0)}`,
    "# HELP sovereign_mesh_memory_used_bytes Container memory usage in bytes",
    "# TYPE sovereign_mesh_memory_used_bytes gauge",
    `sovereign_mesh_memory_used_bytes ${Number(state.resources?.memoryUsedBytes || 0)}`
  );
  return `${lines.join("\n")}\n`;
}

async function main() {
  ensureDirs();
  seedFromEnvB64();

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

  let meshConfig = loadActiveMeshConfig();
  let appMeta = loadAppMetadata(meshConfig);
  let hpCfg = wireHpCfg(meshConfig);
  let clusterReady = !MESH_CLUSTER_WAIT || fs.existsSync(CLUSTER_READY_FILE);
  let clusterMeta = readJsonSafe(CLUSTER_READY_FILE, {
    peerHttpUrls: [],
    deploymentMode: meshConfig.deployment.mode,
  });

  const getBitcoinNetwork = () =>
    String(process.env.BITCOIN_NETWORK || meshConfig?.deployment?.bitcoinNetwork || "signet").trim().toLowerCase();

  // 1. Selective Bitcoin Core v28.1 P2P validating node (ONLY started when "bitcoin" in meshConfig.chains)
  const bitcoindProc = new ManagedProcess("bitcoind", () => {
    if (!meshConfig.chains.includes("bitcoin")) return null;
    if (!fs.existsSync("/usr/local/bin/bitcoind")) {
      log("warn", "bitcoind binary not found; skipping local bitcoind");
      return null;
    }
    const btcNet = getBitcoinNetwork();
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
    if (btcNet === "signet") args.unshift("-signet");
    else if (btcNet === "testnet4") args.unshift("-testnet4");
    else if (btcNet === "testnet") args.unshift("-testnet");
    return {
      cmd: "/usr/local/bin/bitcoind",
      args,
      cwd: BITCOIN_DATA_DIR,
      env: { PATH: process.env.PATH, HOME: "/tmp" },
    };
  });

  // 2. Selective Ethereum Helios v0.12.2 Rust BLS12-381 Light Client (ONLY started when "ethereum" in meshConfig.chains)
  let heliosCheckpointMeta = null;
  let heliosBootstrapping = false;
  let heliosRetryTimer = null;

  const heliosProc = new ManagedProcess("helios", () => {
    if (!meshConfig.chains.includes("ethereum")) return null;
    if (!fs.existsSync("/usr/local/bin/helios")) {
      log("warn", "helios binary not found; skipping local Ethereum Helios light client");
      return null;
    }
    if (!heliosCheckpointMeta?.checkpoint) return null;
    return buildHeliosDaemonSpec({
      heliosBin: "/usr/local/bin/helios",
      rpcPort: HELIOS_RPC_PORT,
      dataDir: HELIOS_DATA_DIR,
      consensusRpc: heliosCheckpointMeta.consensusRpc || ETHEREUM_BEACON_RPCS[0],
      executionRpc: ETHEREUM_EXECUTION_RPC,
      checkpoint: heliosCheckpointMeta.checkpoint,
    });
  });

  async function ensureHeliosRunning() {
    if (shuttingDown || !meshConfig.chains.includes("ethereum")) return;
    if (heliosProc.summary().running || heliosBootstrapping) return;
    heliosBootstrapping = true;
    try {
      heliosCheckpointMeta = await resolveVerifiedEthereumCheckpoint({
        dataDir: HELIOS_DATA_DIR,
        beaconRpcs: ETHEREUM_BEACON_RPCS,
        pinnedCheckpoint: process.env.ETHEREUM_CHECKPOINT || "",
      });
      log(
        "info",
        `Helios weak-subjectivity checkpoint ready (${heliosCheckpointMeta.source}, slot=${heliosCheckpointMeta.slot}, providers=${(heliosCheckpointMeta.verifiedProviders || []).join("+")})`
      );
      if (!shuttingDown && meshConfig.chains.includes("ethereum")) {
        heliosProc.start();
      }
    } catch (err) {
      log("warn", `Helios checkpoint bootstrap failed (${err.message}); retrying in 10s`);
      if (heliosRetryTimer) clearTimeout(heliosRetryTimer);
      heliosRetryTimer = setTimeout(() => {
        heliosRetryTimer = null;
        ensureHeliosRunning();
      }, 10000);
    } finally {
      heliosBootstrapping = false;
    }
  }

  async function reconcileChainDaemons() {
    if (meshConfig.chains.includes("bitcoin")) {
      bitcoindProc.start();
    } else {
      await bitcoindProc.stop("SIGTERM", 10000);
    }

    if (meshConfig.chains.includes("ethereum")) {
      ensureHeliosRunning();
    } else {
      if (heliosRetryTimer) {
        clearTimeout(heliosRetryTimer);
        heliosRetryTimer = null;
      }
      await heliosProc.stop("SIGTERM", 8000);
    }
  }

  // 3. HotPocket Core (hpcore) BFT + NPL engine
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

  await reconcileChainDaemons();
  if (clusterReady) {
    hpcoreProc.start();
  }

  // 4. Periodic selective multi-chain cryptographic verifier loop
  const mithrilCache = { lastResult: null, lastCheckedAt: 0 };
  let latestLocalChains = readJsonSafe(LOCAL_CHAINS_FILE, {
    updatedAt: null,
    enabledChains: meshConfig.chains.slice(),
    verifiedCount: 0,
    totalChains: meshConfig.chains.length,
    allVerified: false,
    chains: {},
  });
  let verifying = false;

  async function refreshVerifiers() {
    if (verifying || shuttingDown) return;
    verifying = true;
    try {
      const enabled = meshConfig.chains.slice();
      const result = await runSelectedChainVerifiers(enabled, {
        bitcoin: {
          rpcPort: BITCOIN_RPC_PORT,
          rpcUser: "mesh",
          rpcPass: btcRpcPass,
          network: getBitcoinNetwork(),
        },
        ethereum: {
          rpcPort: HELIOS_RPC_PORT,
          network: "mainnet",
          checkpointMeta: heliosCheckpointMeta,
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
      const summaryPairs = enabled.map((c) => `${c}=${Boolean(result.chains?.[c]?.verified)}`).join(" ");
      log("info", `Verified ${result.verifiedCount}/${result.totalChains} active chains (${summaryPairs})`);
    } catch (err) {
      log("warn", `Verifier loop error: ${err.message}`);
    } finally {
      verifying = false;
    }
  }

  refreshVerifiers();
  const verifierTimer = setInterval(refreshVerifiers, VERIFIER_INTERVAL_MS);

  // 5. HotPocket status polling + automatic deterministic quorum sync loop
  let latestHpStatus = {
    connected: false,
    lclSeqNo: 0,
    lclHash: "",
    peerCount: 0,
    roundTime: Number(meshConfig.consensus.roundtimeMs || 2000),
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
        roundTime: Number(stat?.roundTime || hpCfg?.contract?.consensus?.roundtime || meshConfig.consensus.roundtimeMs || 2000),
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
      const needed = quorumNeeded(sortedUnl.length, meshConfig.consensus.threshold);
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

  function buildFullStatus() {
    hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
    const peerData = readJsonSafe(PEER_ATTESTATIONS_FILE, { peers: {} });
    const mem = getCgroupMemory();
    const diskBytes = getDirBytes(MESH_DIR);
    const quotaKb = Number(sashiVars.DISK_QUOTA_BYTES || 0);
    const diskQuotaBytes = quotaKb > 0 ? (quotaKb < 10_000_000_000 ? quotaKb * 1024 : quotaKb) : 0;
    const bftMath = computeBftMath(
      Math.max(1, latestHpStatus.unl.length || meshConfig.validators),
      meshConfig.consensus.threshold
    );

    return {
      service: "evernode-sovereign-mesh",
      version: "2.0.0",
      nodeLabel: NODE_LABEL,
      nodePublicKey: String(hpCfg?.node?.public_key || "").toLowerCase(),
      contractId: String(hpCfg?.contract?.id || ""),
      customDomain: sashiVars.CUSTOM_DOMAIN_ADDRESS || null,
      clusterReady,
      uptimeSeconds: Math.floor((Date.now() - bootTime) / 1000),
      meshConfig: {
        name: meshConfig.name,
        version: meshConfig.version,
        chains: meshConfig.chains,
        validators: meshConfig.validators,
        consensus: meshConfig.consensus,
        deployment: {
          mode: clusterMeta?.deploymentMode || meshConfig.deployment.mode,
          pinnedHostCount: Array.isArray(meshConfig.deployment.pinnedHosts)
            ? meshConfig.deployment.pinnedHosts.length
            : 0,
          bitcoinNetwork: getBitcoinNetwork(),
        },
        bftMath,
      },
      app: appMeta,
      hotpocket: latestHpStatus,
      consensus: latestConsensusState,
      localChains: latestLocalChains,
      nplPeers: peerData?.peers || {},
      peerHttpUrls: clusterMeta?.peerHttpUrls || [],
      processes: {
        bitcoind: meshConfig.chains.includes("bitcoin") ? bitcoindProc.summary() : { enabled: false, running: false },
        helios: meshConfig.chains.includes("ethereum")
          ? { ...heliosProc.summary(), checkpoint: heliosCheckpointMeta }
          : { enabled: false, running: false },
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

  // Per-IP rate limiter for POST endpoints (120 req/min so benchmark sweeps work cleanly while preventing abuse)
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
    return entry.count <= 120;
  }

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
    const verifiedChains = compactLocalChains(latestLocalChains, meshConfig.chains);
    const signable = canonicalJson({ intentHash, nodePubkey, verifiedChains });
    const signature = signWithHpKey(signable, nodePrivkey);
    return { ok: true, nodePubkey, intentHash, verifiedChains, signature };
  }

  function signAppCallLocally({ action, params, nonce }) {
    hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
    const nodePubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
    const nodePrivkey = String(hpCfg?.node?.private_key || "");
    if (!nodePubkey || !nodePrivkey) {
      throw new Error("HotPocket validator keys unavailable");
    }
    const safeParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};
    const callEnvelope = {
      appName: appMeta.name,
      action: String(action || "").trim(),
      nonce: String(nonce || ""),
      params: safeParams,
    };
    const callHash = sha256Hex(canonicalJson(callEnvelope));
    const verifiedChains = compactLocalChains(latestLocalChains, meshConfig.chains);
    const signable = canonicalJson({ callHash, nodePubkey, verifiedChains });
    const signature = signWithHpKey(signable, nodePrivkey);
    return { ok: true, nodePubkey, callHash, verifiedChains, signature };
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
            version: st.version,
            meshName: st.meshConfig.name,
            deploymentMode: st.meshConfig.deployment.mode,
            appName: st.app.name,
            nodeLabel: st.nodeLabel,
            nodePublicKey: st.nodePublicKey,
            clusterReady: st.clusterReady,
            lclSeqNo: st.hotpocket.lclSeqNo,
            lclHash: st.hotpocket.lclHash,
            unlSize: st.hotpocket.unl.length,
            totalChains: st.meshConfig.chains.length,
            localVerifiedCount: st.localChains.verifiedCount,
            quorumChainsVerified: st.consensus?.quorum?.quorumChainsVerified ?? 0,
            chains: Object.fromEntries(
              st.meshConfig.chains.map((k) => [k, Boolean(st.localChains.chains?.[k]?.verified)])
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
            enabledChains: meshConfig.chains,
            appName: appMeta.name,
          })
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/mesh/bootstrap") {
        const raw = await readHttpBody(req, 256 * 1024);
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

        // Apply optional owner-signed declarative meshConfig & custom app bundle before booting hpcore
        if (payload.meshConfig) {
          const checked = validateMeshConfig(payload.meshConfig);
          if (!checked.valid) {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: false, error: "invalid_mesh_config", details: checked.errors }));
            return;
          }
          writeJsonAtomic(ACTIVE_MESH_CONFIG_FILE, checked.config);
          meshConfig = checked.config;
        }

        if (typeof payload.appBundleSource === "string" && payload.appBundleSource.trim().length > 0) {
          try {
            validateAppBundleSource(payload.appBundleSource);
          } catch (err) {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: false, error: "invalid_app_bundle", message: err.message }));
            return;
          }
          writeTextAtomic(CUSTOM_APP_FILE, payload.appBundleSource, 0o664);
        }

        appMeta = loadAppMetadata(meshConfig);
        await reconcileChainDaemons();

        const myPubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
        const unl = (Array.isArray(payload.unl) ? payload.unl : []).map((k) => String(k).toLowerCase());
        const knownPeers = Array.isArray(payload.knownPeers) ? payload.knownPeers.map(String) : [];
        const peerHttpUrls = Array.isArray(payload.peerHttpUrls) ? payload.peerHttpUrls.map(String) : [];
        const threshold = Number(payload.threshold ?? meshConfig.consensus.threshold ?? 66);
        const roundtime = Number(payload.roundtime ?? meshConfig.consensus.roundtimeMs ?? 2000);

        hpCfg.contract.id = String(payload.contractId || hpCfg.contract.id);
        hpCfg.contract.unl = unl;
        hpCfg.contract.consensus = hpCfg.contract.consensus || {};
        hpCfg.contract.consensus.threshold = threshold;
        hpCfg.contract.consensus.roundtime = roundtime;
        hpCfg.contract.npl = { mode: "private" };
        hpCfg.mesh = hpCfg.mesh || {};
        hpCfg.mesh.known_peers = knownPeers;
        fs.writeFileSync(HP_CFG_PATH, JSON.stringify(hpCfg, null, 2), "utf8");

        clusterMeta = {
          bootstrappedAt: new Date().toISOString(),
          contractId: hpCfg.contract.id,
          deploymentMode: String(payload.deploymentMode || meshConfig.deployment.mode),
          unl,
          knownPeers,
          peerHttpUrls,
        };
        writeJsonAtomic(CLUSTER_READY_FILE, clusterMeta);
        clusterReady = true;

        await hpcoreProc.stop("SIGINT", 8000);
        hpcoreProc.start();
        refreshVerifiers();
        setTimeout(pollHotPocket, 4000);

        log(
          "info",
          `Cluster bootstrapped! node=${myPubkey.slice(0, 12)}... unl=${unl.length} chains=${meshConfig.chains.join(",")} app=${appMeta.name}`
        );
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: true,
            nodePublicKey: myPubkey,
            unlCount: unl.length,
            knownPeers,
            chains: meshConfig.chains,
            appName: appMeta.name,
            deploymentMode: clusterMeta.deploymentMode,
          })
        );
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

      if (req.method === "POST" && url.pathname === "/mesh/sign-app-call") {
        if (!checkRateLimit(ip)) {
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "rate_limited" }));
          return;
        }
        const raw = await readHttpBody(req, 64 * 1024);
        const body = JSON.parse(raw);
        const share = signAppCallLocally({
          action: body.action,
          params: body.params,
          nonce: body.nonce,
        });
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
        const defaultSrc = meshConfig.chains.includes("ethereum")
          ? "ethereum"
          : meshConfig.chains[0] || "midnight";
        const defaultDst = meshConfig.chains.includes("xahau")
          ? "xahau"
          : meshConfig.chains[meshConfig.chains.length - 1] || "xahau";
        const intent = {
          action: String(body.action || "zk_private_cross_chain_release"),
          amount: String(body.amount || "250.00"),
          nonce: String(body.nonce || crypto.randomUUID()),
          recipient: String(body.recipient || "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ"),
          sourceChain: String(body.sourceChain || defaultSrc).toLowerCase(),
          targetChain: String(body.targetChain || defaultDst).toLowerCase(),
          zkCondition: String(
            body.zkCondition || "Ethereum Helios BLS12-381 + Midnight Blake2b-256 + Cardano Mithril SPO finality"
          ),
        };

        const localShare = signIntentLocally(intent);
        const shares = [localShare];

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

      if (req.method === "POST" && url.pathname === "/api/app-call") {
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
        const action = String(body.action || appMeta.actions[0] || "").trim();
        const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : {};
        const nonce = String(body.nonce || crypto.randomUUID());

        const localShare = signAppCallLocally({ action, params, nonce });
        const shares = [localShare];

        const peerUrls = Array.isArray(clusterMeta?.peerHttpUrls) ? clusterMeta.peerHttpUrls : [];
        const peerResults = await Promise.allSettled(
          peerUrls.map(async (peerBase) => {
            const resp = await fetch(`${peerBase.replace(/\/+$/, "")}/mesh/sign-app-call`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action, params, nonce }),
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

        hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
        const userPort = Number(hpCfg?.user?.port || 8080);
        const hpc = await createLocalHpClient(userPort);
        try {
          const reply = await submitHpConsensus(
            hpc,
            { cmd: "app_call", action, params, nonce, peerAppSignatures: shares },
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
  log(
    "info",
    `Sovereign Mesh v2 gateway listening on http://0.0.0.0:${httpPort} (node=${NODE_LABEL}, chains=${meshConfig.chains.join(",")}, app=${appMeta.name})`
  );

  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(verifierTimer);
    clearInterval(hpPollTimer);
    if (heliosRetryTimer) clearTimeout(heliosRetryTimer);
    log("info", `Received ${sig}; stopping services cleanly...`);
    server.close();
    await hpcoreProc.stop("SIGINT", 8000);
    await heliosProc.stop("SIGTERM", 8000);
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
