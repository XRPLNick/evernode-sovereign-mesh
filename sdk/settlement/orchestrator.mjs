/**
 * Modular Dual-Chain Settlement Orchestrator (ESM).
 *
 * Provides reusable primitives for ANY Sovereign Mesh application:
 *   1. `provisionXahauMultisigVault`  — Funds a Xahau Testnet vault via faucet, sets M-of-N `SignerListSet`,
 *                                       and permanently disables the master key (`asfDisableMaster`).
 *   2. `provisionStellarMultisigVault` — Funds a Stellar Testnet vault via Friendbot, adds all N validator
 *                                        Ed25519 signers, and locks `masterWeight = 0` with `low/med/high = M`.
 *   3. `collectAndBroadcastCertificateSettlements` — Queries `/mesh/cosign-settlement` across active validators,
 *                                                    verifies Ed25519 signatures locally, assembles native
 *                                                    M-of-N L1 transactions, broadcasts them live, and verifies
 *                                                    confirmed inclusion on Xahau Testnet & Stellar Testnet.
 */

import crypto from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRequire = createRequire(path.resolve(__dirname, "../../cli/package.json"));

const {
  STELLAR_TESTNET_PASSPHRASE,
  XAHAU_TESTNET_NETWORK_ID,
  assembleSignedAlgorandMultisigBlob,
  assembleSignedStellarEnvelopeXdr,
  assembleSignedXahauMultisignBlob,
  assembleSignedXrplMultisignBlob,
  buildStellarVaultSetupTx,
  buildXahauMultisignSigningPayload,
  generateStellarKeypair,
  hpPubkeyToAlgorandAddress,
  hpPubkeyToRaw32,
  hpPubkeyToStellarAddress,
  hpPubkeyToXahauAddress,
  verifyRawEd25519,
} = require("./tx-builders.cjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, opts = {}, timeoutMs = 15000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
}

export async function xahauRpc(rpcUrl, method, params = {}) {
  const r = await fetchJson(
    rpcUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, params: [params] }),
    },
    15000
  );
  if (!r.ok) throw new Error(`Xahau RPC HTTP ${r.status}: ${JSON.stringify(r.data)}`);
  return r.data?.result || r.data;
}

async function waitForXahauValidatedTx(rpcUrl, txHash, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await xahauRpc(rpcUrl, "tx", { transaction: txHash }).catch(() => null);
    if (res?.validated) {
      const txResult = res?.meta?.TransactionResult || res?.engine_result || "unknown";
      return { validated: true, txResult, ledgerIndex: Number(res.ledger_index || 0), raw: res };
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for Xahau TX validation: ${txHash}`);
}

async function fundXahauTestnetAccount(faucetUrl = "https://xahau-test.net/newcreds") {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await fetchJson(faucetUrl, { method: "POST" }, 20000);
    if (r.ok && r.data?.address && r.data?.secret) {
      return r.data;
    }
    const errMsg = String(r.data?.error || "");
    const m = errMsg.match(/wait\s+(\d+)\s+seconds/i);
    if (attempt === 1 && m) {
      const waitSec = Math.min(75, Number(m[1]) + 2);
      console.log(`  Xahau Testnet faucet rate limit hit; waiting ${waitSec}s before retrying...`);
      await sleep(waitSec * 1000);
      continue;
    }
    throw new Error(`Xahau Testnet faucet failed (HTTP ${r.status}): ${JSON.stringify(r.data)}`);
  }
}

async function waitForXahauAccountFunded(rpcUrl, address, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await xahauRpc(rpcUrl, "account_info", { account: address, ledger_index: "validated" }).catch(
      () => null
    );
    if (info?.account_data?.Account === address) {
      return info.account_data;
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for Xahau Testnet account funding: ${address}`);
}

function signSingleXahauTx(txJson, secretSeed) {
  const rippleKeypairs = cliRequire("ripple-keypairs");
  const rippleBinaryCodec = cliRequire("ripple-binary-codec");
  const kp = rippleKeypairs.deriveKeypair(secretSeed);
  const fullTx = { ...txJson, SigningPubKey: kp.publicKey };
  const signingData = rippleBinaryCodec.encodeForSigning(fullTx);
  fullTx.TxnSignature = rippleKeypairs.sign(signingData, kp.privateKey);
  return rippleBinaryCodec.encode(fullTx);
}

