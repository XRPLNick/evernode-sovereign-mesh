# Evernode Sovereign Mesh v3.1

> **Live 5-Host 12-Chain Evernode Mainnet Validation Verified (`v3.1.0`):** [`VALIDATION_12CHAINS_MAINNET.md`](./VALIDATION_12CHAINS_MAINNET.md) · [`BENCHMARKS_12CHAINS_MAINNET.md`](./BENCHMARKS_12CHAINS_MAINNET.md)  
> All **12/12 blockchains** validated simultaneously across **5 BGP-ASN-diverse Evernode Mainnet hosts (4 countries: GB, DE, SE, US)** under `80%` (`4-of-5`) HotPocket BFT consensus running **Bitcoin Core `v32.1` (`/Satoshi:32.1.0/`)** and **portable baseline `x86-64` `a16z/helios v0.12.2` (0 `SIGILL`, 0 restarts, MPT verified on 5/5 hosts)** — completing 6/6 cross-chain BFT settlements spanning all 12 chains, `attest_all_12_chains`, and a **live `4-of-5` Tri-Chain Native MultiSig settlement across XRPL Testnet (`tesSUCCESS`) + Xahau Testnet (`tesSUCCESS`) + Stellar Testnet (`successful`)** with BFT replay rejection.
>
> **Live 5-Host Full-Sync Bitcoin Signet Dual-Chain Proof (`v2.2.0`):** [`PROOF_5HOST_MAINNET.md`](./PROOF_5HOST_MAINNET.md) · [`BENCHMARKS_5HOST_MAINNET.md`](./BENCHMARKS_5HOST_MAINNET.md)  
> One live Bitcoin Signet P2P transaction (block `#335,408`, verified locally across `100%`-synced `-assumevalid=0` `bitcoind` nodes) atomically triggered **native `4-of-5` MultiSig settlements on BOTH Xahau Testnet (`tesSUCCESS`) and Stellar Testnet (`successful: true`)** while surviving a real 1-host outage (`4/5 = 80%`) and enforcing `80%` safety halt (`3/5 = 60% < 80%`) + double-layer replay protection.

**Independently operated, programmable multichain BFT networks on demand — powered by Evernode + HotPocket.**

Choose your blockchains, validator count, BFT consensus threshold, host security mode (`public` auto-discovery or `pinned` multi-org consortium), and custom deterministic application logic in one declarative `mesh.json` + `app.cjs` — then launch locally or deploy across Evernode Mainnet in minutes without needing to understand HotPocket, Sashimono, or Xahau plumbing.

---

## What Makes v2.0 Different

