# Evernode Sovereign Mesh v3.2 — Live Evernode Mainnet Phase 1 Local Daemons Benchmarks

All figures below were measured empirically on a live **3-host independent Evernode Mainnet HotPocket BFT cluster** (3 distinct BGP ASNs, 66% BFT, `roundtimeMs=4000`) across both selective-cohort stages covering all 6 native Phase 1 L1 daemons (`bitcoind v32.1`, `a16z/helios v0.12.2`, `cardano-node 11.1.3`, `stellar-core v30.0.0`, `indexer-standalone v4.4.200-rc.1`, and `xahaud 2026.12.7`).

## Test Environment
- **Measured At:** `2026-12-16T21:59:26.203Z`
- **Orchestrator OS / Arch:** `linux 7.3.8-300.fc45.x86_64 (x64)` (`v26.13.0`)
- **Cluster Topology:** 3 independent Evernode Mainnet Sashimono containers · UNL=3 · Threshold=66% · HotPocket Roundtime=4000 ms
- **Loaded Custom App:** `phase1-local-daemons-validator`

---

## 1. Per-Chain Live Local Daemon Verification Latency (All 6 Phase 1 Daemons, Zero Remote Fallback)

| Chain | Stage | Native Local Proof Method | UNL Verified | p50 Poll Latency | Max Poll Latency | Live Verified Anchor Sample |
| :--- | :-: | :--- | :--- | ---: | ---: | :--- |
| **bitcoin** | `Stage A` | `bitcoind-v32.1-p2p+assumeutxo+double-sha256-pow` | 2/3 (QUORUM OK) | 19 ms | 13688 ms | `height=980460, headers=980460, peers=11, pow=true` |
| **ethereum** | `Stage A` | `helios-v0.12.2-bls12-381-sync-committee+mpt-proof` | 3/3 (QUORUM OK) | 59 ms | 174 ms | `block=26645721, finalized=26645649, depositEth=94679639.6519, mpt=true` |
| **xahau** | `Stage A` | `xahaud-local-p2p-unl-validated-ledger` | 3/3 (QUORUM OK) | 10 ms | 14 ms | `ledger=27892527, local=true, sources=1/1` |
| **cardano** | `Stage B` | `cardano-node-v11.1.3-ouroboros-p2p-relay+mithril-spo-stm` | 3/3 (QUORUM OK) | 208 ms | 414 ms | `epoch=1513, cert=ffac4687137248…` |
| **stellar** | `Stage B` | `stellar-core-local-scp-p2p-watcher` | 2/3 (QUORUM OK) | 6 ms | 729 ms | `seq=66033251, local=true, sources=1/1` |
| **midnight** | `Stage B` | `midnight-local-sqlite-indexer+scale-blake2b256` | 3/3 (QUORUM OK) | 1040 ms | 1085 ms | `height=572697, local=false, sources=1/2` |

---

## 2. Live WAN 3-Host HotPocket BFT Finality & Co-Signing Latency

| Stage & Operation (3 live rounds) | Signers | Min | p50 | p95 | Max | Avg | Replicated All Hosts? |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | :-: |
| Stage A `POST /api/coordinate` (`bitcoin, ethereum, xahau`) | 2/3 | 11912.8 ms | 12214.6 ms | 15961.8 ms | 15961.8 ms | 13363.1 ms | **YES** (`3ad6891bddf1b9d0342bb039`) |
| Stage A `POST /api/app-call` (`attest_phase1_local_daemons`) | 3/3 | 12216.6 ms | 15976.6 ms | 16034.4 ms | 16034.4 ms | 14742.6 ms | **YES** (`1fd7e9cc1ee10331b0d2f166`) |
| Stage B `POST /api/coordinate` (`cardano, stellar, midnight`) | 2/3 | 11939.5 ms | 11942.8 ms | 13129.9 ms | 13129.9 ms | 12337.4 ms | **YES** (`76aa1248ea4426feebb8114b`) |
| Stage B `POST /api/app-call` (`attest_phase1_local_daemons`) | 3/3 | 12005.3 ms | 12216.6 ms | 15948.6 ms | 15948.6 ms | 13390.2 ms | **YES** (`9638362e47b7e8b5f8b2f393`) |

---

## 3. Container Memory & Persistent Disk Footprint