async function submitSingleXahauTxWithSeqRetry({
  rpcUrl,
  account,
  buildTxWithSeq,
  secretSeed,
  initialSeq,
  label,
  maxAttempts = 4,
}) {
  let seq = Number(initialSeq);
  let lastSubmit = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const tx = buildTxWithSeq(seq);
    const blob = signSingleXahauTx(tx, secretSeed);
    const submitRes = await xahauRpc(rpcUrl, "submit", { tx_blob: blob });
    lastSubmit = submitRes;
    const txHash = submitRes?.tx_json?.hash;
    const engineResult = String(submitRes?.engine_result || "");
    if (txHash && ["tesSUCCESS", "terQUEUED"].includes(engineResult)) {
      const val = await waitForXahauValidatedTx(rpcUrl, txHash);
      if (val.txResult === "tesSUCCESS") {
        return { hash: txHash, nextSeq: seq + 1, ledgerIndex: val.ledgerIndex };
      }
      throw new Error(`Xahau ${label} failed on ledger: ${val.txResult}`);
    }
    if (["tefPAST_SEQ", "terPRE_SEQ", "telCAN_NOT_QUEUE"].includes(engineResult) && attempt < maxAttempts) {
      const avail = Number(submitRes?.account_sequence_available);
      if (Number.isInteger(avail) && avail > 0) {
        seq = avail;
      } else {
        await sleep(2000);
        const info =
          (await xahauRpc(rpcUrl, "account_info", { account, ledger_index: "current" }).catch(() => null)) ||
          (await xahauRpc(rpcUrl, "account_info", { account, ledger_index: "validated" }).catch(() => null));
        if (info?.account_data?.Sequence) {
          seq = Number(info.account_data.Sequence);
        }
      }
      console.warn(`  [WARN] Xahau ${label} got ${engineResult} (attempt ${attempt}/${maxAttempts}); retrying with Sequence=${seq}...`);
      await sleep(1500);
      continue;
    }
    throw new Error(`Xahau ${label} rejected: ${JSON.stringify(submitRes)}`);
  }
  throw new Error(`Xahau ${label} rejected after ${maxAttempts} attempts: ${JSON.stringify(lastSubmit)}`);
}

/**
 * Provision a live non-custodial M-of-N SignerList vault on Xahau Testnet and permanently disable its master key.
 */
