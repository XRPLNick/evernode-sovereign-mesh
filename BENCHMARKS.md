# Evernode Sovereign Mesh v2.2 — Reproducible Benchmarks

> **Live 5-Host Evernode Mainnet Proof & WAN Benchmarks:** See [`PROOF_5HOST_MAINNET.md`](./PROOF_5HOST_MAINNET.md) and [`BENCHMARKS_5HOST_MAINNET.md`](./BENCHMARKS_5HOST_MAINNET.md) for live cross-continent Evernode Mainnet measurements (`80% = 4-of-5` BFT consensus, `100%` `-assumevalid=0` Bitcoin Signet sync, cgroup total/peak/anon/cache/RSS memory breakdown, `<= 20 MB` rotated logs, and live Xahau + Stellar `4-of-5` MultiSig TX hashes).

All figures below were measured empirically on a local **3-node networked HotPocket BFT cluster** running real upstream L1 clients (`bitcoind v28.1`, `a16z/helios v0.12.2`, `mithril-client v0.13.9`, plus Stellar XDR, Midnight SCALE Blake2b-256, and Xahau UNL verifiers).

## Reproduce These Benchmarks Yourself
```bash
./scripts/run-local-3node-mesh.sh
./scripts/verify-3node-mesh.sh
node cli/sovereign-mesh.mjs benchmark --rounds 5 --out BENCHMARKS.md
```

## Test Environment
- **Measured At:** `2026-12-15T04:53:55.037Z`
- **Host OS / Arch:** `linux 7.3.8-300.fc45.x86_64 (x64)`
- **CPU:** `Intel(R) Core(TM) i7-14700K` (28 logical cores)
- **Host RAM:** 31.1 GB
- **Node.js:** `v26.13.0`
- **Cluster Topology:** 3 isolated containers · UNL=3 · Threshold=66% · HotPocket Roundtime=2000 ms · Enabled Chains=`bitcoin, ethereum, cardano, stellar, midnight, xahau`
- **Loaded Custom App:** `sovereign-multichain-treasury-guard`

---

## 1. Per-Chain Live Cryptographic Verification Latency (Across All 3 Containers)

| Chain | Cryptographic Proof Method | UNL Verified | p50 Poll Latency | Max Poll Latency | Live Verified Anchor Sample |
| :--- | :--- | :--- | ---: | ---: | :--- |
| **bitcoin** | `bitcoind-v28.1-p2p+double-sha256-pow` | 3/3 (QUORUM OK) | 19 ms | 21 ms | `height=41287, headers=335237, peers=3, pow=true` |
| **ethereum** | `helios-v0.12.2-bls12-381-sync-committee+mpt-proof` | 3/3 (QUORUM OK) | 107 ms | 108 ms | `block=26633425, finalized=26633360, depositEth=94633209.0490, mpt=true` |
| **cardano** | `mithril-v0.13.9-spo-stm-genesis-vk` | 3/3 (QUORUM OK) | 31574 ms | 31738 ms | `epoch=673, cert=50f0d6fd8079a9…` |
| **stellar** | `stellar-xdr-sha256+multi-validator-quorum` | 3/3 (QUORUM OK) | 741 ms | 791 ms | `seq=66003806, sources=2/3` |
| **midnight** | `substrate-scale-blake2b256-finality` | 3/3 (QUORUM OK) | 911 ms | 946 ms | `height=548216, sources=1/2` |
| **xahau** | `xahau-unl-validated-ledger-quorum` | 3/3 (QUORUM OK) | 252 ms | 256 ms | `ledger=27858840, sources=1/2` |

---

## 2. Live 3-Node HotPocket BFT Finality & Co-Signing Latency

End-to-end wall-clock latency includes: (a) local Ed25519 signature share generation, (b) parallel HTTP fan-out to sibling UNL validators to independently verify their own local chains and return Ed25519 shares, (c) HotPocket BFT consensus round submission (`roundtimeMs=2000`), (d) deterministic verification of all 3 Ed25519 signatures inside `contract/index.js`, and (e) atomic `mesh-consensus.json` commit replicated across all 3 containers.

| Operation (5 live rounds) | Signers | Min | p50 | p95 | Max | Avg | Replicated Across All 3 Nodes? |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | :---: |
| `POST /api/coordinate` (Cross-Chain Settlement) | 3/3 | 7793.3 ms | 8018.5 ms | 10127.9 ms | 10127.9 ms | 8778.3 ms | **YES** (`67cda196b0cc7df1db2bfd37`) |
| `POST /api/app-call` (`authorize_multichain_release`) | 3/3 | 7918.7 ms | 8123.5 ms | 9931.2 ms | 9931.2 ms | 8405.1 ms | **YES** (`551cdf988ba8fb1f2dcad978`) |

> **Why end-to-end HTTP finality is ~8018.5 ms at `roundtime=2000 ms`:** Each API request performs fresh sibling HTTP Ed25519 co-sign fan-out, a fresh HotPocket TLS WebSocket handshake, 2–3 HotPocket consensus rounds (`roundtime=2000 ms`) including NPL exchange and deterministic Ed25519 verification across all 3 validators, plus a post-commit `status` read-request refresh. Reusing persistent HotPocket client connections or lowering `roundtimeMs` to `1500` ms trims end-to-end latency proportionally.

---

## 3. Container Memory & Disk Footprint (All 6 Chains Active Simultaneously)

| Validator Container | HotPocket LCL | Container RAM (cgroup) | Persistent Mesh Disk (`/contract/mesh`) |
| :--- | :---: | ---: | ---: |
| `sovereign-mesh-1` | #98 | 952.9 MB | 435.3 MB |
| `sovereign-mesh-2` | #98 | 803.5 MB | 450.2 MB |
| `sovereign-mesh-3` | #98 | 996.5 MB | 588 MB |
| **Average per Validator** | — | **917.6 MB** | **491.2 MB** |
| **Cluster Total (3 Nodes)** | — | **2752.9 MB** | **1473.5 MB** |

> **Selective Daemon Savings:** Because `supervisor.mjs` ONLY launches `bitcoind` when `"bitcoin"` is in `mesh.json` and ONLY launches `helios` when `"ethereum"` is in `mesh.json`, a lightweight 3-chain network like `examples/eth-midnight-guard` (`["ethereum", "midnight", "xahau"]`) avoids running `bitcoind` entirely, fitting comfortably inside 1.5 GB Evernode micro-leases.

---

## 4. Local Cryptographic Primitive Microbenchmarks (Single-Core Node.js, 1,000 Iterations)

| Cryptographic Operation | Time / Op | Throughput |
| :--- | ---: | ---: |
| Bitcoin 80-byte raw header double-SHA256 + compact `nBits` PoW | 5.53 µs | 180,872 ops/s |
| Midnight Substrate SCALE + RFC-7693 Blake2b-256 header verification | 33.49 µs | 29,858 ops/s |
| Stellar raw binary XDR `LedgerHeader` SHA-256 verification | 1.35 µs | 740,215 ops/s |
| HotPocket Ed25519 sign + verify pair | 124.62 µs | 8,024 ops/s |
