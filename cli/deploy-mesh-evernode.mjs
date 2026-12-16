#!/usr/bin/env node
/**
 * Evernode Mainnet N-Host HotPocket BFT Sovereign Mesh Deployer.
 *
 * Supports:
 *   1. `public`  — Auto-discovers N qualifying Evernode Mainnet hosts with configurable
 *                  network/infrastructure diversity guards:
 *                  - distinctIpRequired, distinctSubnet16Required, distinctRootDomainRequired, distinctAsnRequired
 *                  - BGP ASN & provider lookup via Team Cymru DNS (`origin.asn.cymru.com`)
 *   2. `pinned`  — Sovereign Consortium / Bring-Your-Own-Hosts mode: strictly verifies and deploys
 *                  ONLY to the exact N Xahau host addresses specified in `pinnedHosts` / `--hosts`.
 *                  NEVER silently substitutes an unpinned public host.
 *   3. Multi-registry Sashimono compatibility:
 *                  - Docker Hub images (`<user>/<repo>:<tag>` or `docker.io/...`) unlock Sashimono >= 1.0.0
 *                    (3,898+ active hosts across diverse operators & ASNs).
 *                  - Custom registries (`ghcr.io/...`) automatically require Sashimono >= 1.0.1.
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import evernode from "evernode-js-client";
import HotPocket from "hotpocket-js-client";
import {
  DEFAULT_PORTABLE_BINS_SHA256,
  DEFAULT_PORTABLE_BINS_URL,
} from "../container/bootstrap-bundle-daemon.mjs";
import { canonicalJson, generateHpKeypair, signWithHpKey } from "../container/crypto-primitives.mjs";
import { DEFAULT_MESH_CONFIG, validateMeshConfig } from "../sdk/index.mjs";

const require = createRequire(import.meta.url);
const BSON = require("bson");
const { buildZipBuffer, collectDirEntries } = require("../sdk/zip-builder.cjs");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_EVERNODE_BASE_IMAGE = "evernode/sashimono:hp.latest-ubt.20.04-njs.20";

export function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      if (eq !== -1) {
        args[t.slice(2, eq)] = t.slice(eq + 1);
      } else {
        const k = t.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) args[k] = true;
        else {
          args[k] = next;
          i++;
        }
      }
    }
  }
  return args;
}

export function isDockerHubImage(imageRef) {
  const clean = String(imageRef || "").trim();
  if (!clean) return false;
  if (clean.startsWith("docker.io/")) return true;
  const firstSlash = clean.indexOf("/");
  if (firstSlash === -1) return true;
  const firstPart = clean.slice(0, firstSlash);
  return !firstPart.includes(".") && !firstPart.includes(":") && firstPart !== "localhost";
}

export function normalizeImageForHost(imageRef, hostVersion) {
  const clean = String(imageRef || "").trim();
  // Sashimono v1.0.0 pulls Docker Hub images cleanly using `<namespace>/<repo>:<tag>` without `docker.io/` prefix
  if (compareSemver(hostVersion, "1.0.1") < 0 && clean.startsWith("docker.io/")) {
    return clean.slice("docker.io/".length);
  }
  return clean;
}

function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

function extractRootDomain(domain) {
  const clean = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  return parts.slice(-2).join(".");
}

function computeSpecs(host) {
  const maxInstances = Math.max(1, Number(host.maxInstances || 1));
  const activeInstances = Number(host.activeInstances || 0);
  return {
    availableSlots: Math.max(0, maxInstances - activeInstances),
    ramPerInstanceMb: Math.floor(Number(host.ramMb || 0) / maxInstances),
    diskPerInstanceMb: Math.floor(Number(host.diskMb || 0) / maxInstances),
    cpuPerInstance: Number((Number(host.cpuCount || 0) / maxInstances).toFixed(2)),
    cpuModel: String(host.cpuModelName || "unknown").trim(),
    leaseAmountEvr: Number(host.leaseAmount || 0),
    reputation: Number(host.hostReputation || 0),
    registrationLedger: Number(host.registrationLedger || 0),
  };
}

export async function lookupIpAsnCymru(ipv4) {
  try {
    const parts = String(ipv4 || "").trim().split(".");
    if (parts.length !== 4) return { asn: null, prefix: null, asnOrg: "unknown" };
    const rev = parts.slice().reverse().join(".");
    const originTxt = await dns.resolveTxt(`${rev}.origin.asn.cymru.com`);
    const originLine = originTxt?.[0]?.join("") || "";
    const fields = originLine.split("|").map((s) => s.trim());
    const asn = fields[0] ? `AS${fields[0].split(/\s+/)[0]}` : null;
    const prefix = fields[1] || null;
    let asnOrg = "unknown";
    if (asn) {
      const orgTxt = await dns.resolveTxt(`${asn}.asn.cymru.com`).catch(() => []);
      const orgFields = (orgTxt?.[0]?.join("") || "").split("|").map((s) => s.trim());
      if (orgFields[4]) asnOrg = orgFields[4];
    }
    return { asn, prefix, asnOrg };
  } catch {
    return { asn: null, prefix: null, asnOrg: "unknown" };
  }
}

function resolveAppBundleSource(meshConfig, configDir) {
  const entry = meshConfig?.app?.entry;
  if (!entry) return null;
  const candidates = [path.resolve(configDir, entry), path.resolve(REPO_ROOT, entry)];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return { path: p, source: fs.readFileSync(p, "utf8") };
    }
  }
  return null;
}

export function ensureBundleDependencies() {
  for (const [sub, checkPkg] of [
    ["contract", "hotpocket-nodejs-contract"],
    ["container", "hotpocket-js-client"],
  ]) {
    const dir = path.join(REPO_ROOT, sub);
    const modDir = path.join(dir, "node_modules", checkPkg);
    if (!fs.existsSync(modDir)) {
      console.log(`Installing production dependencies in ${sub}/ for Native Bundle Mode...`);
      execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], {
        cwd: dir,
        stdio: "inherit",
      });
    }
  }
}

export function buildRuntimePayloadTarGz() {
  const tmpArchive = path.join("/tmp", `sovereign-mesh-runtime-${process.pid}-${Date.now()}.tar.gz`);
  try {
    execFileSync(
      "tar",
      ["-czf", tmpArchive, "-C", REPO_ROOT, "container", "contract/crypto.cjs", "sdk", "adapters", "examples", "mesh.json"],
      { stdio: "pipe" }
    );
    return fs.readFileSync(tmpArchive);
  } finally {
    fs.rmSync(tmpArchive, { force: true });
  }
}

export function buildNativeNodeBundleZip({
  meshConfig,
  appBundleSource = "",
  unl,
  knownPeers,
  peerHttpUrls,
  contractId,
  ownerPublicKey,
  nodeLabel,
  gpTcpPort1,
  deploymentMode,
  runtimePayloadTarGz,
  binsUrl = DEFAULT_PORTABLE_BINS_URL,
  binsSha256 = DEFAULT_PORTABLE_BINS_SHA256,
}) {
  const entries = [
    ...collectDirEntries(path.join(REPO_ROOT, "contract"), "contract"),
    ...collectDirEntries(path.join(REPO_ROOT, "sdk"), "sdk"),
    ...collectDirEntries(path.join(REPO_ROOT, "adapters"), "adapters"),
  ];

  const hpCfgOverride = {
    contract: {
      bin_path: "/usr/bin/node",
      bin_args: "contract/index.js",
      version: "2.2.0",
      max_input_ledger_offset: 10,
      unl,
      consensus: {
        mode: "private",
        roundtime: Number(meshConfig.consensus.roundtimeMs || 2000),
        stage_slice: 25,
        threshold: Number(meshConfig.consensus.threshold || 80),
      },
      npl: { mode: "private" },
    },
    mesh: {
      known_peers: knownPeers,
    },
  };

  const nodeEnv = {
    gpTcpPort1: Number(gpTcpPort1),
    nodeLabel,
    ownerPubkey: ownerPublicKey,
    bitcoinNetwork: meshConfig.deployment.bitcoinNetwork || "signet",
    bitcoinRequireFullSync: meshConfig.chainOptions?.bitcoin?.requireFullSync !== false,
    bitcoinAssumeValid:
      typeof meshConfig.chainOptions?.bitcoin?.assumeValid === "boolean"
        ? meshConfig.chainOptions.bitcoin.assumeValid
        : (meshConfig.deployment.bitcoinNetwork || "signet") === "mainnet",
    meshConfig,
    appBundleSource: appBundleSource || "",
    clusterMeta: {
      bootstrappedAt: new Date().toISOString(),
      contractId,
      deploymentMode,
      unl,
      knownPeers,
      peerHttpUrls,
    },
    binsUrl,
    binsSha256,
  };

  const installSh = [
    "#!/bin/bash",
    "set -e",
    "mkdir -p /contract/sovereign-mesh /contract/mesh/logs",
    "mv -f ./node-env.json /contract/sovereign-mesh/node-env.json",
    "tar -xzf ./runtime-payload.tar.gz -C /contract/sovereign-mesh",
    "rm -f ./runtime-payload.tar.gz",
    "setsid /usr/bin/node /contract/sovereign-mesh/container/bootstrap-bundle-daemon.mjs >>/contract/mesh/logs/bootstrap.log 2>&1 </dev/null &",
    "exit 0",
    "",
  ].join("\n");

  entries.push(
    { name: "hp.cfg.override", data: Buffer.from(JSON.stringify(hpCfgOverride, null, 2), "utf8"), mode: 0o644 },
    { name: "node-env.json", data: Buffer.from(JSON.stringify(nodeEnv, null, 2), "utf8"), mode: 0o644 },
    { name: "runtime-payload.tar.gz", data: runtimePayloadTarGz, mode: 0o644 },
    { name: "install.sh", data: Buffer.from(installSh, "utf8"), mode: 0o755 }
  );

  return buildZipBuffer(entries);
}

export function buildNativeClusterBundleZip({
  nodes,
  meshConfig,
  appBundleSource = "",
  unl,
  contractId,
  ownerPublicKey,
  deploymentMode,
  runtimePayloadTarGz,
  binsUrl = DEFAULT_PORTABLE_BINS_URL,
  binsSha256 = DEFAULT_PORTABLE_BINS_SHA256,
}) {
  const entries = [
    ...collectDirEntries(path.join(REPO_ROOT, "contract"), "contract"),
    ...collectDirEntries(path.join(REPO_ROOT, "sdk"), "sdk"),
    ...collectDirEntries(path.join(REPO_ROOT, "adapters"), "adapters"),
  ];

  // Uploaded to Primary Node 1, so mesh.known_peers lists follower nodes (2..N) without self-dialing Node 1.
  // Phase A keeps contract.unl = [primaryNodePubkey] so followers finish hpfs /state sync cleanly without
  // outvoting Node 1; Phase A.5 syncs full K_N peer mesh; Phase B/C expands UNL to all N keys and locks 80% BFT.
  const primaryPeerList = nodes.slice(1).map((o) => `${o.ip || o.domain}:${o.peerPort}`);
  const primaryOnlyUnl = [String(nodes[0].nodePublicKey).trim().toLowerCase()];
  const hpCfgOverride = {
    contract: {
      bin_path: "/usr/bin/node",
      bin_args: "contract/index.js",
      version: "2.2.0",
      max_input_ledger_offset: 10,
      unl: primaryOnlyUnl,
      consensus: {
        mode: "public",
        roundtime: Number(meshConfig.consensus.roundtimeMs || 4000),
        stage_slice: 25,
        threshold: Number(meshConfig.consensus.threshold || 80),
      },
      npl: { mode: "public" },
    },
    ...(primaryPeerList.length > 0 ? { mesh: { known_peers: primaryPeerList } } : {}),
  };

  const nodesByPubkey = {};
  for (const n of nodes) {
    const pk = String(n.nodePublicKey || "").trim().toLowerCase();
    nodesByPubkey[pk] = {
      index: n.index,
      gpTcpPort1: Number(n.gpTcpPort1),
      nodeLabel: `${meshConfig.name}-${n.index}`,
      knownPeers: nodes
        .filter((o) => o.index !== n.index)
        .map((o) => `${o.ip || o.domain}:${o.peerPort}`),
      peerHttpUrls: nodes.filter((o) => o.index !== n.index).map((o) => o.httpBase),
    };
  }

  const clusterNodesManifest = {
    bootstrappedAt: new Date().toISOString(),
    contractId,
    deploymentMode,
    ownerPubkey: String(ownerPublicKey || "").toLowerCase(),
    unl,
    bitcoinNetwork: meshConfig.deployment.bitcoinNetwork || "signet",
    bitcoinRequireFullSync: meshConfig.chainOptions?.bitcoin?.requireFullSync !== false,
    bitcoinAssumeValid:
      typeof meshConfig.chainOptions?.bitcoin?.assumeValid === "boolean"
        ? meshConfig.chainOptions.bitcoin.assumeValid
        : (meshConfig.deployment.bitcoinNetwork || "signet") === "mainnet",
    meshConfig,
    appBundleSource: appBundleSource || "",
    binsUrl,
    binsSha256,
    nodesByPubkey,
  };

  // install.sh executes on Primary Node 1 during post_exec.sh; Follower Nodes 2..N receive
  // .sovereign-mesh-bundle/* via HotPocket hpfs state sync and self-launch on their first contract tick.
  const installSh = [
    "#!/bin/bash",
    "set -e",
    "/usr/bin/node ./contract/ensure-bundle-daemon.cjs",
    "exit 0",
    "",
  ].join("\n");

  entries.push(
    { name: "hp.cfg.override", data: Buffer.from(JSON.stringify(hpCfgOverride, null, 2), "utf8"), mode: 0o644 },
    {
      name: ".sovereign-mesh-bundle/cluster-nodes.json",
      data: Buffer.from(JSON.stringify(clusterNodesManifest, null, 2), "utf8"),
      mode: 0o644,
    },
    { name: ".sovereign-mesh-bundle/runtime-payload.tar.gz", data: runtimePayloadTarGz, mode: 0o644 },
    { name: "install.sh", data: Buffer.from(installSh, "utf8"), mode: 0o755 }
  );

  return buildZipBuffer(entries);
}

function checkTcpPort(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port: Number(port), timeout: timeoutMs }, () => {
      sock.destroy();
      resolve({ ok: true });
    });
    sock.on("error", (err) => {
      sock.destroy();
      resolve({ ok: false, error: err?.code || err?.message || "tcp_error" });
    });
    sock.on("timeout", () => {
      sock.destroy();
      resolve({ ok: false, error: "TIMEOUT" });
    });
  });
}

async function checkHostPortsReachable(host, ports, { retries = 2, delayMs = 2000, timeoutMs = 5000 } = {}) {
  let lastResults = [];
  for (let attempt = 1; attempt <= retries; attempt++) {
    lastResults = await Promise.all(
      ports.map(async (p) => ({ port: Number(p), ...(await checkTcpPort(host, p, timeoutMs)) }))
    );
    if (lastResults.every((r) => r.ok)) {
      return { ok: true, results: lastResults };
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return { ok: false, results: lastResults };
}

async function sendReadSyncPeers(node, timeoutMs = 6000) {
  let hpc = null;
  try {
    HotPocket.setLogLevel(1);
    const k = await HotPocket.generateKeys();
    hpc = await HotPocket.createClient([`wss://${node.domain}:${node.userPort}`], k, {
      protocol: HotPocket.protocols.json,
      connectionTimeoutMs: timeoutMs,
    });
    if (!(await hpc.connect())) return { ok: false, error: "connect_failed" };
    const resp = await Promise.race([
      hpc.submitContractReadRequest(JSON.stringify({ cmd: "sync_peers" })),
      new Promise((r) => setTimeout(() => r({ ok: false, error: "timeout" }), timeoutMs)),
    ]);
    return typeof resp === "string" ? JSON.parse(resp) : resp || { ok: false };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (hpc) await hpc.close().catch(() => {});
  }
}

function peerListMatchesNode(peerList, targetNode) {
  if (!Array.isArray(peerList) || !targetNode) return false;
  const port = Number(targetNode.peerPort);
  const targets = new Set(
    [
      targetNode.ip ? `${String(targetNode.ip).trim().toLowerCase()}:${port}` : "",
      targetNode.domain ? `${String(targetNode.domain).trim().toLowerCase()}:${port}` : "",
    ].filter(Boolean)
  );
  return peerList.some((p) => targets.has(String(p || "").trim().toLowerCase()));
}

export function computeBidirectionalPeerDegrees(nodes, peerListsByIndex) {
  const endpointToIndex = new Map();
  for (const n of nodes || []) {
    const idx = Number(n.index);
    const port = Number(n.peerPort);
    if (n.ip && port) endpointToIndex.set(`${String(n.ip).trim().toLowerCase()}:${port}`, idx);
    if (n.domain && port) endpointToIndex.set(`${String(n.domain).trim().toLowerCase()}:${port}`, idx);
  }
  const edges = new Set();
  const adj = new Map();
  for (const n of nodes || []) adj.set(Number(n.index), new Set());

  for (const [rawIdx, list] of Object.entries(peerListsByIndex || {})) {
    const idx = Number(rawIdx);
    if (!adj.has(idx)) continue;
    for (const rawPeer of Array.isArray(list) ? list : []) {
      const targetIdx = endpointToIndex.get(String(rawPeer || "").trim().toLowerCase());
      if (targetIdx === undefined || targetIdx === idx) continue;
      const a = Math.min(idx, targetIdx);
      const b = Math.max(idx, targetIdx);
      edges.add(`${a}-${b}`);
      adj.get(idx).add(targetIdx);
      adj.get(targetIdx).add(idx);
    }
  }

  const degreesByIndex = {};
  for (const [idx, set] of adj.entries()) {
    degreesByIndex[idx] = set.size;
  }
  const n = (nodes || []).length;
  return {
    edgeCount: edges.size,
    maxEdges: (n * Math.max(0, n - 1)) / 2,
    degreesByIndex,
  };
}

async function queryBootstrapNodeStatus({ serverUrl, nodePubkey, timeoutMs = 8000 }) {
  HotPocket.setLogLevel(1);
  const ephemeralKeys = await HotPocket.generateKeys();
  const hpc = await HotPocket.createClient([serverUrl], ephemeralKeys, {
    protocol: HotPocket.protocols.bson,
    connectionTimeoutMs: timeoutMs,
    ...(nodePubkey ? { trustedServerKeys: [nodePubkey] } : {}),
  });
  const connected = await hpc.connect();
  if (!connected) return null;
  try {
    const st = await hpc.getStatus();
    if (!st) return null;
    const hashHex = Buffer.isBuffer(st.ledgerHash)
      ? st.ledgerHash.toString("hex")
      : typeof st.ledgerHash === "string"
      ? st.ledgerHash
      : "";
    const peerList = Array.isArray(st.peers) ? st.peers.map((p) => String(p).trim()).filter(Boolean) : [];
    return {
      ledgerSeqNo: Number(st.ledgerSeqNo || 0),
      ledgerHash: hashHex,
      peersCount: peerList.length,
      peerList,
      unlCount: Array.isArray(st.currentUnl) ? st.currentUnl.length : 0,
      voteStatus: String(st.voteStatus || "unknown"),
    };
  } finally {
    await hpc.close().catch(() => {});
  }
}

async function waitForGenesisSync({ nodes, timeoutMs = 60000 }) {
  const primaryPubkey = nodes[0]?.nodePublicKey;
  console.log(
    `\nVerifying Primary-Follower Genesis sync across ${nodes.length} Evernode hosts (primary=${primaryPubkey?.slice(0, 14)}...)...`
  );
  const deadline = Date.now() + timeoutMs;
  let lastChecks = [];
  while (Date.now() < deadline) {
    lastChecks = await Promise.all(
      nodes.map(async (n) => {
        try {
          const st = await queryBootstrapNodeStatus({
            serverUrl: `wss://${n.domain}:${n.userPort}`,
            nodePubkey: n.nodePublicKey,
            timeoutMs: 8000,
          });
          return { idx: n.index, ok: Boolean(st), ...(st || {}) };
        } catch {
          return { idx: n.index, ok: false, ledgerSeqNo: 0, peersCount: 0 };
        }
      })
    );
    console.log(
      `  [genesis-sync] ${lastChecks
        .map((c) =>
          c.ok
            ? `n${c.idx}:LCL#${c.ledgerSeqNo}(peers=${c.peersCount},vote=${c.voteStatus})`
            : `n${c.idx}:connecting`
        )
        .join(" | ")}`
    );
    const allSynced =
      lastChecks.every((c) => c.ok && c.ledgerSeqNo >= 2 && c.voteStatus === "synced") &&
      (nodes.length === 1 || lastChecks.slice(1).every((c) => c.peersCount >= 1));
    if (allSynced) {
      // Avoid uploading right on a 100-ledger primary shard rollover boundary (last_primary_shard_id changes on multiples of 100)
      const primaryLcl = lastChecks[0].ledgerSeqNo;
      const mod100 = primaryLcl % 100;
      if (mod100 >= 93 || mod100 <= 2) {
        console.log(
          `  [genesis-sync] Primary LCL #${primaryLcl} is near 100-ledger shard boundary (mod=${mod100}); waiting 16s to cross cleanly...`
        );
        await new Promise((r) => setTimeout(r, 16000));
        continue;
      }
      // Allow 4s for final peer mesh stabilization before single atomic upload
      await new Promise((r) => setTimeout(r, 4000));
      return lastChecks;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  const syncedFollowers = lastChecks.slice(1).filter((c) => c.ok && c.ledgerSeqNo >= 1).length;
  if (syncedFollowers < nodes.length - 1) {
    throw new Error(
      `Follower nodes did not sync to Primary Node 1 within ${Math.round(timeoutMs / 1000)}s: ` +
        JSON.stringify(lastChecks)
    );
  }
  return lastChecks;
}

async function uploadBundleToBootstrapContract({
  serverUrl,
  contractId,
  primaryNodePubkey,
  ownerPrivateKeyHex,
  zipBuffer,
  timeoutMs = 45000,
}) {
  HotPocket.setLogLevel(1);
  const hpKeys = await HotPocket.generateKeys(ownerPrivateKeyHex);
  const hpc = await HotPocket.createClient([serverUrl], hpKeys, {
    protocol: HotPocket.protocols.bson,
    connectionTimeoutMs: 15000,
    ...(contractId ? { contractId } : {}),
    ...(primaryNodePubkey ? { trustedServerKeys: [primaryNodePubkey] } : {}),
  });
  const connected = await hpc.connect();
  if (!connected) {
    throw new Error(`Could not connect to HotPocket bootstrap contract at ${serverUrl}`);
  }
  try {
    return await new Promise(async (resolve, reject) => {
      let settled = false;
      let accepted = false;
      let postAcceptTimer = null;

      const cleanup = () => {
        clearTimeout(timer);
        if (postAcceptTimer) clearTimeout(postAcceptTimer);
        hpc.removeListener?.(HotPocket.events.contractOutput, onOut);
        hpc.removeListener?.(HotPocket.events.unlChange, onUnlChange);
      };
      const doneResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };
      const doneReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        doneReject(new Error(`Timed out waiting for bootstrap uploadResult from ${serverUrl}`));
      }, timeoutMs);

      const onUnlChange = () => {
        if (accepted) {
          doneResolve({
            type: "uploadResult",
            status: "ok",
            message: "unl_changed_after_accept",
          });
        }
      };

      const onOut = (r) => {
        for (const rawOut of r.outputs || []) {
          try {
            const parsed =
              Buffer.isBuffer(rawOut) || rawOut instanceof Uint8Array
                ? BSON.deserialize(rawOut)
                : rawOut;
            if (parsed && parsed.type === "uploadResult") {
              if (parsed.status === "ok") {
                doneResolve(parsed);
              } else {
                doneReject(new Error(`Bootstrap upload failed (${serverUrl}): ${JSON.stringify(parsed)}`));
              }
              return;
            }
          } catch {
            // ignore non-BSON output
          }
        }
      };

      hpc.on(HotPocket.events.contractOutput, onOut);
      hpc.on(HotPocket.events.unlChange, onUnlChange);
      try {
        const bsonPayload = Buffer.from(
          BSON.serialize({
            type: "upload",
            content: new BSON.Binary(zipBuffer),
          })
        );
        const input = await hpc.submitContractInput(bsonPayload, null, 10, true);
        const status = await input.submissionStatus;
        if (status?.status !== "accepted") {
          doneReject(new Error(`Bootstrap upload rejected (${serverUrl}): ${JSON.stringify(status)}`));
          return;
        }
        accepted = true;
        // When patch.cfg upgrades UNL 1->N, hpcore may emit unl_change before client verifies the 1-signer
        // uploadResult. If accepted and still waiting after 15s, hand off cleanly to /health verification.
        postAcceptTimer = setTimeout(() => {
          doneResolve({
            type: "uploadResult",
            status: "accepted_transitioning",
            message: "accepted_post_exec_in_progress",
          });
        }, 15000);
      } catch (err) {
        doneReject(err);
      }
    });
  } finally {
    await hpc.close().catch(() => {});
  }
}

async function safeExtendLease(tenant, hostAddress, extraMoments, leaseAmountEvr, instanceName) {
  const rawProduct = String(extraMoments * leaseAmountEvr);
  const hasFloatDust = rawProduct.includes("e-") || (rawProduct.split(".")[1] || "").length > 10;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (!hasFloatDust) {
        return await tenant.extendLease(hostAddress, extraMoments, instanceName);
      }
      // Work around upstream evernode-js-client IEEE-754 float dust (e.g. 5 * 0.00007 = 0.00034999999999999994)
      const exactAmount = Number((extraMoments * leaseAmountEvr).toFixed(8));
      const minLedgerIndex = tenant.xrplApi.ledgerIndex;
      const tx = await tenant.extendLeaseSubmit(hostAddress, exactAmount, instanceName);
      const res = await tenant.watchExtendResponse(tx, minLedgerIndex);
      if (!Number.isFinite(Number(res?.expiryMoment)) || Number(res.expiryMoment) <= 0) {
        throw new Error(`Invalid extendLease expiryMoment: ${JSON.stringify(res)}`);
      }
      return res;
    } catch (err) {
      lastErr = err;
      const errStr = err?.message || (typeof err === "object" ? JSON.stringify(err) : String(err));
      console.warn(`  [WARN] extendLease attempt ${attempt}/3 failed on ${hostAddress}: ${errStr}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 4000));
    }
  }
  throw lastErr;
}

async function uploadAndWaitBundleCluster({
  nodes,
  unl,
  meshConfig,
  appBundle,
  sharedContractId,
  ownerKeys,
  mode,
  binsUrl,
  binsSha256,
  resumeOnly = false,
}) {
  const primary = nodes[0];
  const wsUrl = `wss://${primary.domain}:${primary.userPort}`;
  const targetThreshold = Number(meshConfig.consensus.threshold || 80);

  let skipUploadAndPhaseA = false;
  if (resumeOnly) {
    const healthChecks = await Promise.all(
      nodes.map(async (n) => {
        try {
          const resp = await fetch(`${n.httpBase}/health`, { signal: AbortSignal.timeout(5000) });
          return resp.ok;
        } catch {
          return false;
        }
      })
    );
    if (healthChecks.every(Boolean)) {
      skipUploadAndPhaseA = true;
      console.log(
        `\n[Resume Mode] All ${nodes.length}/${nodes.length} Sovereign Mesh supervisors are already HTTP 200; skipping Genesis/bundle upload and proceeding to Phase A.5 -> B -> C (0 EVR spent).`
      );
    }
  }

  if (!skipUploadAndPhaseA) {
    ensureBundleDependencies();
    await waitForGenesisSync({ nodes, timeoutMs: 60000 });

    console.log(
      `\nBuilding & uploading ONE deterministic Sovereign Mesh v2.2 cluster bundle to Primary Node 1 ` +
        `(${meshConfig.consensus.threshold}% threshold, UNL=${unl.length}, hpfs-replicated to all ${nodes.length} hosts)...`
    );
    const runtimePayloadTarGz = buildRuntimePayloadTarGz();
    console.log(`  Built shared runtime-payload.tar.gz (${(runtimePayloadTarGz.length / 1024).toFixed(1)} KB)`);

    const zipBuf = buildNativeClusterBundleZip({
      nodes,
      meshConfig,
      appBundleSource: appBundle?.source || "",
      unl,
      contractId: sharedContractId,
      ownerPublicKey: ownerKeys.publicKeyHex,
      deploymentMode: mode,
      runtimePayloadTarGz,
      binsUrl,
      binsSha256,
    });

    console.log(
      `  Uploading atomic cluster bundle.zip (${(zipBuf.length / 1024).toFixed(1)} KB) to primary node-1 (${wsUrl})...`
    );

    let uploaded = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const upRes = await uploadBundleToBootstrapContract({
          serverUrl: wsUrl,
          contractId: sharedContractId,
          primaryNodePubkey: primary.nodePublicKey,
          ownerPrivateKeyHex: ownerKeys.privateKeyHex,
          zipBuffer: zipBuf,
        });
        console.log(`    primary node-1 response: ${JSON.stringify(upRes)}`);
        if (upRes.status === "ok" || upRes.status === "accepted_transitioning") {
          uploaded = true;
          break;
        }
      } catch (err) {
        const errStr = err?.message || (typeof err === "object" ? JSON.stringify(err) : String(err));
        console.warn(`    primary node-1 upload attempt ${attempt}/3 failed: ${errStr}`);
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
    if (!uploaded) {
      throw new Error(`Failed uploading atomic cluster bundle to primary node-1 (${wsUrl})`);
    }

    // Phase A: Wait for all N hosts to hpfs-sync /state and boot their Sovereign Mesh HTTP supervisors
    console.log(
      `\n[Phase A] Waiting for all ${nodes.length} Evernode hosts to hpfs-sync /state and boot Sovereign Mesh supervisors...`
    );
    const phaseADeadline = Date.now() + 420000;
    let allSupervisorsUp = false;
    while (Date.now() < phaseADeadline) {
      const checks = await Promise.all(
        nodes.map(async (n) => {
          try {
            const resp = await fetch(`${n.httpBase}/health`, { signal: AbortSignal.timeout(4000) });
            if (resp.ok) {
              const h = await resp.json();
              return { idx: n.index, ok: true, lcl: Number(h.lclSeqNo || 0), unl: Number(h.unlSize || 0) };
            }
          } catch {
            // not booted yet
          }
          // Trigger contract/index.js (ensureBundleDaemon) via read-only status probe once hpfs finishes syncing /state
          try {
            HotPocket.setLogLevel(1);
            const k = await HotPocket.generateKeys();
            const hpc = await HotPocket.createClient([`wss://${n.domain}:${n.userPort}`], k, {
              protocol: HotPocket.protocols.json,
              connectionTimeoutMs: 5000,
            });
            if (await hpc.connect()) {
              await Promise.race([
                hpc.submitContractReadRequest(JSON.stringify({ cmd: "status" })),
                new Promise((r) => setTimeout(r, 3500)),
              ]);
            }
            await hpc.close().catch(() => {});
          } catch {
            // ignore while hpfs still syncing
          }
          return { idx: n.index, ok: false, lcl: 0, unl: 0 };
        })
      );
      console.log(
        `  [phase-A] ${checks.map((c) => (c.ok ? `n${c.idx}:HTTP200(LCL#${c.lcl},unl=${c.unl})` : `n${c.idx}:syncing`)).join(" | ")}`
      );
      if (checks.every((c) => c.ok)) {
        allSupervisorsUp = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (!allSupervisorsUp) {
      throw new Error(`Not all ${nodes.length} hosts booted Sovereign Mesh supervisors in Phase A within 420s.`);
    }
  }

  // Phase A.5: Push full K_N peer mesh via ctx.updatePeers (enabled by mesh.peer_discovery.enabled=false)
  // and verify the undirected bidirectional peer graph (since hpcore getStatus().peers omits inbound sessions).
  if (nodes.length > 1) {
    const requiredPeers = nodes.length - 1;
    const requiredQuorum = Math.ceil((targetThreshold / 100) * nodes.length);
    const minBiDegree = Math.max(1, requiredQuorum - 1);
    console.log(
      `\n[Phase A.5] Synchronizing bidirectional K_${nodes.length} HotPocket P2P peer mesh ` +
        `(target edges=${(nodes.length * requiredPeers) / 2}, min biDegree=${minBiDegree}/${requiredPeers} for ${targetThreshold}% quorum)...`
    );
    await Promise.all(nodes.map((n) => sendReadSyncPeers(n, 6000)));
    const phaseA5Start = Date.now();
    const meshDeadline = phaseA5Start + 45000;
    let lastResyncAt = phaseA5Start;
    let meshReady = false;
    let finalGraph = null;
    while (Date.now() < meshDeadline) {
      await new Promise((r) => setTimeout(r, 3000));
      const peerChecks = await Promise.all(
        nodes.map(async (n) => {
          const st = await queryBootstrapNodeStatus({
            serverUrl: `wss://${n.domain}:${n.userPort}`,
            nodePubkey: n.nodePublicKey,
            timeoutMs: 6000,
          }).catch(() => null);
          return {
            idx: n.index,
            node: n,
            ok: Boolean(st),
            peersCount: Number(st?.peersCount || 0),
            peerList: Array.isArray(st?.peerList) ? st.peerList : [],
            unlCount: Number(st?.unlCount || 0),
            lcl: Number(st?.ledgerSeqNo || 0),
          };
        })
      );
      const peerListsByIndex = Object.fromEntries(peerChecks.map((c) => [c.idx, c.peerList]));
      const graph = computeBidirectionalPeerDegrees(nodes, peerListsByIndex);
      finalGraph = graph;
      console.log(
        `  [phase-A.5] edges=${graph.edgeCount}/${graph.maxEdges} | ` +
          peerChecks
            .map((c) => `n${c.idx}:biDeg=${graph.degreesByIndex[c.idx] || 0}/${requiredPeers}(out=${c.peersCount},LCL#${c.lcl})`)
            .join(" | ")
      );
      const allConnected = peerChecks.every((c) => c.ok);
      const allFullK = allConnected && graph.edgeCount === graph.maxEdges;
      const requireFullK = targetThreshold >= 80 && nodes.length >= 5;
      const allQuorumComplete =
        allConnected && peerChecks.every((c) => (graph.degreesByIndex[c.idx] || 0) >= minBiDegree);
      if (allFullK || (!requireFullK && allQuorumComplete && Date.now() - phaseA5Start >= 18000)) {
        meshReady = true;
        break;
      }
      if (Date.now() - lastResyncAt >= 10000) {
        lastResyncAt = Date.now();
        await Promise.all(
          peerChecks.filter((c) => (graph.degreesByIndex[c.idx] || 0) < requiredPeers).map((c) => sendReadSyncPeers(c.node, 6000))
        );
      }
    }
    if (!meshReady) {
      throw new Error(
        `Not all ${nodes.length} hosts reached quorum-complete bidirectional peer mesh ` +
          `(min biDegree=${minBiDegree}, edges=${finalGraph?.edgeCount || 0}/${finalGraph?.maxEdges || 0}) in Phase A.5 within 45s.`
      );
    }
    console.log(
      `  Bidirectional peer mesh verified (edges=${finalGraph.edgeCount}/${finalGraph.maxEdges}, ` +
        `degrees=${JSON.stringify(finalGraph.degreesByIndex)})!`
    );
  }

  // Phase B: Submit owner-signed activate_cluster_unl to Primary Node 1 (skip if UNL already expanded to N)
  let primaryUnlCount = 1;
  if (nodes.length > 1) {
    const pSt = await queryBootstrapNodeStatus({
      serverUrl: wsUrl,
      nodePubkey: primary.nodePublicKey,
      timeoutMs: 8000,
    }).catch(() => null);
    primaryUnlCount = Number(pSt?.unlCount || 1);
  }
  if (nodes.length > 1 && primaryUnlCount < nodes.length) {
    const useMidLadder = nodes.length >= 4 && targetThreshold > 60;
    console.log(
      useMidLadder
        ? `\n[Phase B] Expanding HotPocket UNL 1 -> ${nodes.length} (20% catch-up -> 60% majority lock @ +8 -> ${targetThreshold}% BFT lock @ +20)...`
        : `\n[Phase B] Expanding HotPocket UNL 1 -> ${nodes.length} (tempThreshold=20% catch-up -> auto-locking ${targetThreshold}% BFT after 10 ledgers)...`
    );
    let activated = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let hpc = null;
      try {
        HotPocket.setLogLevel(1);
        const hpKeys = await HotPocket.generateKeys(ownerKeys.privateKeyHex);
        hpc = await HotPocket.createClient([wsUrl], hpKeys, {
          protocol: HotPocket.protocols.json,
          connectionTimeoutMs: 12000,
        });
        if (!(await hpc.connect())) {
          throw new Error(`Could not connect to ${wsUrl} for Phase B activation`);
        }
        const payload = {
          contractId: sharedContractId,
          unl,
          tempThreshold: 20,
          ...(useMidLadder ? { midThreshold: 60, midAfterLedgers: 8, finalizeAfterLedgers: 20 } : { finalizeAfterLedgers: 10 }),
          finalThreshold: targetThreshold,
          roundtime: Number(meshConfig.consensus.roundtimeMs || 4000),
          nonce: crypto.randomUUID(),
          timestamp: Date.now(),
        };
        const signature = signWithHpKey(canonicalJson(payload), ownerKeys.privateKeyHex);
        const reqStr = JSON.stringify({ cmd: "activate_cluster_unl", payload, signature });

        const actRes = await new Promise(async (resolve, reject) => {
          let done = false;
          let postAccept = null;
          const finish = (err, val) => {
            if (done) return;
            done = true;
            clearTimeout(hardTimer);
            if (postAccept) clearTimeout(postAccept);
            hpc.removeListener?.(HotPocket.events.contractOutput, onOut);
            hpc.removeListener?.(HotPocket.events.unlChange, onUnl);
            if (err) reject(err);
            else resolve(val);
          };
          const hardTimer = setTimeout(() => finish(new Error("Phase B activation timeout")), 30000);
          const onUnl = () => finish(null, { ok: true, via: "unlChange" });
          const onOut = (r) => {
            for (const o of r.outputs || []) {
              try {
                const parsed = typeof o === "string" ? JSON.parse(o) : o;
                if (parsed?.cmd === "activate_cluster_unl") {
                  if (parsed.ok) finish(null, parsed);
                  else finish(new Error(`activate_cluster_unl failed: ${JSON.stringify(parsed)}`));
                  return;
                }
              } catch {
                // ignore
              }
            }
          };
          hpc.on(HotPocket.events.contractOutput, onOut);
          hpc.on(HotPocket.events.unlChange, onUnl);
          try {
            const input = await hpc.submitContractInput(reqStr, null, 10, true);
            const st = await input.submissionStatus;
            if (st?.status !== "accepted") {
              finish(new Error(`activate_cluster_unl rejected: ${JSON.stringify(st)}`));
              return;
            }
            postAccept = setTimeout(() => finish(null, { ok: true, via: "accepted_transitioning" }), 12000);
          } catch (err) {
            finish(err);
          }
        });
        console.log(`  Phase B response: ${JSON.stringify(actRes)}`);
        activated = true;
        break;
      } catch (err) {
        const errStr = err?.message || (typeof err === "object" ? JSON.stringify(err) : String(err));
        console.warn(`  Phase B attempt ${attempt}/3 failed: ${errStr}`);
        await new Promise((r) => setTimeout(r, 4000));
      } finally {
        if (hpc) await hpc.close().catch(() => {});
      }
    }
    if (!activated) {
      throw new Error("Failed submitting Phase B activate_cluster_unl to Primary Node 1");
    }
  }

  // Phase C: Wait for all N hosts to converge on UNL=N, targetThreshold=80%, voteStatus=synced, and lockstep advancing LCL
  console.log(
    `\n[Phase C] Waiting for all ${nodes.length} Evernode hosts to converge at UNL=${nodes.length}, ` +
      `${targetThreshold}% BFT threshold, and lockstep advancing ledgers...`
  );
  const waitDeadline = Date.now() + 240000;
  let baselineLcl = null;
  let converged = false;
  while (Date.now() < waitDeadline) {
    const checks = await Promise.all(
      nodes.map(async (n) => {
        try {
          const resp = await fetch(`${n.httpBase}/api/status`, { signal: AbortSignal.timeout(5000) });
          if (!resp.ok) return { idx: n.index, ok: false };
          const st = await resp.json();
          const hp = st.hotpocket || {};
          const cons = st.consensus || {};
          return {
            idx: n.index,
            ok: true,
            lcl: Number(hp.lclSeqNo || 0),
            lclHash: String(hp.lclHash || "").slice(0, 10),
            unl: Array.isArray(hp.unl) ? hp.unl.length : 0,
            vote: String(hp.voteStatus || "unknown"),
            pendingFin: Boolean(cons.pendingThresholdFinalize),
            patchThr: Number(cons.activePatchThreshold || 0),
            quorum: Number(cons.quorum?.quorumChainsVerified || 0),
          };
        } catch {
          return { idx: n.index, ok: false };
        }
      })
    );
    console.log(
      `  [phase-C] ${checks
        .map((c) =>
          c.ok
            ? `n${c.idx}:LCL#${c.lcl}(${c.lclHash},unl=${c.unl},thr=${c.patchThr || "?"},vote=${c.vote},q=${c.quorum})`
            : `n${c.idx}:checking`
        )
        .join(" | ")}`
    );
    const allReady = checks.every(
      (c) =>
        c.ok &&
        c.unl === nodes.length &&
        c.vote === "synced" &&
        !c.pendingFin &&
        (nodes.length === 1 || c.patchThr === targetThreshold) &&
        c.lcl >= 5
    );
    if (allReady) {
      const minLcl = Math.min(...checks.map((c) => c.lcl));
      const maxLcl = Math.max(...checks.map((c) => c.lcl));
      if (baselineLcl === null) {
        baselineLcl = maxLcl;
      } else if (minLcl > baselineLcl && maxLcl - minLcl <= 2) {
        converged = true;
        console.log(
          `  [CONVERGED] All ${nodes.length}/${nodes.length} Evernode hosts reached UNL=${nodes.length} ` +
            `(${targetThreshold}% BFT locked) and are advancing ledgers in lockstep (LCL #${minLcl}..#${maxLcl})!`
        );
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (!converged) {
    throw new Error(
      `Cluster did not reach UNL=${nodes.length} (${targetThreshold}% BFT) with lockstep advancing LCL across all ${nodes.length} hosts within 180s.`
    );
  }
}

async function inspectHostFast(registry, xrplApi, hostRecord, { includeAsn = true } = {}) {
  const specs = computeSpecs(hostRecord);
  try {
    const info = hostRecord.domain ? null : await registry.getHostInfo(hostRecord.address).catch(() => null);
    const domain = String(hostRecord.domain || info?.domain || "").trim().toLowerCase();
    if (!domain) {
      return { ok: false, reason: "missing_domain", address: hostRecord.address, version: hostRecord.version, ...specs };
    }
    let ip = "";
    try {
      ip = (await dns.lookup(domain)).address;
    } catch {
      return { ok: false, reason: "dns_lookup_failed", address: hostRecord.address, domain, version: hostRecord.version, ...specs };
    }

    const objs = await xrplApi.getAccountObjects(hostRecord.address, { type: "uri_token" }).catch(() => []);
    const openOffers = (Array.isArray(objs) ? objs : []).filter((o) => o.Amount !== undefined && !o.Destination).length;
    if (openOffers === 0) {
      return {
        ok: false,
        reason: "no_open_lease_offers",
        address: hostRecord.address,
        domain,
        ip,
        country: hostRecord.countryCode || "--",
        version: hostRecord.version,
        openOffers: 0,
        ...specs,
      };
    }

    const slash16 = ip.split(".").slice(0, 2).join(".");
    const rootDomain = extractRootDomain(domain);
    const asnInfo = includeAsn ? await lookupIpAsnCymru(ip) : { asn: null, prefix: null, asnOrg: "skipped" };

    return {
      ok: true,
      address: hostRecord.address,
      domain,
      rootDomain,
      ip,
      slash16,
      asn: asnInfo.asn,
      asnPrefix: asnInfo.prefix,
      asnOrg: asnInfo.asnOrg,
      country: hostRecord.countryCode || "--",
      version: hostRecord.version,
      openOffers,
      ...specs,
    };
  } catch (err) {
    return {
      ok: false,
      reason: `host_probe_error: ${err.message}`,
      address: hostRecord.address,
      version: hostRecord.version,
      ...specs,
    };
  }
}

export async function deployMeshToEvernode(args = {}) {
  const configPath = args.config ? path.resolve(String(args.config)) : path.join(REPO_ROOT, "mesh.json");
  const configDir = path.dirname(configPath);
  const rawFromFile = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, "utf8"))
    : { ...DEFAULT_MESH_CONFIG };

  const mergedRaw = JSON.parse(JSON.stringify(rawFromFile));
  mergedRaw.deployment = mergedRaw.deployment || {};
  mergedRaw.consensus = mergedRaw.consensus || {};

  if (args.replicas !== undefined) mergedRaw.validators = Number(args.replicas);
  if (args.validators !== undefined) mergedRaw.validators = Number(args.validators);
  if (args.threshold !== undefined) mergedRaw.consensus.threshold = Number(args.threshold);
  if (args.roundtime !== undefined) mergedRaw.consensus.roundtimeMs = Number(args.roundtime);
  if (args.mode !== undefined) mergedRaw.deployment.mode = String(args.mode).trim().toLowerCase();
  if (args.hosts !== undefined) {
    const hostsList = String(args.hosts)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    mergedRaw.deployment.pinnedHosts = hostsList;
    if (!args.mode) mergedRaw.deployment.mode = "pinned";
    if (args.replicas === undefined && args.validators === undefined) {
      mergedRaw.validators = hostsList.length;
    }
  }
  if (args["min-rep"] !== undefined) mergedRaw.deployment.minReputation = Number(args["min-rep"]);
  if (args["max-fee"] !== undefined) mergedRaw.deployment.maxFeeEvr = Number(args["max-fee"]);
  if (args["min-ram"] !== undefined) mergedRaw.deployment.minRamMb = Number(args["min-ram"]);
  if (args["min-disk"] !== undefined) mergedRaw.deployment.minDiskMb = Number(args["min-disk"]);
  if (args["distinct-ip-required"]) mergedRaw.deployment.distinctIpRequired = true;
  if (args["distinct-subnet16-required"]) mergedRaw.deployment.distinctSubnet16Required = true;
  if (args["distinct-root-domain-required"]) mergedRaw.deployment.distinctRootDomainRequired = true;
  if (args["distinct-asn-required"]) mergedRaw.deployment.distinctAsnRequired = true;
  if (args["bitcoin-network"]) mergedRaw.deployment.bitcoinNetwork = String(args["bitcoin-network"]).trim().toLowerCase();

  const checked = validateMeshConfig(mergedRaw);
  if (!checked.valid) {
    throw new Error(`Invalid deployment manifest:\n  - ${checked.errors.join("\n  - ")}`);
  }
  const meshConfig = checked.config;
  const appBundle = resolveAppBundleSource(meshConfig, configDir);

  const replicas = meshConfig.validators;
  const mode = meshConfig.deployment.mode;
  const explicitImage = args.image ? String(args.image).trim() : "";
  const bundleMode = Boolean(
    args.bundle || args["no-docker-hub"] || !explicitImage || explicitImage === DEFAULT_EVERNODE_BASE_IMAGE
  );
  const image = bundleMode ? DEFAULT_EVERNODE_BASE_IMAGE : explicitImage;
  const dockerHubCompatible = isDockerHubImage(image);
  const minSashimonoVersion = dockerHubCompatible ? "1.0.0" : "1.0.1";
  const subdomainPrefix = String(args["subdomain-prefix"] || "").trim().toLowerCase();
  const moments = Math.max(1, Number(args.moments || 6));
  const dryRun = Boolean(args["dry-run"]);
  const outPath = path.resolve(String(args.output || args.out || ".evernode-mesh-cluster.json"));
  const binsUrl = String(args["bins-url"] || DEFAULT_PORTABLE_BINS_URL).trim();
  const binsSha256 = String(args["bins-sha256"] || DEFAULT_PORTABLE_BINS_SHA256).trim();

  if (args["upload-only"] || args["resume-cluster"]) {
    const resumeOnly = Boolean(args["resume-cluster"]);
    const rawFlag = resumeOnly ? args["resume-cluster"] : args["upload-only"];
    const existingPath = path.resolve(String(rawFlag === true ? outPath : rawFlag));
    const existing = JSON.parse(fs.readFileSync(existingPath, "utf8"));
    await uploadAndWaitBundleCluster({
      nodes: existing.nodes,
      unl: existing.unl,
      meshConfig,
      appBundle,
      sharedContractId: existing.contractId,
      ownerKeys: { publicKeyHex: existing.ownerPublicKey, privateKeyHex: existing.ownerPrivateKey },
      mode: existing.deploymentMode || mode,
      binsUrl,
      binsSha256,
      resumeOnly,
    });
    return existing;
  }

  let tenantAddress = String(args["tenant-address"] || process.env.EV_TENANT_ADDRESS || "").trim();
  let tenantSecret = String(args["tenant-secret"] || process.env.EV_TENANT_SECRET || "").trim();
  if ((!tenantAddress || !tenantSecret) && args["wallet-file"]) {
    const wf = path.resolve(String(args["wallet-file"]));
    const parsed = JSON.parse(fs.readFileSync(wf, "utf8"));
    tenantAddress = tenantAddress || String(parsed.address || "").trim();
    tenantSecret = tenantSecret || String(parsed.secret || "").trim();
  }
  if (!tenantAddress || (!dryRun && !tenantSecret)) {
    throw new Error("Missing tenant credentials. Pass --wallet-file <path> or set EV_TENANT_ADDRESS/EV_TENANT_SECRET.");
  }

  await evernode.Defaults.useNetwork("mainnet");
  const xrplApi = new evernode.XrplApi();
  evernode.Defaults.set({ xrplApi });
  await xrplApi.connect();

  const registry = await evernode.HookClientFactory.create(evernode.HookTypes.registry);
  await registry.connect();

  try {
    const accInfo = await xrplApi.getAccountInfo(tenantAddress);
    const xahBalance = Number(accInfo.Balance || 0) / 1_000_000;
    const ownerCount = Number(accInfo.OwnerCount || 0);
    const lines = await xrplApi.getTrustlines(tenantAddress).catch(() => []);
    const evrLine = (Array.isArray(lines) ? lines : []).find((l) => l.currency === "EVR");
    const evrBalance = Number(evrLine?.balance || 0);

    const allHosts = await registry.getAllHostsFromLedger(false);
    let selected = [];
    let backupDiversePool = [];

    if (mode === "pinned") {
      console.log(
        `[PINNED CONSORTIUM MODE] Strictly verifying ${replicas} pinned Evernode Mainnet host(s) ` +
          `(min Sashimono v${minSashimonoVersion} for "${image}", public fallback DISABLED)...`
      );
      const byAddress = new Map(allHosts.map((h) => [h.address, h]));
      const failures = [];

      for (const addr of meshConfig.deployment.pinnedHosts) {
        const rec = byAddress.get(addr);
        if (!rec) {
          failures.push({ address: addr, reason: "not_registered_on_evernode_mainnet" });
          continue;
        }
        if (!rec.active) {
          failures.push({ address: addr, reason: "host_inactive" });
          continue;
        }
        if (compareSemver(rec.version, minSashimonoVersion) < 0) {
          failures.push({ address: addr, reason: `sashimono_version_too_old (${rec.version} < ${minSashimonoVersion})` });
          continue;
        }
        const inspected = await inspectHostFast(registry, xrplApi, rec, { includeAsn: true });
        if (!inspected.ok) {
          failures.push({ address: addr, reason: inspected.reason, domain: inspected.domain || null });
          continue;
        }
        selected.push(inspected);
      }

      if (failures.length > 0) {
        console.error("\nPinned host pre-flight verification FAILED (refusing to substitute unpinned hosts):");
        for (const f of failures) {
          console.error(`  [FAIL] ${f.address}${f.domain ? ` (${f.domain})` : ""} -> ${f.reason}`);
        }
        throw new Error(
          `Pinned consortium verification failed for ${failures.length}/${replicas} host(s): ${failures
            .map((f) => `${f.address} (${f.reason})`)
            .join(", ")}`
        );
      }
    } else {
      const {
        minRamMb,
        minDiskMb,
        minReputation,
        maxFeeEvr,
        distinctIpRequired,
        distinctSubnet16Required,
        distinctRootDomainRequired,
        distinctAsnRequired,
      } = meshConfig.deployment;
      const strictDiversity = Boolean(
        distinctIpRequired || distinctSubnet16Required || distinctRootDomainRequired || distinctAsnRequired
      );
      console.log(
        `[PUBLIC DISCOVERY MODE] Discovering ${replicas} Sashimono >= v${minSashimonoVersion} Evernode Mainnet hosts ` +
          `(image=${image}, RAM >= ${(minRamMb / 1024).toFixed(1)} GB, Disk >= ${(minDiskMb / 1024).toFixed(1)} GB, rep >= ${minReputation}, fee <= ${maxFeeEvr} EVR, ` +
          `diversity[ip=${distinctIpRequired}, /16=${distinctSubnet16Required}, domain=${distinctRootDomainRequired}, asn=${distinctAsnRequired}])...`
      );

      const candidates = allHosts
        .filter((h) => h.active && compareSemver(h.version, minSashimonoVersion) >= 0)
        .map((h) => ({ raw: h, specs: computeSpecs(h) }))
        .filter(
          ({ specs }) =>
            specs.availableSlots > 0 &&
            specs.reputation >= minReputation &&
            specs.leaseAmountEvr <= maxFeeEvr &&
            specs.ramPerInstanceMb >= minRamMb &&
            specs.diskPerInstanceMb >= minDiskMb
        )
        .sort(
          (a, b) =>
            (b.raw.version === "1.0.1" ? 1 : 0) - (a.raw.version === "1.0.1" ? 1 : 0) ||
            b.specs.reputation - a.specs.reputation ||
            a.specs.leaseAmountEvr - b.specs.leaseAmountEvr ||
            b.specs.ramPerInstanceMb - a.specs.ramPerInstanceMb
        );

      const seenAddrs = new Set();
      const seenIps = new Set();
      const seenSlash16 = new Set();
      const seenRootDomains = new Set();
      const seenAsns = new Set();
      const fallbackPool = [];

      const desiredPoolSize = Math.max(replicas, Math.min(20, replicas + 14));
      const candidateSlice = candidates.slice(0, 160);
      for (let batchStart = 0; batchStart < candidateSlice.length; batchStart += 6) {
        if (selected.length >= replicas && backupDiversePool.length >= desiredPoolSize - replicas) break;
        const batch = await Promise.all(
          candidateSlice.slice(batchStart, batchStart + 6).map((cand) => inspectHostFast(registry, xrplApi, cand.raw, { includeAsn: true }))
        );
        for (const inspected of batch) {
          if (selected.length >= replicas && backupDiversePool.length >= desiredPoolSize - replicas) break;
          if (!inspected.ok) continue;

          const ipDup = seenIps.has(inspected.ip);
          const s16Dup = seenSlash16.has(inspected.slash16);
          const domDup = seenRootDomains.has(inspected.rootDomain);
          const asnDup = Boolean(inspected.asn && seenAsns.has(inspected.asn));

          if (!ipDup && !s16Dup && !domDup && !asnDup && (!distinctAsnRequired || Boolean(inspected.asn))) {
            seenAddrs.add(inspected.address);
            seenIps.add(inspected.ip);
            seenSlash16.add(inspected.slash16);
            seenRootDomains.add(inspected.rootDomain);
            if (inspected.asn) seenAsns.add(inspected.asn);
            if (selected.length < replicas) {
              selected.push(inspected);
            } else {
              backupDiversePool.push(inspected);
            }
          } else {
            fallbackPool.push(inspected);
          }
        }
      }

      if (selected.length < replicas && strictDiversity) {
        throw new Error(
          `Strict infrastructure diversity policy not satisfied: found ${selected.length}/${replicas} qualifying hosts ` +
            `(distinctIp=${distinctIpRequired}, distinctSubnet16=${distinctSubnet16Required}, distinctRootDomain=${distinctRootDomainRequired}, distinctAsn=${distinctAsnRequired}).`
        );
      }

      for (const vc of fallbackPool) {
        if (selected.length >= replicas) break;
        if (!seenAddrs.has(vc.address)) {
          seenAddrs.add(vc.address);
          selected.push(vc);
        }
      }
    }

    const uniqueIps = new Set(selected.map((h) => h.ip)).size;
    const uniqueSlash16s = new Set(selected.map((h) => h.slash16)).size;
    const uniqueDomains = new Set(selected.map((h) => h.rootDomain)).size;
    const uniqueAsns = new Set(selected.map((h) => h.asn).filter(Boolean)).size;
    const uniqueCountries = new Set(selected.map((h) => h.country).filter(Boolean)).size;

    const baseReserveXah = 1.0 + 0.2 * ownerCount;
    const additionalReserveXah = 0.2 * selected.length;
    const totalRequiredReserveXah = baseReserveXah + additionalReserveXah;
    const requiredXahWithFeeBuffer = totalRequiredReserveXah + 0.05;
    const xahDelta = Math.max(0, requiredXahWithFeeBuffer - xahBalance);
    const evrPerMomentTotal = selected.reduce((sum, h) => sum + h.leaseAmountEvr, 0);
    const totalEstEvr = evrPerMomentTotal * moments;

    console.log(
      `\nMesh "${meshConfig.name}" | Mode: ${mode.toUpperCase()} | Image: ${image} (min Sashimono v${minSashimonoVersion})`
    );
    console.log(
      `Chains: [${meshConfig.chains.join(", ")}] | Consensus: ${meshConfig.consensus.threshold}% (${checked.bftMath.requiredSigners}/${replicas} signers, BFT f=${checked.bftMath.byzantineFaultTolerance}, roundtime=${meshConfig.consensus.roundtimeMs}ms)`
    );
    console.log(
      `Infrastructure Diversity Audit: ${selected.length}/${replicas} hosts | ${uniqueIps} IPv4s | ${uniqueSlash16s} /16 subnets | ${uniqueDomains} root domains | ${uniqueAsns} BGP ASNs | ${uniqueCountries} countries`
    );
    for (let i = 0; i < selected.length; i++) {
      const h = selected[i];
      console.log(
        `  [${i + 1}] ${h.address} | ${h.domain} (${h.ip}, ${h.country}) | ${h.asn || "AS?"} (${h.asnOrg}) | v${h.version} | ${(h.ramPerInstanceMb / 1024).toFixed(1)} GB RAM | ${(h.diskPerInstanceMb / 1024).toFixed(1)} GB disk | rep=${h.reputation} | ${h.leaseAmountEvr} EVR/mo | reg=#${h.registrationLedger} | offers=${h.openOffers}`
      );
    }
    console.log(
      `  Note: Public IP/ASN/domain diversity verifies network & infrastructure independence; legal entity independence requires --mode pinned with attested consortium operators.`
    );
    console.log(
      `\nWallet ${tenantAddress}:` +
        `\n  XAH Balance:  ${xahBalance.toFixed(6)} XAH (OwnerCount=${ownerCount}, current reserve=${baseReserveXah.toFixed(2)} XAH)` +
        `\n  New Leases:   +${additionalReserveXah.toFixed(2)} XAH refundable reserve (${selected.length} × 0.20 XAH) -> total reserve ${totalRequiredReserveXah.toFixed(2)} XAH (headroom after reserve+fees: ${(xahBalance - requiredXahWithFeeBuffer).toFixed(4)} XAH, top-up needed: +${xahDelta.toFixed(4)} XAH)` +
        `\n  EVR Balance:  ${evrBalance.toFixed(6)} EVR` +
        `\n  Lease Cost:   ${evrPerMomentTotal.toFixed(6)} EVR/moment across ${selected.length} hosts -> ${totalEstEvr.toFixed(6)} EVR total for ${moments} moments (~${moments} hours)`
    );

    if (selected.length < replicas) {
      throw new Error(`Only found ${selected.length} qualifying host(s) (wanted ${replicas}).`);
    }

    if (dryRun) {
      console.log(
        `\n[DRY RUN] Pre-flight ${replicas}-host Evernode Mainnet deployment plan (${mode.toUpperCase()} mode) PASSED. Zero XAH or EVR spent.`
      );
      return {
        dryRun: true,
        mode,
        image,
        meshConfig,
        selected,
        diversity: { uniqueIps, uniqueSlash16s, uniqueDomains, uniqueAsns, uniqueCountries },
        wallet: {
          address: tenantAddress,
          xahBalance,
          ownerCount,
          totalRequiredReserveXah,
          requiredXahWithFeeBuffer,
          xahDelta,
          evrBalance,
          evrPerMomentTotal,
          totalEstEvr,
          moments,
        },
      };
    }

    if (xahBalance < requiredXahWithFeeBuffer) {
      throw new Error(
        `Insufficient XAH reserve for ${replicas} simultaneous leases. Send at least ${(xahDelta + 0.1).toFixed(2)} more XAH to ${tenantAddress}.`
      );
    }
    if (evrBalance < totalEstEvr) {
      throw new Error(`Insufficient EVR (${evrBalance.toFixed(6)} < ${totalEstEvr.toFixed(6)}).`);
    }

    const tenant = new evernode.TenantClient(tenantAddress, tenantSecret);
    await tenant.connect();
    try {
      await tenant.prepareAccount();
      const sharedContractId = crypto.randomUUID();
      const ownerKeys = generateHpKeypair();
      const meshConfigB64 = Buffer.from(JSON.stringify(meshConfig), "utf8").toString("base64");
      const meshAppB64 = appBundle ? Buffer.from(appBundle.source, "utf8").toString("base64") : "";
      const nodes = [];

      if (bundleMode) {
        ensureBundleDependencies();
      }

      const saveClusterCheckpoint = () => {
        const currentDiversity = {
          uniqueIps: new Set(nodes.map((n) => n.ip)).size,
          uniqueSlash16s: new Set(nodes.map((n) => n.slash16)).size,
          uniqueDomains: new Set(nodes.map((n) => n.rootDomain)).size,
          uniqueAsns: new Set(nodes.map((n) => n.asn).filter(Boolean)).size,
          uniqueCountries: new Set(nodes.map((n) => n.country).filter(Boolean)).size,
        };
        const checkpoint = {
          createdAt: new Date().toISOString(),
          meshName: meshConfig.name,
          deploymentMode: mode,
          deliveryMode: bundleMode ? "native-bundle" : "custom-oci",
          image,
          chains: meshConfig.chains,
          consensus: meshConfig.consensus,
          diversity: currentDiversity,
          contractId: sharedContractId,
          ownerPublicKey: ownerKeys.publicKeyHex,
          ownerPrivateKey: ownerKeys.privateKeyHex,
          unl: nodes.map((n) => n.nodePublicKey).sort(),
          nodes,
        };
        const tmpOut = `${outPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpOut, JSON.stringify(checkpoint, null, 2), { mode: 0o600 });
        fs.renameSync(tmpOut, outPath);
        return checkpoint;
      };

      // Persist ownerKeys + contractId BEFORE the first acquireLease so keys can never be lost
      saveClusterCheckpoint();

      const maxBudgetEvr = Number(args["max-budget-evr"] || 0.03);
      let cumulativeEvrSpent = 0;
      const queue = mode === "public" ? [...selected, ...backupDiversePool] : [...selected];
      const usedIps = new Set();
      const usedSlash16 = new Set();
      const usedDomains = new Set();
      const usedAsns = new Set();
      const skippedAddresses = new Set();
      const inboundVerified = new Set();

      const addNodeToUsed = (n) => {
        usedIps.add(n.ip);
        usedSlash16.add(n.slash16);
        usedDomains.add(n.rootDomain);
        if (n.asn) usedAsns.add(n.asn);
      };
      const removeNodeFromUsed = (n) => {
        usedIps.delete(n.ip);
        usedSlash16.delete(n.slash16);
        usedDomains.delete(n.rootDomain);
        if (n.asn) usedAsns.delete(n.asn);
      };
      const reindexNodes = () => {
        for (let i = 0; i < nodes.length; i++) nodes[i].index = i + 1;
      };

      while (queue.length > 0 && nodes.length < replicas) {
        const host = queue.shift();
        if (skippedAddresses.has(host.address)) continue;
        if (mode === "public") {
          if (meshConfig.deployment.distinctIpRequired && usedIps.has(host.ip)) continue;
          if (meshConfig.deployment.distinctSubnet16Required && usedSlash16.has(host.slash16)) continue;
          if (meshConfig.deployment.distinctRootDomainRequired && usedDomains.has(host.rootDomain)) continue;
          if (meshConfig.deployment.distinctAsnRequired && (!host.asn || usedAsns.has(host.asn))) continue;
        }

        const singleMomentEvr = Number(host.leaseAmountEvr || 0);
        if (cumulativeEvrSpent + singleMomentEvr > maxBudgetEvr) {
          throw new Error(
            `Aborting acquireLease to protect EVR ceiling: spent=${cumulativeEvrSpent.toFixed(6)} + next=${singleMomentEvr.toFixed(6)} > maxBudgetEvr=${maxBudgetEvr}`
          );
        }

        const idx = nodes.length + 1;
        const hostImageBase = normalizeImageForHost(image, host.version);
        const nodeImage = subdomainPrefix
          ? `${hostImageBase}--subdomain--${subdomainPrefix}-${idx}--proxyssl--false--contract--true`
          : hostImageBase;

        const targetPeer =
          bundleMode && nodes.length >= 2
            ? nodes.slice(1).find((p) => !inboundVerified.has(p.uriTokenId)) || nodes[1]
            : null;
        const initialKnownPeers =
          nodes.length === 0
            ? []
            : targetPeer
            ? [
                `${nodes[0].ip || nodes[0].domain}:${nodes[0].peerPort}`,
                `${targetPeer.ip || targetPeer.domain}:${targetPeer.peerPort}`,
              ]
            : [`${nodes[0].ip || nodes[0].domain}:${nodes[0].peerPort}`];

        console.log(
          `\nAcquiring Evernode lease ${idx}/${replicas} (${bundleMode ? "NATIVE BUNDLE" : "CUSTOM OCI"}) ` +
            `on ${host.domain} (${host.address}, v${host.version}, ${host.asn || "AS?"})...`
        );

        const genesisConsensusCfg = {
          mode: "public",
          roundtime: Number(meshConfig.consensus.roundtimeMs || 4000),
          stage_slice: 25,
          threshold: Number(meshConfig.consensus.threshold || 80),
        };
        const requirement = bundleMode
          ? {
              owner_pubkey: ownerKeys.publicKeyHex,
              contract_id: sharedContractId,
              image: nodeImage,
              config:
                nodes.length === 0
                  ? {
                      node: { history_config: { max_primary_shards: 5 } },
                      contract: {
                        max_input_ledger_offset: 10,
                        consensus: genesisConsensusCfg,
                        npl: { mode: "public" },
                      },
                      mesh: {
                        msg_forwarding: true,
                        peer_discovery: { enabled: false },
                      },
                    }
                  : {
                      node: { history_config: { max_primary_shards: 5 } },
                      contract: {
                        unl: [nodes[0].nodePublicKey],
                        max_input_ledger_offset: 10,
                        consensus: genesisConsensusCfg,
                        npl: { mode: "public" },
                      },
                      mesh: {
                        // Keep encrypted acquireLease memo strictly under Xahau's 1024-byte limit:
                        // connect to Primary Node 1 + next unverified peer to prove inbound reachability for 10/10 K_5.
                        known_peers: initialKnownPeers,
                        msg_forwarding: true,
                        peer_discovery: { enabled: false },
                      },
                    },
            }
          : (() => {
              const envObj = {
                MESH_CLUSTER_WAIT: "true",
                MESH_NODE_LABEL: `${meshConfig.name}-${idx}`,
                BITCOIN_NETWORK: meshConfig.deployment.bitcoinNetwork,
                BITCOIN_REQUIRE_FULL_SYNC: String(meshConfig.chainOptions?.bitcoin?.requireFullSync !== false),
                BITCOIN_ASSUME_VALID: String(Boolean(meshConfig.chainOptions?.bitcoin?.assumeValid)),
                OWNER_PUBKEY: ownerKeys.publicKeyHex,
                MESH_CONFIG_B64: meshConfigB64,
              };
              if (meshAppB64 && meshAppB64.length <= 24000) {
                envObj.MESH_APP_B64 = meshAppB64;
              }
              return {
                owner_pubkey: ownerKeys.publicKeyHex,
                contract_id: sharedContractId,
                image: nodeImage,
                config: {
                  contract: {
                    environment: envObj,
                  },
                },
              };
            })();

        let res;
        try {
          res = await tenant.acquireLease(host.address, requirement, { timeout: 180000 });
        } catch (err) {
          const errStr = err?.message || (typeof err === "object" ? JSON.stringify(err) : String(err));
          if (mode === "pinned" || errStr.includes("format_error")) {
            throw new Error(`acquireLease failed on ${host.domain} (${host.address}): ${errStr}`);
          }
          console.warn(
            `  [WARN] Public host ${host.domain} (${host.address}) acquireLease failed (${errStr}); trying next diversity-preserving host...`
          );
          skippedAddresses.add(host.address);
          continue;
        }

        const inst = res.instance;
        const hostAddr = inst.domain || inst.ip;
        const gp1 = Number(inst.gp_tcp_port);
        const httpBase = `http://${hostAddr}:${gp1}`;
        cumulativeEvrSpent += singleMomentEvr;

        // Pre-flight TCP port reachability check BEFORE extending lease (catches firewalled public hosts immediately)
        const portCheck = await checkHostPortsReachable(host.ip || hostAddr, [Number(inst.user_port), Number(inst.peer_port)], {
          retries: 2,
          delayMs: 2000,
          timeoutMs: 5000,
        });
        if (!portCheck.ok && mode === "public") {
          console.warn(
            `  [WARN] Host ${host.domain} (${host.ip}) has unreachable ports (${JSON.stringify(portCheck.results)}); ` +
              `terminating 1-moment lease ${inst.name} and selecting next diverse host...`
          );
          skippedAddresses.add(host.address);
          await tenant.terminateLease(inst.name).catch((termErr) => {
            console.warn(`  [WARN] Failed terminating firewalled lease ${inst.name}: ${termErr?.message || termErr}`);
          });
          await new Promise((r) => setTimeout(r, 6000));
          continue;
        }

        const nodeRec = {
          index: idx,
          hostAddress: host.address,
          domain: hostAddr,
          ip: host.ip,
          slash16: host.slash16,
          rootDomain: host.rootDomain,
          asn: host.asn,
          asnOrg: host.asnOrg,
          country: host.country,
          sashimonoVersion: host.version,
          leaseAmountEvr: singleMomentEvr,
          uriTokenId: inst.name,
          nodePublicKey: String(inst.pubkey || "").toLowerCase(),
          userPort: Number(inst.user_port),
          peerPort: Number(inst.peer_port),
          gpTcpPort1: gp1,
          httpBase,
          expiryMoment: null,
        };

        // Live WAN hpcore inbound-peer verification (guarantees nodes[0..N-2] are all inbound-capable -> 10/10 K_5!)
        if (bundleMode && mode === "public" && nodes.length >= 1) {
          const checkDeadline = Date.now() + 18000;
          let primaryOk = false;
          let targetOk = !targetPeer || inboundVerified.has(targetPeer.uriTokenId);
          while (Date.now() < checkDeadline) {
            await new Promise((r) => setTimeout(r, 3000));
            const st = await queryBootstrapNodeStatus({
              serverUrl: `wss://${nodeRec.domain}:${nodeRec.userPort}`,
              nodePubkey: nodeRec.nodePublicKey,
              timeoutMs: 6000,
            }).catch(() => null);
            const peerList = st?.peerList || [];
            if (peerListMatchesNode(peerList, nodes[0])) primaryOk = true;
            if (targetPeer && peerListMatchesNode(peerList, targetPeer)) targetOk = true;
            if (primaryOk && targetOk) break;
          }

          if (!primaryOk) {
            if (!inboundVerified.has(nodes[0].uriTokenId) && nodes.length === 1) {
              console.warn(
                `  [WARN] Primary host ${nodes[0].domain} (${nodes[0].asn}) did not accept inbound hpcore peer connection from ${nodeRec.domain}; ` +
                  `terminating both 1-moment leases and re-electing Primary Node 1...`
              );
              skippedAddresses.add(nodes[0].hostAddress);
              await tenant.terminateLease(nodes[0].uriTokenId).catch(() => {});
              await tenant.terminateLease(nodeRec.uriTokenId).catch(() => {});
              removeNodeFromUsed(nodes[0]);
              nodes.length = 0;
              saveClusterCheckpoint();
              await new Promise((r) => setTimeout(r, 6000));
              queue.unshift(host);
              continue;
            }
            console.warn(
              `  [WARN] Candidate host ${nodeRec.domain} (${nodeRec.asn}) could not connect outbound to verified Primary ${nodes[0].domain}; ` +
                `terminating 1-moment lease ${nodeRec.uriTokenId}...`
            );
            skippedAddresses.add(host.address);
            await tenant.terminateLease(nodeRec.uriTokenId).catch(() => {});
            await new Promise((r) => setTimeout(r, 6000));
            continue;
          }

          if (!inboundVerified.has(nodes[0].uriTokenId)) {
            inboundVerified.add(nodes[0].uriTokenId);
            console.log(`  [INBOUND OK] Primary ${nodes[0].domain} (${nodes[0].asn}) verified inbound-reachable from ${nodeRec.domain}!`);
          }

          if (targetPeer && !inboundVerified.has(targetPeer.uriTokenId)) {
            if (targetOk) {
              inboundVerified.add(targetPeer.uriTokenId);
              console.log(`  [INBOUND OK] ${targetPeer.domain} (${targetPeer.asn}) verified inbound-reachable from ${nodeRec.domain}!`);
            } else {
              console.warn(
                `  [WARN] Host ${targetPeer.domain} (${targetPeer.asn}) is outbound-only/NAT on peerPort; ` +
                  `terminating 1-moment lease ${targetPeer.uriTokenId} and promoting ${nodeRec.domain}...`
              );
              skippedAddresses.add(targetPeer.hostAddress);
              await tenant.terminateLease(targetPeer.uriTokenId).catch(() => {});
              const rmIdx = nodes.findIndex((p) => p.uriTokenId === targetPeer.uriTokenId);
              if (rmIdx !== -1) nodes.splice(rmIdx, 1);
              removeNodeFromUsed(targetPeer);
              addNodeToUsed(nodeRec);
              nodes.push(nodeRec);
              reindexNodes();
              saveClusterCheckpoint();
              await new Promise((r) => setTimeout(r, 6000));
              console.log(`  Promoted ${nodeRec.uriTokenId} to slot ${nodeRec.index}/${replicas} | pubkey=${nodeRec.nodePublicKey.slice(0, 14)}... | ${httpBase}`);
              continue;
            }
          }
        }

        addNodeToUsed(nodeRec);
        nodes.push(nodeRec);
        reindexNodes();
        saveClusterCheckpoint();
        console.log(`  Acquired ${inst.name} | pubkey=${nodeRec.nodePublicKey.slice(0, 14)}... | ${httpBase}`);
      }

      if (nodes.length < replicas) {
        throw new Error(`Only acquired ${nodes.length}/${replicas} Evernode leases within diversity & EVR constraints.`);
      }

      // Extend only the final surviving N leases to target duration (`moments`)
      if (moments > 1) {
        console.log(`\nExtending all ${nodes.length} verified Evernode leases by +${moments - 1} moment(s) (total ${moments} moments)...`);
        for (const n of nodes) {
          const extEvr = (moments - 1) * Number(n.leaseAmountEvr || 0);
          if (cumulativeEvrSpent + extEvr > maxBudgetEvr) {
            console.warn(
              `  [WARN] Skipping extendLease on ${n.domain} to protect EVR ceiling (spent=${cumulativeEvrSpent.toFixed(6)} + ext=${extEvr.toFixed(6)} > ${maxBudgetEvr}).`
            );
            continue;
          }
          try {
            const ext = await safeExtendLease(tenant, n.hostAddress, moments - 1, n.leaseAmountEvr, n.uriTokenId);
            n.expiryMoment = Number(ext.expiryMoment);
            cumulativeEvrSpent += extEvr;
            saveClusterCheckpoint();
          } catch (extErr) {
            const errStr = extErr?.message || (typeof extErr === "object" ? JSON.stringify(extErr) : String(extErr));
            console.warn(
              `  [WARN] Lease ${n.uriTokenId} extendLease failed (${errStr}); keeping lease and continuing.`
            );
          }
        }
      }

      const unl = nodes.map((n) => n.nodePublicKey).sort();
      const clusterFile = saveClusterCheckpoint();
      console.log(`\nSaved cluster state (0600) to ${outPath}`);

      if (bundleMode) {
        await uploadAndWaitBundleCluster({
          nodes,
          unl,
          meshConfig,
          appBundle,
          sharedContractId,
          ownerKeys,
          mode,
          binsUrl,
          binsSha256,
        });
      } else {
        console.log(`\nExecuting owner-signed ${replicas}-node HotPocket UNL bootstrap ceremony (${meshConfig.consensus.threshold}% threshold)...`);

        for (const n of nodes) {
          const knownPeers = nodes.filter((o) => o.index !== n.index).map((o) => `${o.domain}:${o.peerPort}`);
          const peerHttpUrls = nodes.filter((o) => o.index !== n.index).map((o) => o.httpBase);
          const payload = {
            contractId: sharedContractId,
            deploymentMode: mode,
            meshConfig,
            ...(appBundle ? { appBundleSource: appBundle.source } : {}),
            unl,
            knownPeers,
            peerHttpUrls,
            threshold: meshConfig.consensus.threshold,
            roundtime: meshConfig.consensus.roundtimeMs,
          };
          const signature = signWithHpKey(canonicalJson(payload), ownerKeys.privateKeyHex);

          let ok = false;
          for (let attempt = 1; attempt <= 15; attempt++) {
            try {
              const resp = await fetch(`${n.httpBase}/mesh/bootstrap`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ payload, signature }),
                signal: AbortSignal.timeout(8000),
              });
              if (resp.ok) {
                console.log(`  Bootstrapped node-${n.index} (${n.domain}):`, await resp.text());
                ok = true;
                break;
              }
            } catch {
              // retry while container finishes boot
            }
            await new Promise((r) => setTimeout(r, 4000));
          }
          if (!ok) console.warn(`  [WARN] Could not reach ${n.httpBase}/mesh/bootstrap automatically.`);
        }
      }

      return clusterFile;
    } finally {
      await tenant.disconnect();
    }
  } finally {
    await registry.disconnect().catch(() => {});
    await xrplApi.disconnect().catch(() => {});
  }
}

const isDirectMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(`Usage: node cli/deploy-mesh-evernode.mjs [options]

Options:
  --config <mesh.json>          Declarative mesh manifest (default: ./mesh.json)
  --mode <public|pinned>        Deployment security mode (overrides mesh.json)
  --hosts <rH1,rH2,...>         Comma-separated pinned host Xahau addresses (implies --mode pinned)
  --replicas <N>                Number of HotPocket UNL validators (overrides mesh.json)
  --threshold <51-100>          BFT consensus threshold % (e.g. 80 for 4-of-5)
  --bundle                      Zero-Docker-Hub Native Bundle Mode on official Evernode base image (default when --image omitted)
  --image <repo:tag>            Optional custom Docker Hub (v1.0.0+) or GHCR (v1.0.1+) OCI image
  --wallet-file <path>          Tenant Xahau wallet JSON (reads address & secret without printing)
  --moments <N>                 Initial lease moments per node (default: 6)
  --distinct-ip-required        Enforce unique IPv4 per host
  --distinct-subnet16-required  Enforce unique /16 IPv4 prefix per host
  --distinct-root-domain-required Enforce unique root domain per host
  --distinct-asn-required       Enforce unique BGP ASN per host via Team Cymru DNS
  --output <path>               Cluster manifest output path (default: ./.evernode-mesh-cluster.json)
  --dry-run                     Verify hosts, BGP ASN diversity & XAH/EVR reserves without spending
`);
    process.exit(0);
  }

  deployMeshToEvernode(args)
    .then(() => process.exit(0))
    .catch((err) => {
      const msg = err?.message || (typeof err === "object" ? JSON.stringify(err) : String(err));
      console.error(`ERROR: ${msg}`);
      process.exit(1);
    });
}
