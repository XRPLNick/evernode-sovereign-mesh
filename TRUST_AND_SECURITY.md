# Trust Assumptions, Threat Model & Security Boundaries

**Evernode Sovereign Mesh v2.0** is engineered around a strict rule: **never claim stronger cryptography or weaker trust assumptions than the code actually enforces.** This document details exactly what each component cryptographically verifies today, what residual trust assumptions remain, and which deployment mode (`public` vs `pinned`) is appropriate for each security class.

---

## 1. Per-Chain Cryptographic Verification vs. Residual Trust Assumptions

Every validator container runs **only** the adapters listed in `mesh.json` and verifies each chain locally before casting its Ed25519 signature share into HotPocket BFT consensus.

| Chain Adapter | Exact Local Cryptographic Verification Performed Today | Residual Trust Boundary (Honest Assessment) | How to Harden Further |
| :--- | :--- | :--- | :--- |
| **₿ Bitcoin** (`bitcoind v28.1`) | Real upstream Bitcoin Core daemon (`-prune=550`, `-disablewallet=1`) connects directly to Bitcoin P2P peers, validates headers & blocks, and our verifier recomputes 80-byte raw block header double-SHA256 + compact `nBits` PoW target locally over `127.0.0.1`. | Default flagship `mesh.json` uses `bitcoinNetwork: "signet"` for fast ~20s demo sync; Signet uses a block-signing challenge rather than Mainnet SHA-256 hashpower. Pruned mode (`-prune=550`) verifies full chain validity from genesis but discards historical blocks older than 550 MB. | Set `"bitcoinNetwork": "mainnet"` in `mesh.json` (requires ~1.5 GB disk for `-prune=550` and ~2–4 hours initial block download). |
| **⟠ Ethereum** (`a16z/helios v0.12.2`) | Real upstream Rust light client verifies Ethereum Beacon Chain **BLS12-381 Sync Committee aggregate signatures** ($\ge 342/512$ randomly selected validators per 27h period) + Execution Payload header hashes locally, then verifies **`eth_getProof` Merkle-Patricia Trie (MPT)** account proofs (e.g. Beacon Deposit Contract balance) against the BLS-verified `stateRoot` over `127.0.0.1:18545`. | Requires an initial **weak-subjectivity Beacon checkpoint** (< ~14 days old). By default, `adapters/ethereum.mjs` queries two independent Beacon APIs (`publicnode` + `chainsafe lodestar`), aligns to the exact same finalized slot, and **halts if their 32-byte roots disagree**. Execution RPC (`eth.drpc.org`) is untrusted for correctness (forged proofs fail MPT verification in Rust) but trusted for **availability** (could withhold proofs). | Pin a known finalized checkpoint root via `ETHEREUM_CHECKPOINT=0x...` in operator deployments; configure multiple execution RPC endpoints or point each pinned consortium host at its own local/private Ethereum execution node. |
| **₳ Cardano** (`mithril-client v0.13.9`) | Real upstream IOG statically linked Rust binary downloads Stake-based Threshold Multi-signature (STM) artifacts and cryptographically verifies the **full SPO certificate chain back to Cardano Mainnet's hardcoded `GENESIS_VERIFICATION_KEY`**. | The Mithril aggregator (`aggregator.release-mainnet.api.mithril.network`) is **untrusted for safety** (cannot forge SPO STM signatures), but is a liveness/availability dependency. Verifies epoch-level SPO stake distribution certificates rather than individual slot mempool transactions. | Add Cardano immutable-file or Mithril Cardano-transaction proof verification (`cardano-transaction` artifact) when per-tx inclusion proofs are needed. |
| **✦ Stellar** (`adapters/stellar`) | Fetches latest ledger from multiple independent Horizon endpoints (`horizon.stellar.org`, `horizon.publicnode.com`, `horizon.stellar.lobstr.co`), **recomputes SHA-256 locally over raw binary XDR `LedgerHeader` (`header_xdr`)**, and checks multi-source hash agreement & bounded sequence spread ($\le 5$). | Verifies binary XDR integrity and multi-provider consistency, **not** full SCP (Stellar Consensus Protocol) validator quorum-slice signatures. If all queried Horizon operators simultaneously colluded on a fake ledger with a valid self-consistent XDR hash, this adapter would accept it. | Co-locate `stellar-core` (watcher mode) inside the container or verify raw SCP `SCPStatement` Ed25519 signatures against a pinned Tier-1 Stellar quorum set. |
| **🌙 Midnight** (`adapters/midnight`) | Queries multiple independent Substrate RPCs (`midnight.runonevernode.cloud` + `wss://rpc.preview.midnight.network`), **SCALE-encodes the finalized header locally**, and **recomputes RFC-7693 32-byte `Blake2b-256`** to verify `finalizedHash` and `stateRoot` integrity + cross-endpoint agreement. | Verifies SCALE header hash & multi-endpoint consistency, **not** Substrate GRANDPA Ed25519 finality justifications locally. | Co-locate a Midnight/Substrate light client (`smoldot`) or verify GRANDPA `grandpa_proveFinality` Ed25519 justifications against the current authority set. |
| **✕ Xahau** (`adapters/xahau`) | Queries independent Xahau Mainnet peers (`xahau.network`, `wss://xahau.org`) for `validated` closed ledgers and verifies hash consistency & bounded ledger spread across peers. | Relies on honest majority / non-collusion of the queried Xahau peers rather than locally verifying Xahau UNL `STValidation` signatures. | Co-locate a lightweight `xahaud` node or verify raw Xahau UNL `STValidation` signatures against the published Xahau VL (`vl.xahau.network`). |

