#!/usr/bin/env node
/**
 * Evernode Sovereign Mesh v3.1 — Programmable Multi-Chain Node Supervisor & Cluster Gateway
 *
 * Runs inside each Evernode Sashimono (or local Podman/Docker) container and manages:
 *   1. Declarative `mesh.json` + custom `defineMeshApp` bundle loading (via env or signed /mesh/bootstrap)
 *   2. Selective local L1 daemons (ONLY started for chains enabled in `mesh.json`):
 *        - `bitcoind` v32.1 (-prune=550) when "bitcoin" is enabled
 *        - `helios` v0.12.2 (portable baseline x86-64 BLS12-381 Sync Committee + MPT eth_getProof) when "ethereum" is enabled
 *   3. Selective cryptographic verifiers across 12 built-in blockchains (Bitcoin, Ethereum, Cardano Mithril,
 *      Stellar, Midnight, Xahau, XRP Ledger, Litecoin, Dogecoin, Algorand, Solana, Zcash)
 *   4. `hpcore` HotPocket BFT consensus + encrypted NPL mesh
 *   5. HTTP + Consensus X-Ray Gateway (/health, /api/status, /metrics, /mesh/bootstrap,
 *      /mesh/sign-intent, /api/coordinate, /mesh/sign-app-call, /api/app-call)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import HotPocket from "hotpocket-js-client";
import {
  DEFAULT_BEACON_RPCS,
  DEFAULT_EXECUTION_RPC,
  DEFAULT_EXECUTION_RPCS,
  buildHeliosDaemonSpec,
  resolveVerifiedEthereumCheckpoint,
  selectHealthyExecutionRpc,
} from "../adapters/ethereum.mjs";
import { ensurePhase1PacksForConfig } from "./bootstrap-bundle-daemon.mjs";
import {
  DEFAULT_DBSYNC_PREVIEW_MANIFEST_URL,
  bootstrapBitcoinMainnetAssumeUtxo,
  bootstrapCardanoDbSyncSnapshot,
  bootstrapCardanoMithrilDb,
  buildAlgodDaemonSpec,
  buildBitcoindDaemonSpec,
  buildCardanoDbSyncSpec,
  buildCardanoRelaySpec,
  buildDogecoindDaemonSpec,
  buildLitecoindDaemonSpec,
  buildMidnightIndexerSpec,
  buildMidnightNodeSpec,
  buildRippledDaemonSpec,
  buildStellarCoreWatcherSpec,
  buildXahaudDaemonSpec,
  ensureCardanoEnvConfigs,
  ensureLocalPostgresCexplorer,
  queryLocalDbSyncMaxBlock,
  readPostgresMasterPid,
  stopLocalPostgres,
} from "./daemons.mjs";
import {
  DEFAULT_MESH_CONFIG,
  compactLocalChains,
  computeBftMath,
  defineMeshApp,
  quorumNeeded,
  settlement,
  validateMeshConfig,
} from "../sdk/index.mjs";
import {
  canonicalJson,
  sha256Hex,
  signWithHpKey,
  verifyWithHpPubkey,
} from "./crypto-primitives.mjs";
import { readCgroupMetrics } from "./cgroup-telemetry.mjs";
import { RotatingLogWriter } from "./log-rotator.mjs";
import {
  createBitcoinRpcCaller,
  fetchLocalBitcoinCandidate,
  fetchLocalBitcoinTxStatus,
  runSelectedChainVerifiers,
  verifyBitcoinTxInclusion,
  verifyUtxoChainTxInclusion,
} from "./verifiers.mjs";

const require = createRequire(import.meta.url);
const sdkCore = require("../sdk/core.cjs");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CONTRACT_DIR = process.argv[2] || process.env.CONTRACT_DIR || "/contract";
const MESH_DIR = path.join(CONTRACT_DIR, "mesh");
const BITCOIN_DATA_DIR = path.join(MESH_DIR, "bitcoin");
const HELIOS_DATA_DIR = path.join(MESH_DIR, "helios");
const MITHRIL_DATA_DIR = path.join(MESH_DIR, "mithril");
const CARDANO_DATA_DIR = path.join(MESH_DIR, "cardano");
const CARDANO_DBSYNC_DIR = path.join(MESH_DIR, "cardano-dbsync");
const STELLAR_DATA_DIR = path.join(MESH_DIR, "stellar");
const XAHAU_DATA_DIR = path.join(MESH_DIR, "xahau");
const MIDNIGHT_DATA_DIR = path.join(MESH_DIR, "midnight");
const MIDNIGHT_INDEXER_DATA_DIR = path.join(MESH_DIR, "midnight-indexer");
const LOGS_DIR = path.join(MESH_DIR, "logs");
const SECRETS_DIR = path.join(MESH_DIR, "secrets");
const LOCAL_CHAINS_FILE = path.join(MESH_DIR, "local-chains.json");
const PEER_ATTESTATIONS_FILE = path.join(MESH_DIR, "peer-attestations.json");
const CLUSTER_READY_FILE = path.join(MESH_DIR, "cluster-ready.json");
const ACTIVE_MESH_CONFIG_FILE = path.join(MESH_DIR, "mesh.json");
const CUSTOM_APP_FILE = path.join(MESH_DIR, "custom-app.cjs");
const VALIDATOR_PAUSED_FILE = path.join(MESH_DIR, "validator-paused.json");
const NODE_ENV_FILE = path.join(CONTRACT_DIR, "sovereign-mesh", "node-env.json");
const HP_CFG_PATH = path.join(CONTRACT_DIR, "cfg", "hp.cfg");
const ENV_VARS_FILE = path.join(CONTRACT_DIR, "env.vars");
const DASHBOARD_HTML_PATH = path.join(__dirname, "dashboard.html");
const CONTRACT_JS_PATH = path.resolve(__dirname, "../contract/index.js");
const EXTERNAL_HPCORE = String(process.env.MESH_EXTERNAL_HPCORE || "false").trim().toLowerCase() === "true";

function resolveMeshBinary(name) {
  const candidates = [
    path.join(CONTRACT_DIR, "sovereign-mesh", "bin", name),
    `/usr/local/bin/${name}`,
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function findExternalHpcorePid() {
  try {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const comm = fs.readFileSync(`/proc/${entry}/comm`, "utf8").trim();
        if (comm === "hpcore") return Number(entry);
        const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8");
        if (cmdline.includes("/hpcore") || cmdline.startsWith("hpcore\0")) return Number(entry);
      } catch {
        // process exited or unreadable
      }
    }
  } catch {
    // non-Linux
  }
  return null;
}

const BITCOIN_RPC_PORT = Number(process.env.BITCOIN_RPC_PORT || 38332);
const HELIOS_RPC_PORT = Number(process.env.HELIOS_RPC_PORT || 18545);
const STELLAR_CORE_HTTP_PORT = Number(process.env.STELLAR_CORE_HTTP_PORT || 11626);
const XAHAUD_RPC_PORT = Number(process.env.XAHAUD_RPC_PORT || 16005);
const MIDNIGHT_NODE_RPC_PORT = Number(process.env.MIDNIGHT_NODE_RPC_PORT || 19944);
const MIDNIGHT_INDEXER_PORT = Number(process.env.MIDNIGHT_INDEXER_PORT || 18088);
const POSTGRES_PORT = Number(process.env.CARDANO_DBSYNC_PG_PORT || 15432);
const POSTGRES_DB_USER = "meshpg";
const POSTGRES_DB_NAME = "cexplorer";
const RIPPLED_RPC_PORT = Number(process.env.RIPPLED_RPC_PORT || 15005);
const LITECOIN_RPC_PORT = Number(process.env.LITECOIN_RPC_PORT || 19332);
const DOGECOIN_RPC_PORT = Number(process.env.DOGECOIN_RPC_PORT || 22555);
const ALGOD_RPC_PORT = Number(process.env.ALGOD_RPC_PORT || 18080);
const ETHEREUM_EXECUTION_RPCS = process.env.ETHEREUM_EXECUTION_RPC
  ? process.env.ETHEREUM_EXECUTION_RPC.split(",").map((s) => s.trim()).filter(Boolean)
  : DEFAULT_EXECUTION_RPCS;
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

function readProcVmRssMb(pid) {
  if (!pid) return 0;
  try {
    const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number((Number(m[1]) / 1024).toFixed(1)) : 0;
  } catch {
    return 0;
  }
}

function getContainerResources({ pids = {}, dirs = {} } = {}) {
  const cgroup = readCgroupMetrics({ fallbackRssBytes: process.memoryUsage().rss });

  const processVmRssMb = {
    supervisor: readProcVmRssMb(process.pid),
    bitcoind: readProcVmRssMb(pids.bitcoind),
    helios: readProcVmRssMb(pids.helios),
    hpcore: readProcVmRssMb(pids.hpcore),
    stellarCore: readProcVmRssMb(pids.stellarCore),
    xahaud: readProcVmRssMb(pids.xahaud),
    cardanoNode: readProcVmRssMb(pids.cardanoNode),
    midnightNode: readProcVmRssMb(pids.midnightNode),
    midnightIndexer: readProcVmRssMb(pids.midnightIndexer),
  };
  processVmRssMb.total = Number(
    (
      processVmRssMb.supervisor +
      processVmRssMb.bitcoind +
      processVmRssMb.helios +
      processVmRssMb.hpcore +
      processVmRssMb.stellarCore +
      processVmRssMb.xahaud +
      processVmRssMb.cardanoNode +
      processVmRssMb.midnightNode +
      processVmRssMb.midnightIndexer
    ).toFixed(1)
  );

  const diskBreakdownMb = {
    bitcoin: Number((getDirBytes(dirs.bitcoin || BITCOIN_DATA_DIR) / 1048576).toFixed(1)),
    helios: Number((getDirBytes(dirs.helios || HELIOS_DATA_DIR) / 1048576).toFixed(1)),
    mithril: Number((getDirBytes(dirs.mithril || MITHRIL_DATA_DIR) / 1048576).toFixed(1)),
    cardano: Number((getDirBytes(dirs.cardano || CARDANO_DATA_DIR) / 1048576).toFixed(1)),
    stellar: Number((getDirBytes(dirs.stellar || STELLAR_DATA_DIR) / 1048576).toFixed(1)),
    xahau: Number((getDirBytes(dirs.xahau || XAHAU_DATA_DIR) / 1048576).toFixed(1)),
    midnight: Number(
      ((getDirBytes(dirs.midnight || MIDNIGHT_DATA_DIR) + getDirBytes(dirs.midnightIndexer || MIDNIGHT_INDEXER_DATA_DIR)) / 1048576).toFixed(1)
    ),
    logs: Number((getDirBytes(dirs.logs || LOGS_DIR) / 1048576).toFixed(1)),
  };

  return {
    ...cgroup,
    processVmRssMb,
    diskBreakdownMb,
  };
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
    this.disabledReason = null;
  }

  start() {
    if (this.child && this.child.exitCode === null) return;
    this.stopping = false;
    this.disabledReason = null;
    const spec = this.buildSpec();
    if (!spec) return;
    if (spec.skipReason) {
      this.disabledReason = spec.skipReason;
      log("info", `[${this.name}] skipped: ${spec.skipReason}`);
      return;
    }
    const safeCmdLog = (spec.args || []).map((a) => (a.startsWith("-rpcpassword=") ? "-rpcpassword=***" : a)).join(" ");
    log("info", `[${this.name}] starting: ${spec.cmd} ${safeCmdLog}`);
    const logWriter = new RotatingLogWriter(path.join(LOGS_DIR, `${this.name}.log`), {
      maxBytes: 10 * 1024 * 1024,
      maxBackups: 1,
    });
    this.startedAt = new Date().toISOString();
    this.child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd || "/",
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (this.child?.pid && typeof spec.nicePriority === "number") {
      try {
        os.setPriority(this.child.pid, spec.nicePriority);
      } catch {
        // non-fatal if container policy restricts setpriority
      }
    }
    this.child.stdout.on("data", (d) => logWriter.write(d));
    this.child.stderr.on("data", (d) => logWriter.write(d));
    this.child.on("exit", (code, signal) => {
      logWriter.end();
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
      ...(this.disabledReason ? { disabledReason: this.disabledReason } : {}),
    };
  }
}

function wireHpCfg(meshConfig) {
  if (!fs.existsSync(HP_CFG_PATH)) return null;
  const hpCfg = readJsonSafe(HP_CFG_PATH, {});
  // In Native Bundle Mode (MESH_EXTERNAL_HPCORE=true), Sashimono runs hpcore as UID 0 PID 1 and
  // hp.cfg is read-only to UID 10000 while bootstrap_upgrade.sh manages patch.cfg.
  if (EXTERNAL_HPCORE) return hpCfg;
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
  const nodeEnv = readJsonSafe(NODE_ENV_FILE, null);
  const binArgs = String(hpCfg?.contract?.bin_args || "").trim();
  const binArgsPubkey = /^[0-9a-fA-F]{64,66}$/.test(binArgs) ? binArgs : "";
  return String(
    process.env.OWNER_PUBKEY ||
      nodeEnv?.ownerPubkey ||
      hpCfg?.contract?.environment?.OWNER_PUBKEY ||
      binArgsPubkey ||
      ""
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
  const ltcRpcPass = getOrCreateSecret("litecoin_rpc_pass");
  const dogeRpcPass = getOrCreateSecret("dogecoin_rpc_pass");
  const algodToken = getOrCreateSecret("algod_api_token");
  const pgPass = getOrCreateSecret("cardano_dbsync_pg_pass");
  const BINS_DIR = path.join(CONTRACT_DIR, "sovereign-mesh", "bin");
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
    String(
      meshConfig?.chainOptions?.bitcoin?.network ||
        meshConfig?.deployment?.bitcoinNetwork ||
        process.env.BITCOIN_NETWORK ||
        "signet"
    )
      .trim()
      .toLowerCase();
  const getBitcoinRequireFullSync = () =>
    typeof meshConfig?.chainOptions?.bitcoin?.requireFullSync === "boolean"
      ? meshConfig.chainOptions.bitcoin.requireFullSync
      : process.env.BITCOIN_REQUIRE_FULL_SYNC !== undefined
      ? String(process.env.BITCOIN_REQUIRE_FULL_SYNC).trim().toLowerCase() !== "false"
      : true;
  const getBitcoinAssumeValid = () => {
    if (typeof meshConfig?.chainOptions?.bitcoin?.assumeValid === "boolean") {
      return meshConfig.chainOptions.bitcoin.assumeValid;
    }
    if (process.env.BITCOIN_ASSUME_VALID !== undefined && process.env.BITCOIN_ASSUME_VALID !== "") {
      return String(process.env.BITCOIN_ASSUME_VALID).trim().toLowerCase() === "true";
    }
    return getBitcoinNetwork() === "mainnet";
  };

  let validatorPaused = false;
  const lifecycleNonces = new Set();

  // 1. Selective Bitcoin Core v32.1 P2P validating node (Signet, Testnet4, or Mainnet pruned)
  const bitcoindProc = new ManagedProcess("bitcoind", () => {
    if (!meshConfig.chains.includes("bitcoin")) return null;
    const bitcoindBin = resolveMeshBinary("bitcoind");
    if (!bitcoindBin) {
      log("warn", "bitcoind binary not found; skipping local bitcoind");
      return null;
    }
    const btcOpts = meshConfig?.chainOptions?.bitcoin || {};
    return buildBitcoindDaemonSpec({
      binPath: bitcoindBin,
      dataDir: BITCOIN_DATA_DIR,
      rpcPort: BITCOIN_RPC_PORT,
      rpcPass: btcRpcPass,
      network: getBitcoinNetwork(),
      assumeValid: getBitcoinAssumeValid(),
      autoAssumeUtxo: Boolean(btcOpts.autoAssumeUtxo),
      dbCacheMb: btcOpts.dbCacheMb,
    });
  });

  // 2. Selective Ethereum Helios v0.12.2 Rust BLS12-381 Light Client with automatic Execution RPC failover
  let heliosCheckpointMeta = null;
  let heliosBootstrapping = false;
  let heliosRetryTimer = null;
  let activeEthereumExecutionRpc = ETHEREUM_EXECUTION_RPCS[0] || DEFAULT_EXECUTION_RPC;
  let activeBeaconRpcIdx = 0;
  let consecutiveHeliosFailures = 0;

  const heliosProc = new ManagedProcess("helios", () => {
    if (!meshConfig.chains.includes("ethereum")) return null;
    const heliosBin = resolveMeshBinary("helios");
    if (!heliosBin) {
      log("warn", "helios binary not found; skipping local Ethereum Helios light client");
      return null;
    }
    if (!heliosCheckpointMeta?.checkpoint) return null;
    return {
      ...buildHeliosDaemonSpec({
        heliosBin,
        rpcPort: HELIOS_RPC_PORT,
        dataDir: HELIOS_DATA_DIR,
        consensusRpc: heliosCheckpointMeta.consensusRpc || ETHEREUM_BEACON_RPCS[0],
        executionRpc: activeEthereumExecutionRpc,
        checkpoint: heliosCheckpointMeta.checkpoint,
      }),
      nicePriority: 5,
    };
  });

  async function ensureHeliosRunning({ rotateExecutionRpc = false } = {}) {
    if (shuttingDown || !meshConfig.chains.includes("ethereum")) return;
    if (!rotateExecutionRpc && (heliosProc.summary().running || heliosBootstrapping)) return;
    heliosBootstrapping = true;
    try {
      const [cpMeta, execChoice] = await Promise.all([
        resolveVerifiedEthereumCheckpoint({
          dataDir: HELIOS_DATA_DIR,
          beaconRpcs: ETHEREUM_BEACON_RPCS,
          pinnedCheckpoint: process.env.ETHEREUM_CHECKPOINT || "",
        }),
        selectHealthyExecutionRpc({
          executionRpcs: ETHEREUM_EXECUTION_RPCS,
          excludeRpc: rotateExecutionRpc ? activeEthereumExecutionRpc : "",
        }),
      ]);
      if (rotateExecutionRpc && ETHEREUM_BEACON_RPCS.length > 1) {
        activeBeaconRpcIdx = (activeBeaconRpcIdx + 1) % ETHEREUM_BEACON_RPCS.length;
        heliosCheckpointMeta = { ...cpMeta, consensusRpc: ETHEREUM_BEACON_RPCS[activeBeaconRpcIdx] };
      } else {
        heliosCheckpointMeta = cpMeta;
      }
      activeEthereumExecutionRpc = execChoice.url || activeEthereumExecutionRpc;
      log(
        "info",
        `Helios ready (${heliosCheckpointMeta.source}, slot=${heliosCheckpointMeta.slot}, beaconRpc=${heliosCheckpointMeta.consensusRpc}, execRpc=${activeEthereumExecutionRpc})`
      );
      if (rotateExecutionRpc) {
        await heliosProc.stop("SIGTERM", 5000);
      }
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

  const isMidnightLocalDbSyncWanted = () => {
    if (!meshConfig.chains.includes("midnight")) return false;
    const mo = meshConfig?.chainOptions?.midnight || {};
    if (mo.localDaemon === false) return false;
    const midNet = String(mo.network || "preview").trim().toLowerCase();
    if (["dev", "local", "undeployed"].includes(midNet)) return false;
    if (String(process.env.MIDNIGHT_DB_SYNC_URL || mo.dbSyncPostgresUrl || "").trim()) return false;
    return mo.localDbSync === true || mo.localDaemon === true;
  };

  const getEffectiveMidnightDbSyncUrl = () => {
    const explicit = String(
      process.env.MIDNIGHT_DB_SYNC_URL || meshConfig?.chainOptions?.midnight?.dbSyncPostgresUrl || ""
    ).trim();
    if (explicit) return explicit;
    if (isMidnightLocalDbSyncWanted()) {
      return `postgres://${encodeURIComponent(POSTGRES_DB_USER)}:${encodeURIComponent(pgPass)}@127.0.0.1:${POSTGRES_PORT}/${POSTGRES_DB_NAME}`;
    }
    return "";
  };

  // Optional Phase 1 & Phase 2 local L1 daemons (launched ONLY when chain is enabled AND binary is present)
  const cardanoRelayProc = new ManagedProcess("cardano-node", () => {
    const wantForCardano = meshConfig.chains.includes("cardano") && meshConfig.chainOptions?.cardano?.mode === "relay";
    const wantForMidnight = isMidnightLocalDbSyncWanted();
    if (!wantForCardano && !wantForMidnight) return null;
    const bin = resolveMeshBinary("cardano-node");
    if (!bin) {
      return { skipReason: "cardano-node binary not present" };
    }
    const cardanoNet = String(
      meshConfig.chainOptions?.cardano?.network || meshConfig.chainOptions?.midnight?.network || "preview"
    )
      .trim()
      .toLowerCase();
    return buildCardanoRelaySpec({
      binPath: bin,
      dataDir: CARDANO_DATA_DIR,
      network: cardanoNet,
      port: Number(process.env.CARDANO_RELAY_PORT || 3001),
      rtsMaxHeap: wantForMidnight ? "1536m" : "1792m",
    });
  });

  const cardanoDbSyncProc = new ManagedProcess("cardano-db-sync", () => {
    if (!isMidnightLocalDbSyncWanted()) return null;
    const bin = resolveMeshBinary("cardano-db-sync");
    if (!bin) return { skipReason: "cardano-db-sync binary not present" };
    const cardanoNet = String(
      meshConfig.chainOptions?.cardano?.network || meshConfig.chainOptions?.midnight?.network || "preview"
    )
      .trim()
      .toLowerCase();
    return buildCardanoDbSyncSpec({
      binPath: bin,
      cardanoConfigPath: path.join(CARDANO_DATA_DIR, "config", "config.json"),
      socketPath: path.join(CARDANO_DATA_DIR, "node.socket"),
      dbsyncDir: CARDANO_DBSYNC_DIR,
      pgPort: POSTGRES_PORT,
      dbUser: POSTGRES_DB_USER,
      dbPass: pgPass,
      dbName: POSTGRES_DB_NAME,
      network: cardanoNet,
    });
  });

  const optionalDaemons = {
    stellar: new ManagedProcess("stellar-core", () => {
      if (!meshConfig.chains.includes("stellar") || meshConfig.chainOptions?.stellar?.localDaemon === false) return null;
      const bin = resolveMeshBinary("stellar-core");
      if (!bin) return null;
      return buildStellarCoreWatcherSpec({
        binPath: bin,
        dataDir: STELLAR_DATA_DIR,
        httpPort: STELLAR_CORE_HTTP_PORT,
        httpGetBin: resolveMeshBinary("mesh-http-get") || "",
        network: meshConfig.chainOptions?.stellar?.network || "pubnet",
      });
    }),
    xahau: new ManagedProcess("xahaud", () => {
      if (!meshConfig.chains.includes("xahau") || meshConfig.chainOptions?.xahau?.localDaemon === false) return null;
      const bin = resolveMeshBinary("xahaud");
      if (!bin) return null;
      return buildXahaudDaemonSpec({
        binPath: bin,
        dataDir: XAHAU_DATA_DIR,
        rpcPort: XAHAUD_RPC_PORT,
        network: meshConfig.chainOptions?.xahau?.network || "mainnet",
      });
    }),
    midnight: new ManagedProcess("midnight-node", () => {
      if (!meshConfig.chains.includes("midnight") || meshConfig.chainOptions?.midnight?.localDaemon === false) return null;
      const bin = resolveMeshBinary("midnight-node");
      if (!bin) return null;
      const midNet = String(meshConfig.chainOptions?.midnight?.network || "preview").trim().toLowerCase();
      const dbSyncUrl = getEffectiveMidnightDbSyncUrl();
      return buildMidnightNodeSpec({
        binPath: bin,
        dataDir: MIDNIGHT_DATA_DIR,
        rpcPort: MIDNIGHT_NODE_RPC_PORT,
        chain: midNet,
        dbSyncPostgresUrl: dbSyncUrl,
      });
    }),
    midnightIndexer: new ManagedProcess("midnight-indexer", () => {
      if (!meshConfig.chains.includes("midnight") || meshConfig.chainOptions?.midnight?.localIndexer === false) return null;
      const bin = resolveMeshBinary("indexer-standalone");
      if (!bin) return null;
      const midNet = String(meshConfig.chainOptions?.midnight?.network || "preview").trim().toLowerCase();
      const dbSyncUrl = getEffectiveMidnightDbSyncUrl();
      const localNodeWillRun =
        meshConfig.chainOptions?.midnight?.localDaemon !== false &&
        Boolean(resolveMeshBinary("midnight-node")) &&
        (["dev", "local", "undeployed"].includes(midNet) || Boolean(dbSyncUrl));
      const nodeWsUrl = localNodeWillRun
        ? `ws://127.0.0.1:${MIDNIGHT_NODE_RPC_PORT}`
        : String(meshConfig.chainOptions?.midnight?.upstreamWsUrl || "wss://rpc.preview.midnight.network");
      return buildMidnightIndexerSpec({
        binPath: bin,
        dataDir: MIDNIGHT_INDEXER_DATA_DIR,
        apiPort: MIDNIGHT_INDEXER_PORT,
        network: midNet,
        nodeWsUrl,
      });
    }),
    xrpl: new ManagedProcess("rippled", () => {
      if (!meshConfig.chains.includes("xrpl") || meshConfig.chainOptions?.xrpl?.localDaemon === false) return null;
      const bin = resolveMeshBinary("rippled");
      if (!bin) return null;
      return buildRippledDaemonSpec({
        binPath: bin,
        dataDir: path.join(MESH_DIR, "xrpl"),
        rpcPort: RIPPLED_RPC_PORT,
        network: meshConfig.chainOptions?.xrpl?.network || "mainnet",
      });
    }),
    litecoin: new ManagedProcess("litecoind", () => {
      if (!meshConfig.chains.includes("litecoin") || meshConfig.chainOptions?.litecoin?.localDaemon === false) return null;
      const bin = resolveMeshBinary("litecoind");
      if (!bin) return null;
      return buildLitecoindDaemonSpec({
        binPath: bin,
        dataDir: path.join(MESH_DIR, "litecoin"),
        rpcPort: LITECOIN_RPC_PORT,
        rpcPass: ltcRpcPass,
        network: meshConfig.chainOptions?.litecoin?.network || "mainnet",
      });
    }),
    dogecoin: new ManagedProcess("dogecoind", () => {
      if (!meshConfig.chains.includes("dogecoin") || meshConfig.chainOptions?.dogecoin?.localDaemon === false) return null;
      const bin = resolveMeshBinary("dogecoind");
      if (!bin) return null;
      return buildDogecoindDaemonSpec({
        binPath: bin,
        dataDir: path.join(MESH_DIR, "dogecoin"),
        rpcPort: DOGECOIN_RPC_PORT,
        rpcPass: dogeRpcPass,
        network: meshConfig.chainOptions?.dogecoin?.network || "mainnet",
      });
    }),
    algorand: new ManagedProcess("algod", () => {
      if (!meshConfig.chains.includes("algorand") || meshConfig.chainOptions?.algorand?.localDaemon === false) return null;
      const bin = resolveMeshBinary("algod");
      if (!bin) return null;
      return buildAlgodDaemonSpec({
        binPath: bin,
        dataDir: path.join(MESH_DIR, "algorand"),
        rpcPort: ALGOD_RPC_PORT,
        token: algodToken,
      });
    }),
  };

  let latestHpStatus = {
    connected: false,
    lclSeqNo: 0,
    lclHash: "",
    peerCount: 0,
    roundTime: Number(meshConfig.consensus.roundtimeMs || 2000),
    unl: (clusterMeta?.unl || hpCfg?.contract?.unl || []).map((k) => k.toLowerCase()).sort(),
  };
  let latestConsensusState = null;

  // Non-blocking sequential background bootstrapper for heavy Phase 1 snapshots (Bitcoin AssumeUTXO -> Stellar Core -> Cardano Mithril DB)
  // Sequencing prevents concurrent ~9.4 GB + ~15.3 GB unpack disk & RAM peaks inside bounded Evernode containers.
  const bootstrapProgress = {
    bitcoinAssumeUtxo: { status: "idle" },
    cardanoMithrilDb: { status: "idle" },
    cardanoDbSync: { status: "idle" },
  };
  let heavyBootstrapRunning = false;
  let latestDbSyncStatus = { ok: false, blockNo: 0 };

  const isBitcoinAssumeUtxoEnabled = () => {
    const btcOpts = meshConfig?.chainOptions?.bitcoin || {};
    return (
      meshConfig.chains.includes("bitcoin") &&
      getBitcoinNetwork() === "mainnet" &&
      Boolean(
        btcOpts.autoAssumeUtxo ||
          btcOpts.assumeUtxoUrl ||
          btcOpts.assumeUtxoSnapshotPath ||
          process.env.BITCOIN_ASSUMEUTXO_PATH ||
          process.env.BITCOIN_ASSUMEUTXO_URL
      )
    );
  };

  async function runHeavyPhase1Bootstraps() {
    if (heavyBootstrapRunning || shuttingDown) return;
    heavyBootstrapRunning = true;
    try {
      // 1. Allow HotPocket UNL Phase A -> Phase B -> Phase C activation to settle contention-free before multi-GB downloads
      if (EXTERNAL_HPCORE) {
        const waitDeadline = Date.now() + 45000;
        while (!shuttingDown && Date.now() < waitDeadline) {
          if (Number(latestHpStatus?.unl?.length || 0) >= 2 && Number(latestHpStatus?.lclSeqNo || 0) >= 60) {
            break;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      const enabled = meshConfig.chains.slice();
      const btcOpts = meshConfig?.chainOptions?.bitcoin || {};
      const wantAssumeUtxo = isBitcoinAssumeUtxoEnabled();

      // 2. Complete Bitcoin Mainnet AssumeUTXO load & .dat cleanup FIRST so loadtxoutset gets dedicated CPU/disk/RAM
      if (wantAssumeUtxo) {
        const rpcCall = createBitcoinRpcCaller({ rpcPort: BITCOIN_RPC_PORT, rpcUser: "mesh", rpcPass: btcRpcPass });
        bootstrapProgress.bitcoinAssumeUtxo = { status: "waiting_for_headers", updatedAt: new Date().toISOString() };
        while (!shuttingDown && meshConfig.chains.includes("bitcoin")) {
          try {
            const res = await bootstrapBitcoinMainnetAssumeUtxo({
              rpcCall,
              dataDir: BITCOIN_DATA_DIR,
              assumeUtxoUrl: process.env.BITCOIN_ASSUMEUTXO_URL || btcOpts.assumeUtxoUrl || "",
              snapshotPath: process.env.BITCOIN_ASSUMEUTXO_PATH || btcOpts.assumeUtxoSnapshotPath || "",
              expectedSha256: process.env.BITCOIN_ASSUMEUTXO_SHA256 || btcOpts.assumeUtxoExpectedSha256 || "",
              deleteAfterLoad: btcOpts.deleteAssumeUtxoAfterLoad !== false,
              log,
            });
            if (res.loaded || res.alreadyLoaded) {
              bootstrapProgress.bitcoinAssumeUtxo = {
                status: "complete",
                alreadyLoaded: Boolean(res.alreadyLoaded),
                sha256: res.sha256 || null,
                updatedAt: new Date().toISOString(),
              };
              break;
            }
            bootstrapProgress.bitcoinAssumeUtxo = {
              status: res.reason || "waiting",
              headers: res.headers || 0,
              targetHeight: res.targetHeight || 965000,
              updatedAt: new Date().toISOString(),
            };
          } catch (err) {
            bootstrapProgress.bitcoinAssumeUtxo = {
              status: "retrying",
              error: err.message,
              updatedAt: new Date().toISOString(),
            };
            log("warn", `Bitcoin Mainnet AssumeUTXO bootstrap attempt deferred: ${err.message}`);
          }
          await new Promise((r) => setTimeout(r, 10000));
        }
      }

      // 3. Launch Stellar Core watcher right after Bitcoin AssumeUTXO completes (or immediately after UNL window if no AssumeUTXO)
      if (!shuttingDown && meshConfig.chains.includes("stellar")) {
        optionalDaemons.stellar.start();
      }

      // 4. Bootstrap Cardano Mithril DB (+ ancillary ledger state) and launch cardano-node relay
      const cardanoOpts = meshConfig?.chainOptions?.cardano || {};
      const wantLocalDbSync = isMidnightLocalDbSyncWanted();
      const wantCardanoRelay = (enabled.includes("cardano") && cardanoOpts.mode === "relay") || wantLocalDbSync;
      if (wantCardanoRelay && !shuttingDown) {
        const cardanoNet = String(
          cardanoOpts.network || meshConfig?.chainOptions?.midnight?.network || "preview"
        )
          .trim()
          .toLowerCase();
        bootstrapProgress.cardanoMithrilDb = {
          status: "configuring",
          network: cardanoNet,
          updatedAt: new Date().toISOString(),
        };
        try {
          await ensureCardanoEnvConfigs({ dataDir: CARDANO_DATA_DIR, network: cardanoNet, log });
          if (cardanoOpts.useMithrilBootstrap !== false) {
            const mithrilBin = resolveMeshBinary("mithril-client") || "/usr/local/bin/mithril-client";
            bootstrapProgress.cardanoMithrilDb = {
              status: "downloading_mithril_db",
              network: cardanoNet,
              updatedAt: new Date().toISOString(),
            };
            await bootstrapCardanoMithrilDb({
              mithrilBin,
              dataDir: CARDANO_DATA_DIR,
              network: cardanoNet,
              log,
            });
          }
          bootstrapProgress.cardanoMithrilDb = {
            status: "complete",
            network: cardanoNet,
            updatedAt: new Date().toISOString(),
          };
          if (!shuttingDown && (meshConfig.chains.includes("cardano") || isMidnightLocalDbSyncWanted())) {
            cardanoRelayProc.start();
          }
        } catch (err) {
          bootstrapProgress.cardanoMithrilDb = {
            status: "error",
            network: cardanoNet,
            error: err.message,
            updatedAt: new Date().toISOString(),
          };
          log("warn", `Cardano ${cardanoNet} relay bootstrap failed: ${err.message}`);
        }
      }

      // 5. Bootstrap local PostgreSQL 16 + cardano-db-sync 13.8.0.0 -> local P2P midnight-node -> loopback indexer-standalone
      if (wantLocalDbSync && !shuttingDown && meshConfig.chains.includes("midnight")) {
        const cgroupSnap = readCgroupMetrics({ fallbackRssBytes: process.memoryUsage().rss });
        const hostLimitMb = Number(cgroupSnap?.memoryLimitMb || 0);
        const quotaKb = Number(sashiVars.DISK_QUOTA_BYTES || 0);
        const diskQuotaBytes = quotaKb > 0 ? (quotaKb < 10_000_000_000 ? quotaKb * 1024 : quotaKb) : 0;
        const diskQuotaMb = diskQuotaBytes > 0 ? Math.floor(diskQuotaBytes / 1048576) : 0;
        if (hostLimitMb > 0 && hostLimitMb < 4500) {
          bootstrapProgress.cardanoDbSync = {
            status: "skipped_insufficient_host_ram",
            requiredRamMb: 4500,
            hostLimitMb,
            updatedAt: new Date().toISOString(),
          };
          log(
            "warn",
            `Skipping local PostgreSQL + cardano-db-sync + Midnight Partner-Chain stack on sub-4.5 GiB container (hostLimitMb=${hostLimitMb} < 4500)`
          );
        } else if (diskQuotaMb > 0 && diskQuotaMb < 125000) {
          bootstrapProgress.cardanoDbSync = {
            status: "skipped_insufficient_host_disk",
            requiredDiskMb: 125000,
            hostDiskQuotaMb: diskQuotaMb,
            updatedAt: new Date().toISOString(),
          };
          log(
            "warn",
            `Skipping local PostgreSQL + cardano-db-sync + Midnight Partner-Chain stack on sub-125 GB XFS-quota container (hostDiskQuotaMb=${diskQuotaMb} < 125000)`
          );
        } else {
        const midOpts = meshConfig?.chainOptions?.midnight || {};
        const cardanoSocket = path.join(CARDANO_DATA_DIR, "node.socket");
        bootstrapProgress.cardanoDbSync = { status: "waiting_for_cardano_socket", updatedAt: new Date().toISOString() };
        try {
          const sockDeadline = Date.now() + 5400000;
          while (!shuttingDown && meshConfig.chains.includes("midnight") && Date.now() < sockDeadline) {
            if (fs.existsSync(cardanoSocket)) break;
            await new Promise((r) => setTimeout(r, 3000));
          }
          if (!fs.existsSync(cardanoSocket)) {
            throw new Error(`Timed out waiting for local cardano-node socket at ${cardanoSocket}`);
          }

          bootstrapProgress.cardanoDbSync = { status: "starting_postgres", updatedAt: new Date().toISOString() };
          await ensureLocalPostgresCexplorer({
            binsDir: BINS_DIR,
            dataDir: CARDANO_DBSYNC_DIR,
            port: POSTGRES_PORT,
            dbUser: POSTGRES_DB_USER,
            dbPass: pgPass,
            dbName: POSTGRES_DB_NAME,
            tuning: "container",
            log,
          });

          const manifestUrl = String(
            midOpts.dbsyncManifestUrl || process.env.MIDNIGHT_DBSYNC_MANIFEST_URL || DEFAULT_DBSYNC_PREVIEW_MANIFEST_URL
          ).trim();
          if (manifestUrl) {
            bootstrapProgress.cardanoDbSync = { status: "restoring_snapshot", manifestUrl, updatedAt: new Date().toISOString() };
            await bootstrapCardanoDbSyncSnapshot({
              binsDir: BINS_DIR,
              dbsyncDir: CARDANO_DBSYNC_DIR,
              pgPort: POSTGRES_PORT,
              dbUser: POSTGRES_DB_USER,
              dbPass: pgPass,
              dbName: POSTGRES_DB_NAME,
              manifestUrl,
              midnightDataDir: MIDNIGHT_DATA_DIR,
              log,
            });
          }

          bootstrapProgress.cardanoDbSync = { status: "syncing_cardano_db_sync", updatedAt: new Date().toISOString() };
          cardanoDbSyncProc.start();

          // Wait for cardano-db-sync to confirm block rows in cexplorer before launching midnight-node
          const dbDeadline = Date.now() + 1800000;
          while (!shuttingDown && meshConfig.chains.includes("midnight") && Date.now() < dbDeadline) {
            const cur = await queryLocalDbSyncMaxBlock({
              binsDir: BINS_DIR,
              dataDir: CARDANO_DBSYNC_DIR,
              port: POSTGRES_PORT,
              dbUser: POSTGRES_DB_USER,
              dbPass: pgPass,
              dbName: POSTGRES_DB_NAME,
            });
            latestDbSyncStatus = cur;
            const cardanoTip = Number(latestLocalChains?.chains?.cardano?.relayBlock || 0);
            bootstrapProgress.cardanoDbSync = {
              status: "syncing_cardano_db_sync",
              dbSyncBlockNo: cur.blockNo,
              cardanoTipBlock: cardanoTip,
              updatedAt: new Date().toISOString(),
            };
            if (cur.ok && cur.blockNo > 0 && (cardanoTip === 0 || cardanoTip - cur.blockNo <= 120)) {
              break;
            }
            await new Promise((r) => setTimeout(r, 8000));
          }

          bootstrapProgress.cardanoDbSync = {
            status: "complete",
            dbSyncBlockNo: latestDbSyncStatus.blockNo,
            updatedAt: new Date().toISOString(),
          };

          if (!shuttingDown && meshConfig.chains.includes("midnight")) {
            optionalDaemons.midnight.start();
            // Wait up to 90s for local midnight-node RPC before launching loopback indexer-standalone
            const midDeadline = Date.now() + 90000;
            while (!shuttingDown && meshConfig.chains.includes("midnight") && Date.now() < midDeadline) {
              try {
                const hr = await fetch(`http://127.0.0.1:${MIDNIGHT_NODE_RPC_PORT}/health`, {
                  signal: AbortSignal.timeout(2500),
                });
                if (hr.ok || hr.status === 503) break;
              } catch {
                // starting up
              }
              await new Promise((r) => setTimeout(r, 3000));
            }
            if (!shuttingDown && meshConfig.chains.includes("midnight") && meshConfig.chainOptions?.midnight?.localIndexer !== false) {
              optionalDaemons.midnightIndexer.start();
            }
          }
        } catch (err) {
          bootstrapProgress.cardanoDbSync = {
            status: "error",
            error: err.message,
            updatedAt: new Date().toISOString(),
          };
          log("warn", `Local Cardano DB-Sync + Midnight bootstrap failed: ${err.message}`);
        }
        }
      }
    } finally {
      heavyBootstrapRunning = false;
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

    const wantCardanoNeeded =
      (meshConfig.chains.includes("cardano") && meshConfig.chainOptions?.cardano?.mode === "relay") ||
      isMidnightLocalDbSyncWanted();
    if (!wantCardanoNeeded) {
      await cardanoRelayProc.stop("SIGTERM", 10000);
    }

    const wantMidnightDbSync = isMidnightLocalDbSyncWanted();
    if (!wantMidnightDbSync) {
      await cardanoDbSyncProc.stop("SIGTERM", 10000);
      await stopLocalPostgres({ binsDir: BINS_DIR, dataDir: CARDANO_DBSYNC_DIR, log });
      latestDbSyncStatus = { ok: false, blockNo: 0 };
    }

    const deferStellarToBootstrap = EXTERNAL_HPCORE || isBitcoinAssumeUtxoEnabled();
    for (const [key, proc] of Object.entries(optionalDaemons)) {
      const chainId = key === "midnightIndexer" ? "midnight" : key;
      if (meshConfig.chains.includes(chainId)) {
        if (key === "stellar" && deferStellarToBootstrap) {
          log("info", "[stellar-core] deferred to sequential Phase 1 bootstrap pipeline (starts after Bitcoin AssumeUTXO)");
        } else if ((key === "midnight" || key === "midnightIndexer") && wantMidnightDbSync) {
          log("info", `[${key}] deferred to sequential Cardano DB-Sync -> midnight-node -> indexer pipeline`);
        } else {
          proc.start();
        }
      } else {
        await proc.stop("SIGTERM", 8000);
      }
    }

    runHeavyPhase1Bootstraps().catch((err) => log("warn", `Phase 1 heavy bootstrap error: ${err.message}`));
  }

  // 3. HotPocket Core (hpcore) BFT + NPL engine
  const hpcoreProc = new ManagedProcess("hpcore", () => {
    if (EXTERNAL_HPCORE) return null;
    if (!fs.existsSync(HP_CFG_PATH)) {
      log("warn", `${HP_CFG_PATH} missing; hpcore will not start`);
      return null;
    }
    if (!clusterReady || validatorPaused) {
      log(
        "info",
        validatorPaused
          ? "Validator paused via owner-signed lifecycle command; hpcore stays stopped"
          : "MESH_CLUSTER_WAIT=true: holding hpcore at genesis Ledger #0 awaiting signed /mesh/bootstrap"
      );
      return null;
    }
    return {
      cmd: "/usr/local/bin/hotpocket/hpcore",
      args: ["run", CONTRACT_DIR],
      cwd: CONTRACT_DIR,
      env: { ...process.env },
    };
  });

  function isHpcoreRunning() {
    if (EXTERNAL_HPCORE) return findExternalHpcorePid() !== null;
    return hpcoreProc.summary().running;
  }

  function getHpcoreSummary() {
    if (EXTERNAL_HPCORE) {
      const pid = findExternalHpcorePid();
      return {
        external: true,
        running: pid !== null,
        pid,
        startedAt: null,
        restartCount: 0,
        lastExit: null,
      };
    }
    return hpcoreProc.summary();
  }

  await reconcileChainDaemons();
  if (clusterReady && !EXTERNAL_HPCORE) {
    hpcoreProc.start();
  }

  // 4. Periodic selective multi-chain cryptographic verifier loop
  const mithrilCache = { lastResult: null, lastCheckedAt: 0 };
  const zcashCache = { lastResult: null, lastCheckedAt: 0 };
  let assumeUtxoAttempted = false;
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

      const cardanoOpts = meshConfig?.chainOptions?.cardano || {};
      const midnightOpts = meshConfig?.chainOptions?.midnight || {};
      if (isMidnightLocalDbSyncWanted() && readPostgresMasterPid(CARDANO_DBSYNC_DIR)) {
        latestDbSyncStatus = await queryLocalDbSyncMaxBlock({
          binsDir: BINS_DIR,
          dataDir: CARDANO_DBSYNC_DIR,
          port: POSTGRES_PORT,
          dbUser: POSTGRES_DB_USER,
          dbPass: pgPass,
          dbName: POSTGRES_DB_NAME,
        });
      }
      const result = await runSelectedChainVerifiers(enabled, {
        bitcoin: {
          rpcPort: BITCOIN_RPC_PORT,
          rpcUser: "mesh",
          rpcPass: btcRpcPass,
          network: getBitcoinNetwork(),
          requireFullSync: getBitcoinRequireFullSync(),
          assumeValid: getBitcoinAssumeValid(),
          requireHistoricalValidation: Boolean(meshConfig?.chainOptions?.bitcoin?.requireHistoricalValidation),
        },
        ethereum: {
          rpcPort: HELIOS_RPC_PORT,
          network: "mainnet",
          checkpointMeta: heliosCheckpointMeta,
        },
        cardano: {
          mithrilBin: resolveMeshBinary("mithril-client") || "/usr/local/bin/mithril-client",
          cardanoCliBin: resolveMeshBinary("cardano-cli") || "",
          dataDir: MITHRIL_DATA_DIR,
          network: String(cardanoOpts.network || "mainnet").trim().toLowerCase(),
          mode: String(cardanoOpts.mode || "mithril").trim().toLowerCase(),
          cache: mithrilCache,
          refreshIntervalMs: 180000,
          localRelaySocketPath: path.join(CARDANO_DATA_DIR, "node.socket"),
          requireLocalRelay: Boolean(cardanoOpts.requireLocalRelay),
          requireFullSync: cardanoOpts.requireFullSync !== false,
        },
        stellar: {
          localHttpPort: STELLAR_CORE_HTTP_PORT,
          network: String(meshConfig?.chainOptions?.stellar?.network || "pubnet"),
          requireLocalDaemon: Boolean(meshConfig?.chainOptions?.stellar?.requireLocalDaemon),
        },
        midnight: {
          localRpcPort: MIDNIGHT_NODE_RPC_PORT,
          localIndexerPort: MIDNIGHT_INDEXER_PORT,
          network: String(midnightOpts.network || "preview"),
          requireLocalDaemon: Boolean(midnightOpts.requireLocalDaemon),
          requireLocalIndexer: Boolean(midnightOpts.requireLocalIndexer),
          localDbSync: Boolean(latestDbSyncStatus.ok && cardanoDbSyncProc.summary().running),
          requireLocalDbSync: Boolean(midnightOpts.requireLocalDbSync),
          dbSyncBlockNo: Number(latestDbSyncStatus.blockNo || 0),
        },
        xahau: {
          localRpcPort: XAHAUD_RPC_PORT,
          requireLocalDaemon: Boolean(meshConfig?.chainOptions?.xahau?.requireLocalDaemon),
        },
        xrpl: {
          localRpcPort: RIPPLED_RPC_PORT,
          requireLocalDaemon: Boolean(meshConfig?.chainOptions?.xrpl?.requireLocalDaemon),
        },
        litecoin: {
          rpcPort: LITECOIN_RPC_PORT,
          rpcUser: "mesh",
          rpcPass: ltcRpcPass,
          dataDir: path.join(MESH_DIR, "litecoin"),
          requireLocalDaemon: Boolean(meshConfig?.chainOptions?.litecoin?.requireLocalDaemon),
        },
        dogecoin: {
          rpcPort: DOGECOIN_RPC_PORT,
          rpcUser: "mesh",
          rpcPass: dogeRpcPass,
          dataDir: path.join(MESH_DIR, "dogecoin"),
          requireLocalDaemon: Boolean(meshConfig?.chainOptions?.dogecoin?.requireLocalDaemon),
        },
        algorand: {
          localRpcPort: ALGOD_RPC_PORT,
          localToken: algodToken,
          requireLocalDaemon: Boolean(meshConfig?.chainOptions?.algorand?.requireLocalDaemon),
        },
        zcash: {
          cache: zcashCache,
          refreshIntervalMs: 120000,
        },
      });

      // Automatic Ethereum Helios Beacon + Execution RPC rotation after 120s startup grace & 8 consecutive failures
      if (enabled.includes("ethereum")) {
        if (result.chains?.ethereum?.verified) {
          consecutiveHeliosFailures = 0;
        } else {
          const heliosUptimeMs = heliosProc.startedAt ? Date.now() - Date.parse(heliosProc.startedAt) : 0;
          if (heliosProc.summary().running && heliosUptimeMs >= 120000) {
            consecutiveHeliosFailures += 1;
            if (consecutiveHeliosFailures >= 8) {
              consecutiveHeliosFailures = 0;
              log("warn", "Helios failed 8 consecutive ticks after 120s grace; rotating Beacon & Execution RPCs...");
              ensureHeliosRunning({ rotateExecutionRpc: true });
            }
          }
        }
      }
      // Prevent 1-tick transient external RPC hiccups (non-Bitcoin) from flickering verified state during IBD/WAN jitter
      const nowMs = Date.now();
      for (const c of enabled) {
        if (c === "bitcoin") continue;
        const cur = result.chains?.[c];
        const prev = latestLocalChains?.chains?.[c];
        if (cur && !cur.verified && prev?.verified) {
          const prevAt = Date.parse(prev.checkedAt || 0);
          if (Number.isFinite(prevAt) && nowMs - prevAt < 45000) {
            result.chains[c] = { ...prev, cachedOnTransientRpcTimeout: true };
          }
        }
      }
      result.verifiedCount = enabled.filter((c) => Boolean(result.chains?.[c]?.verified)).length;
      result.allVerified = result.verifiedCount === enabled.length && enabled.length > 0;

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

  // 5. HotPocket status polling + automatic deterministic quorum sync loop (latestHpStatus initialized above)

  async function pollHotPocket() {
    if (!clusterReady || validatorPaused || !isHpcoreRunning() || shuttingDown) return;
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
    const resStats = getContainerResources({
      pids: {
        bitcoind: bitcoindProc.summary().pid,
        helios: heliosProc.summary().pid,
        hpcore: getHpcoreSummary().pid,
        stellarCore: optionalDaemons.stellar.summary().pid,
        xahaud: optionalDaemons.xahau.summary().pid,
        cardanoNode: cardanoRelayProc.summary().pid,
        cardanoDbSync: cardanoDbSyncProc.summary().pid,
        postgres: readPostgresMasterPid(CARDANO_DBSYNC_DIR),
        midnightNode: optionalDaemons.midnight.summary().pid,
        midnightIndexer: optionalDaemons.midnightIndexer.summary().pid,
      },
      dirs: {
        bitcoin: BITCOIN_DATA_DIR,
        helios: HELIOS_DATA_DIR,
        mithril: MITHRIL_DATA_DIR,
        cardano: CARDANO_DATA_DIR,
        cardanoDbSync: CARDANO_DBSYNC_DIR,
        stellar: STELLAR_DATA_DIR,
        xahau: XAHAU_DATA_DIR,
        midnight: MIDNIGHT_DATA_DIR,
        midnightIndexer: MIDNIGHT_INDEXER_DATA_DIR,
        logs: LOGS_DIR,
      },
    });
    const diskBytes = getDirBytes(MESH_DIR);
    const quotaKb = Number(sashiVars.DISK_QUOTA_BYTES || 0);
    const diskQuotaBytes = quotaKb > 0 ? (quotaKb < 10_000_000_000 ? quotaKb * 1024 : quotaKb) : 0;
    const nodePublicKey = String(hpCfg?.node?.public_key || "").toLowerCase();
    let validatorXahauAddress = null;
    let validatorXrplAddress = null;
    let validatorStellarAddress = null;
    let validatorAlgorandAddress = null;
    let validatorSolanaAddress = null;
    if (nodePublicKey.length >= 64) {
      try {
        validatorXahauAddress = settlement.hpPubkeyToXahauAddress(nodePublicKey);
        validatorXrplAddress = validatorXahauAddress;
        validatorStellarAddress = settlement.hpPubkeyToStellarAddress(nodePublicKey);
        validatorAlgorandAddress = settlement.hpPubkeyToAlgorandAddress?.(nodePublicKey) || null;
        validatorSolanaAddress = settlement.hpPubkeyToSolanaAddress?.(nodePublicKey) || null;
      } catch {
        // ignore
      }
    }
    const bftMath = computeBftMath(
      Math.max(1, latestHpStatus.unl.length || meshConfig.validators),
      meshConfig.consensus.threshold
    );

    return {
      service: "evernode-sovereign-mesh",
      version: "3.3.0",
      externalHpcore: EXTERNAL_HPCORE,
      nodeLabel: NODE_LABEL,
      nodePublicKey,
      validatorXahauAddress,
      validatorXrplAddress,
      validatorStellarAddress,
      validatorAlgorandAddress,
      validatorSolanaAddress,
      contractId: String(hpCfg?.contract?.id || ""),
      customDomain: sashiVars.CUSTOM_DOMAIN_ADDRESS || null,
      clusterReady,
      validatorPaused,
      uptimeSeconds: Math.floor((Date.now() - bootTime) / 1000),
      meshConfig: {
        name: meshConfig.name,
        version: meshConfig.version,
        chains: meshConfig.chains,
        validators: meshConfig.validators,
        consensus: meshConfig.consensus,
        chainOptions: meshConfig.chainOptions || {},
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
      bootstrapProgress,
      processes: {
        bitcoind: meshConfig.chains.includes("bitcoin") ? bitcoindProc.summary() : { enabled: false, running: false },
        helios: meshConfig.chains.includes("ethereum")
          ? { ...heliosProc.summary(), checkpoint: heliosCheckpointMeta }
          : { enabled: false, running: false },
        cardanoNode:
          (meshConfig.chains.includes("cardano") && meshConfig.chainOptions?.cardano?.mode === "relay") ||
          isMidnightLocalDbSyncWanted()
            ? cardanoRelayProc.summary()
            : { enabled: false, running: false },
        cardanoDbSync: isMidnightLocalDbSyncWanted()
          ? { ...cardanoDbSyncProc.summary(), dbSyncBlockNo: Number(latestDbSyncStatus.blockNo || 0) }
          : { enabled: false, running: false },
        postgres: isMidnightLocalDbSyncWanted()
          ? { running: Boolean(readPostgresMasterPid(CARDANO_DBSYNC_DIR)), pid: readPostgresMasterPid(CARDANO_DBSYNC_DIR) }
          : { enabled: false, running: false },
        stellarCore: meshConfig.chains.includes("stellar") ? optionalDaemons.stellar.summary() : { enabled: false, running: false },
        xahaud: meshConfig.chains.includes("xahau") ? optionalDaemons.xahau.summary() : { enabled: false, running: false },
        midnightNode: meshConfig.chains.includes("midnight") ? optionalDaemons.midnight.summary() : { enabled: false, running: false },
        midnightIndexer: meshConfig.chains.includes("midnight")
          ? optionalDaemons.midnightIndexer.summary()
          : { enabled: false, running: false },
        hpcore: getHpcoreSummary(),
      },
      resources: {
        cgroupVersion: resStats.cgroupVersion,
        meshDiskMb: Number((diskBytes / 1048576).toFixed(1)),
        diskQuotaBytes,
        diskUsedPct: diskQuotaBytes > 0 ? Number(((diskBytes / diskQuotaBytes) * 100).toFixed(1)) : null,
        diskBreakdownMb: resStats.diskBreakdownMb,
        memoryUsedBytes: resStats.memoryUsedBytes,
        memoryUsedMb: resStats.memoryUsedMb,
        memoryPeakMb: resStats.memoryPeakMb,
        memoryLimitMb: resStats.memoryLimitMb,
        anonMb: resStats.anonMb,
        fileCacheMb: resStats.fileCacheMb,
        kernelMb: resStats.kernelMb,
        cpuUsageSec: resStats.cpuUsageSec,
        processVmRssMb: resStats.processVmRssMb,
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

  async function verifyLocalSourceTx(sourceTx) {
    if (!sourceTx || typeof sourceTx !== "object" || !sourceTx.txid) return null;
    const chain = String(sourceTx.chain || "").trim().toLowerCase();
    if (chain === "bitcoin" || chain === "litecoin" || chain === "dogecoin") {
      const rpcPort =
        chain === "litecoin" ? LITECOIN_RPC_PORT : chain === "dogecoin" ? DOGECOIN_RPC_PORT : BITCOIN_RPC_PORT;
      const rpcPass = chain === "litecoin" ? ltcRpcPass : chain === "dogecoin" ? dogeRpcPass : btcRpcPass;
      const network =
        chain === "bitcoin"
          ? getBitcoinNetwork()
          : String(meshConfig?.chainOptions?.[chain]?.network || "mainnet");
      const res = await verifyUtxoChainTxInclusion({
        chain,
        rpcPort,
        rpcUser: "mesh",
        rpcPass,
        network,
        txid: sourceTx.txid,
        blockHash: sourceTx.blockHash,
        minConfirmations: Number(sourceTx.minConfirmations || 1),
        requireFullSync: chain === "bitcoin" ? getBitcoinRequireFullSync() : true,
      });
      if (!res.verified) {
        return { verified: false, chain, error: res.error || "tx_unverified" };
      }
      // Return deterministic fields only (omit live `confirmations` integer so all WAN peers agree identically)
      return {
        verified: true,
        chain,
        network: res.network,
        txid: res.txid,
        blockHash: res.blockHash,
        blockHeight: res.blockHeight,
        minConfirmationsMet: Boolean(res.minConfirmationsMet),
        merkleRoot: res.merkleRoot,
        outputs: res.outputs,
        opReturnHex: res.opReturnHex,
        opReturnUtf8: res.opReturnUtf8,
      };
    }
    return { verified: false, chain, error: `unsupported_source_tx_chain:${chain}` };
  }

  async function signAppCallLocally({ action, params, nonce, sourceTx = null }) {
    hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
    const nodePubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
    const nodePrivkey = String(hpCfg?.node?.private_key || "");
    if (!nodePubkey || !nodePrivkey) {
      throw new Error("HotPocket validator keys unavailable");
    }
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
          appName: appMeta.name,
          action: String(action || "").trim(),
          nonce: String(nonce || ""),
          params: safeParams,
          sourceTx: canonicalSourceTx,
        }
      : {
          appName: appMeta.name,
          action: String(action || "").trim(),
          nonce: String(nonce || ""),
          params: safeParams,
        };
    const callHash = sha256Hex(canonicalJson(callEnvelope));
    const verifiedChains = compactLocalChains(latestLocalChains, meshConfig.chains);
    const verifiedSourceTx = canonicalSourceTx ? await verifyLocalSourceTx(canonicalSourceTx) : null;
    const signableObj = canonicalSourceTx
      ? { callHash, nodePubkey, verifiedChains, verifiedSourceTx }
      : { callHash, nodePubkey, verifiedChains };
    const signature = signWithHpKey(canonicalJson(signableObj), nodePrivkey);
    return {
      ok: true,
      nodePubkey,
      callHash,
      verifiedChains,
      ...(canonicalSourceTx ? { verifiedSourceTx } : {}),
      signature,
    };
  }

  async function findCommittedAppCertificate(certificateId) {
    const cid = String(certificateId || "").trim();
    const findIn = (st) =>
      Array.isArray(st?.appCertificates)
        ? st.appCertificates.find((c) => c && c.certificateId === cid) || null
        : null;

    const cached = findIn(latestConsensusState);
    if (cached) return cached;

    if (!clusterReady || validatorPaused || !isHpcoreRunning()) return null;
    hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
    const userPort = Number(hpCfg?.user?.port || 8080);
    let hpc = null;
    try {
      hpc = await createLocalHpClient(userPort);
      const readRes = await hpc.submitContractReadRequest(JSON.stringify({ cmd: "status" }));
      if (readRes?.ok && readRes.consensusState) {
        latestConsensusState = readRes.consensusState;
        return findIn(latestConsensusState);
      }
      return null;
    } catch {
      return null;
    } finally {
      if (hpc) await hpc.close().catch(() => {});
    }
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
            status: validatorPaused
              ? "paused"
              : st.clusterReady && st.hotpocket.connected
              ? "ok"
              : "bootstrapping",
            version: st.version,
            meshName: st.meshConfig.name,
            deploymentMode: st.meshConfig.deployment.mode,
            appName: st.app.name,
            nodeLabel: st.nodeLabel,
            nodePublicKey: st.nodePublicKey,
            validatorXahauAddress: st.validatorXahauAddress,
            validatorStellarAddress: st.validatorStellarAddress,
            clusterReady: st.clusterReady,
            validatorPaused: st.validatorPaused,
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

      if (req.method === "GET" && url.pathname === "/mesh/bitcoin-candidate") {
        const data = await fetchLocalBitcoinCandidate({
          rpcPort: BITCOIN_RPC_PORT,
          rpcUser: "mesh",
          rpcPass: btcRpcPass,
          network: getBitcoinNetwork(),
        });
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      if (req.method === "GET" && url.pathname === "/mesh/bitcoin-tx-status") {
        const txid = url.searchParams.get("txid") || "";
        const blockHash = url.searchParams.get("blockHash") || "";
        const data = await fetchLocalBitcoinTxStatus({
          rpcPort: BITCOIN_RPC_PORT,
          rpcUser: "mesh",
          rpcPass: btcRpcPass,
          txid,
          blockHash,
        });
        res.setHeader("Content-Type", "application/json");
        res.statusCode = data.ok ? 200 : 400;
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      if (req.method === "GET" && url.pathname === "/mesh/node-info") {
        hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
        const pk = String(hpCfg?.node?.public_key || "").toLowerCase();
        let xahAddr = null;
        let xlmAddr = null;
        if (pk.length >= 64) {
          try {
            xahAddr = settlement.hpPubkeyToXahauAddress(pk);
            xlmAddr = settlement.hpPubkeyToStellarAddress(pk);
          } catch {
            // ignore
          }
        }
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            nodeLabel: NODE_LABEL,
            nodePublicKey: pk,
            validatorXahauAddress: xahAddr,
            validatorStellarAddress: xlmAddr,
            ownerPublicKey: getOwnerPubkey(hpCfg),
            contractId: String(hpCfg?.contract?.id || ""),
            clusterReady,
            validatorPaused,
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
        try {
          await ensurePhase1PacksForConfig(meshConfig, { packOverrides: payload.phase1Packs || {} });
        } catch (err) {
          log("warn", `Dynamic Phase 1 pack ensure warning: ${err.message}`);
        }
        await reconcileChainDaemons();

        if (Array.isArray(payload.pruneDisabledDaemons)) {
          const pruneDirMap = {
            bitcoin: BITCOIN_DATA_DIR,
            stellar: STELLAR_DATA_DIR,
            xahau: XAHAU_DATA_DIR,
            cardano: CARDANO_DATA_DIR,
            cardanoDbSync: CARDANO_DBSYNC_DIR,
            midnight: MIDNIGHT_DATA_DIR,
            midnightIndexer: MIDNIGHT_INDEXER_DATA_DIR,
          };
          for (const rawKey of payload.pruneDisabledDaemons) {
            const key = String(rawKey || "").trim();
            const chainOwner =
              key === "midnightIndexer" ? "midnight" : key === "cardanoDbSync" ? "midnight" : key;
            if (!pruneDirMap[key] || meshConfig.chains.includes(chainOwner)) continue;
            try {
              fs.rmSync(pruneDirMap[key], { recursive: true, force: true });
              log("info", `Pruned disabled daemon data directory for '${key}' (${pruneDirMap[key]})`);
            } catch (err) {
              log("warn", `Could not prune '${key}' data dir: ${err.message}`);
            }
          }
        }

        const myPubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
        const unl = (Array.isArray(payload.unl) ? payload.unl : []).map((k) => String(k).toLowerCase());
        const knownPeers = Array.isArray(payload.knownPeers) ? payload.knownPeers.map(String) : [];
        const peerHttpUrls = Array.isArray(payload.peerHttpUrls) ? payload.peerHttpUrls.map(String) : [];
        const threshold = Number(payload.threshold ?? meshConfig.consensus.threshold ?? 66);
        const roundtime = Number(payload.roundtime ?? meshConfig.consensus.roundtimeMs ?? 2000);

        const resolvedContractId = String(payload.contractId || hpCfg?.contract?.id || "");
        if (!EXTERNAL_HPCORE) {
          hpCfg.contract.id = resolvedContractId;
          hpCfg.contract.unl = unl;
          hpCfg.contract.consensus = hpCfg.contract.consensus || {};
          hpCfg.contract.consensus.threshold = threshold;
          hpCfg.contract.consensus.roundtime = roundtime;
          hpCfg.contract.npl = { mode: "private" };
          hpCfg.mesh = hpCfg.mesh || {};
          hpCfg.mesh.known_peers = knownPeers;
          fs.writeFileSync(HP_CFG_PATH, JSON.stringify(hpCfg, null, 2), "utf8");
        }

        clusterMeta = {
          bootstrappedAt: new Date().toISOString(),
          contractId: resolvedContractId,
          deploymentMode: String(payload.deploymentMode || meshConfig.deployment.mode),
          unl,
          knownPeers,
          peerHttpUrls,
        };
        writeJsonAtomic(CLUSTER_READY_FILE, clusterMeta);
        clusterReady = true;

        if (!EXTERNAL_HPCORE) {
          await hpcoreProc.stop("SIGINT", 8000);
          hpcoreProc.start();
        }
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

      if (req.method === "POST" && url.pathname === "/mesh/lifecycle") {
        const raw = await readHttpBody(req, 32 * 1024);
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
        const ts = Number(payload.timestamp || 0);
        const nonce = String(payload.nonce || "").trim();
        if (!nonce || lifecycleNonces.has(nonce) || Math.abs(Date.now() - ts) > 300000) {
          res.statusCode = 409;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "invalid_or_replayed_lifecycle_nonce" }));
          return;
        }
        lifecycleNonces.add(nonce);

        const action = String(payload.action || "").trim().toLowerCase();
        if (action === "pause_validator") {
          validatorPaused = true;
          writeJsonAtomic(VALIDATOR_PAUSED_FILE, { paused: true, pausedAt: new Date().toISOString() });
          const pauseMode = EXTERNAL_HPCORE ? "validator_service_and_npl_isolation" : "hpcore_sigint";
          if (!EXTERNAL_HPCORE) {
            await hpcoreProc.stop("SIGINT", 8000);
          }
          latestHpStatus.connected = false;
          log("warn", `Owner-signed lifecycle: validator PAUSED (mode=${pauseMode})`);
          res.setHeader("Content-Type", "application/json");
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true, action, validatorPaused: true, pauseMode }));
          return;
        }
        if (action === "resume_validator") {
          validatorPaused = false;
          fs.rmSync(VALIDATOR_PAUSED_FILE, { force: true });
          const pauseMode = EXTERNAL_HPCORE ? "validator_service_and_npl_isolation" : "hpcore_sigint";
          if (clusterReady) {
            if (!EXTERNAL_HPCORE) {
              hpcoreProc.start();
            }
            setTimeout(pollHotPocket, 2000);
          }
          log("info", `Owner-signed lifecycle: validator RESUMED (mode=${pauseMode})`);
          res.setHeader("Content-Type", "application/json");
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true, action, validatorPaused: false, pauseMode }));
          return;
        }

        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: "unknown_lifecycle_action" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/mesh/cosign-settlement") {
        if (!checkRateLimit(ip)) {
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "rate_limited" }));
          return;
        }
        if (validatorPaused || !clusterReady || !isHpcoreRunning()) {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: validatorPaused ? "validator_paused" : "cluster_not_ready" }));
          return;
        }
        const raw = await readHttpBody(req, 32 * 1024);
        const body = JSON.parse(raw);
        const certificateId = String(body.certificateId || "").trim();
        const settlementIndex = Number(body.settlementIndex ?? 0);

        const cert = await findCommittedAppCertificate(certificateId);
        if (!cert) {
          res.statusCode = 404;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "certificate_not_committed_in_local_bft" }));
          return;
        }
        const item = cert.result?.settlementPayloads?.[settlementIndex];
        if (!item || typeof item !== "object") {
          res.statusCode = 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "settlement_payload_not_found" }));
          return;
        }

        hpCfg = readJsonSafe(HP_CFG_PATH, hpCfg);
        const nodePubkey = String(hpCfg?.node?.public_key || "").toLowerCase();
        const nodePrivkey = String(hpCfg?.node?.private_key || "");
        if (!nodePubkey || !nodePrivkey) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "validator_keys_unavailable" }));
          return;
        }

        if (item.signingMode === "raw_digest_hex") {
          const digestBuf = Buffer.from(String(item.digestHex || ""), "hex");
          const sigHex = settlement.signRawEd25519(digestBuf, nodePrivkey).toString("hex");
          res.setHeader("Content-Type", "application/json");
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              ok: true,
              certificateId,
              settlementIndex,
              chain: item.chain,
              signingMode: item.signingMode,
              nodePubkey,
              stellarAddress: settlement.hpPubkeyToStellarAddress(nodePubkey),
              signatureHex: sigHex,
            })
          );
          return;
        }

        if (item.signingMode === "xrpl_multisign_txblob") {
          const signingBuf = settlement.buildXahauMultisignSigningPayload(item.txBlobHex, nodePubkey);
          const sigHex = settlement.signRawEd25519(signingBuf, nodePrivkey).toString("hex").toUpperCase();
          res.setHeader("Content-Type", "application/json");
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              ok: true,
              certificateId,
              settlementIndex,
              chain: item.chain,
              signingMode: item.signingMode,
              nodePubkey,
              xahauAddress: settlement.hpPubkeyToXahauAddress(nodePubkey),
              signingPubKeyHex: nodePubkey.toUpperCase(),
              signatureHex: sigHex,
            })
          );
          return;
        }

        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: `unsupported_signing_mode:${item.signingMode}` }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/mesh/sign-intent") {
        if (!checkRateLimit(ip)) {
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "rate_limited" }));
          return;
        }
        if (validatorPaused) {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "validator_paused" }));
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
        if (validatorPaused) {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "validator_paused" }));
          return;
        }
        const raw = await readHttpBody(req, 64 * 1024);
        const body = JSON.parse(raw);
        const share = await signAppCallLocally({
          action: body.action,
          params: body.params,
          nonce: body.nonce,
          sourceTx: body.sourceTx || null,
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
        if (!clusterReady || !isHpcoreRunning()) {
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
        if (!clusterReady || !isHpcoreRunning()) {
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
        const sourceTx = body.sourceTx && typeof body.sourceTx === "object" && body.sourceTx.txid ? body.sourceTx : null;

        const localShare = await signAppCallLocally({ action, params, nonce, sourceTx });
        const shares = [localShare];

        const peerUrls = Array.isArray(clusterMeta?.peerHttpUrls) ? clusterMeta.peerHttpUrls : [];
        const peerResults = await Promise.allSettled(
          peerUrls.map(async (peerBase) => {
            const resp = await fetch(`${peerBase.replace(/\/+$/, "")}/mesh/sign-app-call`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action, params, nonce, sourceTx }),
              signal: AbortSignal.timeout(10000),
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
            { cmd: "app_call", action, params, nonce, ...(sourceTx ? { sourceTx } : {}), peerAppSignatures: shares },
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
    await cardanoRelayProc.stop("SIGTERM", 10000);
    await bitcoindProc.stop("SIGTERM", 12000);
    await Promise.all(Object.values(optionalDaemons).map((p) => p.stop("SIGTERM", 8000)));
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[mesh-supervisor] Fatal:", err);
  process.exit(1);
});