- **Declarative SDK (`mesh.json` + `defineMeshApp`):** Define `chains`, `validators`, `consensus` (`threshold`, `roundtimeMs`), `deployment.mode` (`public` vs `pinned`), and deterministic application actions in clean JS.
- **Selective Local L1 Daemons:** Containers **only** launch heavy daemons (`bitcoind`, `helios`) and run verifiers for the exact chains enabled in `mesh.json` — e.g., an `["ethereum", "midnight", "xahau"]` network never starts `bitcoind` or `mithril-client`.
- **Zero-Rebuild Custom App Deployment:** `sovereign-mesh deploy` delivers your `mesh.json` and `app.cjs` straight into prebuilt `ghcr.io/xrplnick/evernode-sovereign-mesh:latest` containers via the owner-signed `/mesh/bootstrap` ceremony — no custom Docker registry required.
- **Pluggable Chain Adapter Architecture (`adapters/`):** Ships with **6 live built-in adapters** (featuring **Ethereum `a16z/helios` v0.12.2** as the first modular adapter showcase) plus `registerAdapter(...)` for custom chains.
- **Honest Trust Boundaries & Reproducible Benchmarks:** Every trust assumption, threat model, competitor trade-off, and live cluster benchmark is documented and reproducible:
  - [TRUST_AND_SECURITY.md](./TRUST_AND_SECURITY.md) — Exact per-chain cryptography, weak-subjectivity checkpoints, host root-access threat model (`public` vs `pinned`), and BFT determinism guarantees.
  - [COMPETITIVE_ANALYSIS.md](./COMPETITIVE_ANALYSIS.md) — Zero-spin engineering comparison against **Tangle Blueprints**, **Chainlink CRE**, **ICP Chain Fusion**, **EigenLayer AVS**, **THORChain**, **Akash**, and **Flux**.
  - [VALIDATION_12CHAINS_MAINNET.md](./VALIDATION_12CHAINS_MAINNET.md) — **Live 5-Host 12-Chain Evernode Mainnet Validation Report (`v3.1.0`)** (5 BGP ASNs across 4 countries, Bitcoin Core `/Satoshi:32.1.0/`, zero-`SIGILL` portable Helios `v0.12.2`, 12/12 local + BFT quorum matrix, 6/6 cross-chain BFT settlements, and live `4-of-5` XRPL + Xahau + Stellar Testnet MultiSig hashes).
  - [BENCHMARKS_12CHAINS_MAINNET.md](./BENCHMARKS_12CHAINS_MAINNET.md) — **Live 5-Host 12-Chain Evernode Mainnet WAN Benchmarks (`v3.1.0`)** (all 12/12 chains `5/5 QUORUM OK`, avg `1,986.7 MB` cgroup total RAM, `906.3 MB` disk, `12–13 MB` rotated logs, and 5-node WAN BFT latency).
  - [PROOF_5HOST_MAINNET.md](./PROOF_5HOST_MAINNET.md) — **Live 5-Host Evernode Mainnet Full-Sync Bitcoin Proof Report** (5 BGP ASNs, `100%` `-assumevalid=0` Bitcoin Signet sync, public Xahau + Stellar `4-of-5` TX hashes, real host failure, `80%` safety halt + recovery, replay drills, and full engineering disclosures).
  - [BENCHMARKS_5HOST_MAINNET.md](./BENCHMARKS_5HOST_MAINNET.md) — **Live Evernode Mainnet WAN Benchmarks** (full cgroup total/peak/anon/cache/RSS memory, CPU, disk, `<= 20 MB` log rotation, and `4/5` WAN BFT finality p50/p95).
  - [BENCHMARKS.md](./BENCHMARKS.md) — Empirical local 3-node container measurements (verification latency, RAM/disk footprint, HotPocket BFT finality p50/p95, and crypto ops/sec).

---

## Built-In Pluggable Chain Adapters (12 Chains: Phase 1 Core + Phase 2 Expansion)

