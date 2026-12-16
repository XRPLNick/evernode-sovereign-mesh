#!/usr/bin/env node
/**
 * Self-healing Sovereign Mesh Native Bundle daemon bootstrapper.
 *
 * Called BOTH by `install.sh` (on Primary Node 1 during `post_exec.sh`) AND at the start
 * of `contract/index.js` (on Follower Nodes 2..N right after HotPocket `hpfs` replicates
 * `contract/` + `patch.cfg` + `.sovereign-mesh-bundle/`, and after any container restart).
 *
 * Strictly NEVER writes, modifies, or deletes any file inside `stateDir` (`contract_fs`),
 * preserving 100% deterministic HotPocket `stateHash` across all validators.
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeAtomic(filePath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
}

function isDaemonPidAlive(pidFile) {
  try {
    if (!fs.existsSync(pidFile)) return null;
    const pid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    if (!Number.isInteger(pid) || pid <= 1) return null;
    process.kill(pid, 0);
    const cmdlinePath = `/proc/${pid}/cmdline`;
    if (fs.existsSync(cmdlinePath)) {
      const cmdline = fs.readFileSync(cmdlinePath, "utf8");
      if (!cmdline.includes("bootstrap-bundle-daemon")) {
        return null;
      }
    }
    return pid;
  } catch {
    return null;
  }
}

function acquireLockDir(lockDir, staleMs = 30000) {
  try {
    fs.mkdirSync(lockDir);
    return true;
  } catch (err) {
    if (err?.code !== "EEXIST") return false;
    try {
      const st = fs.statSync(lockDir);
      if (Date.now() - st.mtimeMs < staleMs) {
        return false;
      }
      fs.rmSync(lockDir, { recursive: true, force: true });
      fs.mkdirSync(lockDir);
      return true;
    } catch {
      return false;
    }
  }
}

function ensureBundleDaemon({
  contractDir = process.env.CONTRACT_DIR || "/contract",
  stateDir = process.cwd(),
  spawnDaemon = true,
} = {}) {
  const bundleDir = path.join(stateDir, ".sovereign-mesh-bundle");
  const clusterNodesPath = path.join(bundleDir, "cluster-nodes.json");
  if (!fs.existsSync(clusterNodesPath)) {
    return { skipped: true, reason: "no_cluster_bundle_manifest" };
  }

  const meshDir = path.join(contractDir, "mesh");
  const logsDir = path.join(meshDir, "logs");
  const runtimeDir = path.join(contractDir, "sovereign-mesh");
  const pidFile = path.join(meshDir, "bootstrap-daemon.pid");

  const existingPid = isDaemonPidAlive(pidFile);
  if (existingPid) {
    return { running: true, pid: existingPid };
  }

  fs.mkdirSync(meshDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  const lockDir = path.join(meshDir, ".daemon-launch.lock");
  if (!acquireLockDir(lockDir)) {
    return { locked: true };
  }

  try {
    const pidAfterLock = isDaemonPidAlive(pidFile);
    if (pidAfterLock) {
      return { running: true, pid: pidAfterLock };
    }

    const hpCfgPath = process.env.HP_CFG_PATH || path.join(contractDir, "cfg", "hp.cfg");
    const hpCfg = readJsonSafe(hpCfgPath, null);
    const pubkey = String(hpCfg?.node?.public_key || "").trim().toLowerCase();
    if (!pubkey) {
      return { error: "missing_local_node_pubkey", hpCfgPath };
    }

    const clusterSpec = readJsonSafe(clusterNodesPath, null);
    const nodeSpec = clusterSpec?.nodesByPubkey?.[pubkey];
    if (!nodeSpec) {
      return { error: "pubkey_not_in_cluster_nodes", pubkey };
    }

    const daemonEntry = path.join(runtimeDir, "container", "bootstrap-bundle-daemon.mjs");
    const archivePath = path.join(bundleDir, "runtime-payload.tar.gz");
    if (!fs.existsSync(daemonEntry) && fs.existsSync(archivePath)) {
      execFileSync("tar", ["-xzf", archivePath, "-C", runtimeDir], { stdio: "pipe" });
    }

    const clusterMeta = {
      bootstrappedAt: clusterSpec.bootstrappedAt || new Date().toISOString(),
      contractId: clusterSpec.contractId,
      deploymentMode: clusterSpec.deploymentMode,
      unl: clusterSpec.unl || [],
      knownPeers: nodeSpec.knownPeers || [],
      peerHttpUrls: nodeSpec.peerHttpUrls || [],
    };

    const nodeEnv = {
      gpTcpPort1: Number(nodeSpec.gpTcpPort1),
      nodeLabel: nodeSpec.nodeLabel,
      ownerPubkey: clusterSpec.ownerPubkey,
      bitcoinNetwork: clusterSpec.bitcoinNetwork || "signet",
      bitcoinRequireFullSync: clusterSpec.bitcoinRequireFullSync !== false,
      bitcoinAssumeValid: Boolean(clusterSpec.bitcoinAssumeValid),
      meshConfig: clusterSpec.meshConfig,
      appBundleSource: clusterSpec.appBundleSource || "",
      clusterMeta,
      binsUrl: clusterSpec.binsUrl,
      binsSha256: clusterSpec.binsSha256,
    };

    writeAtomic(path.join(runtimeDir, "node-env.json"), JSON.stringify(nodeEnv, null, 2), 0o644);
    if (nodeEnv.meshConfig) {
      writeAtomic(path.join(meshDir, "mesh.json"), JSON.stringify(nodeEnv.meshConfig, null, 2), 0o664);
    }
    if (typeof nodeEnv.appBundleSource === "string" && nodeEnv.appBundleSource.trim().length > 0) {
      writeAtomic(path.join(meshDir, "custom-app.cjs"), nodeEnv.appBundleSource, 0o664);
    }
    writeAtomic(path.join(meshDir, "cluster-ready.json"), JSON.stringify(clusterMeta, null, 2), 0o664);

    if (!spawnDaemon) {
      return { prepared: true, pubkey, nodeLabel: nodeEnv.nodeLabel };
    }

    const logFd = fs.openSync(path.join(logsDir, "bootstrap.log"), "a");
    try {
      const child = spawn(process.execPath, [daemonEntry, contractDir], {
        cwd: runtimeDir,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
      writeAtomic(pidFile, `${child.pid}\n`, 0o644);
      child.unref();
      return { started: true, pid: child.pid, pubkey, nodeLabel: nodeEnv.nodeLabel };
    } finally {
      fs.closeSync(logFd);
    }
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const res = ensureBundleDaemon();
  if (res.error) {
    console.error(JSON.stringify(res));
    process.exit(1);
  }
  console.log(JSON.stringify(res));
}

module.exports = {
  ensureBundleDaemon,
  isDaemonPidAlive,
};
