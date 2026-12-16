#!/usr/bin/env node
/**
 * Live Phase 2 Network Verification & Real On-Ledger 4-of-5 XRPL Testnet MultiSign Settlement Proof (0 EVR cost).
 *
 * 1. Runs all 6 Phase 2 cryptographic verifiers live against real Mainnet networks:
 *      - xrpl      (XRPL Mainnet UNL validated ledger quorum)
 *      - litecoin  (ZERO-HTTP direct raw TCP P2P port 9333 getheaders + scrypt(1024,1,1) PoW)
 *      - dogecoin  (ZERO-HTTP direct raw TCP P2P port 22556 getheaders + CAuxPow + parent scrypt PoW)
 *      - algorand  (Algorand Mainnet aligned-round multi-node block seed & State-Proof anchor)
 *      - solana    (Solana Mainnet finalized supermajority slot & blockhash quorum)
 *      - zcash     (Zcash Mainnet 1,487-byte Equihash(200,9) Wagner tree + ZcashPoW Blake2b + finalSaplingRoot)
 * 2. Provisions a REAL non-custodial 4-of-5 vault on XRPL Testnet (`SignerListSet` + `asfDisableMaster`),
 *    co-signs a native Payment using 4 of 5 Ed25519 validator keys, broadcasts live to XRPL Testnet,
 *    verifies `tesSUCCESS` on a validated XRPL Testnet ledger, and proves L1 replay rejection (`tefPAST_SEQ`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateHpKeypair } from "../container/crypto-primitives.mjs";
import {
  verifyAlgorand,
  verifyDogecoin,
  verifyLitecoin,
  verifySolanaFinalized,
  verifyXrplLedger,
  verifyZcashEquihash,
} from "../container/verifiers.mjs";
import { settlement } from "../sdk/index.mjs";
import {
  provisionXrplMultisigVault,
  submitAndVerifyXrplMultisign,
} from "../sdk/settlement/orchestrator.mjs";

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-phase2-live-"));
  try {
    console.log("=== 1. Live Mainnet Verification of All 6 Phase 2 Chain Adapters ===");
    const [xrpl, litecoin, dogecoin, algorand, solana, zcash] = await Promise.all([
      verifyXrplLedger({ tryLocalDaemon: false }),
      verifyLitecoin({ tryLocalDaemon: false, dataDir: path.join(tmpDir, "ltc") }),
      verifyDogecoin({ tryLocalDaemon: false, dataDir: path.join(tmpDir, "doge") }),
      verifyAlgorand({ tryLocalDaemon: false }),
      verifySolanaFinalized(),
      verifyZcashEquihash({ tryLocalDaemon: false }),
    ]);

    const liveChains = { xrpl, litecoin, dogecoin, algorand, solana, zcash };
    for (const [id, r] of Object.entries(liveChains)) {
      console.log(
        `  [${r.verified ? "PASS" : "FAIL"}] ${id.padEnd(9)} | method=${r.proofMethod} | latency=${r.latencyMs}ms | ` +
          (r.verified
            ? `height/seq/round=${r.height || r.ledgerIndex || r.round || r.slot} hash=${String(
                r.bestHash || r.ledgerHash || r.blockHash || ""
              ).slice(0, 18)}...`
            : `error=${r.error}`)
      );
    }

    console.log("\n=== 2. Live On-Ledger 4-of-5 XRPL Testnet MultiSign Vault & Payment Proof ===");
    const validators = Array.from({ length: 5 }, () => generateHpKeypair()).sort((a, b) =>
      a.publicKeyHex.localeCompare(b.publicKeyHex)
    );
    const pubkeys = validators.map((v) => v.publicKeyHex);
    const vault = await provisionXrplMultisigVault({ validatorHpPubkeys: pubkeys, quorum: 4 });
    console.log(`  XRPL 4-of-5 Vault (asfDisableMaster=true): ${vault.vaultAddress}`);
    console.log(`    SignerListSet TX:    ${vault.signerListTxHash}`);
    console.log(`    DisableMaster TX:    ${vault.disableMasterTxHash}`);
    console.log(`    Recipient Account:   ${vault.recipientAddress}`);

    const payment = settlement.buildDeterministicXrplPayment({
      account: vault.vaultAddress,
      destination: vault.recipientAddress,
      amountDrops: "1500000", // 1.5 XRP (> 1 XRP reserve creates recipient cleanly)
      feeDrops: "100",
      sequence: vault.nextSequence,
      memoTypeUtf8: "smesh_phase2_xrpl",
      memoDataUtf8: `ltc#${litecoin.height || 0}:doge#${dogecoin.height || 0}`,
    });

    // Co-sign with 4 of 5 validators (simulating 1 offline validator -> 4/5 = 80%)
    const shares = validators.slice(0, 4).map((v) => {
      const msgBuf = settlement.buildXahauMultisignSigningPayload(payment.txBlobHex, v.publicKeyHex);
      return {
        signingPubKeyHex: v.publicKeyHex.toUpperCase(),
        signatureHex: settlement.signRawEd25519(msgBuf, v.privateKeyHex).toString("hex").toUpperCase(),
      };
    });
    const assembled = settlement.assembleSignedXrplMultisignBlob(payment, shares);
    const broadcast = await submitAndVerifyXrplMultisign(assembled.txBlobHex);
    if (!broadcast.ok) {
      throw new Error(`XRPL Testnet 4-of-5 MultiSign failed: ${JSON.stringify(broadcast)}`);
    }
    console.log(`  LIVE XRPL TESTNET 4-of-5 TX (${broadcast.txResult}, ledger #${broadcast.ledgerIndex}): ${broadcast.txHash}`);
    console.log(`    Explorer: ${broadcast.explorerUrl}`);

    // Replay the exact signed blob -> MUST be rejected with tefPAST_SEQ
    const replay = await submitAndVerifyXrplMultisign(assembled.txBlobHex);
    if (replay.ok) {
      throw new Error("SAFETY VIOLATION: XRPL L1 accepted replayed tx_blob!");
    }
    console.log(`  PASS: XRPL L1 rejected replayed 4-of-5 tx_blob (${replay.engineResult})`);

    const summary = {
      verifiedAt: new Date().toISOString(),
      livePhase2Verifiers: Object.fromEntries(
        Object.entries(liveChains).map(([k, v]) => [
          k,
          {
            verified: v.verified,
            proofMethod: v.proofMethod,
            heightOrSeq: v.height || v.ledgerIndex || v.round || v.slot || 0,
            hash: v.bestHash || v.ledgerHash || v.blockHash || null,
            p2pPeers: v.p2pPeers || null,
            quorumSources: v.quorumSources || null,
            equihashValid: v.equihashValid ?? null,
            finalSaplingRoot: v.finalSaplingRoot ?? null,
            latencyMs: v.latencyMs,
            error: v.error || null,
          },
        ])
      ),
      xrplTestnet4of5Proof: {
        vaultAddress: vault.vaultAddress,
        recipientAddress: vault.recipientAddress,
        signerListTxHash: vault.signerListTxHash,
        disableMasterTxHash: vault.disableMasterTxHash,
        paymentTxHash: broadcast.txHash,
        ledgerIndex: broadcast.ledgerIndex,
        txResult: broadcast.txResult,
        explorerUrl: broadcast.explorerUrl,
        replayRejected: replay.engineResult,
      },
    };
    console.log("\n=== SUMMARY ===");
    console.log(JSON.stringify(summary, null, 2));

    const allChainsOk = Object.values(liveChains).every((r) => r.verified);
    if (!allChainsOk) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`LIVE PHASE 2 PROOF FAILED: ${err.message}`);
  process.exit(1);
});