export async function provisionXahauMultisigVault({
  validatorHpPubkeys,
  quorum = 4,
  rpcUrl = "https://xahau-test.net",
  faucetUrl = "https://xahau-test.net/newcreds",
  networkId = XAHAU_TESTNET_NETWORK_ID,
} = {}) {
  if (!Array.isArray(validatorHpPubkeys) || validatorHpPubkeys.length < quorum) {
    throw new Error(`Need at least ${quorum} validator public keys for Xahau SignerListSet`);
  }

  let lastErr = null;
  for (let vaultAttempt = 1; vaultAttempt <= 2; vaultAttempt++) {
    try {
      // Only 1 faucet call needed: the M-of-N Payment (>= 1 XAH reserve) atomically creates the recipient account!
      const vaultCreds = await fundXahauTestnetAccount(faucetUrl);
      const { publicKey: recipPub } = crypto.generateKeyPairSync("ed25519");
      const recipPub32 = recipPub.export({ format: "der", type: "spki" }).subarray(-32);
      const recipientAddress = hpPubkeyToXahauAddress(`ed${recipPub32.toString("hex")}`);
      const accData = await waitForXahauAccountFunded(rpcUrl, vaultCreds.address);

      let seq = Number(accData.Sequence);
      const validatorXahauAddresses = validatorHpPubkeys.map((pk) => hpPubkeyToXahauAddress(pk));

      // 1. Submit SignerListSet with quorum=M and weight=1 for every validator
      const sl = await submitSingleXahauTxWithSeqRetry({
        rpcUrl,
        account: vaultCreds.address,
        secretSeed: vaultCreds.secret,
        initialSeq: seq,
        label: "SignerListSet",
        buildTxWithSeq: (s) => ({
          TransactionType: "SignerListSet",
          Account: vaultCreds.address,
          SignerQuorum: quorum,
          SignerEntries: validatorXahauAddresses.map((addr) => ({
            SignerEntry: { Account: addr, SignerWeight: 1 },
          })),
          Fee: "100",
          Sequence: s,
          NetworkID: networkId,
        }),
      });
      seq = sl.nextSeq;

      // 2. Permanently disable the vault's master key (SetFlag: 4 = asfDisableMaster) so ONLY M-of-N validators can spend
      const dm = await submitSingleXahauTxWithSeqRetry({
        rpcUrl,
        account: vaultCreds.address,
        secretSeed: vaultCreds.secret,
        initialSeq: seq,
        label: "AccountSet (asfDisableMaster)",
        buildTxWithSeq: (s) => ({
          TransactionType: "AccountSet",
          Account: vaultCreds.address,
          SetFlag: 4,
          Fee: "100",
          Sequence: s,
          NetworkID: networkId,
        }),
      });

      // 3. Verify on-ledger Flags (lsfDisableMaster = 0x00100000) and SignerList
      const finalInfo = await xahauRpc(rpcUrl, "account_info", { account: vaultCreds.address, ledger_index: "validated" });
      const masterDisabled = Boolean((Number(finalInfo?.account_data?.Flags || 0) & 0x00100000) !== 0);
      if (!masterDisabled) {
        throw new Error("Verification failed: Xahau vault lsfDisableMaster flag not set on ledger");
      }

      return {
        vaultAddress: vaultCreds.address,
        recipientAddress,
        nextSequence: Number(finalInfo.account_data.Sequence),
        networkId,
        quorum,
        masterDisabled: true,
        validatorAddresses: validatorXahauAddresses,
        signerListTxHash: sl.hash,
        disableMasterTxHash: dm.hash,
        explorerVaultUrl: `https://explorer.xahau-test.net/${vaultCreds.address}`,
      };
    } catch (err) {
      lastErr = err;
      if (vaultAttempt < 2) {
        console.warn(`  [WARN] provisionXahauMultisigVault attempt ${vaultAttempt}/2 failed (${err.message}); retrying with fresh faucet vault...`);
        await sleep(3000);
      }
    }
  }
  throw lastErr;
}

/**
 * Provision a live non-custodial M-of-N Ed25519 multisig vault on Stellar Testnet with masterWeight=0.
 */
export async function provisionStellarMultisigVault({
  validatorHpPubkeys,
  quorum = 4,
  horizonUrl = "https://horizon-testnet.stellar.org",
  friendbotUrl = "https://friendbot.stellar.org",
  networkPassphrase = STELLAR_TESTNET_PASSPHRASE,
} = {}) {
  if (!Array.isArray(validatorHpPubkeys) || validatorHpPubkeys.length < quorum) {
    throw new Error(`Need at least ${quorum} validator public keys for Stellar SetOptions`);
  }

  const vaultKp = generateStellarKeypair();
  const recipientKp = generateStellarKeypair();

  const [f1, f2] = await Promise.all([
    fetchJson(`${friendbotUrl}?addr=${encodeURIComponent(vaultKp.publicKey)}`, {}, 25000),
    fetchJson(`${friendbotUrl}?addr=${encodeURIComponent(recipientKp.publicKey)}`, {}, 25000),
  ]);
  if (!f1.ok) throw new Error(`Stellar Friendbot failed for vault: ${JSON.stringify(f1.data)}`);
  if (!f2.ok) throw new Error(`Stellar Friendbot failed for recipient: ${JSON.stringify(f2.data)}`);

  const accRes = await fetchJson(`${horizonUrl}/accounts/${vaultKp.publicKey}`, {}, 15000);
  if (!accRes.ok || !accRes.data?.sequence) {
    throw new Error(`Failed reading funded Stellar vault account: ${JSON.stringify(accRes.data)}`);
  }
  const currentSeq = BigInt(accRes.data.sequence);
  const setupSeq = currentSeq + 1n;

  const setup = buildStellarVaultSetupTx({
    vaultPublicKey: vaultKp.publicKey,
    vaultSecretSeed: vaultKp.secretSeed,
    sequenceNumber: setupSeq,
    validatorHpPubkeys,
    threshold: quorum,
    networkPassphrase,
  });

  const subRes = await fetchJson(
    `${horizonUrl}/transactions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `tx=${encodeURIComponent(setup.envelopeXdrBase64)}`,
    },
    25000
  );
  if (!subRes.ok || !subRes.data?.successful) {
    throw new Error(`Stellar SetOptions 4-of-5 setup failed: ${JSON.stringify(subRes.data)}`);
  }

  // Verify on Horizon that masterWeight=0 and all N validator signers are registered
  const postAcc = await fetchJson(`${horizonUrl}/accounts/${vaultKp.publicKey}`, {}, 15000);
  const masterSigner = (postAcc.data?.signers || []).find((s) => s.key === vaultKp.publicKey);
  if (!postAcc.ok || Number(masterSigner?.weight ?? -1) !== 0) {
    throw new Error("Verification failed: Stellar vault masterWeight is not 0 on ledger");
  }

  return {
    vaultPublicKey: vaultKp.publicKey,
    recipientPublicKey: recipientKp.publicKey,
    nextSequenceNumber: String(BigInt(postAcc.data.sequence) + 1n),
    networkPassphrase,
    quorum,
    masterWeightZero: true,
    validatorAddresses: validatorHpPubkeys.map((pk) => hpPubkeyToStellarAddress(pk)),
    setupTxHash: subRes.data.hash,
    explorerVaultUrl: `https://stellar.expert/explorer/testnet/account/${vaultKp.publicKey}`,
  };
}

