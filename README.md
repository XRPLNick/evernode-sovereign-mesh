# Evernode Sovereign Mesh v2.0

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
  - [BENCHMARKS.md](./BENCHMARKS.md) — Empirical live 3-node container measurements (verification latency, RAM/disk footprint, HotPocket BFT finality p50/p95, and crypto ops/sec).

---

## Built-In Pluggable Chain Adapters (6 Chains)

| Adapter ID | Local Verification Engine Inside Every Validator | Local Daemon? |
| :--- | :--- | :--- |
| **`ethereum`** *(NEW)* | Upstream **`a16z/helios` v0.12.2** Rust light client (SHA-256 verified) verifying **Beacon Chain BLS12-381 Sync Committee** ($\ge 342/512$ validators) + **`eth_getProof` Merkle-Patricia Trie (MPT)** account verification on Ethereum Mainnet with dual-Beacon weak-subjectivity checkpoint cross-verification | `helios` (`127.0.0.1:18545`) |
| **`bitcoin`** | Upstream **Bitcoin Core `bitcoind` v28.1** (`-prune=550`, Signet or Mainnet) P2P node + local 80-byte raw block header double-SHA256 & compact `nBits` PoW verification | `bitcoind` (`127.0.0.1:38332`) |
| **`cardano`** | Upstream **IOG `mithril-client` v0.13.9** statically linked binary verifying live Cardano Mainnet SPO STM certificate chains to `GENESIS_VERIFICATION_KEY` | CLI on demand |
| **`stellar`** | Multi-validator Horizon cross-check + local **SHA-256 recomputation over raw binary XDR `LedgerHeader`** | Stateless |
| **`midnight`** | Multi-endpoint Substrate finalized header verification + local **SCALE encoding & RFC-7693 `Blake2b-256` verification** of `finalizedHash` & `stateRoot` | Stateless |
| **`xahau`** | Independent Mainnet Xahau peers validated UNL ledger quorum check | Stateless |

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
- [`examples/eth-midnight-guard/`](./examples/eth-midnight-guard/) — Lightweight 3-chain starter (`ethereum`, `midnight`, `xahau`) showing selective daemon startup (omits `bitcoind` and `mithril-client` automatically) and custom Helios + Midnight circuit-breaker logic in ~60 lines of JS.

### Reproduce the 5-Node `80%` Dual-Chain Proof End-to-End
```bash
# 1. Pre-flight BGP ASN diversity & XAH/EVR cost check across 5 Evernode hosts (Docker Hub unlocks v1.0.0+ hosts):
node cli/sovereign-mesh.mjs deploy \
  --config examples/btc-xahau-stellar-bridge/mesh.json \
  --image docker.io/<dockerhub-user>/evernode-sovereign-mesh:latest \
  --moments 6 --dry-run --wallet-file /path/to/.evernode-mainnet-tenant.json

# 2. Initialize local Bitcoin Signet trigger wallet (tb1q...) & fund with >= 2,000 Signet sats:
node cli/sovereign-mesh.mjs btc-trigger --init-wallet

# 3. After deploying the 5-host cluster (remove --dry-run), run the autonomous proof harness
#    (100% BTC sync -> 4-of-5 Xahau+Stellar vaults -> Signet OP_RETURN -> 1-host failure drill -> dual L1 broadcast -> replay & recovery drills):
node cli/sovereign-mesh.mjs prove --cluster .evernode-mesh-cluster.json --out PROOF_REPORT.json
```
