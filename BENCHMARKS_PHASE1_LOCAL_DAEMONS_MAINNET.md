# Evernode Sovereign Mesh v3.3 — Live Evernode Mainnet Zero-Compromise Phase 1 Benchmarks

All figures below were measured empirically on a live **3-host independent Evernode Mainnet HotPocket BFT cluster** (3 distinct BGP ASNs, 66% BFT, `roundtimeMs=4000`) across all 3 selective-cohort stages covering all 6 Phase 1 local L1 daemons + self-contained Midnight Partner-Chain stack (`bitcoind v32.1` Genesis `#0->Tip` `-assumevalid=0`, `a16z/helios v0.12.2`, `xahaud 2026.12.7`, `stellar-core v30.0.0`, `cardano-node 11.1.3`, portable `PostgreSQL 16` + `cardano-db-sync 13.8.0.0`, `midnight-node 2.1.300`, and loopback `indexer-standalone 4.4.200`).

## Test Environment
- **Measured At:** `2026-12-21T15:34:12.935Z`
- **Orchestrator OS / Arch:** `linux 7.3.9-300.fc45.x86_64 (x64)` (`v26.13.0`)
- **Cluster Topology:** 3 independent Evernode Mainnet Sashimono containers · UNL=3 · Threshold=66% · HotPocket Roundtime=4000 ms
- **Loaded Custom App:** `phase1-local-daemons-validator` (`v3.3.0`)

---

## 1. Per-Chain Live Local Daemon Verification Latency (Zero Compromises, Zero Remote Fallback)

| Chain | Stage | Native Local Proof Method | UNL Verified | p50 Poll Latency | Max Poll Latency | Live Verified Anchor Sample |
| :--- | :-: | :--- | :--- | ---: | ---: | :--- |
| **bitcoin** | `Stage A` | `bitcoind-v32.1-p2p+full-sync+assumevalid=0+genesis-validated+double-sha256-pow` | 2/3 (QUORUM OK) | 10 ms | 5305 ms | `height=981022, headers=981022, peers=10, pow=true` |
| **ethereum** | `Stage A` | `helios-v0.12.2-bls12-381-sync-committee+mpt-proof` | 3/3 (QUORUM OK) | 43 ms | 194 ms | `block=26676665, finalized=26676581, depositEth=94863192.8644, mpt=true` |
| **xahau** | `Stage A` | `xahaud-local-p2p-unl-validated-ledger` | 3/3 (QUORUM OK) | 7 ms | 26 ms | `ledger=27977116, local=true, sources=1/1` |
| **stellar** | `Stage B` | `stellar-core-local-scp-p2p-watcher` | 3/3 (QUORUM OK) | 36 ms | 90 ms | `seq=66108339, local=true, sources=1/1` |
| **cardano** | `Stage C` | `cardano-node-v11.1.3-ouroboros-p2p-relay+mithril-spo-stm` | 3/3 (QUORUM OK) | 208 ms | 291 ms | `epoch=1518, cert=5ee320d427dbf6…` |
| **midnight** | `Stage C` | `midnight-node-v2.1.300+cardano-dbsync+indexer-local-sqlite` | 2/3 (QUORUM OK) | 29 ms | 108 ms | `height=640117, local=true, sources=1/1` |

---

## 2. Live WAN 3-Host HotPocket BFT Finality & Co-Signing Latency

| Stage & Operation (3 live rounds) | Signers | Min | p50 | p95 | Max | Avg | Replicated All Hosts? |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | :-: |
| Stage A `POST /api/coordinate` (`bitcoin, ethereum, xahau`) | 2/3 | 11869 ms | 12132.7 ms | 15262.3 ms | 15262.3 ms | 13088 ms | **YES** (`40436a670bc8460747cc1957`) |
| Stage A `POST /api/app-call` (`attest_phase1_local_daemons`) | 3/3 | 11908.7 ms | 12041 ms | 12170.1 ms | 12170.1 ms | 12039.9 ms | **YES** (`a791d5e1c6ccd76b28fea4f4`) |
| Stage B `POST /api/coordinate` (`stellar, ethereum, xahau`) | 3/3 | 15793.2 ms | 15832 ms | 19036.3 ms | 19036.3 ms | 16887.2 ms | **YES** (`16a567a1adde74a4011dfa2e`) |
| Stage B `POST /api/app-call` (`attest_phase1_local_daemons`) | 3/3 | 16209.9 ms | 16230.1 ms | 19826.2 ms | 19826.2 ms | 17422.1 ms | **YES** (`45fd32e4c0b451aba0d9a46b`) |
| Stage C `POST /api/coordinate` (`cardano, midnight, ethereum`) | 3/3 | 13503.9 ms | 16126.6 ms | 20084.7 ms | 20084.7 ms | 16571.7 ms | **YES** (`21851177051e9fd8d7cd4c40`) |
| Stage C `POST /api/app-call` (`attest_phase1_local_daemons`) | 3/3 | 19994.1 ms | 20514.7 ms | 24095.3 ms | 24095.3 ms | 21534.7 ms | **YES** (`6b4fe538da90c1922318b405`) |