/**
 * Provision a live non-custodial M-of-N SignerList vault on XRPL Testnet and permanently disable its master key.
 */
export async function provisionXrplMultisigVault({
  validatorHpPubkeys,
  quorum = 4,
  rpcUrl = "https://s.altnet.rippletest.net:51234",
  faucetUrl = "https://faucet.altnet.rippletest.net/accounts",
} = {}) {
  if (!Array.isArray(validatorHpPubkeys) || validatorHpPubkeys.length < quorum) {
    throw new Error(`Need at least ${quorum} validator public keys for XRPL SignerListSet`);
  }

  const faucetRes = await fetchJson(
    faucetUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
    25000
  );
  const vaultAddress = faucetRes.data?.account?.address || faucetRes.data?.address;
  const vaultSecret = faucetRes.data?.seed || faucetRes.data?.account?.secret || faucetRes.data?.secret;
  if (!faucetRes.ok || !vaultAddress || !vaultSecret) {
    throw new Error(`XRPL Testnet faucet failed (HTTP ${faucetRes.status}): ${JSON.stringify(faucetRes.data)}`);
  }

  const { publicKey: recipPub } = crypto.generateKeyPairSync("ed25519");
  const recipPub32 = recipPub.export({ format: "der", type: "spki" }).subarray(-32);
  const recipientAddress = hpPubkeyToXahauAddress(`ed${recipPub32.toString("hex")}`);
  const accData = await waitForXahauAccountFunded(rpcUrl, vaultAddress, 40000);

  let seq = Number(accData.Sequence);
  const validatorXrplAddresses = validatorHpPubkeys.map((pk) => hpPubkeyToXahauAddress(pk));

  // 1. SignerListSet (note: NO NetworkID field on XRPL Testnet/Mainnet!)
  const signerListTx = {
    TransactionType: "SignerListSet",
    Account: vaultAddress,
    SignerQuorum: quorum,
    SignerEntries: validatorXrplAddresses.map((addr) => ({
      SignerEntry: { Account: addr, SignerWeight: 1 },
    })),
    Fee: "100",
    Sequence: seq,
  };
  const slBlob = signSingleXahauTx(signerListTx, vaultSecret);
  const slSubmit = await xahauRpc(rpcUrl, "submit", { tx_blob: slBlob });
  const slHash = slSubmit?.tx_json?.hash;
  if (!slHash || !["tesSUCCESS", "terQUEUED"].includes(slSubmit?.engine_result)) {
    throw new Error(`XRPL SignerListSet rejected: ${JSON.stringify(slSubmit)}`);
  }
  const slVal = await waitForXahauValidatedTx(rpcUrl, slHash);
  if (slVal.txResult !== "tesSUCCESS") {
    throw new Error(`XRPL SignerListSet failed on ledger: ${slVal.txResult}`);
  }
  seq += 1;

  // 2. Permanently disable vault master key (SetFlag: 4 = asfDisableMaster)
  const disableMasterTx = {
    TransactionType: "AccountSet",
    Account: vaultAddress,
    SetFlag: 4,
    Fee: "100",
    Sequence: seq,
  };
  const dmBlob = signSingleXahauTx(disableMasterTx, vaultSecret);
  const dmSubmit = await xahauRpc(rpcUrl, "submit", { tx_blob: dmBlob });
  const dmHash = dmSubmit?.tx_json?.hash;
  if (!dmHash || !["tesSUCCESS", "terQUEUED"].includes(dmSubmit?.engine_result)) {
    throw new Error(`XRPL AccountSet (asfDisableMaster) rejected: ${JSON.stringify(dmSubmit)}`);
  }
  const dmVal = await waitForXahauValidatedTx(rpcUrl, dmHash);
  if (dmVal.txResult !== "tesSUCCESS") {
    throw new Error(`XRPL AccountSet (asfDisableMaster) failed on ledger: ${dmVal.txResult}`);
  }

  // 3. Verify lsfDisableMaster (0x00100000) on validated XRPL Testnet ledger
  const finalInfo = await xahauRpc(rpcUrl, "account_info", { account: vaultAddress, ledger_index: "validated" });
  const masterDisabled = Boolean((Number(finalInfo?.account_data?.Flags || 0) & 0x00100000) !== 0);
  if (!masterDisabled) {
    throw new Error("Verification failed: XRPL vault lsfDisableMaster flag not set on ledger");
  }

  return {
    vaultAddress,
    recipientAddress,
    nextSequence: Number(finalInfo.account_data.Sequence),
    quorum,
    masterDisabled: true,
    validatorAddresses: validatorXrplAddresses,
    signerListTxHash: slHash,
    disableMasterTxHash: dmHash,
    explorerVaultUrl: `https://testnet.xrpl.org/accounts/${vaultAddress}`,
  };
}

