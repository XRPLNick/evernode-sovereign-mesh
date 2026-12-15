#!/usr/bin/env node
/**
 * Evernode Mainnet N-Host HotPocket BFT Sovereign Mesh Deployer.
 *
 * Supports two explicit security / deployment modes:
 *   1. `public`  — Auto-discovers N qualifying Sashimono >= 1.0.1 hosts on Evernode Mainnet
 *                  (prefers distinct IPv4s; fails fast if `distinctIpRequired=true` cannot be satisfied).
 *   2. `pinned`  — Sovereign Consortium / Bring-Your-Own-Hosts mode: strictly verifies and deploys
 *                  ONLY to the exact N Xahau host addresses specified in `pinnedHosts` / `--hosts`.
 *                  NEVER silently substitutes an unpinned public host.
 *
 * Delivers the developer's declarative `mesh.json` and custom `app.cjs` bundle automatically via
 * `MESH_CONFIG_B64` / `MESH_APP_B64` AND the owner-signed `POST /mesh/bootstrap` ceremony —
 * requiring zero custom Docker image builds and zero manual HotPocket/Xahau plumbing.
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import evernode from "evernode-js-client";
import { canonicalJson, generateHpKeypair, signWithHpKey } from "../container/crypto-primitives.mjs";
import { DEFAULT_MESH_CONFIG, validateMeshConfig } from "../sdk/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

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

function computeSpecs(host) {
  const maxInstances = Math.max(1, Number(host.maxInstances || 1));
  const activeInstances = Number(host.activeInstances || 0);
  return {
    availableSlots: Math.max(0, maxInstances - activeInstances),
    ramPerInstanceMb: Math.floor(Number(host.ramMb || 0) / maxInstances),
    diskPerInstanceMb: Math.floor(Number(host.diskMb || 0) / maxInstances),
    cpuPerInstance: Number((Number(host.cpuCount || 0) / maxInstances).toFixed(2)),
    leaseAmountEvr: Number(host.leaseAmount || 0),
    reputation: Number(host.hostReputation || 0),
  };
}

function resolveAppBundleSource(meshConfig, configDir) {
  const entry = meshConfig?.app?.entry;
  if (!entry) return null;
  const candidates = [
    path.resolve(configDir, entry),
    path.resolve(REPO_ROOT, entry),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return { path: p, source: fs.readFileSync(p, "utf8") };
    }
  }
  return null;
}

async function inspectHostLive(tenant, hostRecord) {
  const specs = computeSpecs(hostRecord);
  const hc = new evernode.HostClient(hostRecord.address);
  try {
    await hc.connect();
    const hostInfo = await tenant.getHostInfo(hostRecord.address);
    const offers = await hc.getLeaseOffers();
    const domain = hostInfo?.domain || "";
    if (!domain) {
      return { ok: false, reason: "missing_domain", address: hostRecord.address, version: hostRecord.version, ...specs };
    }
    let ip = "";
    try {
      ip = (await dns.lookup(domain)).address;
    } catch {
      return { ok: false, reason: "dns_lookup_failed", address: hostRecord.address, domain, version: hostRecord.version, ...specs };
    }
    const openOffers = Array.isArray(offers) ? offers.length : 0;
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
    return {
      ok: true,
      address: hostRecord.address,
      domain,
      ip,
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
  } finally {
    try {
      await hc.disconnect();
    } catch {
      // ignore
    }
  }
}

export async function deployMeshToEvernode(args = {}) {
  // 1. Load & merge mesh.json with explicit CLI overrides
  const configPath = args.config ? path.resolve(String(args.config)) : path.join(REPO_ROOT, "mesh.json");
  const configDir = path.dirname(configPath);
  const rawFromFile = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : { ...DEFAULT_MESH_CONFIG };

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
  if (args["bitcoin-network"]) mergedRaw.deployment.bitcoinNetwork = String(args["bitcoin-network"]).trim().toLowerCase();

  const checked = validateMeshConfig(mergedRaw);
  if (!checked.valid) {
    throw new Error(`Invalid deployment manifest:\n  - ${checked.errors.join("\n  - ")}`);
  }
  const meshConfig = checked.config;
  const appBundle = resolveAppBundleSource(meshConfig, configDir);

  const replicas = meshConfig.validators;
  const mode = meshConfig.deployment.mode;
  const image = String(args.image || "ghcr.io/xrplnick/evernode-sovereign-mesh:latest").trim();
  const subdomainPrefix = String(args["subdomain-prefix"] || "").trim().toLowerCase();
  const moments = Math.max(1, Number(args.moments || 6));
  const dryRun = Boolean(args["dry-run"]);
  const outPath = path.resolve(String(args.output || ".evernode-mesh-cluster.json"));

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

  try {
    const tenant = new evernode.TenantClient(tenantAddress, tenantSecret || "sEdPlaceholderSecretForDryRun");
    await tenant.connect();

    const accInfo = await xrplApi.getAccountInfo(tenantAddress);
    const xahBalance = Number(accInfo.Balance || 0) / 1_000_000;
    const ownerCount = Number(accInfo.OwnerCount || 0);
    const evrBalance = Number(await tenant.getEVRBalance());

    const registry = await evernode.HookClientFactory.create(evernode.HookTypes.registry);
    await registry.connect();
    const allHosts = await registry.getAllHostsFromLedger(false);
    await registry.disconnect();

    let selected = [];

    if (mode === "pinned") {
      console.log(
        `[PINNED CONSORTIUM MODE] Strictly verifying ${replicas} pinned Evernode Mainnet host(s) (public fallback DISABLED)...`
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
        if (compareSemver(rec.version, "1.0.1") < 0) {
          failures.push({ address: addr, reason: `sashimono_version_too_old (${rec.version} < 1.0.1)` });
          continue;
        }
        const inspected = await inspectHostLive(tenant, rec);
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
        await tenant.disconnect();
        throw new Error(
          `Pinned consortium verification failed for ${failures.length}/${replicas} host(s): ${failures
            .map((f) => `${f.address} (${f.reason})`)
            .join(", ")}`
        );
      }
    } else {
      const { minRamMb, minDiskMb, minReputation, maxFeeEvr, distinctIpRequired } = meshConfig.deployment;
      console.log(
        `[PUBLIC DISCOVERY MODE] Discovering ${replicas} Sashimono >= 1.0.1 Evernode Mainnet hosts ` +
          `(RAM >= ${(minRamMb / 1024).toFixed(1)} GB, Disk >= ${(minDiskMb / 1024).toFixed(1)} GB, rep >= ${minReputation}, fee <= ${maxFeeEvr} EVR, distinctIpRequired=${distinctIpRequired})...`
      );

      const candidates = allHosts
        .filter((h) => h.active && compareSemver(h.version, "1.0.1") >= 0)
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
            b.specs.reputation - a.specs.reputation ||
            a.specs.leaseAmountEvr - b.specs.leaseAmountEvr ||
            b.specs.ramPerInstanceMb - a.specs.ramPerInstanceMb
        );

      const verifiedCandidates = [];
      for (const cand of candidates) {
        const inspected = await inspectHostLive(tenant, cand.raw);
        if (inspected.ok) verifiedCandidates.push(inspected);
      }

      // Pass 1: maximize geographic/IP diversity (one host per unique IPv4)
      const seenIps = new Set();
      const seenAddrs = new Set();
      for (const vc of verifiedCandidates) {
        if (selected.length >= replicas) break;
        if (!seenIps.has(vc.ip)) {
          seenIps.add(vc.ip);
          seenAddrs.add(vc.address);
          selected.push(vc);
        }
      }

      if (selected.length < replicas && distinctIpRequired) {
        await tenant.disconnect();
        throw new Error(
          `distinctIpRequired=true: only ${selected.length} unique-IPv4 Sashimono >= 1.0.1 host(s) currently have open offers (needed ${replicas}).`
        );
      }

      // Pass 2: if distinctIpRequired=false, fill remaining slots with distinct host accounts/VMs
      for (const vc of verifiedCandidates) {
        if (selected.length >= replicas) break;
        if (!seenAddrs.has(vc.address)) {
          seenAddrs.add(vc.address);
          selected.push(vc);
        }
      }
    }

    const uniqueIps = new Set(selected.map((h) => h.ip)).size;
    const requiredXahReserve = 1.0 + 0.2 * (ownerCount + selected.length) + 0.05;
    const xahDelta = Math.max(0, requiredXahReserve - xahBalance);
    const totalEstEvr = selected.reduce((sum, h) => sum + h.leaseAmountEvr * moments, 0);

    console.log(
      `\nMesh "${meshConfig.name}" | Mode: ${mode.toUpperCase()} | Chains: [${meshConfig.chains.join(", ")}] | Consensus: ${meshConfig.consensus.threshold}% (${checked.bftMath.requiredSigners}/${replicas} signers, ${meshConfig.consensus.roundtimeMs}ms)`
    );
    console.log(`Selected ${selected.length}/${replicas} Evernode Mainnet host(s) (${uniqueIps} distinct IPv4s):`);
    for (let i = 0; i < selected.length; i++) {
      const h = selected[i];
      console.log(
        `  [${i + 1}] ${h.address} | ${h.domain} (${h.ip}, ${h.country}) | v${h.version} | ${(h.ramPerInstanceMb / 1024).toFixed(1)} GB RAM | ${(h.diskPerInstanceMb / 1024).toFixed(1)} GB disk | rep=${h.reputation} | ${h.leaseAmountEvr} EVR/mo | offers=${h.openOffers}`
      );
    }
    console.log(
      `\nWallet ${tenantAddress}: ${xahBalance.toFixed(4)} XAH (OwnerCount=${ownerCount}, needs >= ${requiredXahReserve.toFixed(2)} XAH for ${selected.length} new leases -> top-up needed: +${xahDelta.toFixed(2)} XAH), ${evrBalance.toFixed(4)} EVR (est. ${totalEstEvr.toFixed(4)} EVR for ${moments} moments across ${selected.length} nodes).`
    );

    if (selected.length < replicas) {
      await tenant.disconnect();
      throw new Error(`Only found ${selected.length} qualifying host(s) (wanted ${replicas}).`);
    }

    if (dryRun) {
      console.log(
        `\n[DRY RUN] Pre-flight ${replicas}-host Evernode Mainnet deployment plan (${mode.toUpperCase()} mode) PASSED. No leases acquired.`
      );
      await tenant.disconnect();
      return { dryRun: true, mode, meshConfig, selected, uniqueIps, requiredXahReserve, totalEstEvr };
    }

    if (xahBalance < requiredXahReserve) {
      await tenant.disconnect();
      throw new Error(
        `Insufficient XAH reserve for ${replicas} simultaneous leases. Send at least ${(xahDelta + 0.1).toFixed(2)} more XAH to ${tenantAddress}.`
      );
    }
    if (evrBalance < totalEstEvr) {
      await tenant.disconnect();
      throw new Error(`Insufficient EVR (${evrBalance.toFixed(4)} < ${totalEstEvr.toFixed(4)}).`);
    }

    await tenant.prepareAccount();
    const sharedContractId = crypto.randomUUID();
    const ownerKeys = generateHpKeypair();
    const meshConfigB64 = Buffer.from(JSON.stringify(meshConfig), "utf8").toString("base64");
    const meshAppB64 = appBundle ? Buffer.from(appBundle.source, "utf8").toString("base64") : "";
    const nodes = [];

    for (let i = 0; i < selected.length; i++) {
      const host = selected[i];
      const idx = i + 1;
      const nodeImage = subdomainPrefix
        ? `${image}--subdomain--${subdomainPrefix}-${idx}--proxyssl--false--contract--true`
        : image;

      console.log(`\nAcquiring Evernode lease ${idx}/${selected.length} on ${host.domain} (${host.address})...`);
      const envObj = {
        MESH_CLUSTER_WAIT: "true",
        MESH_NODE_LABEL: `${meshConfig.name}-${idx}`,
        BITCOIN_NETWORK: meshConfig.deployment.bitcoinNetwork,
        OWNER_PUBKEY: ownerKeys.publicKeyHex,
        MESH_CONFIG_B64: meshConfigB64,
      };
      if (meshAppB64 && meshAppB64.length <= 24000) {
        envObj.MESH_APP_B64 = meshAppB64;
      }

      const res = await tenant.acquireLease(
        host.address,
        {
          owner_pubkey: ownerKeys.publicKeyHex,
          contract_id: sharedContractId,
          image: nodeImage,
          config: {
            contract: {
              environment: envObj,
            },
          },
        },
        { timeout: 240000 }
      );

      const inst = res.instance;
      const hostAddr = inst.domain || inst.ip;
      const gp1 = Number(inst.gp_tcp_port);
      const httpBase = `http://${hostAddr}:${gp1}`;
      const nodeRec = {
        index: idx,
        hostAddress: host.address,
        domain: hostAddr,
        ip: host.ip,
        uriTokenId: inst.name,
        nodePublicKey: String(inst.pubkey || "").toLowerCase(),
        userPort: Number(inst.user_port),
        peerPort: Number(inst.peer_port),
        gpTcpPort1: gp1,
        httpBase,
        expiryMoment: null,
      };

      if (moments > 1) {
        const ext = await tenant.extendLease(host.address, moments - 1, inst.name);
        nodeRec.expiryMoment = Number(ext.expiryMoment);
      }
      nodes.push(nodeRec);
      console.log(`  Acquired ${inst.name} | pubkey=${nodeRec.nodePublicKey.slice(0, 14)}... | ${httpBase}`);
    }

    const unl = nodes.map((n) => n.nodePublicKey).sort();
    console.log(`\nExecuting owner-signed ${replicas}-node HotPocket UNL bootstrap ceremony...`);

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
      for (let attempt = 1; attempt <= 12; attempt++) {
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

    const clusterFile = {
      createdAt: new Date().toISOString(),
      meshName: meshConfig.name,
      deploymentMode: mode,
      chains: meshConfig.chains,
      consensus: meshConfig.consensus,
      contractId: sharedContractId,
      ownerPublicKey: ownerKeys.publicKeyHex,
      ownerPrivateKey: ownerKeys.privateKeyHex,
      unl,
      nodes,
    };
    fs.writeFileSync(outPath, JSON.stringify(clusterFile, null, 2), { mode: 0o600 });
    console.log(`\nSaved cluster state (0600) to ${outPath}`);
    await tenant.disconnect();
    return clusterFile;
  } finally {
    await xrplApi.disconnect();
  }
}

const isDirectMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(`Usage: node cli/deploy-mesh-evernode.mjs [options]

Options:
  --config <mesh.json>       Declarative mesh manifest (default: ./mesh.json)
  --mode <public|pinned>     Deployment security mode (overrides mesh.json)
  --hosts <rH1,rH2,rH3>      Comma-separated pinned Evernode host Xahau addresses (implies --mode pinned)
  --replicas <N>             Number of HotPocket UNL validators (overrides mesh.json)
  --image <ghcr.io/...>      Container image (default: ghcr.io/xrplnick/evernode-sovereign-mesh:latest)
  --wallet-file <path>       Tenant Xahau wallet JSON (reads address & secret without printing)
  --bitcoin-network <net>    signet | mainnet | testnet4 (default from mesh.json)
  --subdomain-prefix <name>  Optional evrPanel wildcard HTTPS prefix
  --moments <N>              Initial lease moments per node (default: 6)
  --min-rep <0-255>          Minimum host reputation in public mode
  --max-fee <EVR>            Maximum EVR per moment in public mode
  --distinct-ip-required     Fail fast in public mode if fewer than N unique IPv4 hosts have open offers
  --output <path>            Cluster manifest output path (default: ./.evernode-mesh-cluster.json)
  --dry-run                  Verify hosts and XAH/EVR reserves without acquiring leases
`);
    process.exit(0);
  }

  deployMeshToEvernode(args)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    });
}
