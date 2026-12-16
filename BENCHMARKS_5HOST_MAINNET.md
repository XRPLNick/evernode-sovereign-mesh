# Evernode Sovereign Mesh v2.0 — Reproducible Benchmarks

All figures below were measured empirically on a live **4-node networked HotPocket BFT cluster** running real upstream L1 clients (`bitcoind v28.1`, `a16z/helios v0.12.2`, `mithril-client v0.13.9`, plus Stellar XDR, Midnight SCALE Blake2b-256, and Xahau UNL verifiers).

## Reproduce These Benchmarks Yourself
```bash
./scripts/run-local-3node-mesh.sh
./scripts/verify-3node-mesh.sh
node cli/sovereign-mesh.mjs benchmark --rounds 3 --out BENCHMARKS.md
```

## Test Environment
- **Measured At:** `2026-12-16T08:03:57.274Z`
- **Host OS / Arch:** `linux 7.3.8-300.fc45.x86_64 (x64)`
- **CPU:** `Intel(R) Core(TM) i7-14700K` (28 logical cores)
- **Host RAM:** 31.1 GB
- **Node.js:** `v26.13.0`
- **Cluster Topology:** 4 isolated containers · UNL=5 · Threshold=80% · HotPocket Roundtime=4000 ms · Enabled Chains=`bitcoin, ethereum, cardano, stellar, midnight, xahau`
- **Loaded Custom App:** `btc-signet-xahau-stellar-dual-settlement`

---

## 1. Per-Chain Live Cryptographic Verification Latency (Across All 4 Containers)

| Chain | Cryptographic Proof Method | UNL Verified | p50 Poll Latency | Max Poll Latency | Live Verified Anchor Sample |
| :--- | :--- | :--- | ---: | ---: | :--- |
| **bitcoin** | `bitcoind-v28.1-p2p+full-sync+assumevalid=0+double-sha256-pow` | 4/4 (QUORUM OK) | 13 ms | 56 ms | `height=335409, headers=335409, peers=8, pow=true` |
| **ethereum** | `helios-v0.12.2-bls12-381-sync-committee+mpt-proof` | 3/4 (PENDING) | 62 ms | 156 ms | `block=26641555, finalized=26641406, depositEth=94666245.2988, mpt=true` |
| **cardano** | `mithril-v0.13.9-spo-stm-genesis-vk` | 4/4 (QUORUM OK) | 252 ms | 690 ms | `epoch=674, cert=85500864afec87…` |
| **stellar** | `stellar-xdr-sha256+multi-validator-quorum` | 4/4 (PENDING) | 382 ms | 594 ms | `seq=66023366, sources=2/3` |
| **midnight** | `substrate-scale-blake2b256-finality` | 4/4 (PENDING) | 1001 ms | 1058 ms | `height=564502, sources=1/2` |
| **xahau** | `xahau-unl-validated-ledger-quorum` | 4/4 (PENDING) | 79 ms | 140 ms | `ledger=27881139, sources=1/2` |

---

## 2. Live 4-Node HotPocket BFT Finality & Co-Signing Latency

End-to-end wall-clock latency includes: (a) local Ed25519 signature share generation, (b) parallel HTTP fan-out to sibling UNL validators to independently verify their own local chains and return Ed25519 shares, (c) HotPocket BFT consensus round submission (`roundtimeMs=4000`), (d) deterministic verification of all 5 Ed25519 signatures inside `contract/index.js`, and (e) atomic `mesh-consensus.json` commit replicated across all 4 containers.

| Operation (3 live rounds) | Signers | Min | p50 | p95 | Max | Avg | Replicated Across All 4 Nodes? |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | :---: |
| `POST /api/coordinate` (Cross-Chain Settlement) | 4/5 | 11765.6 ms | 12040.2 ms | 15949.5 ms | 15949.5 ms | 13251.8 ms | **YES** (`9d672b2e39bd709b9149519f`) |
| `POST /api/app-call` (`configure_vaults`) | 4/5 | 11951.3 ms | 12025 ms | 12029.1 ms | 12029.1 ms | 12001.8 ms | **YES** (`bb9204ad8d23656220328f32`) |

> **Why end-to-end HTTP finality is ~12040.2 ms at `roundtime=4000 ms`:** Each API request performs fresh sibling HTTP Ed25519 co-sign fan-out, a fresh HotPocket TLS WebSocket handshake, 2–3 HotPocket consensus rounds (`roundtime=4000 ms`) including NPL exchange and deterministic Ed25519 verification across all 5 validators, plus a post-commit `status` read-request refresh. Reusing persistent HotPocket client connections or lowering `roundtimeMs` to `1500` ms trims end-to-end latency proportionally.

---

## 3. Container Memory & Disk Footprint (All 6 Chains Active Simultaneously)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Persistent Disk (`/contract/mesh`) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `btc-signet-xahau-stellar-5node-1` | #3069 | 2021.4 MB | 2092.5 MB | 974.3 MB | 972.8 MB | 69.9 MB | 1091.7 MB | 4700.8 MB (logs: 17.8 MB) |
| `btc-signet-xahau-stellar-5node-2` | #3069 | 1864.6 MB | 1927.5 MB | 987.6 MB | 809.1 MB | 63.2 MB | 1099.4 MB | 4701.2 MB (logs: 17.6 MB) |
| `btc-signet-xahau-stellar-5node-3` | #3068 | 1217 MB | 1282 MB | 791.9 MB | 364.7 MB | 57.5 MB | 912 MB | 4846.1 MB (logs: 17.7 MB) |
| `btc-signet-xahau-stellar-5node-4` | #3069 | 5975.9 MB | 6073.6 MB | 1179.3 MB | 4621.5 MB | 174.8 MB | 1265.7 MB | 4697.9 MB (logs: 18.1 MB) |
| **Average per Validator** | — | **2769.7 MB** | — | **983.3 MB** | **1692 MB** | — | **1092.2 MB** | **4736.5 MB** |
| **Cluster Total (4 Nodes)** | — | **11078.9 MB** | — | — | — | — | — | **18946 MB** |

> **Selective Daemon Savings:** Because `supervisor.mjs` ONLY launches `bitcoind` when `"bitcoin"` is in `mesh.json` and ONLY launches `helios` when `"ethereum"` is in `mesh.json`, a lightweight 3-chain network like `examples/eth-midnight-guard` (`["ethereum", "midnight", "xahau"]`) avoids running `bitcoind` entirely, fitting comfortably inside 1.5 GB Evernode micro-leases.

---

## 4. Local Cryptographic Primitive Microbenchmarks (Single-Core Node.js, 1,000 Iterations)

| Cryptographic Operation | Time / Op | Throughput |
| :--- | ---: | ---: |
| Bitcoin 80-byte raw header double-SHA256 + compact `nBits` PoW | 8.19 µs | 122,034 ops/s |
| Midnight Substrate SCALE + RFC-7693 Blake2b-256 header verification | 31.56 µs | 31,687 ops/s |
| Stellar raw binary XDR `LedgerHeader` SHA-256 verification | 1.46 µs | 682,940 ops/s |
| HotPocket Ed25519 sign + verify pair | 125.01 µs | 7,999 ops/s |
