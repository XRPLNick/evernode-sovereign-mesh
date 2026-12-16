# Evernode Sovereign Mesh v3.1 — Reproducible Benchmarks

All figures below were measured empirically on a live **5-node networked HotPocket BFT cluster** running real upstream L1 clients (`bitcoind v32.1`, portable baseline `x86-64` `a16z/helios v0.12.2`, `mithril-client v0.13.9`, plus all enabled cryptographic adapters across `bitcoin, ethereum, cardano, stellar, midnight, xahau, xrpl, litecoin, dogecoin, algorand, solana, zcash`).

## Reproduce These Benchmarks Yourself
```bash
./scripts/run-local-3node-mesh.sh
./scripts/verify-3node-mesh.sh
node cli/sovereign-mesh.mjs benchmark --rounds 3 --out BENCHMARKS.md
```

## Test Environment
- **Measured At:** `2026-12-16T10:47:09.763Z`
- **Host OS / Arch:** `linux 7.3.8-300.fc45.x86_64 (x64)`
- **CPU:** `Intel(R) Core(TM) i7-14700K` (28 logical cores)
- **Host RAM:** 31.1 GB
- **Node.js:** `v26.13.0`
- **Cluster Topology:** 5 isolated containers · UNL=5 · Threshold=80% · HotPocket Roundtime=4000 ms · Enabled Chains=`bitcoin, ethereum, cardano, stellar, midnight, xahau, xrpl, litecoin, dogecoin, algorand, solana, zcash`
- **Loaded Custom App:** `all-12-chains-mainnet-validator`

---

## 1. Per-Chain Live Cryptographic Verification Latency (Across All 5 Containers)

| Chain | Cryptographic Proof Method | UNL Verified | p50 Poll Latency | Max Poll Latency | Live Verified Anchor Sample |
| :--- | :--- | :--- | ---: | ---: | :--- |
| **bitcoin** | `bitcoind-v32.1-p2p+full-sync+assumevalid=0+double-sha256-pow` | 5/5 (QUORUM OK) | 619 ms | 2473 ms | `height=222025, headers=335428, peers=8, pow=true` |
| **ethereum** | `helios-v0.12.2-bls12-381-sync-committee+mpt-proof` | 5/5 (QUORUM OK) | 195 ms | 214 ms | `block=26642367, finalized=26642299, depositEth=94666623.3493, mpt=true` |
| **cardano** | `mithril-v0.13.9-spo-stm-genesis-vk` | 5/5 (QUORUM OK) | 1053 ms | 1308 ms | `epoch=674, cert=85500864afec87…` |
| **stellar** | `stellar-xdr-sha256+multi-validator-quorum` | 5/5 (QUORUM OK) | 501 ms | 686 ms | `seq=66025315, local=false, sources=2/3` |
| **midnight** | `substrate-scale-blake2b256-finality` | 5/5 (QUORUM OK) | 1216 ms | 1292 ms | `height=566123, local=false, sources=1/2` |
| **xahau** | `xahau-unl-validated-ledger-quorum` | 5/5 (QUORUM OK) | 218 ms | 511 ms | `ledger=27883360, local=false, sources=1/2` |
| **xrpl** | `xrpl-unl-validated-ledger-quorum` | 5/5 (QUORUM OK) | 778 ms | 811 ms | `ledger=109025869, local=false, sources=2/2` |
| **litecoin** | `litecoin-direct-p2p-scrypt-pow` | 5/5 (QUORUM OK) | 663 ms | 7057 ms | `height=3230903, peers=8, pow=true, local=false` |
| **dogecoin** | `dogecoin-direct-p2p-auxpow-scrypt` | 5/5 (QUORUM OK) | 987 ms | 7009 ms | `height=6500783, peers=7, pow=true, local=false` |
| **algorand** | `algorand-multi-node-round+stateproof-anchor` | 5/5 (QUORUM OK) | 405 ms | 741 ms | `round=67933908, spRound=67933696, local=false` |
| **solana** | `solana-multi-rpc-finalized-bankhash-quorum` | 5/5 (QUORUM OK) | 480 ms | 589 ms | `slot=482176425, epoch=1116, sources=2/2` |
| **zcash** | `zcash-equihash-200-9-pow+commitment-root` | 5/5 (QUORUM OK) | 882 ms | 1612 ms | `height=3682544, equihash=true, saplingRoot=85e471a1cfed18…` |

---

## 2. Live 5-Node HotPocket BFT Finality & Co-Signing Latency

