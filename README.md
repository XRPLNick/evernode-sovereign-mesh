# Evernode Sovereign Mesh

**A 3-Node HotPocket BFT Multi-Chain Coordinator running independently validating L1 clients across Bitcoin, Cardano (Mithril), Stellar, Midnight, and Xahau — proving Evernode as the decentralized L0 coordination glue for sovereign blockchains.**

## What This Proves
Every blockchain decentralized its own consensus, then put its cross-chain bridges, indexers, and relayers back onto centralized AWS servers and Infura/Blockfrost RPCs.

**Evernode Sovereign Mesh** deploys a **3-node HotPocket BFT UNL cluster** where **every single validator container** runs its own co-located, cryptographically verified L1 clients locally — then exchanges Ed25519-signed chain attestations over **HotPocket's encrypted Node Party Line (`ctx.unl`)** and commits **2-of-3 / 3-of-3 Threshold Multi-Signature Cross-Chain Execution Certificates** into HotPocket BFT consensus:

| Chain | Local Independent Verification Inside Every Node |
| :--- | :--- |
| **₿ Bitcoin** | Real upstream **Bitcoin Core `bitcoind` v28.1** (`-prune=550`, Signet or Mainnet) connected directly to global Bitcoin P2P peers + local 80-byte raw block header double-SHA256 & compact `nBits` PoW verification |
| **₳ Cardano** | Real upstream **IOG `mithril-client` v0.13.9** statically linked binary verifying live **Cardano Mainnet** Stake-based Threshold Multi-signature (STM) SPO certificates directly against Cardano's hardcoded `GENESIS_VERIFICATION_KEY` |
| **✦ Stellar** | Multi-validator Horizon cross-check + local **SHA-256 recomputation over raw binary XDR `LedgerHeader` (`header_xdr`)** |
| **🌙 Midnight** | Multi-endpoint Substrate finalized header verification + local **SCALE header encoding & RFC-7693 32-byte `Blake2b-256` hash recomputation** verifying `stateRoot` integrity |
| **✕ Xahau** | Independent Mainnet peers validated UNL ledger quorum verification |

See [COMPETITIVE_ANALYSIS.md](./COMPETITIVE_ANALYSIS.md) for a full, honest architectural comparison against **Internet Computer (Chain Fusion)**, **Flare (FDC/FAssets)**, **THORChain**, **EigenLayer AVSs**, **Lit Protocol**, **Phala TEE**, and **Akash/Flux**.

## Architecture

```
Evernode Host 1              Evernode Host 2              Evernode Host 3
┌────────────────────┐       ┌────────────────────┐       ┌────────────────────┐
│ bitcoind v28.1 P2P │       │ bitcoind v28.1 P2P │       │ bitcoind v28.1 P2P │
│ mithril-client SPO │       │ mithril-client SPO │       │ mithril-client SPO │
│ Stellar XDR SHA256 │       │ Stellar XDR SHA256 │       │ Stellar XDR SHA256 │
│ Midnight Blake2b   │       │ Midnight Blake2b   │       │ Midnight Blake2b   │
│ Xahau UNL Quorum   │       │ Xahau UNL Quorum   │       │ Xahau UNL Quorum   │
│        ▼           │       │        ▼           │       │        ▼           │
│ hpcore BFT (UNL #1)│◄─NPL─►│ hpcore BFT (UNL #2)│◄─NPL─►│ hpcore BFT (UNL #3)│
│ Consensus X-Ray UI │       │ Consensus X-Ray UI │       │ Consensus X-Ray UI │
└────────────────────┘       └────────────────────┘       └────────────────────┘
         └──────────────────────────┬──────────────────────────┘
                                    ▼
      2-of-3 / 3-of-3 Ed25519-Signed Cross-Chain Execution Certificates
         (Zero wrapped tokens · Zero single-RPC trust · Zero AWS)
```

## Quick Start

### 1. Run Unit Tests (Zero External Dependencies)
```bash
node --test tests/sovereign-mesh.test.mjs
```

### 2. Spin Up & Verify a Real 3-Node HotPocket BFT Mesh Locally (Podman / Docker)
Launches **3 separate networked containers** (`sovereign-mesh-1`, `2`, `3`), executes the owner-signed `/mesh/bootstrap` UNL ceremony, connects all 3 `hpcore` validators into a 66%-threshold BFT mesh, verifies all 5 live chains independently, and commits a 3-of-3 Ed25519 cross-chain settlement certificate:
```bash
./scripts/run-local-3node-mesh.sh
./scripts/verify-3node-mesh.sh
```
Open the live **Consensus X-Ray Dashboard** in your browser at:
- Node 1: `http://127.0.0.1:18181`
- Node 2: `http://127.0.0.1:18182`
- Node 3: `http://127.0.0.1:18183`

### 3. Deploy Across 3 Independent Evernode Mainnet Hosts
```bash
cd cli && npm install
# Pre-flight host discovery & XAH/EVR reserve check:
node deploy-mesh-evernode.mjs --replicas 3 --dry-run --wallet-file /path/to/.evernode-mainnet-tenant.json

# Live 3-host Evernode Mainnet BFT deployment:
node deploy-mesh-evernode.mjs \
  --replicas 3 \
  --image ghcr.io/xrplnick/evernode-sovereign-mesh:latest \
  --wallet-file /path/to/.evernode-mainnet-tenant.json \
  --moments 12
```
