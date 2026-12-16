#!/usr/bin/env node
/**
 * Detached Bootstrapper for Sovereign Mesh Zero-Docker-Hub Native Bundle Mode.
 *
 * Launched by `install.sh` inside Evernode's official pre-installed base image
 * (`evernode/sashimono:hp.latest-ubt.20.04-njs.20`), where PID 1 is already `hpcore`.
 *
 * Responsibilities:
 *   1. Reads `/contract/sovereign-mesh/node-env.json` written by `install.sh`.
 *   2. Downloads & SHA-256-verifies the portable Linux amd64 verifier binary bundle
 *      (`bitcoind` v32.1, `bitcoin-cli` v32.1, `mithril-client`, and portable baseline x86-64 `helios` v0.12.2)
 *      into `/contract/sovereign-mesh/bin/`.
 *   3. Seeds `/contract/mesh/{mesh.json, custom-app.cjs, cluster-ready.json}`.
 *   4. Launches and supervises `container/supervisor.mjs` with `MESH_EXTERNAL_HPCORE=true`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export const DEFAULT_PORTABLE_BINS_URL =
  "https://github.com/XRPLNick/evernode-sovereign-mesh/releases/download/v3.1.0/sovereign-mesh-linux-amd64-bins-v3.1.0.tar.gz";
export const DEFAULT_PORTABLE_BINS_SHA256 =
  "28725c07ca2c4f329517d406f8fdde60423f00f34446460fceffa3d780bbd37c";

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

async function downloadFileWithSha256(url, destPath, expectedSha256) {
  const maxAttempts = 4;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      log("info", `Downloading portable verifier binaries (attempt ${attempt}/${maxAttempts}): ${url}`);
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
      if (expectedSha256 && actualSha !== expectedSha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`);
      }
      fs.writeFileSync(destPath, buf, { mode: 0o644 });
      log("info", `Verified binary bundle (${(buf.length / 1048576).toFixed(1)} MB, sha256=${actualSha.slice(0, 16)}...)`);
      return;
    } catch (err) {
      lastErr = err;
      log("warn", `Download attempt ${attempt} failed: ${err.message}`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  throw lastErr || new Error("Failed downloading portable binaries");
}

async function ensurePortableBinaries(nodeEnv) {
  const required = ["bitcoind", "bitcoin-cli", "helios", "mithril-client"];
  const allPresent = required.every((b) => fs.existsSync(path.join(BINS_DIR, b)));
  if (allPresent) {
    log("info", `All portable binaries already present in ${BINS_DIR}`);
    return;
  }

  fs.mkdirSync(BINS_DIR, { recursive: true });
  const binsUrl = String(nodeEnv.binsUrl || process.env.SOVEREIGN_MESH_BINS_URL || DEFAULT_PORTABLE_BINS_URL).trim();
  const binsSha256 = String(
    nodeEnv.binsSha256 || process.env.SOVEREIGN_MESH_BINS_SHA256 || DEFAULT_PORTABLE_BINS_SHA256
  )
    .trim()
    .toLowerCase();

  const archivePath = path.join(RUNTIME_DIR, "portable-bins.tar.gz");
  await downloadFileWithSha256(binsUrl, archivePath, binsSha256);
  execFileSync("tar", ["-xzf", archivePath, "-C", BINS_DIR], { stdio: "inherit" });
  fs.rmSync(archivePath, { force: true });
  for (const bin of ["bitcoind", "bitcoin-cli", "helios", "helios.elf", "mithril-client"]) {
    const p = path.join(BINS_DIR, bin);
    if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
  }
  log("info", `Extracted portable verifier binaries to ${BINS_DIR}`);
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
  const childEnv = {
    ...process.env,
    HOME: MESH_DIR,
    CONTRACT_DIR,
    MESH_EXTERNAL_HPCORE: "true",
    MESH_CLUSTER_WAIT: "false",
    GP_TCP_PORT_1: String(nodeEnv.gpTcpPort1 || process.env.GP_TCP_PORT_1 || 8088),
    MESH_NODE_LABEL: String(nodeEnv.nodeLabel || "sovereign-mesh-node"),
    OWNER_PUBKEY: String(nodeEnv.ownerPubkey || "").toLowerCase(),
    BITCOIN_NETWORK: String(nodeEnv.bitcoinNetwork || "signet"),
    BITCOIN_REQUIRE_FULL_SYNC: String(nodeEnv.bitcoinRequireFullSync !== false),
    BITCOIN_ASSUME_VALID: String(Boolean(nodeEnv.bitcoinAssumeValid)),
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