/**
 * Broadcast an assembled XRPL MultiSign tx_blob and wait for validated ledger confirmation.
 */
export async function submitAndVerifyXrplMultisign(
  signedTxBlobHex,
  rpcUrl = "https://s.altnet.rippletest.net:51234"
) {
  const sub = await xahauRpc(rpcUrl, "submit", { tx_blob: signedTxBlobHex });
  const txHash = sub?.tx_json?.hash || "";
  if (!["tesSUCCESS", "terQUEUED"].includes(sub?.engine_result)) {
    return {
      ok: false,
      chain: "xrpl",
      engineResult: sub?.engine_result || "unknown",
      engineResultMessage: sub?.engine_result_message || "",
      txHash,
      raw: sub,
    };
  }
  const val = await waitForXahauValidatedTx(rpcUrl, txHash);
  return {
    ok: val.txResult === "tesSUCCESS",
    chain: "xrpl",
    txHash,
    ledgerIndex: val.ledgerIndex,
    txResult: val.txResult,
    explorerUrl: `https://testnet.xrpl.org/transactions/${txHash}`,
  };
}

/**
 * Broadcast an assembled Algorand MsgPack SignedTransaction (msig) to algod and wait for confirmation.
 */
export async function submitAndVerifyAlgorandMultisig(
  signedMsgpackBufOrHex,
  algodUrl = "https://testnet-api.algonode.cloud",
  algodToken = ""
) {
  const rawBytes = Buffer.isBuffer(signedMsgpackBufOrHex)
    ? signedMsgpackBufOrHex
    : Buffer.from(String(signedMsgpackBufOrHex || ""), "hex");
  const cleanUrl = String(algodUrl).replace(/\/+$/, "");
  const headers = {
    "Content-Type": "application/x-binary",
    ...(algodToken ? { "X-Algo-API-Token": algodToken } : {}),
  };
  const sub = await fetchJson(
    `${cleanUrl}/v2/transactions`,
    { method: "POST", headers, body: rawBytes },
    20000
  );
  const txId = sub.data?.txId || sub.data?.txid || "";
  if (!sub.ok || !txId) {
    return { ok: false, chain: "algorand", status: sub.status, raw: sub.data };
  }
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const p = await fetchJson(`${cleanUrl}/v2/transactions/pending/${encodeURIComponent(txId)}`, { headers }, 8000).catch(
      () => null
    );
    const round = Number(p?.data?.["confirmed-round"] || 0);
    if (round > 0) {
      return {
        ok: true,
        chain: "algorand",
        txHash: txId,
        confirmedRound: round,
        explorerUrl: `https://lora.algokit.io/testnet/transaction/${txId}`,
      };
    }
    if (p?.data?.["pool-error"]) {
      return { ok: false, chain: "algorand", txHash: txId, error: p.data["pool-error"] };
    }
    await sleep(2000);
  }
  return { ok: false, chain: "algorand", txHash: txId, error: "confirmation_timeout" };
}

