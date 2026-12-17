#!/usr/bin/env node
/**
 * Detached Bootstrapper for Sovereign Mesh Zero-Docker-Hub Native Bundle Mode (v3.2.0).
 *
 * Launched by `install.sh` inside Evernode's official pre-installed base image
 * (`evernode/sashimono:hp.latest-ubt.20.04-njs.20`), where PID 1 is already `hpcore`.
 *
 * Responsibilities:
 *   1. Reads `/contract/sovereign-mesh/node-env.json` written by `install.sh`.
 *   2. Stream-downloads & SHA-256-verifies the portable Linux amd64 verifier binary bundle
 *      (`bitcoind` v32.1, `bitcoin-cli` v32.1, `mithril-client`, portable baseline x86-64 `helios` v0.12.2,
 *      and zero-curl `mesh-http-get`) plus any enabled Phase 1 local L1 daemon packs
 *      (`stellar-core`, `xahaud`, `midnight-node` + `indexer-standalone`, `cardano-node` + `cardano-cli`)
 *      into `/contract/sovereign-mesh/bin/`.
 *   3. Seeds `/contract/mesh/{mesh.json, custom-app.cjs, cluster-ready.json}`.
 *   4. Launches and supervises `container/supervisor.mjs` with `MESH_EXTERNAL_HPCORE=true`.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { downloadStreamToFile } from "./mesh-http-get.mjs";

export const RELEASE_TAG = "v3.3.0";
export const RELEASE_BASE_URL = `https://github.com/XRPLNick/evernode-sovereign-mesh/releases/download/${RELEASE_TAG}`;

// Pinned SHA-256 hashes from sovereign-mesh-bins-manifest-v3.3.0.json (GitHub Actions run 49980310429)
export const DEFAULT_PORTABLE_BINS_URL = `${RELEASE_BASE_URL}/sovereign-mesh-linux-amd64-bins-${RELEASE_TAG}.tar.gz`;
export const DEFAULT_PORTABLE_BINS_SHA256 =
  "0aed97680f8f4f44a1b81c047d669649a35ea16e72b81b3d8aad2370cbc5f5a9";

export const PHASE1_DAEMON_PACKS = {
  stellar: {
    sentinel: "stellar-core",
    url: `${RELEASE_BASE_URL}/sovereign-mesh-phase1-stellar-core-linux-amd64-${RELEASE_TAG}.tar.gz`,
    sha256: "ee98a20d19b75dd20ed47bedc3e34661f9dc3ceb0df3dd4e454eaf2e9e227cdd",
  },
  xahau: {
    sentinel: "xahaud",
    url: `${RELEASE_BASE_URL}/sovereign-mesh-phase1-xahaud-linux-amd64-${RELEASE_TAG}.tar.gz`,
    sha256: "1b8815a3c2f4850dcdcf32fc78c347e28a6d2f066dba4c63dabebbb118a144f2",
  },
  midnight: {
    sentinel: "indexer-standalone",
    url: `${RELEASE_BASE_URL}/sovereign-mesh-phase1-midnight-linux-amd64-${RELEASE_TAG}.tar.gz`,
    sha256: "1abda7e074f85f22c742375ef963b38f2143d3bae7b953335d02cf5279a326bf",
  },
  cardano: {
    sentinel: "cardano-node",
    url: `${RELEASE_BASE_URL}/sovereign-mesh-phase1-cardano-node-linux-amd64-${RELEASE_TAG}.tar.gz`,
    sha256: "662636d7a0ec1f323359aaf1a8eb440eac7aa1b8a8162576cd8b13f59d377688",
  },
  dbsync: {
    sentinel: "cardano-db-sync",
    url: `${RELEASE_BASE_URL}/sovereign-mesh-phase1-cardano-dbsync-linux-amd64-${RELEASE_TAG}.tar.gz`,
    sha256: "41b05a0a21525db754c78a0d2b9d893b469638ee3ebdbb91094f82c90a49553b",
  },
};

const CONTRACT_DIR = process.argv[2] || process.env.CONTRACT_DIR || "/contract";
const RUNTIME_DIR = path.join(CONTRACT_DIR, "sovereign-mesh");
const BINS_DIR = path.join(RUNTIME_DIR, "bin");
const MESH_DIR = path.join(CONTRACT_DIR, "mesh");
const LOGS_DIR = path.join(MESH_DIR, "logs");
const NODE_ENV_FILE = path.join(RUNTIME_DIR, "node-env.json");
const PID_FILE = path.join(MESH_DIR, "bootstrap-daemon.pid");

function log(level, msg) {
  console.log(`[${new Date().toISOString()}] [bundle-bootstrap] [${level.toUpperCase()}] ${msg}`);
}

function writeAtomic(filePath, content, mode = 0o664) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
}

async function downloadFileWithSha256(url, destPath, expectedSha256, label = "archive") {
  const maxAttempts = 4;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      log("info", `Downloading ${label} (attempt ${attempt}/${maxAttempts}): ${url}`);
      const res = await downloadStreamToFile({
        url,
        destPath,
        expectedSha256,
        timeoutMs: 300000,
      });
      log("info", `Verified ${label} (${(res.bytes / 1048576).toFixed(1)} MB, sha256=${res.sha256.slice(0, 16)}...)`);
      return res;
    } catch (err) {
      lastErr = err;
      log("warn", `${label} download attempt ${attempt} failed: ${err.message}`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  throw lastErr || new Error(`Failed downloading ${label}`);
}

export function selectRequiredPhase1Packs(meshConfig) {
  const chains = Array.isArray(meshConfig?.chains) ? meshConfig.chains : [];
  const co = meshConfig?.chainOptions || {};
  const needed = new Set();
  if (chains.includes("stellar") && co?.stellar?.localDaemon === true) {
    needed.add("stellar");
  }
  if (chains.includes("xahau") && co?.xahau?.localDaemon === true) {
    needed.add("xahau");
  }
  if (chains.includes("midnight") && (co?.midnight?.localDaemon === true || co?.midnight?.localIndexer === true)) {
    needed.add("midnight");
    const midNet = String(co?.midnight?.network || "preview").trim().toLowerCase();
    const needsLocalDbSync =
      co?.midnight?.localDbSync === true ||
      (co?.midnight?.localDaemon === true &&
        !["dev", "local", "undeployed"].includes(midNet) &&
        !String(co?.midnight?.dbSyncPostgresUrl || "").trim());
    if (needsLocalDbSync) {
      needed.add("cardano");
      needed.add("dbsync");
    }
  }
  if (chains.includes("cardano") && (co?.cardano?.mode === "relay" || co?.cardano?.localDaemon === true)) {
    needed.add("cardano");
  }
  return [...needed];
}

async function ensureArchiveExtracted({ label, url, sha256, sentinels, archiveName }) {
  const allPresent = sentinels.every((b) => fs.existsSync(path.join(BINS_DIR, b)));
  if (allPresent) {
    log("info", `${label} binaries already present in ${BINS_DIR}`);
    return;
  }
  const archivePath = path.join(RUNTIME_DIR, archiveName);
  await downloadFileWithSha256(url, archivePath, sha256, label);
  execFileSync("tar", ["-xzf", archivePath, "-C", BINS_DIR], { stdio: "inherit" });
  fs.rmSync(archivePath, { force: true });
  log("info", `Extracted ${label} binaries into ${BINS_DIR}`);
}

const ALL_BUNDLE_EXECUTABLES = [
  "bitcoind",
  "bitcoin-cli",
  "helios",
  "helios.elf",
  "mithril-client",
  "mesh-http-get",
  "stellar-core",
  "stellar-core.elf",
  "xahaud",
  "xahaud.elf",
  "midnight-node",
  "midnight-node.elf",
  "indexer-standalone",
  "indexer-standalone.elf",
  "cardano-node",
  "cardano-node.elf",
  "cardano-cli",
  "cardano-cli.elf",
  "cardano-db-sync",
  "cardano-db-sync.elf",
  "cardano-db-tool",
  "cardano-db-tool.elf",
  "postgres",
  "initdb",
  "pg_ctl",
  "psql",
  "pg_isready",
  "pg_dump",
  "pg_restore",
  "pg-openssl",
];

function chmodBundleExecutables(binsDir = BINS_DIR) {
  for (const bin of ALL_BUNDLE_EXECUTABLES) {
    const p = path.join(binsDir, bin);
    if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
  }
}

export async function ensurePhase1PacksForConfig(meshConfig, { packOverrides = {} } = {}) {
  fs.mkdirSync(BINS_DIR, { recursive: true });
  const requiredPacks = selectRequiredPhase1Packs(meshConfig);
  const tasks = [];
  for (const key of requiredPacks) {
    const def = PHASE1_DAEMON_PACKS[key];
    if (!def) continue;
    const ov = packOverrides[key] || {};
    tasks.push(
      ensureArchiveExtracted({
        label: `phase1-${key}`,
        url: String(ov.url || def.url).trim(),
        sha256: String(ov.sha256 || def.sha256 || "").trim().toLowerCase(),
        sentinels: [def.sentinel],
        archiveName: `portable-bins-phase1-${key}.tar.gz`,
      })
    );
  }
  if (tasks.length > 0) {
    await Promise.all(tasks);
    chmodBundleExecutables(BINS_DIR);
  }
  return requiredPacks;
}

async function ensurePortableBinaries(nodeEnv) {
  fs.mkdirSync(BINS_DIR, { recursive: true });
  const binsUrl = String(nodeEnv.binsUrl || process.env.SOVEREIGN_MESH_BINS_URL || DEFAULT_PORTABLE_BINS_URL).trim();
  const binsSha256 = String(
    nodeEnv.binsSha256 || process.env.SOVEREIGN_MESH_BINS_SHA256 || DEFAULT_PORTABLE_BINS_SHA256
  )
    .trim()
    .toLowerCase();

  await ensureArchiveExtracted({
    label: "core",
    url: binsUrl,
    sha256: binsSha256,
    sentinels: ["bitcoind", "bitcoin-cli", "helios", "mithril-client", "mesh-http-get"],
    archiveName: "portable-bins-core.tar.gz",
  });

  await ensurePhase1PacksForConfig(nodeEnv.meshConfig, { packOverrides: nodeEnv.phase1Packs || {} });
  chmodBundleExecutables(BINS_DIR);
}

function seedMeshStateFiles(nodeEnv) {
  fs.mkdirSync(MESH_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });

  if (nodeEnv.meshConfig) {
    writeAtomic(path.join(MESH_DIR, "mesh.json"), JSON.stringify(nodeEnv.meshConfig, null, 2), 0o664);
  }
  if (typeof nodeEnv.appBundleSource === "string" && nodeEnv.appBundleSource.trim().length > 0) {
    writeAtomic(path.join(MESH_DIR, "custom-app.cjs"), nodeEnv.appBundleSource, 0o664);
  }
  if (nodeEnv.clusterMeta) {
    writeAtomic(path.join(MESH_DIR, "cluster-ready.json"), JSON.stringify(nodeEnv.clusterMeta, null, 2), 0o664);
  }
}

function superviseForever(nodeEnv) {
  const supervisorScript = path.join(RUNTIME_DIR, "container", "supervisor.mjs");
  const btcNet = String(nodeEnv.bitcoinNetwork || "signet");
  const manifestAssumeValid = nodeEnv.meshConfig?.chainOptions?.bitcoin?.assumeValid;
  const btcAssumeValid =
    typeof manifestAssumeValid === "boolean"
      ? manifestAssumeValid
      : typeof nodeEnv.bitcoinAssumeValid === "boolean"
      ? nodeEnv.bitcoinAssumeValid
      : btcNet === "mainnet";
  const childEnv = {
    ...process.env,
    HOME: MESH_DIR,
    CONTRACT_DIR,
    MESH_EXTERNAL_HPCORE: "true",
    MESH_CLUSTER_WAIT: "false",
    GP_TCP_PORT_1: String(nodeEnv.gpTcpPort1 || process.env.GP_TCP_PORT_1 || 8088),
    MESH_NODE_LABEL: String(nodeEnv.nodeLabel || "sovereign-mesh-node"),
    OWNER_PUBKEY: String(nodeEnv.ownerPubkey || "").toLowerCase(),
    BITCOIN_NETWORK: btcNet,
    BITCOIN_REQUIRE_FULL_SYNC: String(nodeEnv.bitcoinRequireFullSync !== false),
    BITCOIN_ASSUME_VALID: String(btcAssumeValid),
  };

  let restarts = 0;
  const launch = () => {
    log("info", `Launching supervisor.mjs (port=${childEnv.GP_TCP_PORT_1}, node=${childEnv.MESH_NODE_LABEL}, externalHpcore=true)`);
    const child = spawn(process.execPath, [supervisorScript, CONTRACT_DIR], {
      cwd: RUNTIME_DIR,
      env: childEnv,
      stdio: "inherit",
    });
    child.on("exit", (code, signal) => {
      restarts += 1;
      const delay = Math.min(15000, 2000 * restarts);
      log("warn", `supervisor.mjs exited (code=${code}, sig=${signal}); restarting in ${delay}ms`);
      setTimeout(launch, delay);
    });
  };
  launch();
}

async function main() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  writeAtomic(PID_FILE, `${process.pid}\n`, 0o644);

  if (!fs.existsSync(NODE_ENV_FILE)) {
    throw new Error(`Missing node runtime config: ${NODE_ENV_FILE}`);
  }
  const nodeEnv = JSON.parse(fs.readFileSync(NODE_ENV_FILE, "utf8"));
  seedMeshStateFiles(nodeEnv);
  await ensurePortableBinaries(nodeEnv);
  superviseForever(nodeEnv);
}

const isDirectMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectMain) {
  main().catch((err) => {
    log("error", `Fatal bootstrap failure: ${err.stack || err.message}`);
    process.exit(1);
  });
}