| Adapter ID | Phase | Local Cryptographic Verification Engine Inside Every Validator | Local Daemon / P2P Mode |
| :--- | :-: | :--- | :--- |
| **`bitcoin`** | P1 | Upstream **Bitcoin Core `bitcoind` v32.1** (`-prune=550`, Signet/Testnet4/**Mainnet** + **`AssumeUTXO` `loadtxoutset`**) + 80-byte raw header double-SHA256 & `nBits` PoW + `gettxoutproof` | `bitcoind` (`127.0.0.1:38332`) |
| **`ethereum`** | P1 | Baseline `x86-64` **`a16z/helios` v0.12.2** Rust light client (no AVX2 `SIGILL`) verifying **Beacon BLS12-381 Sync Committee** + **`eth_getProof` MPT** + **automatic multi-Execution-RPC failover** | `helios` (`127.0.0.1:18545`) |
| **`cardano`** | P1 | Upstream **IOG `mithril-client` v0.13.9** SPO STM Genesis-VK verification + direct Ouroboros P2P relay probe (`cardano-node` relay supported strictly on `--mode pinned` `>=16 GB / >=200 GB` hosts) | `mithril-client` / pinned `cardano-node` |
| **`stellar`** | P1 | **Local-First `stellar-core` SQLite SCP watcher** (`127.0.0.1:11626`, `CATCHUP_RECENT=0`) + multi-validator raw binary XDR `LedgerHeader` SHA-256 fallback + native `M-of-N` XDR MultiSig | `stellar-core` or XDR quorum |
| **`midnight`** | P1 | **Local-First pruned `midnight-node`** (`--state-pruning 256`, `127.0.0.1:19944`) + local **SCALE encoding & RFC-7693 `Blake2b-256`** verification of `finalizedHash` & `stateRoot` | `midnight-node` or SCALE quorum |
| **`xahau`** | P1 | **Local-First `xahaud`** (`online_delete=256`, `127.0.0.1:16005`) + multi-peer UNL validated ledger quorum + native `M-of-N` `SignerListSet` (`asfDisableMaster`) MultiSign | `xahaud` or UNL quorum |
| **`xrpl`** | **P2 #1** | **Local-First `rippled`** (`online_delete=256`, `127.0.0.1:15005`) + XRPL Foundation/Ripple UNL validated ledger quorum + **native `M-of-N` XRPL MultiSign (`SignerListSet` + `asfDisableMaster`)** | `rippled` or UNL quorum |
| **`litecoin`** | **P2 #2** | **Local-First `litecoind` (`-prune=550`)** OR **zero-HTTP direct raw TCP P2P `getheaders` (`port 9333`)** + local **`scrypt(N=1024, r=1, p=1)` PoW** verification | `litecoind` or Direct TCP P2P |
| **`dogecoin`** | **P2 #3** | **Local-First `dogecoind` (`-prune=2200`)** OR **zero-HTTP direct raw TCP P2P `getheaders` (`port 22556`)** + full **`CAuxPow` merged-mining coinbase Merkle + parent `scrypt` PoW** verification | `dogecoind` or Direct TCP P2P |
| **`algorand`** | **P2 #4** | **Local-First `algod` Fast-Catchup** (`127.0.0.1:18080`) + multi-node round/State-Proof anchor + **native `M-of-N` Ed25519 `MultisigAddr` & canonical MsgPack `msig` settlement** | `algod` or Multi-Node quorum |
| **`solana`** | **P2 #5** | Multi-provider `commitment: "finalized"` (`>=2/3` supermajority rooted) slot & `blockhash` quorum + raw Ed25519 Base58 validator keys (hardware guardrail blocks full `agave` validator in containers) | Finalized light quorum |
| **`zcash`** | **P2 #6** | Pure zero-dependency **1,487-byte Equihash `(n=200, k=9)` Wagner binary-tree `ZcashPoW` Blake2b collision proof** + compact `nBits` PoW + `finalSaplingRoot` shielded commitment root | Local `zebrad` (pinned) or Equihash header |

---

## 60-Second Developer Quick Start

### 1. Scaffold & Validate Your Own Custom Multichain Network
```bash
# Scaffold a 3-chain Ethereum (Helios) + Midnight + Xahau network
node cli/sovereign-mesh.mjs init ./my-mesh \
  --chains ethereum,midnight,xahau \
  --validators 3 \
  --threshold 66 \
  --mode public

# Validate manifest, BFT quorum math, host policy & custom app.cjs
node cli/sovereign-mesh.mjs validate --config ./my-mesh/mesh.json
```

### 2. Run Unit & SDK Tests (Zero External Dependencies)
```bash
npm test
```

### 3. Spin Up & Verify the Flagship 6-Chain 3-Node HotPocket BFT Cluster Locally
Runs **3 isolated networked Podman/Docker containers** (`sovereign-mesh-1`, `2`, `3`) with all 6 chains (including live Ethereum `Helios` BLS12-381 + MPT proofs) and executes both `POST /api/coordinate` and custom `POST /api/app-call`:
```bash
./scripts/run-local-3node-mesh.sh
./scripts/verify-3node-mesh.sh
```
Open the live **Consensus X-Ray Dashboard** at:
- Node 1: `http://127.0.0.1:18181`
- Node 2: `http://127.0.0.1:18182`
- Node 3: `http://127.0.0.1:18183`

Check status or run reproducible live benchmarks at any time:
```bash
node cli/sovereign-mesh.mjs status
node cli/sovereign-mesh.mjs benchmark --rounds 5 --out BENCHMARKS.md
```

### 4. Deploy Across Evernode Mainnet (`public` Discovery OR `pinned` Consortium Mode)
```bash
cd cli && npm install && cd ..

# Mode A: Public Evernode Mainnet host auto-discovery (pre-flight dry run)
node cli/sovereign-mesh.mjs deploy \
  --config mesh.json \
  --mode public \
  --dry-run \
  --wallet-file /path/to/.evernode-mainnet-tenant.json

# Mode B: Sovereign Consortium / Pinned Hosts (strictly verifies ONLY your N hosts; never substitutes public hosts)
node cli/sovereign-mesh.mjs deploy \
  --config mesh.json \
  --mode pinned \
  --hosts rHost1Address...,rHost2Address...,rHost3Address... \
  --dry-run \
  --wallet-file /path/to/.evernode-mainnet-tenant.json
```

---

## Reference Examples Included

- [`mesh.json`](./mesh.json) & [`examples/flagship-6chain/`](./examples/flagship-6chain/) — **Flagship 6-Chain Sovereign Mesh** (`bitcoin`, `ethereum`, `cardano`, `stellar`, `midnight`, `xahau`) + `sovereign-multichain-treasury-guard` custom BFT app.
- [`examples/btc-xahau-stellar-bridge/`](./examples/btc-xahau-stellar-bridge/) — **5-Validator (`80%` = `4-of-5`) Bitcoin Signet $\rightarrow$ Native Xahau Testnet + Stellar Testnet Dual-Settlement App**: full Bitcoin sync (`-assumevalid=0`), 78-byte `SMESH1` `OP_RETURN` trigger, non-custodial `4-of-5` native multisig vaults (`asfDisableMaster` / `masterWeight=0`), double-layer replay protection, BGP ASN diversity checks, and automated host failure/recovery drills (`sovereign-mesh prove`).
- [`examples/flagship-5chain/mesh.json`](./examples/flagship-5chain/mesh.json) — Preserved v1.0 5-chain flagship manifest.
- [`examples/phase2-multichain-expansion/`](./examples/phase2-multichain-expansion/) — **Phase 2 6-Chain Expansion Router** (`xrpl`, `litecoin`, `dogecoin`, `algorand`, `solana`, `zcash`) emitting deterministic native `4-of-5` MultiSig settlements on BOTH **XRP Ledger** and **Algorand** using the exact same validator Ed25519 keys.
- [`examples/eth-midnight-guard/`](./examples/eth-midnight-guard/) — Lightweight 3-chain starter (`ethereum`, `midnight`, `xahau`) showing selective daemon startup (omits `bitcoind` and `mithril-client` automatically) and custom Helios + Midnight circuit-breaker logic in ~60 lines of JS.

### Reproduce the 5-Node `80%` Dual-Chain Proof End-to-End (Zero Docker Hub, Zero Signet Faucet)
```bash
# 1. Pre-flight BGP ASN diversity & XAH/EVR cost check across 5 Evernode Mainnet hosts (--bundle needs no Docker Hub login):
cd cli && npm install && cd ..
node cli/deploy-mesh-evernode.mjs \
  --config examples/btc-xahau-stellar-bridge/mesh.json \
  --bundle --moments 8 --dry-run \
  --distinct-ip-required --distinct-subnet16-required \
  --distinct-root-domain-required --distinct-asn-required \
  --wallet-file /path/to/.evernode-mainnet-tenant.json

# 2. Deploy the 5-host 80% K_5 cluster onto Evernode Mainnet (remove --dry-run):
node cli/deploy-mesh-evernode.mjs \
  --config examples/btc-xahau-stellar-bridge/mesh.json \
  --bundle --moments 8 \
  --distinct-ip-required --distinct-subnet16-required \
  --distinct-root-domain-required --distinct-asn-required \
  --wallet-file /path/to/.evernode-mainnet-tenant.json \
  --output .evernode-mesh-cluster.json

# 3. Run the autonomous proof harness (--intent-mode needs no Signet faucet; omit for funded SMESH1 OP_RETURN mode):
node scripts/reproduce-5node-e2e.mjs \
  --cluster .evernode-mesh-cluster.json \
  --intent-mode \
  --bench-out BENCHMARKS_5HOST_MAINNET.md \
  --out proof-5host-mainnet.json
```
