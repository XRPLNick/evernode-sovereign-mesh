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
  <a href="#supported-chains">Chains</a> &nbsp;·&nbsp;
  <a href="#packages">Packages</a> &nbsp;·&nbsp;
  <a href="#documentation">Documentation</a> &nbsp;·&nbsp;
  <a href="VALIDATION_PHASE1_LOCAL_DAEMONS_MAINNET.md">Phase 1 Proof</a> &nbsp;·&nbsp;
  <a href="VALIDATION_12CHAINS_MAINNET.md">12-Chain Proof</a>
</p>

</div>

---

**Sovereign Mesh** is a modular SDK, CLI, and container runtime for deploying programmable multichain [HotPocket](https://docs.evernode.org/) BFT networks on [Evernode](https://evernode.org/). Declare your chains, validator threshold, host policy, and deterministic application logic in `mesh.json` + `app.cjs` to co-locate independent verifiers across **12 blockchains** with native threshold multisig settlement.

> [!NOTE]
> **Verified on Evernode Mainnet (`v3.3.0`)** — All **6/6 Phase 1 native local L1 daemons** completed with **zero compromises and zero external RPC fallbacks**: **Bitcoin Core `v32.1`** Mainnet Genesis `#0 → Tip` (`-assumevalid=0`, `autoAssumeUtxo: false`), **`a16z/helios v0.12.2`**, **`cardano-node 11.1.3`** Ouroboros relay, **`stellar-core v30.0.0`** Pubnet SCP watcher, a self-contained 5-process **Midnight** stack (`PostgreSQL 16` + `cardano-db-sync 13.8` + `midnight-node 2.1.300` + loopback `indexer-standalone 4.4.200`), and **`xahaud 2026.12.7`** reached HotPocket BFT quorum and settled 6 live `2-of-3` multisig transactions ([VALIDATION_PHASE1_LOCAL_DAEMONS_MAINNET.md](VALIDATION_PHASE1_LOCAL_DAEMONS_MAINNET.md)), alongside a 5-host `4-of-5` (`80%`) BFT proof across all **12 chains** ([VALIDATION_12CHAINS_MAINNET.md](VALIDATION_12CHAINS_MAINNET.md)).

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/brand/architecture-light.svg" />
  <img src="docs/brand/architecture-light.svg" width="100%" alt="Sovereign Mesh multichain HotPocket BFT architecture: 12 independent L1 verifiers across 5 Evernode Mainnet hosts reaching 80% BFT quorum and co-signing native M-of-N L1 multisig vaults" />
</picture>

<br />

Each validator runs only the local daemons and cryptographic verifiers declared in `mesh.json` and exchanges Ed25519-signed observations over encrypted HotPocket NPL. Application actions execute only after an `M-of-N` BFT quorum agrees, co-signing settlements onto non-custodial L1 multisig vaults with disabled master keys.

## Capabilities

| Capability | Design |
|---|---|
| **Declarative Mesh SDK** | Define chains, validator count, BFT threshold, host policy, and deterministic `defineMeshApp` handlers with built-in replay guards. |
| **Co-Located L1 Daemons** | Runs upstream **Bitcoin Core `v32.1`** (`-assumevalid=0`), **`a16z/helios v0.12.2`**, **`cardano-node 11.1.3`**, **`stellar-core v30.0.0`**, **Midnight** (`Postgres 16` + `db-sync 13.8` + `midnight-node 2.1.300` + loopback `indexer`), and **`xahaud 2026.12.7`** locally. |
| **Selective Footprint** | Starts daemons strictly for enabled chains — `< 1.5 GB` for light meshes, `~1.5–4.3 GB` RSS per cohort inside `5 GiB` public cgroups (`>= 125 GB` disk for archive-canonical Midnight Preview; `>= 16–24 GB` RAM / `>= 185 GB` disk for all 6 simultaneously). |
| **Non-Custodial MultiSig** | Native `M-of-N` transaction codecs for **XRPL**, **Xahau**, **Stellar**, and **Algorand** using validator HotPocket Ed25519 keys. |
| **Public & Pinned Hosts** | Enforces IP, `/16`, domain, and BGP ASN diversity in `public` mode, or locks multi-org consortium hosts in `pinned` mode. |
| **Zero-Registry Bundles** | Deploys SHA-256-verified Linux binaries directly to Sashimono hosts with deadlock-free `20% → 60% → 80%` quorum activation. |

## Supported Chains

Mix any combination of the **12 built-in adapters** in [`adapters/`](adapters/) or register custom chains via `registerAdapter(...)`:

| Engine | Chains | Verification & Settlement |
|---|---|---|
| **Pruned Full Nodes & Relays** | **Bitcoin** · **Cardano** | Co-located Bitcoin Core `v32.1` Mainnet (`-prune=550 -assumevalid=0`, Genesis `#0 → Tip`) and `cardano-node 11.1.3` Ouroboros P2P relay |
| **Light Clients & Local Watchers** | **Ethereum** · **Stellar** · **Midnight** · **Xahau** | Co-located `a16z/helios v0.12.2` (BLS + MPT), `stellar-core v30.0.0` SQLite SCP watcher, self-contained Midnight Partner-Chain stack (`Postgres 16 + db-sync + midnight-node + loopback indexer`), and `xahaud 2026.12.7` · `Stellar` & `Xahau` MultiSig |
| **Direct TCP P2P SPV** | **Litecoin** · **Dogecoin** | Zero-HTTP peer wire `getheaders` with local `scrypt` PoW and Dogecoin `CAuxPow` Merkle proofs (or optional local daemons) |
| **Header & Finalized Quorum** | **Zcash** · **XRPL** · **Algorand** · **Solana** | Equihash `(200,9)` PoW, UNL / finalized-slot quorum (or optional `rippled`/`algod`/`zebrad`) · `XRPL` & `Algorand` MultiSig |

## Quickstart

### Install & Test

```bash
npm --prefix cli ci && npm --prefix contract ci && npm --prefix container ci
npm test
```

Runs the **36-test suite** covering local daemon builders, PoW/Equihash/XDR/SCALE verifiers, native `M-of-N` binary codecs, BFT quorum math, and activation guards.

### Scaffold & Run Locally

```bash
node cli/sovereign-mesh.mjs init ./my-mesh --chains ethereum,midnight,xahau
./scripts/run-local-3node-mesh.sh     # Launch local 3-node HotPocket BFT cluster
./scripts/verify-3node-mesh.sh        # Verify consensus & X-Ray dashboard (:18181)
```

### Deploy to Evernode

```bash
node cli/sovereign-mesh.mjs deploy --config mesh.json --bundle --dry-run   # Pre-flight host & reserve check
node cli/sovereign-mesh.mjs deploy --config mesh.json --bundle             # Deploy live Mainnet BFT cluster
```

## Packages

| Directory | Contents |
|---|---|
| [`sdk/`](sdk/) · [`adapters/`](adapters/) | `mesh.json` validator, `defineMeshApp`, native `M-of-N` settlement codecs, and 12 pluggable chain adapters |
| [`contract/`](contract/) | Deterministic HotPocket BFT contract, encrypted NPL exchange, sliding-window quorum, and replay protection |
| [`container/`](container/) | Node supervisor, daemon runners, TCP P2P SPV engine, cgroup telemetry, log rotator, and X-Ray dashboard |
| [`cli/`](cli/) | `sovereign-mesh` CLI (`init`, `validate`, `dev`, `deploy`, `status`, `benchmark`, `btc-trigger`, `prove`) |
| [`examples/`](examples/) | Reference apps — [Phase 1 local daemons](examples/phase1-full-local-daemons/), [12-chain Mainnet](examples/all-12-chains-mainnet/), [BTC→Xahau+Stellar bridge](examples/btc-xahau-stellar-bridge/), and [3-chain guard](examples/eth-midnight-guard/) |
| [`tests/`](tests/) · [`scripts/`](scripts/) | 36-test cryptographic/BFT unit suite, Mainnet validation runners, and reproducible benchmark harnesses |

## Documentation

| Guide | Topics |
|---|---|
| [Phase 1 Local Daemons Proof](VALIDATION_PHASE1_LOCAL_DAEMONS_MAINNET.md) · [Benchmarks](BENCHMARKS_PHASE1_LOCAL_DAEMONS_MAINNET.md) | Live `v3.3.0` zero-compromise Evernode Mainnet validation across all 6 co-located native L1 daemons + Midnight Partner-Chain stack, 6 public TX hashes, and memory/disk audit |
| [12-Chain Mainnet Proof](VALIDATION_12CHAINS_MAINNET.md) · [Benchmarks](BENCHMARKS_12CHAINS_MAINNET.md) | Live 5-host `v3.1.0` validation across all 12 chains, public TX hashes, and RAM/disk telemetry |
| [5-Host Bitcoin Proof](PROOF_5HOST_MAINNET.md) · [5-Host Benchmarks](BENCHMARKS_5HOST_MAINNET.md) | `100%` `-assumevalid=0` Bitcoin Signet sync, host outage/recovery drills, and replay rejection |
| [Trust & Security](TRUST_AND_SECURITY.md) | Per-chain cryptography, residual trust boundaries, and `public` vs `pinned` host threat model |
| [Competitive Analysis](COMPETITIVE_ANALYSIS.md) | Engineering comparison with Tangle, Chainlink CRE, ICP, EigenLayer, THORChain, Akash, and Flux |
| [Local Benchmarks](BENCHMARKS.md) | Local 3-node container latencies, BFT round finality, and cryptographic primitive throughput |

## License

Apache-2.0 — see [LICENSE](LICENSE).
