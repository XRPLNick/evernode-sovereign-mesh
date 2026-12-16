<div align="center">

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/brand/logo-light.svg" />
  <img src="docs/brand/logo-light.svg" width="400" alt="Sovereign Mesh" />
</picture>

<br />
<br />

**Programmable multichain BFT networks on demand — powered by Evernode.**

<p>
  <a href="#quickstart">Quickstart</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="#capabilities">Capabilities</a> &nbsp;·&nbsp;
  <a href="#supported-blockchains">Supported Chains</a> &nbsp;·&nbsp;
  <a href="#examples">Examples</a> &nbsp;·&nbsp;
  <a href="#packages">Packages</a> &nbsp;·&nbsp;
  <a href="#documentation">Documentation</a> &nbsp;·&nbsp;
  <a href="VALIDATION_12CHAINS_MAINNET.md">Mainnet Proofs</a>
</p>

</div>

---

**Sovereign Mesh** is a modular SDK, CLI, and container runtime for spinning up independently operated, programmable multichain [HotPocket](https://docs.evernode.org/) BFT networks across [Evernode](https://evernode.org/). Define your blockchains, validator count, consensus threshold, host security policy (`public` auto-discovery or `pinned` consortium), and custom deterministic application logic in one `mesh.json` + `app.cjs` — then co-locate real upstream L1 clients and cryptographic verifiers across **12 blockchains** with native `M-of-N` MultiSig settlement and zero manual HotPocket, Sashimono, or Xahau plumbing.

> [!NOTE]
> **Verified Live on Evernode Mainnet (`v3.1.0`)** — All **12/12 blockchains** ran and reached `4-of-5` (`80%`) HotPocket BFT quorum simultaneously across **5 BGP-ASN-diverse Evernode Mainnet hosts in 4 countries (GB, DE, SE, US)** running **Bitcoin Core `v32.1` (`/Satoshi:32.1.0/`)** and **portable baseline `x86-64` `a16z/helios v0.12.2` (0 `SIGILL`, 0 restarts, MPT verified 5/5)**, executing 6/6 cross-chain BFT settlements and a **live `4-of-5` Tri-Chain Native MultiSig settlement** confirmed on [XRPL Testnet](https://testnet.xrpl.org/transactions/9BFF62A4DF81BA9977CF1950972847A799C68DA5EDFA594A900F9662DAD12564), [Xahau Testnet](https://explorer.xahau-test.net/86AAFF37BE48B921B3AE6177F1558BD57F695464F1C0D492477172E7581EEFE2), and [Stellar Testnet](https://stellar.expert/explorer/testnet/tx/26344bb3e23970f199177e50204f5db1fbd0a1ae119b46539e5eea22e06730da) with replay rejection. Inspect the full reports in [VALIDATION_12CHAINS_MAINNET.md](VALIDATION_12CHAINS_MAINNET.md), [BENCHMARKS_12CHAINS_MAINNET.md](BENCHMARKS_12CHAINS_MAINNET.md), and the full-sync `-assumevalid=0` Bitcoin Signet outage/recovery proof in [PROOF_5HOST_MAINNET.md](PROOF_5HOST_MAINNET.md).

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/brand/architecture-light.svg" />
  <img src="docs/brand/architecture-light.svg" width="100%" alt="Sovereign Mesh multichain HotPocket BFT architecture: 12 independent L1 verifiers across 5 Evernode Mainnet hosts reaching 80% BFT quorum and co-signing native M-of-N L1 multisig vaults" />
</picture>

<br />

Every Evernode validator runs **only** the local daemons and cryptographic verifiers declared in `mesh.json`, exchanges Ed25519-signed chain observations over encrypted HotPocket NPL, and executes your deterministic `defineMeshApp` contract only after an `M-of-N` sliding-window BFT quorum agrees. Authorized settlements are co-signed directly by the validators' HotPocket Ed25519 keys onto non-custodial L1 multisig vaults whose master keys are permanently disabled on-ledger.

## Capabilities

| Capability | Design |
|---|---|
| **Declarative Multichain SDK** | Configure `chains`, `validators`, BFT `threshold`, `roundtimeMs`, host diversity rules, and deterministic actions in `mesh.json` + `app.cjs` with built-in replay protection. |
| **Co-Located Upstream L1 Clients** | Runs unmodified native Linux binaries inside every validator container — **Bitcoin Core `v32.1`**, **portable `x86-64` `a16z/helios v0.12.2`**, **IOG `mithril-client v0.13.9`**, plus zero-HTTP direct TCP P2P SPV and pure-Node cryptographic verifiers. |
| **Selective Resource Footprint** | Launches heavy daemons strictly for enabled chains; measured live at **`1,986.7 MB`** avg cgroup total RAM and **`906.3 MB`** disk (`12–13 MB` rotated logs) with all 12 chains active simultaneously, and `< 1.5 GB` for lightweight 3-chain meshes. |
| **Non-Custodial `M-of-N` Settlement** | Zero-dependency binary codecs and canonical transaction builders for **XRPL**, **Xahau** (`SignerListSet` + `asfDisableMaster`), **Stellar** (`masterWeight=0`), and **Algorand** (`MultisigAddr` + canonical MsgPack `msig`) reusing validator Ed25519 keys. |
| **Public & Pinned Host Modes** | `--mode public` enforces unique IPv4, `/16`, root domain, and BGP ASN diversity plus bidirectional $K_N$ P2P probing; `--mode pinned` locks strict multi-organization consortium hosts with zero public fallback. |
| **Zero-Docker-Hub Bundle Deploy** | `--bundle` ships SHA-256 verified portable Linux `amd64` binaries straight into official Evernode Sashimono hosts and activates BFT via a deadlock-free `20% -> 60% -> 80%` threshold ladder. |

## Supported Blockchains

All **12 built-in pluggable adapters** ship in [`adapters/`](adapters/) and can be mixed arbitrarily in `mesh.json` (or extended with custom chains via `registerAdapter(...)`):

| Chain | Cryptographic Verification Engine Inside Every Validator | Local Daemon / Settlement Mode |
|---|---|---|
| **Bitcoin** (`bitcoin`) | Upstream **Bitcoin Core `v32.1`** (`-prune=550`, `-assumevalid=0`, Signet / Testnet4 / Mainnet + `AssumeUTXO` `loadtxoutset`) + 80-byte raw header double-SHA256 & `nBits` PoW + `gettxoutproof` | Local `bitcoind` (`127.0.0.1:38332`) |
| **Ethereum** (`ethereum`) | Portable baseline `x86-64` **`a16z/helios v0.12.2`** verifying Beacon **BLS12-381 Sync Committee** + **`eth_getProof` MPT** with automatic multi-Execution-RPC failover | Local `helios` (`127.0.0.1:18545`) |
| **Cardano** (`cardano`) | Upstream **IOG `mithril-client v0.13.9`** verifying SPO STM certificate chains against `GENESIS_VERIFICATION_KEY` (`cardano-node` relay supported on pinned `>=16 GB` hosts) | Local `mithril-client` / pinned `cardano-node` |
| **Stellar** (`stellar`) | Local-first **`stellar-core`** SQLite SCP watcher (`CATCHUP_RECENT=0`) or multi-validator raw binary XDR `LedgerHeader` SHA-256 quorum | `stellar-core` / XDR quorum · **Native `M-of-N` MultiSig** |
| **Midnight** (`midnight`) | Local-first pruned **`midnight-node`** (`--state-pruning 256`) or multi-endpoint Substrate SCALE encoding & RFC-7693 `Blake2b-256` finality verification | `midnight-node` / SCALE quorum |
| **Xahau** (`xahau`) | Local-first **`xahaud`** (`online_delete=256`) or independent Mainnet peer UNL validated ledger quorum | `xahaud` / UNL quorum · **Native `M-of-N` MultiSign** |
| **XRP Ledger** (`xrpl`) | Local-first **`rippled`** (`online_delete=256`) or XRPL Foundation / Ripple UNL validated ledger quorum | `rippled` / UNL quorum · **Native `M-of-N` MultiSign** |
| **Litecoin** (`litecoin`) | Local-first **`litecoind`** (`-prune=550`) or zero-HTTP direct raw TCP P2P `getheaders` (`port 9333`) + local `scrypt(1024,1,1)` PoW | `litecoind` / Direct TCP P2P SPV |
| **Dogecoin** (`dogecoin`) | Local-first **`dogecoind`** (`-prune=2200`) or zero-HTTP direct raw TCP P2P `getheaders` (`port 22556`) + full **`CAuxPow`** coinbase Merkle & parent `scrypt` PoW | `dogecoind` / Direct TCP P2P AuxPoW |
| **Algorand** (`algorand`) | Local-first **`algod`** Fast-Catchup or multi-node aligned round, block seed & State-Proof anchor quorum | `algod` / Multi-node quorum · **Native `M-of-N` `msig`** |
| **Solana** (`solana`) | Multi-provider `commitment: "finalized"` (`>=2/3` supermajority rooted) slot & `blockhash` quorum with hardware guardrail blocking container `agave` validators | Finalized light quorum |
| **Zcash** (`zcash`) | Local **`zebrad`** (pinned hosts) or pure zero-dependency 1,487-byte **Equihash `(n=200, k=9)`** Wagner `ZcashPoW` Blake2b collision proof + `finalSaplingRoot` | Pinned `zebrad` / Equihash header proof |

## Quickstart

### Install & Test

```bash
npm --prefix cli ci && npm --prefix contract ci && npm --prefix container ci
npm test
```

Runs the full **35-test suite** covering Bitcoin/Litecoin/Dogecoin PoW & `CAuxPow`, Zcash Equihash `(200,9)`, Stellar XDR SHA-256, Midnight SCALE Blake2b-256, native `M-of-N` XRPL/Xahau/Stellar/Algorand binary codecs, sliding-window BFT quorum evaluation, hardware guardrails, log rotation, and the `20% -> 60% -> 80%` cluster activation ladder.

### Scaffold a Custom Mesh

```bash
# Scaffold a lightweight 3-chain Ethereum (Helios) + Midnight + Xahau network
node cli/sovereign-mesh.mjs init ./my-mesh \
  --chains ethereum,midnight,xahau \
  --validators 3 \
  --threshold 66 \
  --mode public

# Validate manifest, BFT fault tolerance, host budgets & custom app.cjs
node cli/sovereign-mesh.mjs validate --config ./my-mesh/mesh.json
```

### Local 3-Node BFT Cluster

```bash
./scripts/run-local-3node-mesh.sh   # 3 networked Podman/Docker HotPocket containers
./scripts/verify-3node-mesh.sh      # Verifies 6/6 chains, BFT settlement & custom app state
node cli/sovereign-mesh.mjs status  # Live LCL, chain verifiers & cgroup RAM/disk
```

Open the live **Consensus X-Ray Dashboard** at `http://127.0.0.1:18181` (Node 1), `:18182` (Node 2), or `:18183` (Node 3).

### Deploy & Reproduce on Evernode Mainnet

```bash
# 1. Pre-flight dry run: verifies 5 BGP-ASN-diverse Evernode Mainnet hosts & XAH/EVR reserves
node cli/sovereign-mesh.mjs deploy \
  --config examples/all-12-chains-mainnet/mesh.json \
  --bundle --moments 2 --dry-run \
  --wallet-file /path/to/.evernode-mainnet-tenant.json

# 2. Deploy the 5-host 80% BFT cluster across Evernode Mainnet (remove --dry-run)
node cli/sovereign-mesh.mjs deploy \
  --config examples/all-12-chains-mainnet/mesh.json \
  --bundle --moments 2 \
  --wallet-file /path/to/.evernode-mainnet-tenant.json \
  --output .evernode-mesh-12chain-cluster.json

# 3. Run the systematic 12-chain validation, live 4-of-5 XRPL+Xahau+Stellar MultiSig & WAN benchmarks
node scripts/validate-12chains-mainnet.mjs \
  --cluster .evernode-mesh-12chain-cluster.json \
  --md-out VALIDATION_12CHAINS_MAINNET.md \
  --bench-out BENCHMARKS_12CHAINS_MAINNET.md
```

For institutional multi-org deployments, pass `--mode pinned --hosts rHost1...,rHost2...,rHost3...` to bind exclusively to your designated Evernode hosts.

## Examples

| Example | Chains & Consensus | What It Demonstrates |
|---|---|---|
| [`examples/all-12-chains-mainnet/`](examples/all-12-chains-mainnet/) | All 12 chains · `80%` (`4-of-5`) | Systematic 12-chain Mainnet attestation + simultaneous `4-of-5` XRPL, Xahau & Stellar Testnet MultiSig settlement |
| [`examples/btc-xahau-stellar-bridge/`](examples/btc-xahau-stellar-bridge/) | 6 chains · `80%` (`4-of-5`) | `100%` `-assumevalid=0` Bitcoin Signet trigger (`SMESH1` `OP_RETURN` or BFT Intent) -> Xahau + Stellar MultiSig + outage/recovery drills |
| [`examples/flagship-6chain/`](examples/flagship-6chain/) | 6 chains · `66%` (`2-of-3`) | Default local 3-node flagship treasury guard (`Bitcoin`, `Ethereum Helios`, `Cardano Mithril`, `Stellar`, `Midnight`, `Xahau`) |
| [`examples/phase2-multichain-expansion/`](examples/phase2-multichain-expansion/) | 6 Phase 2 chains · `80%` (`4-of-5`) | `XRPL`, `Litecoin`, `Dogecoin`, `Algorand`, `Solana` & `Zcash` router emitting native XRPL + Algorand `msig` settlements |
| [`examples/eth-midnight-guard/`](examples/eth-midnight-guard/) | 3 chains · `66%` (`2-of-3`) | Minimal ~60-line Ethereum Helios + Midnight circuit breaker with selective daemon startup (`< 1.5 GB` RAM) |
| [`examples/flagship-5chain/`](examples/flagship-5chain/) | 5 chains · `66%` (`2-of-3`) | Preserved v1.0 5-chain reference manifest |

## Packages

| Directory | Contents |
|---|---|
| [`sdk/`](sdk/) | Declarative `mesh.json` validator, `defineMeshApp`, hardware guardrails, and native `M-of-N` L1 settlement builders & orchestrator |
| [`adapters/`](adapters/) | 12 built-in chain adapter specs (`specs.cjs`), Ethereum `Helios` checkpoint/failover client (`ethereum.mjs`), and `registerAdapter(...)` |
| [`contract/`](contract/) | Deterministic HotPocket BFT smart contract — encrypted NPL exchange, sliding-window quorum evaluation, replay guard, and `20% -> 60% -> 80%` activation |
| [`container/`](container/) | Node supervisor, local daemon spec builders, zero-HTTP TCP P2P SPV engine (`p2p-spv.mjs`), cgroup telemetry, continuous log rotator, and Consensus X-Ray dashboard |
| [`cli/`](cli/) | `sovereign-mesh` CLI (`init`, `validate`, `dev`, `deploy`, `status`, `benchmark`, `btc-trigger`, `prove`) and Evernode Mainnet deployer |
| [`examples/`](examples/) | Six complete reference multichain applications from 3-chain micro-meshes to all 12 chains |
| [`scripts/`](scripts/) | End-to-end Mainnet validation (`validate-12chains-mainnet.mjs`), 5-host failure/recovery proof (`reproduce-5node-e2e.mjs`), and reproducible benchmark runner |
| [`tests/`](tests/) | 35-test cryptographic, SDK, adapter, settlement codec, and HotPocket BFT unit test suite |
| [`docs/`](docs/) | Dual-theme brand wordmarks and Swiss-editorial architecture diagrams |

## Documentation

| Guide | Topics |
|---|---|
| [12-Chain Mainnet Validation](VALIDATION_12CHAINS_MAINNET.md) · [12-Chain Benchmarks](BENCHMARKS_12CHAINS_MAINNET.md) | Live 5-host `v3.1.0` verification across all 12 chains, `/Satoshi:32.1.0/`, 0-`SIGILL` Helios, public XRPL/Xahau/Stellar TX hashes, and cgroup RAM/disk benchmarks |
| [5-Host Bitcoin Full-Sync Proof](PROOF_5HOST_MAINNET.md) · [5-Host Benchmarks](BENCHMARKS_5HOST_MAINNET.md) | `100%` `-assumevalid=0` Bitcoin Signet sync, real 1-host outage survival (`4/5`), `80%` safety halt + `27.5s` recovery, and double-layer replay drills |
| [Trust & Security Model](TRUST_AND_SECURITY.md) | Exact per-chain cryptography, residual trust boundaries, weak-subjectivity checkpoints, and `public` vs `pinned` host root-access threat model |
| [Competitive Analysis](COMPETITIVE_ANALYSIS.md) | Engineering comparison against Tangle Blueprints, Chainlink CRE, ICP Chain Fusion, EigenLayer AVS, THORChain, Akash, and Flux |
| [Local 3-Node Benchmarks](BENCHMARKS.md) | Empirical local container verification latencies, BFT finality, and single-core cryptographic primitive throughput |

## License

Apache-2.0 — see [LICENSE](LICENSE).