---

## 2. Host Operator Threat Model: `public` Discovery vs. `pinned` Consortium Mode

**Critical Fact:** Evernode hosts are standard Linux containers running on independent host operators' servers — they are **not** Intel TDX / AMD SEV hardware Trusted Execution Environments (TEEs), and Evernode does **not** impose protocol-level slashing bonds (like EigenLayer ETH restaking) on hosts that misbehave beyond host reputation scoring.

Any single Evernode host operator with root access to their own host machine can inspect memory and disk inside the container running on *their* machine. Consequently, Sovereign Mesh enforces **two distinct deployment modes**:

### Mode A: `public` (Evernode Public Host Auto-Discovery)
```bash
sovereign-mesh deploy --config mesh.json --mode public --wallet-file wallet.json
```
- **What it does:** Automatically selects $N$ active Sashimono $\ge 1.0.1$ hosts on Evernode Mainnet meeting RAM, disk, reputation, and fee bounds, maximizing IPv4 diversity (and optionally failing fast with `--distinct-ip-required` if fewer than $N$ distinct-IPv4 hosts have open lease offers).
- **Security Reality:** Because hosts are pseudonymous public marketplace participants, a single entity *could* potentially operate multiple distinct Evernode host accounts/IPs (Sybil risk).
- **Appropriate Use Cases:** Verifiable multi-chain indexing, decentralized oracle/attestation feeds, cross-chain monitoring, public consensus demos, staging clusters, and non-custodial governance relays.
- **NOT Appropriate For:** Unbonded custody of high-value assets where colluding anonymous hosts could steal funds.

### Mode B: `pinned` (Sovereign Consortium / Bring-Your-Own-Evernode-Hosts)
```bash
sovereign-mesh deploy --config mesh.json --mode pinned \
  --hosts rOrg1HostAddr...,rOrg2HostAddr...,rOrg3HostAddr... \
  --wallet-file wallet.json
```
- **What it does:** Strictly validates that `pinnedHosts.length === validators`, that all Xahau host addresses are unique, active, Sashimono $\ge 1.0.1$, and have open lease offers. **If even one pinned host fails verification, deployment aborts immediately — public host substitution is strictly forbidden.**
- **Security Reality:** $N$ known, legally or reputationally distinct organizations/validators (e.g., 3, 5, or 7 DAOs, protocols, custodians, or independent infrastructure operators) run or designate their own Evernode hosts. An attacker must compromise $\ge \lceil N \cdot \text{threshold} \rceil$ independent organizations simultaneously to forge a BFT certificate.
- **Zero Single-Host Custody Pattern:** Never place a shared private key inside containers! Instead, register each validator's independent public key into a **native L1 threshold multisig** on the target chain:
  - **Xahau / XRPL:** Native `SignerListSet` ($M$-of-$N$ quorum)
  - **Stellar:** Native account `signers` + `med_threshold` ($M$-of-$N$ Ed25519)
  - **Bitcoin:** Native Taproot `OP_CHECKSIGADD` / MuSig2 / FROST script path
  - **Ethereum:** Native `Safe` ($M$-of-$N$) or on-chain threshold signature verifier contract
  - Even if one host operator has root on their own machine, they only see **1 of $N$** independent keys and **cannot move funds or forge a BFT certificate**.

---

## 3. HotPocket BFT Determinism, Replay & State-Fork Defenses

1. **NPL Timing Jitter Isolation:** Encrypted validator-to-validator NPL messages (`ctx.unl.send` / `ctx.unl.onMessage`) arrive asynchronously with WAN jitter. `contract/index.js` persists NPL packets exclusively to `/contract/mesh/peer-attestations.json` (**outside** HotPocket's hashed `contract_fs/mnt` directory) so network jitter can **never** cause a `stateHash` fork.
2. **Deterministic Consensus State Transitions:** Mutations to `mesh-consensus.json` occur **only** via ordered HotPocket consensus inputs (`sync_quorum`, `coordinate_intent`, `app_call`), serialized via `canonicalJson(...)` (recursively sorted keys) and stamped exclusively with HotPocket's consensus `ctx.lclSeqNo`, `ctx.lclHash`, and `ctx.timestamp` (never wall-clock `Date.now()`).
3. **Synchronous Custom App Enforcement:** `evaluateAppCall(...)` rejects any `defineMeshApp` handler that returns a `Promise` (`async_app_handler_forbidden`), passes deep-cloned immutable inputs synthesized deterministically across sorted UNL co-signers, and aborts state writes if an action throws or returns `{ ok: false }`.
4. **Independent Ed25519 Signature Verification on Every Node:** In `sync_quorum`, `coordinate_intent`, and `app_call`, every UNL node independently re-verifies every Ed25519 signature share against `ctx.unl.list()` and rejects any non-UNL signer, forged signature, mismatched hash, or unverified required chain.
5. **Owner-Signed Bootstrap Ceremony:** While `MESH_CLUSTER_WAIT=true`, `hpcore` stays paused cleanly at Genesis Ledger `#0`. `POST /mesh/bootstrap` verifies an Ed25519 signature from the tenant's `OWNER_PUBKEY` (immutable from `acquireLease`) before writing `mesh.json`, `custom-app.cjs`, `contract.id`, `unl`, and `known_peers`.
6. **Secret Hygiene:** Tenant Xahau keys and `.evernode-mesh-cluster.json` are written with mode `0600`, gitignored, and never echoed to stdout/logs. Local `bitcoind` RPC credentials are randomly generated per container in `/contract/mesh/secrets/` (`0700`) and bound strictly to `127.0.0.1`.
