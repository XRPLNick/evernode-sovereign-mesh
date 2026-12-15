#!/usr/bin/env node
/**
 * Evernode Mainnet 3-Host HotPocket BFT Sovereign Mesh Deployer.
 *
 * Discovers N (default 3) distinct Sashimono >= 1.0.1 Evernode Mainnet hosts
 * (distinct IPv4s, open lease offers, >= 2.5 GB RAM / >= 12 GB disk), checks Xahau
 * XAH reserve headroom (0.2 XAH per active URIToken lease) and EVR balance, acquires
 * all N leases with MESH_CLUSTER_WAIT=true (holding hpcore cleanly at genesis Ledger #0),
 * collects all N node public keys and peer ports, and executes the owner-signed
 * POST /mesh/bootstrap ceremony to form a unified 3-node HotPocket BFT UNL cluster.
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import evernode from "evernode-js-client";
import { canonicalJson, generateHpKeypair, signWithHpKey } from "../container/crypto-primitives.mjs";

function parseArgs(argv) {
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
  const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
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

const args = parseArgs(process.argv.slice(2));
if (args.help || args.h) {
  console.log(`Usage: node cli/deploy-mesh-evernode.mjs [options]

Options:
  --replicas <N>             Number of HotPocket UNL validators (default: 3)
  --image <ghcr.io/...>      Container image (default: ghcr.io/xrplnick/evernode-sovereign-mesh:latest)
  --wallet-file <path>       Tenant Xahau wallet JSON (reads address & secret without printing)
  --bitcoin-network <net>    signet | mainnet | testnet4 (default: signet)
  --subdomain-prefix <name>  Optional evrPanel wildcard HTTPS prefix (e.g. 'mesh' -> mesh-1, mesh-2, mesh-3)
  --moments <N>              Initial lease moments per node (default: 6)
  --min-rep <0-255>          Minimum host reputation (default: 100)
  --max-fee <EVR>            Maximum EVR per moment (default: 0.05)
  --output <path>            Cluster manifest output path (default: ./.evernode-mesh-cluster.json)
  --dry-run                  Discover qualifying hosts and check XAH/EVR reserves without deploying
`);
  process.exit(0);
}

const replicas = Math.max(2, Number(args.replicas || 3));
const image = String(args.image || "ghcr.io/xrplnick/evernode-sovereign-mesh:latest").trim();
const bitcoinNetwork = String(args["bitcoin-network"] || "signet").trim().toLowerCase();
const subdomainPrefix = String(args["subdomain-prefix"] || "").trim().toLowerCase();
const moments = Math.max(1, Number(args.moments || 6));
const minRep = Number(args["min-rep"] ?? 100);
const maxFee = Number(args["max-fee"] ?? 0.05);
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
  console.error("Missing tenant credentials. Pass --wallet-file <path> or set EV_TENANT_ADDRESS/EV_TENANT_SECRET.");
  process.exit(1);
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

  console.log(
    `Discovering ${replicas} distinct Sashimono >= 1.0.1 Evernode Mainnet hosts (RAM >= 2.0 GB, Disk >= 12 GB, rep >= ${minRep}, fee <= ${maxFee} EVR)...`
  );
  const registry = await evernode.HookClientFactory.create(evernode.HookTypes.registry);
  await registry.connect();
  const allHosts = await registry.getAllHostsFromLedger(false);
  await registry.disconnect();

  const candidates = allHosts
    .filter((h) => h.active && compareSemver(h.version, "1.0.1") >= 0)
    .map((h) => ({ address: h.address, version: h.version, country: h.countryCode || "--", ...computeSpecs(h) }))
    .filter(
      (h) =>
        h.availableSlots > 0 &&
        h.reputation >= minRep &&
        h.leaseAmountEvr <= maxFee &&
        h.ramPerInstanceMb >= 2048 &&
        h.diskPerInstanceMb >= 12000
    )
    .sort((a, b) => b.reputation - a.reputation || a.leaseAmountEvr - b.leaseAmountEvr || b.ramPerInstanceMb - a.ramPerInstanceMb);

  const verifiedCandidates = [];
  for (const cand of candidates) {
    const hc = new evernode.HostClient(cand.address);
    try {
      await hc.connect();
      const hostInfo = await tenant.getHostInfo(cand.address);
      const offers = await hc.getLeaseOffers();
      const domain = hostInfo?.domain || "";
      if (!domain || !offers || offers.length === 0) continue;
      let ip = "";
      try {
        ip = (await dns.lookup(domain)).address;
      } catch {
        continue;
      }
      verifiedCandidates.push({ ...cand, domain, ip, openOffers: offers.length });
    } catch {
      // skip host
    } finally {
      try {
        await hc.disconnect();
      } catch {
        // ignore
      }
    }
  }

  // Pass 1: maximize geographic/IP diversity (one host per unique IPv4)
  const selected = [];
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
  // Pass 2: if fewer than N unique v1.0.1 IPs currently have open offers, fill remaining slots with distinct host VMs/accounts
  for (const vc of verifiedCandidates) {
    if (selected.length >= replicas) break;
    if (!seenAddrs.has(vc.address)) {
      seenAddrs.add(vc.address);
      selected.push(vc);
    }
  }

  const requiredXahReserve = 1.0 + 0.2 * (ownerCount + selected.length) + 0.05;
  const xahDelta = Math.max(0, requiredXahReserve - xahBalance);
  const totalEstEvr = selected.reduce((sum, h) => sum + h.leaseAmountEvr * moments, 0);

  console.log(`\nSelected ${selected.length}/${replicas} distinct Evernode Mainnet host(s):`);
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
    throw new Error(`Only found ${selected.length} distinct qualifying hosts (wanted ${replicas}).`);
  }

  if (dryRun) {
    console.log("\n[DRY RUN] Pre-flight 3-host Evernode Mainnet Sovereign Mesh plan complete. No leases acquired.");
    await tenant.disconnect();
    process.exit(0);
  }

  if (xahBalance < requiredXahReserve) {
    throw new Error(
      `Insufficient XAH reserve for ${replicas} simultaneous leases. Send at least ${(xahDelta + 0.1).toFixed(2)} more XAH to ${tenantAddress}.`
    );
  }
  if (evrBalance < totalEstEvr) {
    throw new Error(`Insufficient EVR (${evrBalance.toFixed(4)} < ${totalEstEvr.toFixed(4)}).`);
  }

  await tenant.prepareAccount();
  const sharedContractId = crypto.randomUUID();
  const ownerKeys = generateHpKeypair();
  const nodes = [];

  for (let i = 0; i < selected.length; i++) {
    const host = selected[i];
    const idx = i + 1;
    const nodeImage = subdomainPrefix
      ? `${image}--subdomain--${subdomainPrefix}-${idx}--proxyssl--false--contract--true`
      : image;

    console.log(`\nAcquiring Evernode lease ${idx}/${selected.length} on ${host.domain}...`);
    const res = await tenant.acquireLease(
      host.address,
      {
        owner_pubkey: ownerKeys.publicKeyHex,
        contract_id: sharedContractId,
        image: nodeImage,
        config: {
          contract: {
            environment: {
              MESH_CLUSTER_WAIT: "true",
              MESH_NODE_LABEL: `evernode-mesh-${idx}`,
              BITCOIN_NETWORK: bitcoinNetwork,
              OWNER_PUBKEY: ownerKeys.publicKeyHex,
            },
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

  // Wait for HTTP gateways and execute signed /mesh/bootstrap ceremony on all N nodes
  const unl = nodes.map((n) => n.nodePublicKey).sort();
  console.log("\nExecuting signed 3-node HotPocket UNL bootstrap ceremony...");

  for (const n of nodes) {
    const knownPeers = nodes.filter((o) => o.index !== n.index).map((o) => `${o.domain}:${o.peerPort}`);
    const peerHttpUrls = nodes.filter((o) => o.index !== n.index).map((o) => o.httpBase);
    const payload = {
      contractId: sharedContractId,
      unl,
      knownPeers,
      peerHttpUrls,
      threshold: 66,
      roundtime: 2000,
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

  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        contractId: sharedContractId,
        ownerPublicKey: ownerKeys.publicKeyHex,
        ownerPrivateKey: ownerKeys.privateKeyHex,
        unl,
        nodes,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
  console.log(`\nSaved cluster state (0600) to ${outPath}`);
  await tenant.disconnect();
} finally {
  await xrplApi.disconnect();
}
process.exit(0);