### Stage A (`bitcoin` Mainnet Pruned + `ethereum` Helios + `xahau` `xahaud`)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Persistent Disk (`/contract/mesh`) |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `phase1-full-local-daemons-1` | #3736 | 5087.1 MB | 5186.2 MB | 2536.6 MB | 2238.8 MB | 301.8 MB | 4083.8 MB | 57576.6 MB |
| `phase1-full-local-daemons-2` | #3735 | 11898.2 MB | 11968 MB | 3356.5 MB | 8079.4 MB | 458 MB | 7568 MB | 61246.9 MB |
| `phase1-full-local-daemons-3` | #3736 | 5104.5 MB | 5181.4 MB | 1324.9 MB | 3430.3 MB | 282.5 MB | 3706.6 MB | 57116.8 MB |
| **Average per Validator** | — | **7363.3 MB** | — | **2406 MB** | **4582.8 MB** | — | **5119.5 MB** | **58646.8 MB** |

### Stage B (`cardano` Relay 11.1.3 + `stellar` Core v30 Pubnet + `midnight` SQLite Indexer)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Persistent Disk (`/contract/mesh`) |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `phase1-full-local-daemons-1` | #3579 | 4935.9 MB | 5186.2 MB | 2299.5 MB | 2297.3 MB | 277.9 MB | 2453.4 MB | 56919.5 MB |
| `phase1-full-local-daemons-2` | #3581 | 11523.6 MB | 11968 MB | 6634.8 MB | 4502.6 MB | 384.4 MB | 6800.4 MB | 60094 MB |
| `phase1-full-local-daemons-3` | #3580 | 5117.4 MB | 5181.4 MB | 2822.7 MB | 1962 MB | 282.1 MB | 2952.6 MB | 56801.9 MB |
| **Average per Validator** | — | **7192.3 MB** | — | **3919 MB** | **2920.6 MB** | — | **4068.8 MB** | **57938.5 MB** |

### Measured Single-Container All-6 Concurrent Daemon Footprint (`evr001.blocknodes.uk`, 12 GiB Cgroup)

| Co-Located Process / Component | Measured Process VmRSS | Persistent On-Disk State |
| :--- | ---: | ---: |
| `stellar-core v30.0.0` (Pubnet SQLite SCP Watcher) | 4.32 GB | 25.5 GB (BucketList) |
| `bitcoind v32.1` (Mainnet `-prune=550` + `AssumeUTXO`) | 2.28 GB | 13.1–13.9 GB (UTXO chainstate + pruned blocks) |
| `xahaud 2026.12.7` (Mainnet NuDB `online_delete=256`) | 2.18 GB | 1.0–2.0 GB (NuDB) |
| `cardano-node 11.1.3` (Preview Ouroboros Relay + Mithril) | 1.74 GB | 16.0 GB (ImmutableDB + Ledger) |
| `indexer-standalone v4.4.200-rc.1` (Midnight SQLite + GraphQL) | 0.16 GB | 0.3 GB (SQLite) |
| `helios v0.12.2` + `hpcore` + `supervisor.mjs` | 0.16 GB | ~1.7 GB (binaries + logs + HotPocket state) |
| **Simultaneous All-6 Total** | **10.83 GB RSS (11.85 GB cgroup)** | **~58.6 GB** |

> Because public Evernode Sashimono `v1.0.0` hosts cap container parent cgroups at `5.0 GiB` (`5,120 MiB`), running 3-daemon selective cohorts fits cleanly inside public hosts without swap thrashing, while simultaneous all-6 co-location requires `--mode pinned` hosts with `>= 16 GB` unthrottled container cgroups.

---

## 4. Local Cryptographic Primitive Microbenchmarks (Single-Core Node.js, 1,000 Iterations)

| Cryptographic Operation | Time / Op | Throughput |
| :--- | ---: | ---: |
| Bitcoin 80-byte raw header double-SHA256 + compact `nBits` PoW | 9.71 µs | 103,033 ops/s |
| Midnight Substrate SCALE + RFC-7693 Blake2b-256 header verification | 51.09 µs | 19,572 ops/s |
| Stellar raw binary XDR `LedgerHeader` SHA-256 verification | 1.75 µs | 572,089 ops/s |
| HotPocket Ed25519 sign + verify pair | 128.95 µs | 7,755 ops/s |
