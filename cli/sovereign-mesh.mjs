#!/usr/bin/env node
/**
 * Evernode Sovereign Mesh v2.0 — Unified Developer CLI (`sovereign-mesh`).
 *
 * Commands:
 *   sovereign-mesh init [dir]        Scaffold a new declarative `mesh.json` + custom `app.cjs`
 *   sovereign-mesh validate          Validate `mesh.json`, BFT quorum math, host policy & custom `app.cjs`
 *   sovereign-mesh dev               Launch a local N-node networked Podman/Docker HotPocket BFT cluster
 *   sovereign-mesh deploy            Deploy on Evernode Mainnet (--mode public | --mode pinned --hosts ...)
 *   sovereign-mesh status            Inspect live cluster health, LCL convergence & chain verifiers
 *   sovereign-mesh benchmark         Run reproducible live BFT, verification & resource benchmarks
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canonicalJson, generateHpKeypair, signWithHpKey } from "../container/crypto-primitives.mjs";
import {
  BUILTIN_CHAIN_IDS,
  computeRecommendedHostResources,
  defineMeshApp,
  getChainSpec,
  validateMeshConfig,
} from "../sdk/index.mjs";

const require = createRequire(import.meta.url);
const sdkCore = require("../sdk/core.cjs");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      if (eq !== -1) {
        flags[t.slice(2, eq)] = t.slice(eq + 1);
      } else {
        const k = t.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) flags[k] = true;
        else {
          flags[k] = next;
          i++;
        }
      }
    } else if (t === "-h") {
      flags.help = true;
    } else {
      positionals.push(t);
    }
  }
  return { positionals, flags };
}

function detectContainerRuntime() {
  for (const bin of ["podman", "docker"]) {
    const r = spawnSync(bin, ["--version"], { stdio: "ignore" });
    if (r.status === 0) return bin;
  }
  throw new Error("Neither 'podman' nor 'docker' was found on PATH.");
}

function resolveAppPath(meshConfig, configPath) {
  const entry = meshConfig?.app?.entry;
  if (!entry) return null;
  const configDir = path.dirname(configPath);
  const c1 = path.resolve(configDir, entry);
  if (fs.existsSync(c1)) return c1;
  const c2 = path.resolve(REPO_ROOT, entry);
  if (fs.existsSync(c2)) return c2;
  return c1;
}

function loadAndValidateApp(appPath) {
  if (!appPath || !fs.existsSync(appPath)) {
    throw new Error(`Custom app entry file not found: ${appPath}`);
  }
  globalThis.__SOVEREIGN_MESH_SDK__ = sdkCore;
  delete require.cache[appPath];
  const mod = require(appPath);
  return defineMeshApp(mod?.default || mod);
}

function printHelp() {
  console.log(`Evernode Sovereign Mesh v2.0 CLI — Programmable Multichain BFT Networks on Demand

Usage:
  sovereign-mesh <command> [options]

Commands:
  init [dir]        Scaffold mesh.json + deterministic app.cjs starter
                    Options: --name <slug> --chains <c1,c2,...> --validators <N>
                             --threshold <51-100> --roundtime <ms>
                             --mode <public|pinned> --hosts <rH1,rH2,rH3>

  validate          Validate mesh.json, BFT fault-tolerance math, host policy & custom app.cjs
                    Options: --config <path/to/mesh.json>

  dev               Spin up a local N-node networked Podman/Docker HotPocket BFT cluster
                    Options: --config <mesh.json> --no-build --base-port <18180> --image <tag>

  deploy            Deploy across Evernode Mainnet in public discovery OR pinned consortium mode
                    Options: --config <mesh.json> --bundle --mode <public|pinned> --hosts <rH1,rH2,rH3>
                             --wallet-file <path> --moments <6> --dry-run --output <path>

  status            Query live LCL convergence, chain verifiers, and RAM/disk across all nodes
                    Options: --urls <u1,u2,u3> | --cluster <.evernode-mesh-cluster.json>

  benchmark         Run reproducible live verification, BFT finality, and crypto benchmarks
                    Options: --urls <u1,u2,u3> --rounds <5> --out <BENCHMARKS.md> --json <file>

  btc-trigger       Initialize Bitcoin Signet P2WPKH wallet or broadcast a 78-byte SMESH1 OP_RETURN TX
                    Options: --init-wallet | --broadcast --xahau-dest <r...> --stellar-dest <G...>

  prove             Run full 5-node E2E proof: 100% BTC sync, 4-of-5 Xahau+Stellar vaults, fault/recovery & replay drills
                    Options: --cluster <.evernode-mesh-cluster.json> [--btc-wallet .btc-signet-wallet.json]

Built-in Pluggable Chain Adapters:
  ${BUILTIN_CHAIN_IDS.join(", ")}
`);
}

function cmdInit(positionals, flags) {
  const targetDir = path.resolve(positionals[0] || ".");
  const slug = String(flags.name || path.basename(targetDir) || "my-sovereign-mesh")
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/^[^a-z0-9]+/, "") || "my-sovereign-mesh";

  const chains = flags.chains
    ? String(flags.chains)
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean)
    : ["ethereum", "midnight", "xahau"];

  const pinnedHosts = flags.hosts
    ? String(flags.hosts)
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean)
    : [];
  const mode = String(flags.mode || (pinnedHosts.length > 0 ? "pinned" : "public")).toLowerCase();
  const validators = Number(flags.validators || (pinnedHosts.length > 0 ? pinnedHosts.length : 3));
  const threshold = Number(flags.threshold || 66);
  const roundtimeMs = Number(flags.roundtime || 2000);

  const est = computeRecommendedHostResources({
    chains,
    deployment: { bitcoinNetwork: String(flags["bitcoin-network"] || "signet").toLowerCase() },
  });

  const manifest = {
    name: slug,
    version: "1.0.0",
    chains,
    validators,
    consensus: {
      threshold,
      roundtimeMs,
    },
    deployment: {
      mode,
      pinnedHosts,
      minRamMb: Math.max(1536, est.recommendedRamMb),
      minDiskMb: Math.max(8000, est.recommendedDiskMb),
      minReputation: 100,
      maxFeeEvr: 0.05,
      distinctIpPreferred: true,
      distinctIpRequired: false,
      bitcoinNetwork: String(flags["bitcoin-network"] || "signet").toLowerCase(),
    },
    app: {
      entry: "./app.cjs",
    },
  };

  const check = validateMeshConfig(manifest);
  if (!check.valid) {
    console.error("Failed to initialize mesh due to invalid options:");
    for (const e of check.errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const meshJsonPath = path.join(targetDir, "mesh.json");
  const appCjsPath = path.join(targetDir, "app.cjs");
  const gitignorePath = path.join(targetDir, ".gitignore");

  const starterApp = `/**
 * Deterministic HotPocket BFT Application for "${check.config.name}".
 *
 * Every UNL validator runs this exact module inside HotPocket consensus after
 * independently verifying: [${check.config.chains.join(", ")}].
 * Never use Date.now() or Math.random() inside actions — use ctx.timestamp & ctx.lclSeqNo.
 */

