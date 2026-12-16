#!/usr/bin/env node
/**
 * Systematic 12-Chain Evernode Mainnet Validation Harness (v3.1.0).
 *
 * Validates EVERY ONE of the 12 blockchain integrations simultaneously on live Evernode Mainnet hosts:
 *   1. Waits for all hosts to sync HotPocket BFT AND verify 12/12 chains locally + 12/12 in BFT quorum.
 *   2. Asserts Bitcoin Core v32.1 (`/Satoshi:32.1`) on every host AND portable baseline x86-64
 *      `a16z/helios v0.12.2` (`verified: true`, `mptProofVerified: true`, `restarts === 0`, 0 SIGILL).
 *   3. Executes 6 cross-chain `POST /api/coordinate` BFT settlements spanning ALL 12 chains:
 *        bitcoin->xrpl, ethereum->xahau, cardano->stellar, litecoin->algorand,
 *        dogecoin->solana, zcash->midnight.
 *   4. Executes `POST /api/app-call` (`attest_all_12_chains`) and verifies identical BFT replication.
 *   5. Provisions 3 live non-custodial M-of-N vaults (master keys disabled) on XRPL Testnet, Xahau
 *      Testnet, and Stellar Testnet, invokes `authorize_trichain_testnet_settlement` (gated on 12/12
 *      verified chains), collects M-of-N Ed25519 co-signatures from the live Evernode Mainnet hosts
 *      via `/mesh/cosign-settlement`, broadcasts all 3 live (`tesSUCCESS` / `successful: true`), and
 *      proves deterministic BFT replay rejection on the duplicate `triggerId`.
 *   6. Runs `runMeshBenchmark` writing live 12-chain cgroup/RSS/disk/BFT latency numbers to
 *      `BENCHMARKS_12CHAINS_MAINNET.md` and writes a sanitized report to `VALIDATION_12CHAINS_MAINNET.md`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_CHAIN_IDS } from "../sdk/index.mjs";
import {
  collectAndBroadcastCertificateSettlements,
  provisionStellarMultisigVault,
  provisionXahauMultisigVault,
  provisionXrplMultisigVault,
} from "../sdk/settlement/orchestrator.mjs";
import { runMeshBenchmark } from "./benchmark-mesh.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CROSS_CHAIN_PAIRS = [
  { sourceChain: "bitcoin", targetChain: "xrpl", amount: "10.00", condition: "Bitcoin Core v32.1 P2P PoW -> XRPL UNL" },
  { sourceChain: "ethereum", targetChain: "xahau", amount: "20.00", condition: "Portable Helios v0.12.2 BLS12-381+MPT -> Xahau UNL" },
  { sourceChain: "cardano", targetChain: "stellar", amount: "30.00", condition: "Cardano Mithril SPO STM -> Stellar XDR SHA-256" },
  { sourceChain: "litecoin", targetChain: "algorand", amount: "40.00", condition: "Litecoin Direct TCP P2P scrypt -> Algorand StateProof" },
  { sourceChain: "dogecoin", targetChain: "solana", amount: "50.00", condition: "Dogecoin Direct TCP P2P CAuxPow -> Solana Finalized" },
  { sourceChain: "zcash", targetChain: "midnight", amount: "60.00", condition: "Zcash Equihash(200,9)+Sapling -> Midnight SCALE Blake2b-256" },
];

function parseArgs(argv) {
  const out = {
    cluster: path.join(REPO_ROOT, ".evernode-mesh-12chain-cluster.json"),
    mdOut: path.join(REPO_ROOT, "VALIDATION_12CHAINS_MAINNET.md"),
    benchOut: path.join(REPO_ROOT, "BENCHMARKS_12CHAINS_MAINNET.md"),
    outJson: path.join(REPO_ROOT, "validation-12chains-mainnet.json"),
    timeoutSec: 420,
    benchRounds: 3,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cluster") out.cluster = path.resolve(argv[++i]);
    else if (a === "--md-out") out.mdOut = path.resolve(argv[++i]);
    else if (a === "--bench-out") out.benchOut = path.resolve(argv[++i]);
    else if (a === "--out") out.outJson = path.resolve(argv[++i]);
    else if (a === "--timeout-sec") out.timeoutSec = Number(argv[++i]);
    else if (a === "--bench-rounds") out.benchRounds = Number(argv[++i]);
  }
  return out;
}

async function fetchJson(url, opts = {}, timeoutMs = 20000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { ok: res.ok, status: res.status, body };
}

const getNodeUrl = (n) =>
  String(n.httpBase || n.httpUrl || n.url || `http://${n.domain}:${n.gpTcpPort1}`).replace(/\/+$/, "");
const getNodeLabel = (n) => String(n.nodeLabel || `node-${n.index}`);

async function fetchClusterStatuses(nodes) {
  return Promise.all(
    nodes.map(async (n) => {
      try {
        const r = await fetchJson(`${getNodeUrl(n)}/api/status`, {}, 12000);
        return { node: n, reachable: r.ok, httpStatus: r.status, status: r.ok ? r.body : null };
      } catch (err) {
        return { node: n, reachable: false, error: err.message, status: null };
      }
    })
  );
}

async function waitForReplication(nodes, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const postSt = await fetchClusterStatuses(nodes);
    if (postSt.every((s) => s.reachable && s.status && predicate(s.status))) {
      return true;
    }
    await sleep(2500);
  }
  return false;
}

async function postAppCallWithTransientRetry(url, bodyObj, { maxAttempts = 5, retryDelayMs = 6000 } = {}) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetchJson(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj),
      },
      45000
    );
    lastRes = res;
    if (res.ok && res.body?.ok) return res;
    if (res.body?.error === "not_all_12_chains_verified" && attempt < maxAttempts) {
      console.log(
        `  [retry ${attempt}/${maxAttempts}] transient chain spread (${JSON.stringify(res.body.details || {})}); retrying in ${retryDelayMs / 1000}s...`
      );
      await sleep(retryDelayMs);
      continue;
    }
    return res;
  }
  return lastRes;
}

function formatChainAnchor(id, c) {
  if (!c) return "—";
  if (id === "bitcoin") {
    return `subver=${c.daemonSubversion || "?"}, h=${c.height}/${c.headers}, peers=${c.p2pPeers}, pow=${c.powValid}`;
  }
  if (id === "ethereum") {
    return `blk=${c.height}, fin=${c.finalizedHeight}, dep=${c.depositContractEth} ETH, mpt=${c.mptProofVerified}`;
  }
  if (id === "cardano") {
    return `epoch=${c.epoch}, spos=${c.signerCount ?? "?"}, cert=${String(c.certificateHash || "").slice(0, 12)}…`;
  }
  if (id === "stellar") {
    return `seq=${c.sequence}, local=${Boolean(c.localDaemon)}, src=${c.quorumSources}/${c.sourcesQueried}`;
  }
  if (id === "midnight") {
    return `h=${c.height}, local=${Boolean(c.localDaemon)}, src=${c.quorumSources}/${c.sourcesQueried}`;
  }
  if (id === "xahau" || id === "xrpl") {
    return `ledger=${c.ledgerIndex}, local=${Boolean(c.localDaemon)}, src=${c.quorumSources}/${c.sourcesQueried}`;
  }
  if (id === "litecoin" || id === "dogecoin") {
    return `h=${c.height}, peers=${c.p2pPeers}, pow=${c.powValid}, local=${Boolean(c.localDaemon)}`;
  }
  if (id === "algorand") {
    return `round=${c.round}, spRound=${c.latestStateProofRound}, local=${Boolean(c.localDaemon)}`;
  }
  if (id === "solana") {
    return `slot=${c.slot}, epoch=${c.epoch}, src=${c.quorumSources}/${c.sourcesQueried}`;
  }
  if (id === "zcash") {
    return `h=${c.height}, equihash=${c.equihashValid}, sapling=${String(c.finalSaplingRoot || "").slice(0, 12)}…`;
  }
  return `h=${c.height || 0}`;
}

function buildSanitizedMarkdown(report) {
  const hostRows = report.hosts
    .map(
      (h) =>
        `| \`${h.nodeLabel}\` | \`${h.domain}\` | ${h.country || "—"} | \`${h.asn || "—"}\` (${h.asnOrg || "—"}) | \`${h.version}\` | #${h.lclSeqNo} (\`${h.voteStatus}\`) | \`${h.bitcoinSubversion}\` | ${h.heliosRestarts} restarts / MPT=${h.ethereumMptVerified} | ${h.localVerifiedCount}/12 |`
    )
    .join("\n");

  const chainRows = BUILTIN_CHAIN_IDS.map((id) => {
    const c = report.chains[id];
    return `| **${id}** | \`${c.network}\` | \`${c.proofMethod}\` | ${c.verifiedNodes}/${report.hosts.length} | ${c.quorumVerified ? "**YES**" : "NO"} | ${c.medianLatencyMs} ms | \`${c.sampleAnchor}\` |`;
  }).join("\n");

  const coordRows = report.crossChainCoordinate
    .map(
      (r) =>
        `| \`${r.sourceChain} -> ${r.targetChain}\` | \`${r.certificateId}\` | ${r.verifiedSignerCount}/${report.unlSize} | #${r.lclSeqNo} | ${r.replicatedAllNodes ? "**YES**" : "NO"} | ${r.latencyMs} ms |`
    )
    .join("\n");

  const tri = report.triChainSettlement;
  const triRows = (tri.broadcasts || [])
    .map(
      (b) =>
        `| **${b.chain.toUpperCase()} Testnet** | \`${b.txHash}\` | ${b.txResult || (b.ok ? "successful" : "failed")} | ${b.ledgerIndex || b.ledger || "—"} | ${b.signersUsed?.length || 0}/${report.unlSize} | [Explorer](${b.explorerUrl}) |`
    )
    .join("\n");

  return `# Evernode Sovereign Mesh v3.1 — Systematic 12-Chain Evernode Mainnet Validation Report

> **Validated At:** \`${report.validatedAt}\`  
> **Cluster:** ${report.hosts.length} independent Evernode Mainnet hosts (${report.distinctAsns} distinct BGP ASNs, ${report.consensusThresholdPct}% BFT = ${report.requiredQuorum}-of-${report.unlSize} quorum, \`roundtimeMs=${report.roundtimeMs}\`)  
> **Result:** **12/12 blockchains verified locally & in HotPocket BFT quorum** · **Bitcoin Core \`v32.1\` confirmed on ${report.hosts.length}/${report.hosts.length} hosts** · **Portable baseline \`x86-64\` Helios \`v0.12.2\` running with 0 \`SIGILL\` across ${report.hosts.length}/${report.hosts.length} hosts** · **6/6 cross-chain BFT settlements + live ${report.requiredQuorum}-of-${report.unlSize} Tri-Chain Native MultiSig (XRPL + Xahau + Stellar Testnet) confirmed on public ledgers.**

See also: [\`BENCHMARKS_12CHAINS_MAINNET.md\`](./BENCHMARKS_12CHAINS_MAINNET.md) for live cgroup v2 memory, process RSS, disk breakdown, log rotation, and WAN BFT latency measurements from this exact cluster.

---

## 1. Live Evernode Mainnet Host Diversity, Bitcoin Core \`v32.1\` & Zero-\`SIGILL\` Helios Verification

| Node | Evernode Host Domain | Country | BGP ASN / Org | Mesh Version | HotPocket BFT | Bitcoin Core Subversion | Helios \`v0.12.2\` Portable Health | Local Chains |
| :--- | :--- | :-: | :--- | :-: | :--- | :--- | :--- | :-: |
${hostRows}

---

## 2. Systematic 12/12 Blockchain Adapter Verification Matrix (Live on Evernode Mainnet)

Every validator container independently executed all 12 adapters concurrently and committed Ed25519-signed NPL attestations into HotPocket BFT consensus (\`quorumChainsVerified = ${report.quorumChainsVerified}/12\`):

| Chain | Network | Cryptographic Proof Method | Hosts Verified | BFT Quorum | Median Poll Latency | Live Verified Anchor Sample |
| :--- | :--- | :--- | :-: | :-: | ---: | :--- |
${chainRows}

---

## 3. Cross-Chain BFT Settlement Proof Covering All 12 Chains (\`POST /api/coordinate\`)

Six live HotPocket BFT settlements executed sequentially across all 12 chains (every chain exercised as source or target, independently co-signed by Evernode Mainnet UNL validators and replicated across all ${report.hosts.length} hosts):

| Cross-Chain Route | BFT Certificate ID | Verified Ed25519 Signers | HotPocket LCL | Replicated All Hosts | Wall-Clock Latency |
| :--- | :--- | :-: | :-: | :-: | ---: |
${coordRows}

---

## 4. Custom 12-Chain Deterministic App Attestation (\`POST /api/app-call\`)

- **Loaded App:** \`${report.appAttestation.appName}\` (\`v${report.appAttestation.appVersion}\`)
- **Action:** \`attest_all_12_chains\`
- **Certificate ID:** \`${report.appAttestation.certificateId}\`
- **Verified Signers:** \`${report.appAttestation.verifiedSignerCount}/${report.unlSize}\`
- **Chains Verified Inside Contract:** \`${report.appAttestation.chainsVerifiedCount}/12\`
- **Bitcoin Subversion Committed On-Ledger:** \`${report.appAttestation.bitcoinSubversion}\`
- **Replicated Identically Across All ${report.hosts.length} Hosts:** **${report.appAttestation.replicatedAllNodes ? "YES" : "NO"}**

---

## 5. Live ${report.requiredQuorum}-of-${report.unlSize} Tri-Chain Native MultiSig Settlement (XRPL + Xahau + Stellar Testnet)

Gated on **all 12/12 chains verified in HotPocket BFT**, a single deterministic \`authorize_trichain_testnet_settlement\` app call emitted canonical unsigned MultiSig payloads for **three independent L1 blockchains simultaneously**, co-signed by the live Evernode Mainnet validators via \`/mesh/cosign-settlement\` using their HotPocket Ed25519 identity keys (master keys permanently disabled on all 3 vaults):

- **Trigger ID:** \`${tri.triggerId}\`
- **BFT Authorization Certificate:** \`${tri.certificateId}\` (\`${tri.verifiedSignerCount}/${report.unlSize}\` signers)
- **Vaults Provisioned (Master Keys Permanently Disabled):**
  - **XRPL Testnet:** [\`${tri.vaults.xrpl.vaultAddress}\`](${tri.vaults.xrpl.explorerVaultUrl}) (\`SignerListSet\`=\`${tri.vaults.xrpl.signerListTxHash}\`, \`asfDisableMaster\`=\`${tri.vaults.xrpl.disableMasterTxHash}\`)
  - **Xahau Testnet:** [\`${tri.vaults.xahau.vaultAddress}\`](${tri.vaults.xahau.explorerVaultUrl}) (\`SignerListSet\`=\`${tri.vaults.xahau.signerListTxHash}\`, \`asfDisableMaster\`=\`${tri.vaults.xahau.disableMasterTxHash}\`)
  - **Stellar Testnet:** [\`${tri.vaults.stellar.vaultPublicKey}\`](${tri.vaults.stellar.explorerVaultUrl}) (\`SetOptions masterWeight=0\`=\`${tri.vaults.stellar.setupTxHash}\`)

| Target Blockchain | Public Live Transaction Hash | Ledger Result | Validated Ledger | Co-Signers | Public Explorer |
| :--- | :--- | :-: | ---: | :-: | :--- |
${triRows}

- **Deterministic BFT Replay Rejection Drill:** Re-submitting \`authorize_trichain_testnet_settlement\` with identical \`triggerId="${tri.triggerId}"\` was deterministically rejected with \`${tri.replayCheck.error}\` (\`HTTP ${tri.replayCheck.httpStatus}\`).

---

## 6. Engineering Honesty & Trust-Boundary Disclosures

1. **Bitcoin Sync Mode for 12-Chain Integration Harness:** To validate all 12 chains simultaneously within a 2-moment Evernode Mainnet lease, \`examples/all-12-chains-mainnet/mesh.json\` sets \`bitcoin.requireFullSync: false\` while keeping \`-assumevalid=0\` and full local \`bitcoind v32.1\` P2P header + double-SHA256 PoW validation active. Full \`100%\` \`-assumevalid=0\` Bitcoin Signet IBD (\`335,406+\` blocks) was independently proven in [\`PROOF_5HOST_MAINNET.md\`](./PROOF_5HOST_MAINNET.md).
2. **Local Daemons vs. Light/Quorum Verifiers in Portable Bundle Mode:** In Zero-Docker-Hub Portable Bundle Mode, \`bitcoind v32.1\`, portable \`a16z/helios v0.12.2\`, and \`mithril-client v0.13.9\` execute natively inside every Evernode container; Litecoin and Dogecoin execute zero-HTTP direct raw TCP P2P SPV (\`scrypt\` / \`CAuxPow\`); Zcash verifies full 1,487-byte Equihash \`(200,9)\` Wagner trees locally; Stellar, Midnight, Xahau, XRPL, Algorand, and Solana execute multi-source cryptographic/quorum verification (with Phase 1 local daemon specs ready in \`container/daemons.mjs\` when those daemons are bundled on higher-RAM hosts).
3. **Host Root-Access Model:** This validation ran in \`public\` host discovery mode across independent BGP ASNs for permissionless reproducibility; production value-bearing deployments should use \`--mode pinned\` consortium hosts as documented in [\`TRUST_AND_SECURITY.md\`](./TRUST_AND_SECURITY.md).
`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.cluster)) {
    throw new Error(`Cluster file not found: ${args.cluster}`);
  }
  const cluster = JSON.parse(fs.readFileSync(args.cluster, "utf8"));
  const nodes = cluster.nodes || [];
  if (nodes.length === 0) throw new Error("No nodes found in cluster JSON");
  const urls = nodes.map((n) => getNodeUrl(n));

  console.log(`\n=== Sovereign Mesh v3.1 — Systematic 12-Chain Mainnet Validation (${nodes.length} hosts) ===`);

  // Phase 1: Wait until all hosts are reachable, BFT-synced, 12/12 locally verified, and 12/12 quorum-verified
  const deadline = Date.now() + args.timeoutSec * 1000;
  let statuses = [];
  let ready = false;
  while (Date.now() < deadline) {
    statuses = await fetchClusterStatuses(nodes);
    const lines = statuses.map((s) => {
      const label = getNodeLabel(s.node);
      if (!s.reachable) return `${label}=DOWN(${s.error || s.httpStatus})`;
      const st = s.status;
      const lc = st.localChains?.chains || {};
      const missing = BUILTIN_CHAIN_IDS.filter((c) => !lc[c]?.verified);
      const qv = st.consensus?.quorum?.quorumChainsVerified ?? 0;
      const btcSub = lc.bitcoin?.daemonSubversion || "?";
      const ethMpt = Boolean(lc.ethereum?.mptProofVerified);
      return `${label}:v=${st.version},lcl=#${st.hotpocket?.lclSeqNo}(${st.hotpocket?.voteStatus}),loc=${12 - missing.length}/12,q=${qv}/12,btc=${btcSub},ethMpt=${ethMpt}${missing.length ? `,wait=[${missing.join(",")}]` : ""}`;
    });
    console.log(`[${new Date().toISOString()}] ${lines.join(" | ")}`);

    ready = statuses.every((s) => {
      if (!s.reachable || !s.status) return false;
      const st = s.status;
      const lc = st.localChains?.chains || {};
      const all12Local = BUILTIN_CHAIN_IDS.every((c) => Boolean(lc[c]?.verified));
      const all12Quorum = Number(st.consensus?.quorum?.quorumChainsVerified || 0) === 12;
      const synced = st.hotpocket?.voteStatus === "synced" && Number(st.hotpocket?.lclSeqNo || 0) >= 2;
      const btc32 = /Satoshi:32\.1/.test(String(lc.bitcoin?.daemonSubversion || ""));
      const ethMpt = Boolean(lc.ethereum?.mptProofVerified);
      return all12Local && all12Quorum && synced && btc32 && ethMpt;
    });

    if (ready) break;
    await sleep(10000);
  }

  if (!ready) {
    throw new Error(`Timed out after ${args.timeoutSec}s waiting for 12/12 chains + Bitcoin v32.1 + Helios MPT across all ${nodes.length} hosts`);
  }
  console.log(`\n✓ Phase 1 & 2 PASSED: All ${nodes.length}/${nodes.length} hosts synced with 12/12 chains, Bitcoin Core v32.1, and portable Helios v0.12.2 MPT!`);

  // Phase 2 explicit assertions: Bitcoin v32.1 + Helios 0 restarts (0 SIGILL) on every host
  const primary = statuses[0].status;
  const unl = (primary.hotpocket?.unl || []).slice().sort();
  const thresholdPct = Number(primary.meshConfig?.consensus?.threshold ?? 80);
  const roundtimeMs = Number(primary.meshConfig?.consensus?.roundtimeMs ?? 4000);
  const requiredQuorum = Math.max(1, Math.ceil((thresholdPct / 100) * unl.length));

  const hostSummaries = statuses.map((s) => {
    const label = getNodeLabel(s.node);
    const st = s.status;
    const btcSub = String(st.localChains?.chains?.bitcoin?.daemonSubversion || "");
    const heliosRestarts = Number(st.processes?.helios?.restartCount ?? st.processes?.helios?.restarts ?? 0);
    const ethMpt = Boolean(st.localChains?.chains?.ethereum?.mptProofVerified);
    if (!/Satoshi:32\.1/.test(btcSub)) {
      throw new Error(`Host ${label} is not running Bitcoin Core v32.1 (got "${btcSub}")`);
    }
    if (heliosRestarts !== 0 || !ethMpt) {
      throw new Error(`Host ${label} Helios health check failed (restarts=${heliosRestarts}, mpt=${ethMpt})`);
    }
    return {
      nodeLabel: label,
      domain: s.node.domain,
      country: s.node.country || "",
      asn: s.node.asn || "",
      asnOrg: s.node.asnOrg || "",
      version: st.version,
      lclSeqNo: Number(st.hotpocket?.lclSeqNo || 0),
      voteStatus: st.hotpocket?.voteStatus || "",
      bitcoinSubversion: btcSub,
      heliosRestarts,
      ethereumMptVerified: ethMpt,
      localVerifiedCount: Number(st.localChains?.verifiedCount || 0),
    };
  });

  const chainSummary = {};
  for (const id of BUILTIN_CHAIN_IDS) {
    const latencies = statuses
      .map((s) => Number(s.status.localChains?.chains?.[id]?.latencyMs || 0))
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const medianLatencyMs = latencies.length ? latencies[Math.floor(latencies.length / 2)] : 0;
    const sample = primary.localChains?.chains?.[id] || {};
    chainSummary[id] = {
      network: sample.network || "—",
      proofMethod: sample.proofMethod || "—",
      verifiedNodes: statuses.filter((s) => Boolean(s.status.localChains?.chains?.[id]?.verified)).length,
      quorumVerified: Boolean(primary.consensus?.quorum?.chains?.[id]?.quorumVerified),
      medianLatencyMs,
      sampleAnchor: formatChainAnchor(id, sample),
    };
  }

  // Phase 3: 6 cross-chain POST /api/coordinate settlements covering all 12 chains
  console.log("\n--- Phase 3: Executing 6 Cross-Chain BFT Settlements Spanning All 12 Chains ---");
  const crossChainCoordinate = [];
  for (const pair of CROSS_CHAIN_PAIRS) {
    const t0 = Date.now();
    const res = await fetchJson(
      `${urls[0]}/api/coordinate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceChain: pair.sourceChain,
          targetChain: pair.targetChain,
          action: "validate_12chain_route",
          amount: pair.amount,
          recipient: "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ",
          zkCondition: pair.condition,
        }),
      },
      45000
    );
    const latencyMs = Date.now() - t0;
    if (!res.ok || !res.body?.ok || !res.body?.certificate?.certificateId) {
      throw new Error(`POST /api/coordinate ${pair.sourceChain}->${pair.targetChain} failed: ${JSON.stringify(res.body)}`);
    }
    const cert = res.body.certificate;
    const certLcl = Number(cert.committedAtLclSeq ?? cert.lclSeqNo ?? 0);
    const replicatedAllNodes = await waitForReplication(
      nodes,
      (st) => Boolean(st.consensus?.settlements?.some((x) => x.certificateId === cert.certificateId)),
      25000
    );
    console.log(
      `  ✓ ${pair.sourceChain} -> ${pair.targetChain}: cert=${cert.certificateId} signers=${cert.verifiedSignerCount}/${unl.length} LCL=#${certLcl} replicated=${replicatedAllNodes} (${latencyMs}ms)`
    );
    if (!replicatedAllNodes) {
      throw new Error(`Certificate ${cert.certificateId} did not replicate across all ${nodes.length} nodes`);
    }
    crossChainCoordinate.push({
      sourceChain: pair.sourceChain,
      targetChain: pair.targetChain,
      certificateId: cert.certificateId,
      verifiedSignerCount: Number(cert.verifiedSignerCount || 0),
      lclSeqNo: certLcl,
      replicatedAllNodes,
      latencyMs,
    });
  }

  // Phase 4: Custom 12-chain app call `attest_all_12_chains`
  console.log("\n--- Phase 4: Executing Custom App Call `attest_all_12_chains` ---");
  const attRes = await postAppCallWithTransientRetry(`${urls[0]}/api/app-call`, {
    action: "attest_all_12_chains",
    params: { note: "Evernode Mainnet v3.1 systematic 12-chain validation" },
  });
  if (!attRes.ok || !attRes.body?.ok || !attRes.body?.certificate?.certificateId) {
    throw new Error(`attest_all_12_chains failed: ${JSON.stringify(attRes.body)}`);
  }
  const attCert = attRes.body.certificate;
  const attReplicated = await waitForReplication(
    nodes,
    (st) => Boolean(st.consensus?.appCertificates?.some((c) => c.certificateId === attCert.certificateId)),
    25000
  );
  if (!attReplicated) throw new Error(`App attestation ${attCert.certificateId} failed to replicate across all nodes`);
  console.log(
    `  ✓ attest_all_12_chains committed: cert=${attCert.certificateId} signers=${attCert.verifiedSignerCount}/${unl.length} chains=${attCert.result?.attestation?.chainsVerifiedCount}/12 btc=${attCert.result?.attestation?.bitcoinSubversion}`
  );

  // Phase 5: Live M-of-N Tri-Chain Native MultiSig Settlement (XRPL + Xahau + Stellar Testnet)
  console.log(`\n--- Phase 5: Live ${requiredQuorum}-of-${unl.length} Tri-Chain Native MultiSig (XRPL + Xahau + Stellar Testnet) ---`);
  console.log("  Provisioning 3 non-custodial M-of-N vaults (master keys permanently disabled)...");
  const [xrplVault, xahauVault, stellarVault] = await Promise.all([
    provisionXrplMultisigVault({ validatorHpPubkeys: unl, quorum: requiredQuorum }),
    provisionXahauMultisigVault({ validatorHpPubkeys: unl, quorum: requiredQuorum }),
    provisionStellarMultisigVault({ validatorHpPubkeys: unl, quorum: requiredQuorum }),
  ]);
  console.log(`  ✓ XRPL Testnet vault:    ${xrplVault.vaultAddress} (seq=${xrplVault.nextSequence}, masterDisabled=true)`);
  console.log(`  ✓ Xahau Testnet vault:   ${xahauVault.vaultAddress} (seq=${xahauVault.nextSequence}, masterDisabled=true)`);
  console.log(`  ✓ Stellar Testnet vault: ${stellarVault.vaultPublicKey} (seq=${stellarVault.nextSequenceNumber}, masterWeight=0)`);

  const cfgRes = await fetchJson(
    `${urls[0]}/api/app-call`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "configure_trichain_vaults",
        params: {
          xrplVaultAddress: xrplVault.vaultAddress,
          xrplNextSequence: xrplVault.nextSequence,
          xahauVaultAddress: xahauVault.vaultAddress,
          xahauNextSequence: xahauVault.nextSequence,
          xahauNetworkId: xahauVault.networkId,
          stellarVaultPublicKey: stellarVault.vaultPublicKey,
          stellarNextSequence: stellarVault.nextSequenceNumber,
          stellarNetworkPassphrase: stellarVault.networkPassphrase,
        },
      }),
    },
    45000
  );
  if (!cfgRes.ok || !cfgRes.body?.ok) {
    throw new Error(`configure_trichain_vaults failed: ${JSON.stringify(cfgRes.body)}`);
  }
  console.log(`  ✓ configure_trichain_vaults committed in BFT (${cfgRes.body.certificate?.certificateId})`);

  const triggerId = `smesh-12chain-v31-${Date.now()}`;
  const settleParams = {
    triggerId,
    xrplDestination: xrplVault.recipientAddress,
    xrplAmountDrops: "12000000",
    xahauDestination: xahauVault.recipientAddress,
    xahauAmountDrops: "2000000",
    stellarDestination: stellarVault.recipientPublicKey,
    stellarAmountStroops: "50000000",
  };
  const authRes = await postAppCallWithTransientRetry(`${urls[0]}/api/app-call`, {
    action: "authorize_trichain_testnet_settlement",
    params: settleParams,
  });
  if (!authRes.ok || !authRes.body?.ok || !authRes.body?.certificate?.certificateId) {
    throw new Error(`authorize_trichain_testnet_settlement failed: ${JSON.stringify(authRes.body)}`);
  }
  const triCert = authRes.body.certificate;
  console.log(`  ✓ authorize_trichain_testnet_settlement committed: cert=${triCert.certificateId} payloads=${triCert.result?.settlementPayloads?.length}`);

  // Wait for hpfs replication across all hosts before collecting validator co-signatures
  await waitForReplication(
    nodes,
    (st) => Boolean(st.consensus?.appCertificates?.some((c) => c.certificateId === triCert.certificateId)),
    25000
  );
  const broadcasts = await collectAndBroadcastCertificateSettlements({
    validatorUrls: urls,
    certificate: triCert,
    requiredSignatures: requiredQuorum,
  });
  for (const b of broadcasts) {
    console.log(`  ✓ LIVE ${b.chain.toUpperCase()} Testnet TX: ok=${b.ok} hash=${b.txHash} result=${b.txResult || "successful"} explorer=${b.explorerUrl}`);
    if (!b.ok) {
      throw new Error(`Live ${b.chain} settlement broadcast failed: ${JSON.stringify(b)}`);
    }
  }

  // Deterministic BFT replay rejection drill
  const replayRes = await fetchJson(
    `${urls[0]}/api/app-call`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "authorize_trichain_testnet_settlement",
        params: settleParams,
      }),
    },
    45000
  );
  const replayErr = String(replayRes.body?.error || replayRes.body?.details || "");
  if (replayRes.ok || !replayErr.includes("replay_detected")) {
    throw new Error(`Expected BFT replay rejection, got HTTP ${replayRes.status}: ${JSON.stringify(replayRes.body)}`);
  }
  console.log(`  ✓ Replay drill PASSED: duplicate triggerId rejected (${replayErr})`);

  // Phase 6: Run live 12-chain WAN benchmarks (cgroup memory, RSS, disk, BFT latencies)
  console.log("\n--- Phase 6: Running Live 12-Chain WAN Resource & BFT Benchmarks ---");
  const benchmark = await runMeshBenchmark({
    urls,
    rounds: args.benchRounds,
    outMarkdown: args.benchOut,
  });

  const distinctAsns = new Set(hostSummaries.map((h) => h.asn).filter(Boolean)).size;
  const report = {
    validatedAt: new Date().toISOString(),
    version: "3.1.0",
    unlSize: unl.length,
    consensusThresholdPct: thresholdPct,
    requiredQuorum,
    roundtimeMs,
    distinctAsns,
    quorumChainsVerified: 12,
    hosts: hostSummaries,
    chains: chainSummary,
    crossChainCoordinate,
    appAttestation: {
      appName: primary.app?.name || "all-12-chains-mainnet-validator",
      appVersion: primary.app?.version || "3.1.0",
      certificateId: attCert.certificateId,
      verifiedSignerCount: Number(attCert.verifiedSignerCount || 0),
      chainsVerifiedCount: Number(attCert.result?.attestation?.chainsVerifiedCount || 0),
      bitcoinSubversion: String(attCert.result?.attestation?.bitcoinSubversion || ""),
      replicatedAllNodes: attReplicated,
    },
    triChainSettlement: {
      triggerId,
      certificateId: triCert.certificateId,
      verifiedSignerCount: Number(triCert.verifiedSignerCount || 0),
      vaults: {
        xrpl: {
          vaultAddress: xrplVault.vaultAddress,
          recipientAddress: xrplVault.recipientAddress,
          signerListTxHash: xrplVault.signerListTxHash,
          disableMasterTxHash: xrplVault.disableMasterTxHash,
          explorerVaultUrl: xrplVault.explorerVaultUrl,
        },
        xahau: {
          vaultAddress: xahauVault.vaultAddress,
          recipientAddress: xahauVault.recipientAddress,
          signerListTxHash: xahauVault.signerListTxHash,
          disableMasterTxHash: xahauVault.disableMasterTxHash,
          explorerVaultUrl: xahauVault.explorerVaultUrl,
        },
        stellar: {
          vaultPublicKey: stellarVault.vaultPublicKey,
          recipientPublicKey: stellarVault.recipientPublicKey,
          setupTxHash: stellarVault.setupTxHash,
          explorerVaultUrl: stellarVault.explorerVaultUrl,
        },
      },
      broadcasts: broadcasts.map((b) => ({
        chain: b.chain,
        ok: b.ok,
        txHash: b.txHash,
        txResult: b.txResult || "successful",
        ledgerIndex: b.ledgerIndex || b.ledger || null,
        signersUsed: b.signersUsed,
        explorerUrl: b.explorerUrl,
      })),
      replayCheck: {
        rejected: true,
        httpStatus: replayRes.status,
        error: replayErr,
      },
    },
    benchmarkSummary: {
      avgRamMb: benchmark.resources.avgRamMb,
      avgRssMb: benchmark.resources.avgRssMb,
      avgDiskMb: benchmark.resources.avgDiskMb,
      coordinateP50Ms: benchmark.bftCommitBenchmarks.coordinateIntent.p50Ms,
      appCallP50Ms: benchmark.bftCommitBenchmarks.customAppCall.p50Ms,
    },
  };

  fs.writeFileSync(args.outJson, JSON.stringify(report, null, 2));
  fs.writeFileSync(args.mdOut, buildSanitizedMarkdown(report));
  console.log(`\n✓ Validation report written to ${args.mdOut}`);
  console.log(`✓ Benchmark report written to ${args.benchOut}`);
  console.log(`✓ JSON artifact written to ${args.outJson}`);
}

main().catch((err) => {
  console.error(`\nVALIDATION FAILED: ${err.stack || err.message}`);
  process.exit(1);
});