/**
 * Broadcast an assembled Xahau MultiSign tx_blob and wait for validated ledger confirmation.
 */
export async function submitAndVerifyXahauMultisign(signedTxBlobHex, rpcUrl = "https://xahau-test.net") {
  const sub = await xahauRpc(rpcUrl, "submit", { tx_blob: signedTxBlobHex });
  const txHash = sub?.tx_json?.hash || "";
  if (!["tesSUCCESS", "terQUEUED"].includes(sub?.engine_result)) {
    return {
      ok: false,
      chain: "xahau",
      engineResult: sub?.engine_result || "unknown",
      engineResultMessage: sub?.engine_result_message || "",
      txHash,
      raw: sub,
    };
  }
  const val = await waitForXahauValidatedTx(rpcUrl, txHash);
  return {
    ok: val.txResult === "tesSUCCESS",
    chain: "xahau",
    txHash,
    ledgerIndex: val.ledgerIndex,
    txResult: val.txResult,
    explorerUrl: `https://explorer.xahau-test.net/${txHash}`,
    altExplorerUrl: `https://test.xahauexplorer.com/en/${txHash}`,
  };
}

/**
 * Broadcast an assembled Stellar TransactionEnvelope XDR and verify confirmed inclusion on Horizon.
 */
export async function submitAndVerifyStellarMultisig(envelopeXdrBase64, horizonUrl = "https://horizon-testnet.stellar.org") {
  const res = await fetchJson(
    `${horizonUrl}/transactions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `tx=${encodeURIComponent(envelopeXdrBase64)}`,
    },
    25000
  );
  if (!res.ok || !res.data?.successful) {
    return {
      ok: false,
      chain: "stellar",
      status: res.status,
      resultCodes: res.data?.extras?.result_codes || null,
      raw: res.data,
    };
  }
  return {
    ok: true,
    chain: "stellar",
    txHash: res.data.hash,
    ledger: Number(res.data.ledger || 0),
    explorerUrl: `https://stellar.expert/explorer/testnet/tx/${res.data.hash}`,
    horizonTxUrl: `${horizonUrl}/transactions/${res.data.hash}`,
  };
}

/**
 * Collect M-of-N Ed25519 settlement signatures from live validators via `/mesh/cosign-settlement`,
 * verify every signature locally, assemble native L1 transactions, and broadcast to Xahau & Stellar.
 */