End-to-end wall-clock latency includes: (a) local Ed25519 signature share generation, (b) parallel HTTP fan-out to sibling UNL validators to independently verify their own local chains and return Ed25519 shares, (c) HotPocket BFT consensus round submission (`roundtimeMs=4000`), (d) deterministic verification of all 5 Ed25519 signatures inside `contract/index.js`, and (e) atomic `mesh-consensus.json` commit replicated across all 5 containers.

| Operation (3 live rounds) | Signers | Min | p50 | p95 | Max | Avg | Replicated Across All 5 Nodes? |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | :---: |
| `POST /api/coordinate` (Cross-Chain Settlement) | 5/5 | 14161.2 ms | 19780.5 ms | 20006.9 ms | 20006.9 ms | 17982.9 ms | **YES** (`727e193ee438dbb244f19f15`) |
| `POST /api/app-call` (`configure_trichain_vaults`) | 5/5 | 16001.3 ms | 23979.9 ms | 24155.8 ms | 24155.8 ms | 21379 ms | **YES** (`172c99b2e7d96f0e64bf645a`) |

> **Why end-to-end HTTP finality is ~19780.5 ms at `roundtime=4000 ms`:** Each API request performs fresh sibling HTTP Ed25519 co-sign fan-out, a fresh HotPocket TLS WebSocket handshake, 2–3 HotPocket consensus rounds (`roundtime=4000 ms`) including NPL exchange and deterministic Ed25519 verification across all 5 validators, plus a post-commit `status` read-request refresh. Reusing persistent HotPocket client connections or lowering `roundtimeMs` to `1500` ms trims end-to-end latency proportionally.

---

## 3. Container Memory & Disk Footprint (All 12 Chains Active Simultaneously)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Persistent Disk (`/contract/mesh`) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `all-12-chains-mainnet-validation-1` | #397 | 2032.1 MB | 2040.9 MB | 1069.1 MB | 923.7 MB | 38.3 MB | 1362.3 MB | 836.3 MB (logs: 12 MB) |
| `all-12-chains-mainnet-validation-2` | #397 | 2079.6 MB | 2097.1 MB | 1175.5 MB | 856 MB | 36.4 MB | 1641.8 MB | 1055 MB (logs: 12.9 MB) |
| `all-12-chains-mainnet-validation-3` | #397 | 1780.3 MB | 1901.4 MB | 1090.4 MB | 660.6 MB | 29 MB | 1416.4 MB | 701.6 MB (logs: 12.1 MB) |
| `all-12-chains-mainnet-validation-4` | #397 | 1823.6 MB | 1923.5 MB | 1009.3 MB | 765.8 MB | 31.2 MB | 1423.4 MB | 1089.1 MB (logs: 13.1 MB) |
| `all-12-chains-mainnet-validation-5` | #397 | 2218 MB | 2297.1 MB | 1240.1 MB | 934.5 MB | 39.1 MB | 1588.9 MB | 849.3 MB (logs: 12.3 MB) |
| **Average per Validator** | — | **1986.7 MB** | — | **1116.9 MB** | **828.1 MB** | — | **1486.6 MB** | **906.3 MB** |
| **Cluster Total (5 Nodes)** | — | **9933.6 MB** | — | — | — | — | — | **4531.3 MB** |

> **Selective Daemon Savings:** Because `supervisor.mjs` ONLY launches `bitcoind` when `"bitcoin"` is in `mesh.json` and ONLY launches `helios` when `"ethereum"` is in `mesh.json`, a lightweight 3-chain network like `examples/eth-midnight-guard` (`["ethereum", "midnight", "xahau"]`) avoids running `bitcoind` entirely, fitting comfortably inside 1.5 GB Evernode micro-leases.

---

## 4. Local Cryptographic Primitive Microbenchmarks (Single-Core Node.js, 1,000 Iterations)

| Cryptographic Operation | Time / Op | Throughput |
| :--- | ---: | ---: |
| Bitcoin 80-byte raw header double-SHA256 + compact `nBits` PoW | 20.55 µs | 48,665 ops/s |
| Midnight Substrate SCALE + RFC-7693 Blake2b-256 header verification | 32.96 µs | 30,339 ops/s |
| Stellar raw binary XDR `LedgerHeader` SHA-256 verification | 1.49 µs | 670,635 ops/s |
| HotPocket Ed25519 sign + verify pair | 124.05 µs | 8,061 ops/s |