const defineMeshApp =
  globalThis.__SOVEREIGN_MESH_SDK__?.defineMeshApp || ((def) => def);

module.exports = defineMeshApp({
  name: "${check.config.name}-app",
  version: "1.0.0",
  description: "Custom programmable multichain BFT application",
  initialState: {
    requiredChains: ${JSON.stringify(check.config.chains)},
    totalActions: 0,
    records: [],
  },
  actions: {
    verify_and_commit(ctx) {
      const missing = ctx.state.requiredChains.filter((c) => !ctx.verifiedChains?.[c]?.verified);
      if (missing.length > 0) {
        return { ok: false, error: "required_chains_unverified", details: { missing } };
      }
      const nextCount = Number(ctx.state.totalActions || 0) + 1;
      const entry = {
        id: nextCount,
        memo: String(ctx.params?.memo || "verified-multichain-state"),
        lclSeqNo: ctx.lclSeqNo,
        committedAtTimestamp: ctx.timestamp,
        signerCount: ctx.signers.length,
        chains: Object.fromEntries(
          ctx.state.requiredChains.map((c) => [c, ctx.verifiedChains[c]])
        ),
      };
      return {
        state: {
          ...ctx.state,
          totalActions: nextCount,
          records: [entry, ...(ctx.state.records || [])].slice(0, 20),
        },
        result: entry,
        emitCertificate: true,
      };
    },
  },
});
`;

  fs.writeFileSync(meshJsonPath, `${JSON.stringify(check.config, null, 2)}\n`, "utf8");
  fs.writeFileSync(appCjsPath, starterApp, "utf8");
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, ".local-mesh/\n.evernode-mesh-cluster.json\n.evernode-*-tenant.json\n", "utf8");
  }

  console.log(`Initialized Sovereign Mesh project in ${targetDir}`);
  console.log(`  - ${meshJsonPath}`);
  console.log(`  - ${appCjsPath}`);
  console.log(`  - Chains: [${check.config.chains.join(", ")}] | Validators: ${check.config.validators} | Threshold: ${check.config.consensus.threshold}% (${check.bftMath.requiredSigners}/${check.config.validators})`);
  console.log(`\nNext steps:`);
  console.log(`  1. Validate:  sovereign-mesh validate --config ${meshJsonPath}`);
  console.log(`  2. Run local: sovereign-mesh dev --config ${meshJsonPath}`);
  console.log(`  3. Deploy:    sovereign-mesh deploy --config ${meshJsonPath} --mode ${check.config.deployment.mode} --dry-run --wallet-file <wallet.json>`);
}

function cmdValidate(flags) {
  const configPath = path.resolve(String(flags.config || "mesh.json"));
  if (!fs.existsSync(configPath)) {
    console.error(`Manifest not found: ${configPath}`);
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const res = validateMeshConfig(raw);
  if (!res.valid) {
    console.error(`INVALID mesh manifest (${configPath}):`);
    for (const e of res.errors) console.error(`  [ERROR] ${e}`);
    process.exit(1);
  }

  const appPath = resolveAppPath(res.config, configPath);
  let appObj;
  try {
    appObj = loadAndValidateApp(appPath);
  } catch (err) {
    console.error(`INVALID custom app (${appPath}): ${err.message}`);
    process.exit(1);
  }

  console.log(`VALID Sovereign Mesh Manifest: ${res.config.name} (v${res.config.version})`);
  console.log(`  Config:      ${configPath}`);
  console.log(`  Mode:        ${res.config.deployment.mode.toUpperCase()}${res.config.deployment.mode === "pinned" ? ` (${res.config.deployment.pinnedHosts.length} pinned consortium hosts)` : " (Evernode public discovery)"}`);
  console.log(
    `  BFT Quorum:  ${res.bftMath.requiredSigners}/${res.bftMath.validators} signers (${res.bftMath.thresholdPct}%, roundtime=${res.config.consensus.roundtimeMs}ms, crash-faults=${res.bftMath.crashFaultTolerance}, BFT-faults=${res.bftMath.byzantineFaultTolerance})`
  );
  console.log(`  Custom App:  ${appObj.name} v${appObj.version} (${appPath})`);
  console.log(`  App Actions: ${Object.keys(appObj.actions).sort().join(", ")}`);
  if (res.resourceEstimate) {
    console.log(
      `  Host Budget: recommended >= ${res.resourceEstimate.recommendedRamMb} MB RAM, >= ${res.resourceEstimate.recommendedDiskMb} MB Disk (configured: ${res.config.deployment.minRamMb} MB RAM / ${res.config.deployment.minDiskMb} MB Disk)`
    );
  }
  console.log(`  Enabled Chains (${res.config.chains.length}):`);
  for (const id of res.config.chains) {
    const spec = getChainSpec(id);
    const daemonLabel = spec?.requiresDaemon ? `local daemon: ${spec.requiresDaemon}` : "stateless/CLI verifier";
    console.log(`    - ${spec?.icon || "⛓"} ${id.padEnd(10)} | ${daemonLabel.padEnd(24)} | ${spec?.defaultProofMethod || "custom"}`);
  }
  if (res.warnings.length > 0) {
    console.log("  Warnings:");
    for (const w of res.warnings) console.log(`    [WARN] ${w}`);
  }
}

async function cmdDev(flags) {
  const configPath = path.resolve(String(flags.config || "mesh.json"));
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const checked = validateMeshConfig(raw);
  if (!checked.valid) {
    console.error(`Invalid mesh.json:\n  - ${checked.errors.join("\n  - ")}`);
    process.exit(1);
  }
  const meshConfig = checked.config;
  const appPath = resolveAppPath(meshConfig, configPath);
  const appObj = loadAndValidateApp(appPath);
  const appSource = fs.readFileSync(appPath, "utf8");

  const runtime = detectContainerRuntime();
  const imageTag = String(flags.image || "localhost/evernode-sovereign-mesh:local");
  const netName = "evernode-mesh-net";
  const stateDir = path.join(REPO_ROOT, ".local-mesh");
  const baseHttpPort = Number(flags["base-port"] || 18180);
  const baseHpPort = Number(flags["base-hp-port"] || 18080);

  if (!flags["no-build"]) {
    console.log(`=== 1. Building ${imageTag} with ${runtime} ===`);
    execFileSync(runtime, ["build", "-t", imageTag, "."], { cwd: REPO_ROOT, stdio: "inherit" });
  }

  console.log(`=== 2. Resetting local ${meshConfig.validators}-node network (${netName}) ===`);
  for (let i = 1; i <= Math.max(15, meshConfig.validators); i++) {
    spawnSync(runtime, ["rm", "-f", `sovereign-mesh-${i}`], { stdio: "ignore" });
  }
  spawnSync(runtime, ["network", "rm", netName], { stdio: "ignore" });
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
  execFileSync(runtime, ["network", "create", netName], { stdio: "ignore" });

  console.log(`=== 3. Initializing ${meshConfig.validators} HotPocket validator directories ===`);
  const ownerKeys = generateHpKeypair();
  const contractId = crypto.randomUUID();
  const meshConfigB64 = Buffer.from(JSON.stringify(meshConfig), "utf8").toString("base64");
  const meshAppB64 = Buffer.from(appSource, "utf8").toString("base64");

  for (let i = 1; i <= meshConfig.validators; i++) {
    execFileSync(
      runtime,
      [
        "run",
        "--rm",
        "--entrypoint",
        "/usr/local/bin/hotpocket/hpcore",
        "-v",
        `${stateDir}:/mesh-init:Z`,
        imageTag,
        "new",
        `/mesh-init/node-${i}`,
      ],
      { stdio: "ignore" }
    );
  }

  console.log(`=== 4. Launching ${meshConfig.validators} containers (chains=[${meshConfig.chains.join(",")}], app=${appObj.name}) ===`);
  const nodes = [];
  for (let i = 1; i <= meshConfig.validators; i++) {
    const httpPort = baseHttpPort + i;
    const hpPort = baseHpPort + i;
    const nodeName = `sovereign-mesh-${i}`;
    execFileSync(
      runtime,
      [
        "run",
        "-d",
        "--name",
        nodeName,
        "--network",
        netName,
        "--device",
        "/dev/fuse",
        "--cap-add",
        "SYS_ADMIN",
        "--security-opt",
        "label=disable",
        "-p",
        `127.0.0.1:${httpPort}:8088`,
        "-p",
        `127.0.0.1:${hpPort}:8080`,
        "-e",
        "MESH_CLUSTER_WAIT=true",
        "-e",
        `MESH_NODE_LABEL=${nodeName}`,
        "-e",
        `OWNER_PUBKEY=${ownerKeys.publicKeyHex}`,
        "-e",
        `BITCOIN_NETWORK=${meshConfig.deployment.bitcoinNetwork}`,
        "-e",
        "GP_TCP_PORT_1=8088",
        "-e",
        "VERIFIER_INTERVAL_MS=12000",
        "-e",
        "QUORUM_SYNC_INTERVAL_MS=10000",
        "-e",
        `MESH_CONFIG_B64=${meshConfigB64}`,
        "-e",
        `MESH_APP_B64=${meshAppB64}`,
        "-v",
        `${path.join(stateDir, `node-${i}`)}:/contract:Z`,
        imageTag,
      ],
      { stdio: "ignore" }
    );
    nodes.push({
      idx: i,
      hostUrl: `http://127.0.0.1:${httpPort}`,
      internalUrl: `http://${nodeName}:8088`,
      meshAddr: `${nodeName}:22860`,
    });
    console.log(`  Started ${nodeName} -> http://127.0.0.1:${httpPort}`);
  }

  console.log("=== 5. Running owner-signed /mesh/bootstrap UNL ceremony ===");
  for (const n of nodes) {
    for (let attempt = 1; attempt <= 30; attempt++) {
      try {
        const info = await fetch(`${n.hostUrl}/mesh/node-info`, { signal: AbortSignal.timeout(2000) }).then((r) =>
          r.json()
        );
        if (info.nodePublicKey) {
          n.nodePublicKey = info.nodePublicKey;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!n.nodePublicKey) throw new Error(`Timed out waiting for ${n.hostUrl}/mesh/node-info`);
  }

  const unl = nodes.map((n) => n.nodePublicKey).sort();
  for (const n of nodes) {
    const payload = {
      contractId,
      deploymentMode: meshConfig.deployment.mode,
      meshConfig,
      appBundleSource: appSource,
      unl,
      knownPeers: nodes.filter((o) => o.idx !== n.idx).map((o) => o.meshAddr),
      peerHttpUrls: nodes.filter((o) => o.idx !== n.idx).map((o) => o.internalUrl),
      threshold: meshConfig.consensus.threshold,
      roundtime: meshConfig.consensus.roundtimeMs,
    };
    const signature = signWithHpKey(canonicalJson(payload), ownerKeys.privateKeyHex);
    const resp = await fetch(`${n.hostUrl}/mesh/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload, signature }),
    });
    const body = await resp.json();
    if (!resp.ok || !body.ok) {
      throw new Error(`Bootstrap failed on node ${n.idx}: ${JSON.stringify(body)}`);
    }
    console.log(`  Bootstrapped node-${n.idx}: unl=${body.unlCount}, chains=[${body.chains.join(",")}], app=${body.appName}`);
  }

  console.log(`\nLocal ${meshConfig.validators}-node Sovereign Mesh "${meshConfig.name}" is live!`);
  for (const n of nodes) {
    console.log(`  Node ${n.idx} Consensus X-Ray: ${n.hostUrl}`);
  }
}

async function cmdStatus(flags) {
  let urls = [];
  if (flags.cluster) {
    const c = JSON.parse(fs.readFileSync(path.resolve(String(flags.cluster)), "utf8"));
    urls = (c.nodes || []).map((n) => n.httpBase).filter(Boolean);
  } else {
    urls = String(flags.urls || "http://127.0.0.1:18181,http://127.0.0.1:18182,http://127.0.0.1:18183")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  for (const u of urls) {
    try {
      const st = await fetch(`${u.replace(/\/+$/, "")}/api/status`, { signal: AbortSignal.timeout(5000) }).then((r) =>
        r.json()
      );
      const chains = st.meshConfig?.chains || [];
      const chainFlags = chains.map((c) => `${c}:${st.localChains?.chains?.[c]?.verified ? "OK" : ".."}`).join(" ");
      console.log(
        `${st.nodeLabel.padEnd(18)} | LCL=#${String(st.hotpocket?.lclSeqNo ?? 0).padEnd(4)} | UNL=${st.hotpocket?.unl?.length ?? 0} | Quorum=${st.consensus?.quorum?.quorumChainsVerified ?? 0}/${chains.length} | RAM=${st.resources?.memoryUsedMb ?? "?"}MB | Disk=${st.resources?.meshDiskMb ?? "?"}MB | [${chainFlags}]`
      );
    } catch (err) {
      console.log(`${u.padEnd(18)} | UNREACHABLE (${err.message})`);
    }
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    process.exit(0);
  }

  const { positionals, flags } = parseFlags(rest);
  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  if (cmd === "init") {
    cmdInit(positionals, flags);
  } else if (cmd === "validate") {
    cmdValidate(flags);
  } else if (cmd === "dev") {
    await cmdDev(flags);
  } else if (cmd === "deploy") {
    const { deployMeshToEvernode } = await import("./deploy-mesh-evernode.mjs");
    await deployMeshToEvernode(flags);
  } else if (cmd === "status") {
    await cmdStatus(flags);
  } else if (cmd === "benchmark") {
    const { runMeshBenchmark } = await import("../scripts/benchmark-mesh.mjs");
    const urls = String(flags.urls || "http://127.0.0.1:18181,http://127.0.0.1:18182,http://127.0.0.1:18183")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const rounds = Math.max(1, Number(flags.rounds || 5));
    const { markdown } = await runMeshBenchmark({
      urls,
      rounds,
      outMarkdown: flags.out || null,
      outJson: flags.json || null,
    });
    if (!flags.out) console.log(markdown);
  } else if (cmd === "btc-trigger") {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/btc-signet-trigger.mjs"), ...rest], {
      stdio: "inherit",
    });
  } else if (cmd === "prove") {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/reproduce-5node-e2e.mjs"), ...rest], {
      stdio: "inherit",
    });
  } else {
    console.error(`Unknown command: "${cmd}"\n`);
    printHelp();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