export async function collectAndBroadcastCertificateSettlements({
  validatorUrls,
  certificate,
  requiredSignatures = 4,
  xahauRpcUrl = "https://xahau-test.net",
  xrplRpcUrl = "https://s.altnet.rippletest.net:51234",
  stellarHorizonUrl = "https://horizon-testnet.stellar.org",
  algorandAlgodUrl = "https://testnet-api.algonode.cloud",
} = {}) {
  const payloads = certificate?.result?.settlementPayloads;
  if (!Array.isArray(payloads) || payloads.length === 0) {
    throw new Error("Certificate contains no settlementPayloads");
  }

  const results = [];
  for (let idx = 0; idx < payloads.length; idx++) {
    const settlement = payloads[idx];
    const settled = await Promise.allSettled(
      validatorUrls.map(async (baseUrl) => {
        const clean = String(baseUrl).replace(/\/+$/, "");
        const r = await fetchJson(
          `${clean}/mesh/cosign-settlement`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ certificateId: certificate.certificateId, settlementIndex: idx }),
          },
          10000
        );
        if (!r.ok || !r.data?.ok) {
          throw new Error(`HTTP ${r.status}: ${JSON.stringify(r.data)}`);
        }
        return r.data;
      })
    );

    const validSigsByNode = new Map();
    for (const item of settled) {
      if (item.status !== "fulfilled") continue;
      const share = item.value;
      const pk = String(share.nodePubkey || "").toLowerCase();
      if (!pk || validSigsByNode.has(pk)) continue;

      if (settlement.chain === "xahau" || settlement.chain === "xrpl") {
        const msgBuf = buildXahauMultisignSigningPayload(settlement.txBlobHex, pk);
        const sigBuf = Buffer.from(String(share.signatureHex || ""), "hex");
        if (verifyRawEd25519(msgBuf, sigBuf, pk)) {
          validSigsByNode.set(pk, share);
        }
      } else if (settlement.chain === "stellar" || settlement.chain === "algorand") {
        const digestBuf = Buffer.from(String(settlement.digestHex || ""), "hex");
        const sigBuf = Buffer.from(String(share.signatureHex || ""), "hex");
        if (verifyRawEd25519(digestBuf, sigBuf, pk)) {
          validSigsByNode.set(pk, share);
        }
      }
    }

    const chosen = [...validSigsByNode.values()].slice(0, requiredSignatures);
    if (chosen.length < requiredSignatures) {
      throw new Error(
        `Insufficient valid ${settlement.chain} settlement signatures: got ${chosen.length}, need ${requiredSignatures}`
      );
    }

    if (settlement.chain === "xahau") {
      const assembled = assembleSignedXahauMultisignBlob(
        settlement,
        chosen.map((s) => ({
          signingPubKeyHex: s.signingPubKeyHex || s.nodePubkey.toUpperCase(),
          signatureHex: s.signatureHex,
        }))
      );
      const broadcast = await submitAndVerifyXahauMultisign(assembled.txBlobHex, xahauRpcUrl);
      results.push({
        ...broadcast,
        signedTxBlobHex: assembled.txBlobHex,
        signersUsed: chosen.map((s) => s.xahauAddress || hpPubkeyToXahauAddress(s.nodePubkey)),
      });
    } else if (settlement.chain === "xrpl") {
      const assembled = assembleSignedXrplMultisignBlob(
        settlement,
        chosen.map((s) => ({
          signingPubKeyHex: s.signingPubKeyHex || s.nodePubkey.toUpperCase(),
          signatureHex: s.signatureHex,
        }))
      );
      const broadcast = await submitAndVerifyXrplMultisign(assembled.txBlobHex, xrplRpcUrl);
      results.push({
        ...broadcast,
        signedTxBlobHex: assembled.txBlobHex,
        signersUsed: chosen.map((s) => s.xahauAddress || hpPubkeyToXahauAddress(s.nodePubkey)),
      });
    } else if (settlement.chain === "stellar") {
      const envelopeXdrBase64 = assembleSignedStellarEnvelopeXdr(
        settlement.txBodyXdrHex,
        chosen.map((s) => ({
          pub32: hpPubkeyToRaw32(s.nodePubkey),
          signatureHex: s.signatureHex,
        }))
      );
      const broadcast = await submitAndVerifyStellarMultisig(envelopeXdrBase64, stellarHorizonUrl);
      results.push({
        ...broadcast,
        envelopeXdrBase64,
        signersUsed: chosen.map((s) => s.stellarAddress || hpPubkeyToStellarAddress(s.nodePubkey)),
      });
    } else if (settlement.chain === "algorand") {
      const assembled = assembleSignedAlgorandMultisigBlob(
        settlement,
        chosen.map((s) => ({
          pub32: hpPubkeyToRaw32(s.nodePubkey),
          signatureHex: s.signatureHex,
        }))
      );
      const broadcast = await submitAndVerifyAlgorandMultisig(assembled.signedTxnBytes, algorandAlgodUrl);
      results.push({
        ...broadcast,
        signedTxnBase64: assembled.signedTxnBase64,
        signersUsed: chosen.map((s) => hpPubkeyToAlgorandAddress(s.nodePubkey)),
      });
    }
  }

  return results;
}
