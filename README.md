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
  <a href="VALIDATION_12CHAINS_MAINNET.md">Mainnet Proof</a>
</p>

</div>

---

**Sovereign Mesh** is a modular SDK, CLI, and container runtime for deploying programmable multichain [HotPocket](https://docs.evernode.org/) BFT networks on [Evernode](https://evernode.org/). Declare your chains, validator threshold, host policy, and deterministic application logic in `mesh.json` + `app.cjs` to co-locate independent verifiers across **12 blockchains** with native threshold multisig settlement.

> [!NOTE]
> **Verified on Evernode Mainnet** — All 12 blockchains reached `4-of-5` (`80%`) HotPocket BFT quorum simultaneously across five BGP-ASN-diverse hosts in four countries, settling live multisigned transactions on XRPL, Xahau, and Stellar. Inspect the transaction hashes and resource benchmarks in [VALIDATION_12CHAINS_MAINNET.md](VALIDATION_12CHAINS_MAINNET.md).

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
| **Co-Located L1 Verifiers** | Runs upstream **Bitcoin Core `v32.1`**, **`a16z/helios`**, and **IOG `mithril-client`** alongside direct TCP P2P SPV and header verifiers. |
| **Selective Footprint** | Starts daemons strictly for enabled chains — `~1.99 GB` RAM across all 12 chains simultaneously, or `< 1.5 GB` for 3-chain meshes. |
| **Non-Custodial MultiSig** | Native `M-of-N` transaction codecs for **XRPL**, **Xahau**, **Stellar**, and **Algorand** using validator HotPocket Ed25519 keys. |
| **Public & Pinned Hosts** | Enforces IP, `/16`, domain, and BGP ASN diversity in `public` mode, or locks multi-org consortium hosts in `pinned` mode. |
| **Zero-Registry Bundles** | Deploys SHA-256-verified Linux binaries directly to Sashimono hosts with deadlock-free `20% → 60% → 80%` quorum activation. |

## Supported Chains

Mix any combination of the **12 built-in adapters** in [`adapters/`](adapters/) or register custom chains via `registerAdapter(...)`:

| Engine | Chains | Verification & Settlement |
|---|---|---|
| **Pruned Full Node** | **Bitcoin** | Co-located Bitcoin Core `v32.1`, 80-byte raw PoW headers, and Merkle proofs |
| **Light Clients** | **Ethereum** · **Cardano** | Co-located `a16z/helios` (BLS sync committee + MPT) and IOG `mithril-client` (SPO STM certificates) |
| **Direct TCP P2P SPV** | **Litecoin** · **Dogecoin** | Zero-HTTP peer wire `getheaders` with local `scrypt` PoW and Dogecoin `CAuxPow` Merkle proofs |
| **Header & Hash Proofs** | **Zcash** · **Midnight** · **Stellar** | Equihash `(200,9)`, Substrate SCALE `Blake2b-256`, and XDR `LedgerHeader` SHA-256 · `Stellar` MultiSig |
| **Finalized Quorum** | **XRPL** · **Xahau** · **Algorand** · **Solana** | Independent UNL / finalized-slot quorum (or optional local daemons) · `XRPL`, `Xahau` & `Algorand` MultiSig |

## Quickstart

### Install & Test

```bash
npm --prefix cli ci && npm --prefix contract ci && npm --prefix container ci
npm test
```

Runs the **35-test suite** covering PoW/Equihash/XDR/SCALE verifiers, native `M-of-N` binary codecs, BFT quorum math, and activation guards.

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
| [`examples/`](examples/) | Reference apps — [12-chain Mainnet](examples/all-12-chains-mainnet/), [BTC→Xahau+Stellar bridge](examples/btc-xahau-stellar-bridge/), and [3-chain guard](examples/eth-midnight-guard/) |
| [`tests/`](tests/) · [`scripts/`](scripts/) | 35-test cryptographic/BFT unit suite, Mainnet validation runners, and reproducible benchmark harnesses |

## Documentation

| Guide | Topics |
|---|---|
| [12-Chain Mainnet Proof](VALIDATION_12CHAINS_MAINNET.md) · [Benchmarks](BENCHMARKS_12CHAINS_MAINNET.md) | Live 5-host `v3.1.0` validation across all 12 chains, public TX hashes, and RAM/disk telemetry |
| [5-Host Bitcoin Proof](PROOF_5HOST_MAINNET.md) · [5-Host Benchmarks](BENCHMARKS_5HOST_MAINNET.md) | `100%` `-assumevalid=0` Bitcoin Signet sync, host outage/recovery drills, and replay rejection |
| [Trust & Security](TRUST_AND_SECURITY.md) | Per-chain cryptography, residual trust boundaries, and `public` vs `pinned` host threat model |
| [Competitive Analysis](COMPETITIVE_ANALYSIS.md) | Engineering comparison with Tangle, Chainlink CRE, ICP, EigenLayer, THORChain, Akash, and Flux |
| [Local Benchmarks](BENCHMARKS.md) | Local 3-node container latencies, BFT round finality, and cryptographic primitive throughput |

## License

Apache-2.0 — see [LICENSE](LICENSE).
