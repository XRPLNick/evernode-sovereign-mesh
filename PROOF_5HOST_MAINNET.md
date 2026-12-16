# Evernode Sovereign Mesh v2.2 — Live 5-Host Evernode Mainnet Dual-Chain Proof

**Verified At:** `2026-12-16T08:03:57.282Z`  
**HotPocket Contract ID:** `103e12d8-389a-4e59-8ada-7e2891e73a6e`  
**Deployment Mode:** Zero-Docker-Hub Native Bundle Mode (`--bundle` on official Evernode base image + GitHub Releases SHA-256-verified static `v2.2.0` binaries)  
**BFT Consensus Configuration:** `UNL = 5`, `threshold = 80%` (`4-of-5` strict quorum), `roundtimeMs = 4000`  
**Custom Modular App:** `examples/btc-xahau-stellar-bridge/app.cjs` (`btc-signet-xahau-stellar-dual-settlement` v2.2.0 — written purely on `defineMeshApp` + `sdk.settlement`)

---

## Executive Proof Summary

One live **Bitcoin Signet** transaction — discovered while still **unconfirmed in the Bitcoin P2P mempool**, pre-committed into `4-of-5` (`80%`) HotPocket BFT state before mining, and independently verified across surviving `100%`-synced (`-assumevalid=0`) local `bitcoind v28.1` nodes upon confirmation in **Signet block `#335,408`** — atomically triggered **two live native `4-of-5` MultiSig settlements** across **Xahau Testnet (`tesSUCCESS`)** and **Stellar Testnet (`successful: true`)** while **Host #5 (`porky9696.mooo.com`, SG) was genuinely offline on Evernode Mainnet**.