---

## 3. Container Memory & Persistent Disk Footprint (Three-Stage Public Host Fit)

### Stage A (`bitcoin` Mainnet Genesis `#0->Tip` `-assumevalid=0` + `ethereum` Helios + `xahau` `xahaud`)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Persistent Disk (`/contract/mesh`) |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `phase1-full-local-daemons-2` | #67890 | 5097.4 MB | 5184 MB | 2962.8 MB | 1979.9 MB | 142 MB | 4287.3 MB | 21723.8 MB |
| `phase1-full-local-daemons-3` | #67891 | 3716.9 MB | 3872.6 MB | 2243.4 MB | 1332.1 MB | 122.4 MB | 2782 MB | 21400 MB |
| `phase1-full-local-daemons-1` | #67892 | 5120.9 MB | 5179.6 MB | 1388.9 MB | 3593.2 MB | 94.8 MB | 5001.8 MB | 19152.8 MB |
| **Average per Validator** | — | **4645.1 MB** | — | **2198.4 MB** | **2301.7 MB** | — | **4023.7 MB** | **20758.9 MB** |

### Stage B (`stellar` Core `v30.0.0` Pubnet + `ethereum` Helios + `xahau` `xahaud`)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Persistent Disk (`/contract/mesh`) |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `phase1-full-local-daemons-1` | #68273 | 5109.1 MB | 5188.6 MB | 3372.3 MB | 1531.2 MB | 131.5 MB | 3620.8 MB | 45683.2 MB |
| `phase1-full-local-daemons-2` | #68274 | 5037.8 MB | 5184.3 MB | 3985.9 MB | 751.8 MB | 159.5 MB | 4133.9 MB | 48577.1 MB |
| `phase1-full-local-daemons-3` | #68272 | 3665.6 MB | 3887.4 MB | 2436.8 MB | 1110.1 MB | 104.3 MB | 2752.1 MB | 48133.7 MB |
| **Average per Validator** | — | **4604.2 MB** | — | **3265 MB** | **1131 MB** | — | **3502.3 MB** | **47464.7 MB** |

### Stage C (`cardano` Relay `11.1.3` + Local Postgres 16 + `cardano-db-sync 13.8.0.0` + `midnight-node 2.1.300` + Loopback `indexer-standalone 4.4.200` + `ethereum` Helios)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Persistent Disk (`/contract/mesh`) |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `phase1-full-local-daemons-1` | #76371 | 4929.2 MB | 5188.6 MB | 2579.5 MB | 2035.5 MB | 292.5 MB | 1690.6 MB | 115260.1 MB |
| `phase1-full-local-daemons-3` | #76371 | 3667.7 MB | 3887.6 MB | 2525.3 MB | 823.5 MB | 298.7 MB | 1493.4 MB | 116097.7 MB |
| `phase1-full-local-daemons-2` | #76372 | 5044.9 MB | 5184.3 MB | 1701.9 MB | 3036.8 MB | 301.3 MB | 1795.9 MB | 113136.3 MB |
| **Average per Validator** | — | **4547.3 MB** | — | **2268.9 MB** | **1965.3 MB** | — | **1660 MB** | **114831.4 MB** |

---

## 4. Local Cryptographic Primitive Microbenchmarks (Single-Core Node.js, 1,000 Iterations)

| Cryptographic Operation | Time / Op | Throughput |
| :--- | ---: | ---: |
| Bitcoin 80-byte raw header double-SHA256 + compact `nBits` PoW | 22.84 µs | 43,790 ops/s |
| Midnight Substrate SCALE + RFC-7693 Blake2b-256 header verification | 39.64 µs | 25,228 ops/s |
| Stellar raw binary XDR `LedgerHeader` SHA-256 verification | 1.46 µs | 684,737 ops/s |
| HotPocket Ed25519 sign + verify pair | 123.96 µs | 8,067 ops/s |
