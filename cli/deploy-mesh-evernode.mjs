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
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import evernode from "evernode-js-client";
import { canonicalJson, generateHpKeypair, signWithHpKey } from "../container/crypto-primitives.mjs";
import { DEFAULT_MESH_CONFIG, validateMeshConfig } from "../sdk/index.mjs";

const require = createRequire(import.meta.url);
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

async function inspectHostFast(registry, xrplApi, hostRecord, { includeAsn = true } = {}) {
  const specs = computeSpecs(hostRecord);
  try {
    const info = await registry.getHostInfo(hostRecord.address).catch(() => null);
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
  const image = String(args.image || "ghcr.io/xrplnick/evernode-sovereign-mesh:latest").trim();
  const dockerHubCompatible = isDockerHubImage(image);
  const minSashimonoVersion = dockerHubCompatible ? "1.0.0" : "1.0.1";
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

      for (const cand of candidates.slice(0, 80)) {
        if (selected.length >= replicas) break;
        const inspected = await inspectHostFast(registry, xrplApi, cand.raw, { includeAsn: true });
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
          selected.push(inspected);
        } else {
          fallbackPool.push(inspected);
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

      for (let i = 0; i < selected.length; i++) {
        const host = selected[i];
        const idx = i + 1;
        const hostImageBase = normalizeImageForHost(image, host.version);
        const nodeImage = subdomainPrefix
          ? `${hostImageBase}--subdomain--${subdomainPrefix}-${idx}--proxyssl--false--contract--true`
          : hostImageBase;

        console.log(`\nAcquiring Evernode lease ${idx}/${selected.length} on ${host.domain} (${host.address}, v${host.version}, ${host.asn || "AS?"})...`);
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
          asn: host.asn,
          asnOrg: host.asnOrg,
          country: host.country,
          sashimonoVersion: host.version,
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

      const clusterFile = {
        createdAt: new Date().toISOString(),
        meshName: meshConfig.name,
        deploymentMode: mode,
        image,
        chains: meshConfig.chains,
        consensus: meshConfig.consensus,
        diversity: { uniqueIps, uniqueSlash16s, uniqueDomains, uniqueAsns, uniqueCountries },
        contractId: sharedContractId,
        ownerPublicKey: ownerKeys.publicKeyHex,
        ownerPrivateKey: ownerKeys.privateKeyHex,
        unl,
        nodes,
      };
      fs.writeFileSync(outPath, JSON.stringify(clusterFile, null, 2), { mode: 0o600 });
      console.log(`\nSaved cluster state (0600) to ${outPath}`);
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
  --image <repo:tag>            Docker Hub (v1.0.0+ hosts) or GHCR (v1.0.1+ hosts) image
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
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    });
}