| Verification Milestone | Result | Public Evidence / Metric |
| :--- | :---: | :--- |
| **5-Host Evernode Mainnet Diversity** | **PASS** | 5 unique IPv4s, 5 unique `/16`s, 5 unique root domains, **5 unique BGP ASNs** across DE / US / FR / SG |
| **Full Bitcoin Signet Sync (`-assumevalid=0`)** | **PASS** | `335,406 -> 335,409 / 335,409` (`100%` Genesis-to-tip historical script validation, `ibd=false`) across `4/5` (`80%`) quorum |
| **Continuous Log Rotation (`<= 20 MB`)** | **PASS** | `17.6 – 18.1 MB` per validator (`RotatingLogWriter`, `10 MB × 2`) after 5 hours + full IBD |
| **Live Bitcoin Signet Trigger (Pre-Committed Mempool TX)** | **PASS** | [`c66f524e2af5799d...`](https://mempool.space/signet/tx/c66f524e2af5799d052f1b80fbf231075ae2035d4eefcbd8947d0d4e0582bd72) confirmed in block `#335,408` |
| **Native `4-of-5` Xahau Testnet Settlement (`asfDisableMaster`)** | **PASS** | [`64B32BCCB61AB8F7...`](https://explorer.xahau-test.net/64B32BCCB61AB8F797372BDB6B67CD55BB8CAD03E6F53A1B6158476C3A807376) (`tesSUCCESS`, Ledger `#14,964,736`) |
| **Native `4-of-5` Stellar Testnet Settlement (`masterWeight=0`)** | **PASS** | [`5e6a9ba2ad756546...`](https://stellar.expert/explorer/testnet/tx/5e6a9ba2ad75654693c721fde5d36951f16016aa1c8d7a1972adbc0f8ec274f8) (`successful: true`, Ledger `#6,276,888`) |
| **Real 1-Host Outage Survival (`4/5 = 80%`)** | **PASS** | Host #5 genuinely expired at `LCL#973`; `n1..n4` closed `2,096+` consecutive `80%` ledgers (`LCL#3069`) & executed dual settlement |
| **Double-Layer Replay Protection (BFT + L1)** | **PASS** | HotPocket rejected `replay_detected_bitcoin_tx_already_settled`; Xahau rejected `tefPAST_SEQ`; Stellar prevented double-debit (idempotent `#6276888`) |
| **`80%` Safety Halt (`3/5 = 60% < 80%`)** | **PASS** | Pausing Host #4 cleanly rejected `configure_vaults` with `error=quorum_not_met` |
| **Recovery Catch-Up & Replication** | **PASS** | Resuming Host #4 restored `4/5` (`80%`) consensus & replicated both certs in **`27,452 ms` (`27.5 s`)** |
| **Total Evernode Mainnet Lease Spend** | **PASS** | **`0.00554 EVR`** across all 5 hosts (`8` moments on `n1..n4`, `1` moment on `n5`) |

---

## 1. Five-Host Evernode Mainnet Deployment & Network Diversity

All 5 validators initially converged as a full $K_5$ mesh (`10/10` undirected peer edges verified live over WAN, `UNL = 5`, `80%` threshold locked at `LCL#155`).

| # | Host Xahau Address | Domain | IPv4 | BGP ASN | Country | Lease Rate (EVR/mom) | Lease URIToken ID | HotPocket Ed25519 Validator Pubkey |
| :-: | :--- | :--- | :--- | :--- | :-: | ---: | :--- | :--- |
| **1** | `rPUyoHqujo2tQTaK3Bnwy2fK6aWVCkZf2f` | `lavanode10.redlava.org` | `152.53.151.81` | `AS197540` | DE | `0.00001` | `D872BD397F3032DBEDF10C0AEE7CD181BE640561BB65EA6F7C66AA4F3CD9FA52` | `ed29e18951785c1a9091231c995e193cb7f687a7575143740af8b5b68bbf2188d2` |
| **2** | `rW5Ucaud51KLXLuRf12UGcqj6GUHhZ3Bd` | `evernode4.cosecant.info` | `74.208.198.67` | `AS8560` | US | `0.00007` | `CF664E330649CB2DEFE368A308F7756AC8F6C6827211678835F87E0ABC29D9B6` | `ed87d9c4bc7a9604235388233b94837430321475f0a85c4bd389292aaed57cf92b` |
| **3** | `rfZFZgDj3HoTY81oEmZWLUVFfRy7CNWNLy` | `2h127.grosdarz.fr` | `82.67.11.216` | `AS12322` | FR | `0.00010` | `FF2CC127D9CA7059E437914900583554E332796EEBB700B1C66A4AFF1CB6ED7E` | `ed5b3d165921a24c68160c97396c1dd0a984819d242d98dc539720d14692d1e877` |
| **4** | `rUgbzNjmmDbDoNTazX5pGRM9HkSgc65vZE` | `mm000.mm85auhost.org` | `51.75.128.87` | `AS16276` | FR | `0.00050` | `FED3769503642AFC4F16A54E35CB4F2A3F1B36EF7EAAB44F1798272E0B647774` | `edb07807e527fbac1d65953d173e92facf1ee9141c3768df8a0a928fe1560b6dee` |
| **5** | `rstzrHRW8RMo6Gmvme7DAnbAnZP8VesbA2` | `porky9696.mooo.com` | `112.199.231.118` | `AS4773` | SG | `0.00010` | `D47AB545EE313DA43F821873EFC14C5A4AEAD934EF8E28CF9211E9467784D410` | `ed9fc822609bc75e9b358d0e6b28fbbd4621dc992f2b53d790d56e6158e7a3bba4` |

---

## 2. Publicly Verifiable Cross-Chain Transaction Hashes

### A. Bitcoin Signet Source Trigger (`-assumevalid=0` Locally Verified)
- **Trigger Mode:** `bft_registered_intent` (Zero-Faucet P2P Mempool Pre-Commitment)
- **Bitcoin Signet TXID:** `c66f524e2af5799d052f1b80fbf231075ae2035d4eefcbd8947d0d4e0582bd72`
- **Bitcoin Signet Block:** `#335,408` (`0000000725b08b9b3865f1f3252f44c9663413a78c1b507cbf138fb6129f9daa`)
- **Pre-Confirmation `4-of-5` BFT Settlement Intent Certificate:** `363ca79e531a46d8a33cc287`
- **Post-Confirmation `4-of-5` BFT Dual-Settlement Certificate:** `d314c5f29f6585a13a8a0f29`
- **Explorer:** https://mempool.space/signet/tx/c66f524e2af5799d052f1b80fbf231075ae2035d4eefcbd8947d0d4e0582bd72

### B. Xahau Testnet Native `4-of-5` MultiSign Vault & Live Settlement
- **Non-Custodial `4-of-5` Vault:** [`rJDi83eguqHZhjAnEvZ5rBUdGPxdmpnNs2`](https://explorer.xahau-test.net/rJDi83eguqHZhjAnEvZ5rBUdGPxdmpnNs2) (`NetworkID: 21338`, `SignerQuorum: 4`, `lsfDisableMaster: true`)
- **Recipient Account:** `rHo6g9Cfx9qs8jgwsxiSqjvpCNMD4NfJfo` (`2.5 XAH` / `2,500,000 drops`)
- **`SignerListSet` (5 Validator Keys, Quorum 4):** [`4CEABB499A259A9E65D6BF190E2C8CEC8B17CEB95EDF9EF24B3A8CFB01D10A42`](https://explorer.xahau-test.net/4CEABB499A259A9E65D6BF190E2C8CEC8B17CEB95EDF9EF24B3A8CFB01D10A42)
- **`AccountSet` (`asfDisableMaster`):** [`58759C87E99A43DB1B477A256618CC0EE3BC65359C9CF30B1952AE0A8A664650`](https://explorer.xahau-test.net/58759C87E99A43DB1B477A256618CC0EE3BC65359C9CF30B1952AE0A8A664650)
- **Live `4-of-5` Native MultiSign Payment (`tesSUCCESS`, Ledger `#14,964,736`):**  
  - TX Hash: `64B32BCCB61AB8F797372BDB6B67CD55BB8CAD03E6F53A1B6158476C3A807376`
  - Explorer: https://explorer.xahau-test.net/64B32BCCB61AB8F797372BDB6B67CD55BB8CAD03E6F53A1B6158476C3A807376
  - Memo: `btc_signet_trigger` $\rightarrow$ `c66f524e2af5799d052f1b80fbf231075ae2035d4eefcbd8947d0d4e0582bd72@335408`
  - 4 Co-Signing Validators: `rLpcTY3JcVCDRqEb947EBb7gUhoCa64e66`, `rwSceHWffXTT7PG9PyCtstNztqvXJhRdas`, `rhMPtCKRsD37En95vyy77ttczL7fat1EsA`, `rwKwZjsviZBQXmV69Exg1RHRe4uHTAv2qv`

### C. Stellar Testnet Native `4-of-5` MultiSig Vault & Live Settlement
- **Non-Custodial `4-of-5` Vault:** [`GA3YFDE3QDKCXW4ZVNDBWU2ZOHL2LRWWCUR4Y33KBYUGV5C5LDWUQ2VO`](https://stellar.expert/explorer/testnet/account/GA3YFDE3QDKCXW4ZVNDBWU2ZOHL2LRWWCUR4Y33KBYUGV5C5LDWUQ2VO) (`masterWeight: 0`, `low/med/high thresholds: 4`, 5 validator Ed25519 signers)
- **Recipient Account:** `GBRD2OTKU32MBINGDNSV4MR33NSJOSMT33TBC3ZAU26UQUZBRSEOQZBQ` (`2.5 XLM` / `25,000,000 stroops`)
- **`SetOptions` Vault Lock TX:** [`072427dc01a368af6ce5216b61f11aa83a8ced97c177933cc51467d2f3c49deb`](https://stellar.expert/explorer/testnet/tx/072427dc01a368af6ce5216b61f11aa83a8ced97c177933cc51467d2f3c49deb)
- **Live `4-of-5` Native MultiSig Payment (`successful: true`, Ledger `#6,276,888`):**  
  - TX Hash: `5e6a9ba2ad75654693c721fde5d36951f16016aa1c8d7a1972adbc0f8ec274f8`
  - Explorer: https://stellar.expert/explorer/testnet/tx/5e6a9ba2ad75654693c721fde5d36951f16016aa1c8d7a1972adbc0f8ec274f8
  - Horizon API: https://horizon-testnet.stellar.org/transactions/5e6a9ba2ad75654693c721fde5d36951f16016aa1c8d7a1972adbc0f8ec274f8
  - Memo: `BTC:c66f524e2af5799d052f1b80`
  - 4 Co-Signing Validators: `GAU6DCKRPBOBVEEREMOJSXQZHS37NB5HK5IUG5AK7C23NC57EGENF7FO`, `GCD5TRF4PKLAII2TRARTXFEDOQYDEFDV6CUFYS6TREUSVLWVPT4SXXOY`, `GBNT2FSZEGREY2AWBSLTS3A52CUYJAM5EQWZRXCTS4QNCRUS2HUHP7QW`, `GCYHQB7FE752YHLFSU6ROPUS7LHR52IUDQ3WRX4KBKJI7YKWBNW655M3`

---

## 3. Fault Tolerance, Safety Halt, Recovery & Replay Drills

1. **Real 1-Host Outage Survival (`4/5 = 80%`):** Host #5 (`porky9696.mooo.com`) went offline organically on Evernode Mainnet after its initial 1-moment lease expired at `LCL#973` (`94.22%` BTC sync). Surviving validators `n1..n4` (`4/5 = 80%`) continued closing `2,096+` consecutive `80%` BFT ledgers (`LCL#973 -> LCL#3069`), finished full `100%` `-assumevalid=0` Bitcoin Signet IBD, and executed both native `4-of-5` L1 settlements without disruption.
2. **Double-Layer Replay Protection:**
   - **Layer 1 (HotPocket BFT State):** Re-submitting `execute_bitcoin_dual_settlement` for Bitcoin TXID `c66f524e2af5799d...` was deterministically rejected with `replay_detected_bitcoin_tx_already_settled`.
   - **Layer 2 (Native L1 Sequence Enforcement):** Re-broadcasting the signed Xahau `4-of-5` `tx_blob` was rejected by Xahau Testnet with `tefPAST_SEQ`; re-submitting the signed Stellar `4-of-5` XDR envelope to Horizon returned idempotent existing Ledger `#6276888` with zero double-debit.
3. **`80%` Safety Halt (`3/5 = 60% < 80%`) & Recovery Catch-Up:**
   - Pausing Validator #4 (`mm000.mm85auhost.org`) via owner-signed `/mesh/lifecycle` (`validator_service_and_npl_isolation`) dropped active validators to `3/5` (`60% < 80%`). Submitting `configure_vaults` failed deterministically with `error=quorum_not_met`.
   - Resuming Validator #4 immediately restored `4/5` (`80%`) consensus, committed post-recovery certificate `b1cc9b20aeffd36837b77613`, and replicated both `d314c5f29f6585a13a8a0f29` and `b1cc9b20aeffd36837b77613` across all 4 active validators in **`27,452 ms` (`27.5 s`)**.

---

## 4. Real Evernode Mainnet Resource & Latency Benchmarks

Full empirical output is recorded in [`BENCHMARKS_5HOST_MAINNET.md`](./BENCHMARKS_5HOST_MAINNET.md).

### A. Live WAN `80%` (`4/5`) BFT Finality Latency (`roundtimeMs = 4000`, 3 rounds each)

| Operation | Signers | Min | p50 | p95 | Max | Replicated Across All 4 Active Hosts? |
| :--- | :-: | ---: | ---: | ---: | ---: | :-: |
| `POST /api/coordinate` (`bitcoin -> xahau`) | `4/5` | `11,765.6 ms` | `12,040.2 ms` | `15,949.5 ms` | `15,949.5 ms` | **YES** (`9d672b2e39bd709b9149519f`) |
| `POST /api/app-call` (`configure_vaults`) | `4/5` | `11,951.3 ms` | `12,025.0 ms` | `12,029.1 ms` | `12,029.1 ms` | **YES** (`bb9204ad8d23656220328f32`) |

### B. Full Cgroup Memory, Process VmRSS, CPU & Disk Breakdown (Post-100% `-assumevalid=0` Signet IBD)

| Validator Container | HotPocket LCL | cgroup Total | cgroup Peak | Anon Heap | File Page Cache | Kernel | Sum Process VmRSS | Cumulative CPU | Persistent Disk (`/contract/mesh`) | Rotated Logs (`<= 20 MB`) |
| :--- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `btc-signet-xahau-stellar-5node-1` (`DE`) | `#3069` | `2,021.4 MB` | `2,092.5 MB` | `974.3 MB` | `972.8 MB` | `69.9 MB` | `1,091.7 MB` | `10,139.4 s` | `4,700.8 MB` | `17.8 MB` |
| `btc-signet-xahau-stellar-5node-2` (`US`) | `#3069` | `1,864.6 MB` | `1,927.5 MB` | `987.6 MB` | `809.1 MB` | `63.2 MB` | `1,099.4 MB` | `16,428.8 s` | `4,701.2 MB` | `17.6 MB` |
| `btc-signet-xahau-stellar-5node-3` (`FR`) | `#3068` | `1,217.0 MB` | `1,282.0 MB` | `791.9 MB` | `364.7 MB` | `57.5 MB` | `912.0 MB` | `8,216.4 s` | `4,846.1 MB` | `17.7 MB` |
| `btc-signet-xahau-stellar-5node-4` (`FR`) | `#3069` | `5,975.9 MB` | `6,073.6 MB` | `1,179.3 MB` | `4,621.5 MB` | `174.8 MB` | `1,265.7 MB` | `12,324.3 s` | `4,697.9 MB` | `18.1 MB` |
| **Average per Active Validator** | — | **`2,769.7 MB`** | — | **`983.3 MB`** | **`1,692.0 MB`** | — | **`1,092.2 MB`** | — | **`4,736.5 MB`** | **`17.8 MB`** |

*(Per-process VmRSS breakdown: `bitcoind v28.1` `781.1–1,158.0 MB`, `helios v0.12.2` `64.3–98.0 MB` on `n1..n3`, `supervisor.mjs` `55.8–88.2 MB`, `hpcore` `5.2–19.5 MB`.)*

---

## 5. Transparent Engineering Disclosures

1. **Host #5 (`porky9696.mooo.com`) Organic 1-Moment Lease Expiry:** During cluster deployment, `extendLease` (`+7` moments) succeeded on `n1..n4` (`expiryMoment: 26356..26357`) while returning an unpopulated `expiryMoment: null` on `n5`. As a result, `n5` ran on its initial 1-moment lease (`~55 min`), synced Bitcoin Signet to `94.22%` (`LCL#973`), and expired organically — creating a genuine real-world Mainnet 1-host outage (`pauseMode: real_mainnet_host_lease_expiry`) that `n1..n4` survived seamlessly for `2,096+` ledgers. `safeExtendLease` in `cli/deploy-mesh-evernode.mjs` has been patched to reject null/invalid `expiryMoment` responses and retry automatically.
2. **Host #4 (`mm000.mm85auhost.org`) CPU Microarchitecture (`helios` `SIGILL`):** `n1`, `n2`, and `n3` all ran `a16z/helios v0.12.2` cleanly (`6/6` verified chains including Ethereum Sepolia BLS12-381 Sync Committee + MPT proofs). `n4`'s older OVH host CPU lacks AVX2/BMI2 instructions compiled into the static `helios` binary (`SIGILL`), so `n4` verified `5/6` chains (`bitcoin`, `cardano`, `stellar`, `midnight`, `xahau`). All chains required for the Bitcoin $\rightarrow$ Xahau + Stellar dual settlement met `4/5` (`80%`) quorum cleanly.
3. **Zero-Faucet `bft_registered_intent` vs Funded `SMESH1` `OP_RETURN`:** Because public Bitcoin Signet faucets are CAPTCHA-gated, this proof ran with `--intent-mode`: the `4/5` BFT cluster pre-committed the destination addresses and amounts against an **unconfirmed live Bitcoin Signet P2P mempool TX** (`cert=363ca79e531a46d8a33cc287`) before block `#335,408` was mined, then executed settlement only after `4/5` local `-assumevalid=0` `bitcoind` nodes verified block inclusion (`getrawtransaction` + `gettxoutproof`). The same `examples/btc-xahau-stellar-bridge/app.cjs` also natively supports self-contained 78-byte `SMESH1` `OP_RETURN` triggers when funded Signet UTXOs are supplied (omit `--intent-mode`).
4. **Pause Mechanism & Operator Diversity Boundaries:** Host #5 was genuinely dead on Evernode Mainnet (`real_mainnet_host_lease_expiry`), while Host #4's `80%` safety-halt drill used owner-signed `validator_service_and_npl_isolation` (`EXTERNAL_HPCORE` mode under Sashimono). `--distinct-ip-required --distinct-subnet16-required --distinct-root-domain-required --distinct-asn-required` proves network and BGP ASN diversity across 5 autonomous systems (`AS197540`, `AS8560`, `AS12322`, `AS16276`, `AS4773`), which is strong operational evidence but does not by itself prove legal entity separation; for contractual legal-identity isolation, deploy with `--mode pinned --hosts <org1..org5>`.

---

## 6. Reproduce This Proof Yourself (Zero Docker Hub, Zero Signet Faucet)

Any developer with an Evernode Xahau tenant wallet (`>= 0.05 EVR`, `>= 10 XAH`) can reproduce the entire 5-host `80%` Mainnet deployment and live dual-chain settlement in 3 commands:

```bash
# 1. Install CLI dependencies and run pre-flight 5-host BGP ASN & cost check (0 EVR spent):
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

# 3. Wait for 100% -assumevalid=0 Bitcoin Signet IBD, provision 4-of-5 Xahau + Stellar vaults,
#    execute live dual-chain settlement, replay/safety-halt/recovery drills & cgroup benchmarks:
node scripts/reproduce-5node-e2e.mjs \
  --cluster .evernode-mesh-cluster.json \
  --intent-mode \
  --sync-timeout-min 180 \
  --bench-out BENCHMARKS_5HOST_MAINNET.md \
  --out proof-5host-mainnet.json
```
