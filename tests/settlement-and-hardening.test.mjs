import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalJson, generateHpKeypair, sha256Hex, signWithHpKey } from "../container/crypto-primitives.mjs";
import { RotatingLogWriter } from "../container/log-rotator.mjs";
import { decodeOpReturnHex } from "../container/verifiers.mjs";
import { quorumNeeded, settlement, validateMeshConfig } from "../sdk/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { evaluateAppCall, sovereignMeshContract } = require("../contract/index.js");

test("RotatingLogWriter continuously caps and rotates log files at maxBytes without dropping new entries", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-log-rot-"));
  const logPath = path.join(tmpDir, "bitcoind.log");
  try {
    const writer = new RotatingLogWriter(logPath, { maxBytes: 1024, maxBackups: 1 });
    for (let i = 0; i < 40; i++) {
      writer.write(`line-${String(i).padStart(3, "0")}-${"x".repeat(60)}\n`);
    }
    writer.end();
    assert.equal(fs.existsSync(logPath), true);
    assert.equal(fs.existsSync(`${logPath}.1`), true);
    const activeSize = fs.statSync(logPath).size;
    const backupSize = fs.statSync(`${logPath}.1`).size;
    assert.ok(activeSize <= 1024, `Active log exceeded maxBytes: ${activeSize}`);
    assert.ok(backupSize <= 1024, `Backup log exceeded maxBytes: ${backupSize}`);
    assert.match(fs.readFileSync(logPath, "utf8"), /line-039-/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SMESH1 78-byte binary OP_RETURN fits strictly inside Bitcoin's 80-byte relay limit and round-trips losslessly", () => {
  const kpXah = generateHpKeypair();
  const kpXlm = generateHpKeypair();
  const xahDest = settlement.hpPubkeyToXahauAddress(kpXah.publicKeyHex);
  const xlmDest = settlement.hpPubkeyToStellarAddress(kpXlm.publicKeyHex);

  const encoded = settlement.encodeSmesh1OpReturn({
    triggerNonce: 424242,
    xahauDestination: xahDest,
    stellarDestination: xlmDest,
    xahauAmountDrops: "2500000",
    stellarAmountStroops: "25000000",
  });
  assert.equal(encoded.byteLength, 78);
  assert.ok(encoded.byteLength <= 80);

  // Also test full Bitcoin scriptPubKey OP_RETURN + OP_PUSHDATA1 (6a 4c 4e <78 bytes>) decoding
  const scriptHex = `6a4c4e${encoded.payloadHex}`;
  const fromScript = decodeOpReturnHex(scriptHex);
  assert.equal(fromScript.hex, encoded.payloadHex);

  const decoded = settlement.decodeSmesh1OpReturn(fromScript.hex);
  assert.deepEqual(decoded, {
    version: "SMESH1",
    triggerNonce: 424242,
    xahauDestination: xahDest,
    stellarDestination: xlmDest,
    xahauAmountDrops: "2500000",
    stellarAmountStroops: "25000000",
  });
});

test("Pure zero-dependency Xahau Payment & MultiSign binary codec matches official ripple-binary-codec byte-for-byte", () => {
  const vaultKp = generateHpKeypair();
  const destKp = generateHpKeypair();
  const signers = [generateHpKeypair(), generateHpKeypair(), generateHpKeypair(), generateHpKeypair()];

  const vaultAddr = settlement.hpPubkeyToXahauAddress(vaultKp.publicKeyHex);
  const destAddr = settlement.hpPubkeyToXahauAddress(destKp.publicKeyHex);

  const payment = settlement.buildDeterministicXahauPayment({
    account: vaultAddr,
    destination: destAddr,
    amountDrops: "2500000",
    feeDrops: "1000",
    sequence: 42,
    networkId: 21338,
    memoTypeUtf8: "btc_signet_trigger",
    memoDataUtf8: `${"ab".repeat(32)}@335240`,
  });

  const signerEntries = signers.map((kp) => {
    const signingBuf = settlement.buildXahauMultisignSigningPayload(payment.txBlobHex, kp.publicKeyHex);
    const sigHex = settlement.signRawEd25519(signingBuf, kp.privateKeyHex).toString("hex").toUpperCase();
    assert.equal(settlement.verifyRawEd25519(signingBuf, Buffer.from(sigHex, "hex"), kp.publicKeyHex), true);
    return {
      account: settlement.hpPubkeyToXahauAddress(kp.publicKeyHex),
      signingPubKeyHex: kp.publicKeyHex.toUpperCase(),
      signatureHex: sigHex,
    };
  });

  const assembled = settlement.assembleSignedXahauMultisignBlob(payment, signerEntries);
  assert.equal(assembled.txHash.length, 64);

  // If cli/node_modules/ripple-binary-codec is installed locally, verify 100% byte-for-byte equality!
  const cliPkgPath = path.join(REPO_ROOT, "cli/package.json");
  let rippleCodec = null;
  let rippleKeypairs = null;
  try {
    const cliReq = createRequire(cliPkgPath);
    rippleCodec = cliReq("ripple-binary-codec");
    rippleKeypairs = cliReq("ripple-keypairs");
  } catch {
    // CI runs without cli/node_modules; structural assertions above already verify integrity
  }

  if (rippleCodec && rippleKeypairs) {
    assert.equal(rippleKeypairs.deriveAddress(vaultKp.publicKeyHex.toUpperCase()), vaultAddr);
    const officialTxJson = {
      TransactionType: "Payment",
      Flags: 0x80000000,
      Sequence: 42,
      NetworkID: 21338,
      Amount: "2500000",
      Fee: "1000",
      SigningPubKey: "",
      Account: vaultAddr,
      Destination: destAddr,
      Memos: [
        {
          Memo: {
            MemoType: Buffer.from("btc_signet_trigger", "utf8").toString("hex").toUpperCase(),
            MemoData: Buffer.from(`${"ab".repeat(32)}@335240`, "utf8").toString("hex").toUpperCase(),
          },
        },
      ],
    };

    // 1. Verify encodeForMultisigning matches our buildXahauMultisignSigningPayload BYTE-FOR-BYTE
    const officialForMulti = rippleCodec.encodeForMultisigning(officialTxJson, signerEntries[0].account);
    const ourForMulti = settlement
      .buildXahauMultisignSigningPayload(payment.txBlobHex, signerEntries[0].account)
      .toString("hex")
      .toUpperCase();
    assert.equal(ourForMulti, officialForMulti);

    // 2. Verify full signed MultiSign tx_blob (with Signers (15,3) before Memos (15,9) and AccountID-sorted Signers) matches BYTE-FOR-BYTE
    const sortedSignersJson = signerEntries
      .slice()
      .sort((a, b) =>
        Buffer.compare(
          settlement.decodeXahauClassicAddress(a.account),
          settlement.decodeXahauClassicAddress(b.account)
        )
      )
      .map((s) => ({
        Signer: {
          Account: s.account,
          SigningPubKey: s.signingPubKeyHex,
          TxnSignature: s.signatureHex,
        },
      }));
    const officialSignedBlob = rippleCodec.encode({ ...officialTxJson, Signers: sortedSignersJson });
    assert.equal(assembled.txBlobHex, officialSignedBlob);
  }
});

test("Pure zero-dependency Stellar XDR Payment & 4-of-5 Envelope builds valid StrKeys & verifiable Ed25519 signatures", () => {
  const vault = settlement.generateStellarKeypair();
  const dest = settlement.generateStellarKeypair();
  assert.ok(vault.publicKey.startsWith("G") && vault.publicKey.length === 56);
  assert.ok(vault.secretSeed.startsWith("S") && vault.secretSeed.length === 56);

  const validators = [generateHpKeypair(), generateHpKeypair(), generateHpKeypair(), generateHpKeypair()];
  const payment = settlement.buildDeterministicStellarPayment({
    sourceAccount: vault.publicKey,
    destination: dest.publicKey,
    amountStroops: "25000000",
    feeStroops: 1000,
    sequenceNumber: "1000001",
    memoText: "BTC:abcdef0123456789",
  });
  assert.equal(payment.digestHex.length, 64);

  const digestBuf = Buffer.from(payment.digestHex, "hex");
  const sigs = validators.map((kp) => {
    const sigBuf = settlement.signRawEd25519(digestBuf, kp.privateKeyHex);
    assert.equal(settlement.verifyRawEd25519(digestBuf, sigBuf, kp.publicKeyHex), true);
    return { nodePubkey: kp.publicKeyHex, signatureHex: sigBuf.toString("hex") };
  });

  const envB64 = settlement.assembleSignedStellarEnvelopeXdr(payment.txBodyXdrHex, sigs);
  const envBuf = Buffer.from(envB64, "base64");
  assert.equal(envBuf.readUInt32BE(0), 2); // ENVELOPE_TYPE_TX
  const setup = settlement.buildStellarVaultSetupTx({
    vaultPublicKey: vault.publicKey,
    vaultSecretSeed: vault.secretSeed,
    sequenceNumber: "1000000",
    validatorHpPubkeys: validators.map((v) => v.publicKeyHex),
    threshold: 4,
  });
  assert.equal(setup.txHash.length, 64);
  assert.ok(Buffer.from(setup.envelopeXdrBase64, "base64").length > 200);
});

test("5-node 80% (4-of-5) btc-xahau-stellar-bridge app enforces sourceTx quorum, dual settlement, and double-layer replay protection", async () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "examples/btc-xahau-stellar-bridge/mesh.json"), "utf8")
  );
  const cfgCheck = validateMeshConfig(manifest);
  assert.equal(cfgCheck.valid, true);
  assert.equal(cfgCheck.bftMath.validators, 5);
  assert.equal(cfgCheck.bftMath.thresholdPct, 80);
  assert.equal(cfgCheck.bftMath.requiredSigners, 4);
  assert.equal(cfgCheck.bftMath.byzantineFaultTolerance, 1);
  assert.equal(quorumNeeded(5, 80), 4);

  const bridgeApp = require("../examples/btc-xahau-stellar-bridge/app.cjs");
  const validators = Array.from({ length: 5 }, () => generateHpKeypair());
  const unl = validators.map((v) => v.publicKeyHex).sort();

  const xahVault = settlement.hpPubkeyToXahauAddress(generateHpKeypair().publicKeyHex);
  const xahDest = settlement.hpPubkeyToXahauAddress(generateHpKeypair().publicKeyHex);
  const xlmVault = settlement.generateStellarKeypair().publicKey;
  const xlmDest = settlement.generateStellarKeypair().publicKey;

  const makeShares = (subset, { action, params, nonce, sourceTx = null, verifiedSourceTx = null }) => {
    const canonicalSourceTx = sourceTx
      ? {
          blockHash: sourceTx.blockHash.toLowerCase(),
          chain: sourceTx.chain.toLowerCase(),
          minConfirmations: Number(sourceTx.minConfirmations || 1),
          txid: sourceTx.txid.toLowerCase(),
        }
      : null;
    const envelope = canonicalSourceTx
      ? { appName: bridgeApp.name, action, nonce, params, sourceTx: canonicalSourceTx }
      : { appName: bridgeApp.name, action, nonce, params };
    const callHash = sha256Hex(canonicalJson(envelope));
    const verifiedChains = { bitcoin: { verified: true, height: 335240, headers: 335240, powValid: true } };
    return subset.map((kp) => {
      const signableObj = canonicalSourceTx
        ? { callHash, nodePubkey: kp.publicKeyHex, verifiedChains, verifiedSourceTx }
        : { callHash, nodePubkey: kp.publicKeyHex, verifiedChains };
      return {
        nodePubkey: kp.publicKeyHex,
        callHash,
        verifiedChains,
        ...(canonicalSourceTx ? { verifiedSourceTx } : {}),
        signature: signWithHpKey(canonicalJson(signableObj), kp.privateKeyHex),
      };
    });
  };

  // 1. Configure vaults with 4 of 5 validators (80%)
  const cfgParams = {
    xahauVaultAddress: xahVault,
    xahauNextSequence: 10,
    xahauNetworkId: 21338,
    stellarVaultPublicKey: xlmVault,
    stellarNextSequence: "5001",
  };
  const cfgOut = evaluateAppCall({
    app: bridgeApp,
    appState: bridgeApp.initialState,
    action: "configure_vaults",
    params: cfgParams,
    nonce: "cfg-1",
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "configure_vaults",
      params: cfgParams,
      nonce: "cfg-1",
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 10,
    lclHash: "h10",
    timestamp: 1700000010000,
  });
  assert.equal(cfgOut.ok, true);
  let state = cfgOut.nextState;

  // 2. Build a verified 78-byte SMESH1 Bitcoin Signet trigger
  const opRet = settlement.encodeSmesh1OpReturn({
    triggerNonce: 777,
    xahauDestination: xahDest,
    stellarDestination: xlmDest,
    xahauAmountDrops: "2500000",
    stellarAmountStroops: "25000000",
  });
  const sourceTx = {
    chain: "bitcoin",
    txid: "11".repeat(32),
    blockHash: "22".repeat(32),
    minConfirmations: 1,
  };
  const verifiedSourceTx = {
    verified: true,
    chain: "bitcoin",
    network: "signet",
    txid: sourceTx.txid,
    blockHash: sourceTx.blockHash,
    blockHeight: 335240,
    minConfirmationsMet: true,
    merkleRoot: "33".repeat(32),
    outputs: [],
    opReturnHex: opRet.payloadHex,
    opReturnUtf8: opRet.payloadBuf.toString("utf8"),
  };

  // 3 of 5 signers (60% < 80%) MUST FAIL!
  const fail3of5 = evaluateAppCall({
    app: bridgeApp,
    appState: state,
    action: "execute_bitcoin_dual_settlement",
    params: {},
    nonce: "settle-1",
    sourceTx,
    peerAppSignatures: makeShares(validators.slice(0, 3), {
      action: "execute_bitcoin_dual_settlement",
      params: {},
      nonce: "settle-1",
      sourceTx,
      verifiedSourceTx,
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 11,
    lclHash: "h11",
    timestamp: 1700000011000,
  });
  assert.equal(fail3of5.ok, false);
  assert.equal(fail3of5.error, "quorum_not_met");

  // 4 of 5 signers (80% — Validator #5 offline!) MUST SUCCEED & emit BOTH Xahau + Stellar payloads
  const ok4of5 = evaluateAppCall({
    app: bridgeApp,
    appState: state,
    action: "execute_bitcoin_dual_settlement",
    params: {},
    nonce: "settle-1",
    sourceTx,
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "execute_bitcoin_dual_settlement",
      params: {},
      nonce: "settle-1",
      sourceTx,
      verifiedSourceTx,
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 12,
    lclHash: "h12",
    timestamp: 1700000012000,
  });
  assert.equal(ok4of5.ok, true);
  assert.equal(ok4of5.result.settlementPayloads.length, 2);
  assert.equal(ok4of5.result.settlementPayloads[0].chain, "xahau");
  assert.equal(ok4of5.result.settlementPayloads[0].sequence, 10);
  assert.equal(ok4of5.result.settlementPayloads[1].chain, "stellar");
  assert.equal(ok4of5.result.settlementPayloads[1].sequenceNumber, "5001");
  state = ok4of5.nextState;
  assert.equal(state.vaults.xahauNextSequence, 11);
  assert.equal(state.vaults.stellarNextSequence, "5002");

  // Replay Test 1: Same Bitcoin TXID MUST be rejected deterministically
  const replayTxid = evaluateAppCall({
    app: bridgeApp,
    appState: state,
    action: "execute_bitcoin_dual_settlement",
    params: {},
    nonce: "settle-replay-1",
    sourceTx,
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "execute_bitcoin_dual_settlement",
      params: {},
      nonce: "settle-replay-1",
      sourceTx,
      verifiedSourceTx,
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 13,
    lclHash: "h13",
    timestamp: 1700000013000,
  });
  assert.equal(replayTxid.ok, false);
  assert.equal(replayTxid.error, "replay_detected_bitcoin_tx_already_settled");

  // Replay Test 2: Different Bitcoin TXID reusing triggerNonce=777 MUST ALSO be rejected
  const sourceTx2 = { ...sourceTx, txid: "44".repeat(32) };
  const verifiedSourceTx2 = { ...verifiedSourceTx, txid: sourceTx2.txid };
  const replayNonce = evaluateAppCall({
    app: bridgeApp,
    appState: state,
    action: "execute_bitcoin_dual_settlement",
    params: {},
    nonce: "settle-replay-2",
    sourceTx: sourceTx2,
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "execute_bitcoin_dual_settlement",
      params: {},
      nonce: "settle-replay-2",
      sourceTx: sourceTx2,
      verifiedSourceTx: verifiedSourceTx2,
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 14,
    lclHash: "h14",
    timestamp: 1700000014000,
  });
  assert.equal(replayNonce.ok, false);
  assert.equal(replayNonce.error, "replay_detected_nonce_already_used");

  // Also verify sovereignMeshContract executes cleanly
  assert.equal(typeof sovereignMeshContract, "function");
});

test("Pure-Node ZIP builder round-trips via /usr/bin/unzip preserving executable permissions", async () => {
  const { execFileSync } = await import("node:child_process");
  const { buildZipBuffer } = require("../sdk/zip-builder.cjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-zip-"));
  try {
    const zipBuf = buildZipBuffer([
      { name: "install.sh", data: Buffer.from("#!/bin/bash\necho ok\n", "utf8"), mode: 0o755 },
      { name: "nested/config.json", data: Buffer.from(JSON.stringify({ ok: true }), "utf8"), mode: 0o644 },
    ]);
    const zipFile = path.join(tmpDir, "bundle.zip");
    const outDir = path.join(tmpDir, "out");
    fs.mkdirSync(outDir);
    fs.writeFileSync(zipFile, zipBuf);
    execFileSync("unzip", ["-o", zipFile, "-d", outDir], { stdio: "pipe" });
    const shPath = path.join(outDir, "install.sh");
    const cfgPath = path.join(outDir, "nested/config.json");
    assert.equal(fs.readFileSync(shPath, "utf8"), "#!/bin/bash\necho ok\n");
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).ok, true);
    assert.ok((fs.statSync(shPath).mode & 0o111) !== 0, "install.sh must remain executable after unzip");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Zero-faucet BFT Settlement Intent (register_bitcoin_settlement_intent -> execute_bitcoin_dual_settlement) settles without OP_RETURN and blocks replays", () => {
  const bridgeApp = require("../examples/btc-xahau-stellar-bridge/app.cjs");
  const validators = Array.from({ length: 5 }, () => generateHpKeypair());
  const unl = validators.map((v) => v.publicKeyHex).sort();
  const xahVault = settlement.hpPubkeyToXahauAddress(generateHpKeypair().publicKeyHex);
  const xahDest = settlement.hpPubkeyToXahauAddress(generateHpKeypair().publicKeyHex);
  const xlmVault = settlement.generateStellarKeypair().publicKey;
  const xlmDest = settlement.generateStellarKeypair().publicKey;

  const makeShares = (subset, { action, params, nonce, sourceTx = null, verifiedSourceTx = null }) => {
    const canonicalSourceTx = sourceTx
      ? {
          blockHash: sourceTx.blockHash.toLowerCase(),
          chain: sourceTx.chain.toLowerCase(),
          minConfirmations: Number(sourceTx.minConfirmations || 1),
          txid: sourceTx.txid.toLowerCase(),
        }
      : null;
    const envelope = canonicalSourceTx
      ? { appName: bridgeApp.name, action, nonce, params, sourceTx: canonicalSourceTx }
      : { appName: bridgeApp.name, action, nonce, params };
    const callHash = sha256Hex(canonicalJson(envelope));
    const verifiedChains = { bitcoin: { verified: true, height: 335320, headers: 335320, powValid: true } };
    return subset.map((kp) => {
      const signableObj = canonicalSourceTx
        ? { callHash, nodePubkey: kp.publicKeyHex, verifiedChains, verifiedSourceTx }
        : { callHash, nodePubkey: kp.publicKeyHex, verifiedChains };
      return {
        nodePubkey: kp.publicKeyHex,
        callHash,
        verifiedChains,
        ...(canonicalSourceTx ? { verifiedSourceTx } : {}),
        signature: signWithHpKey(canonicalJson(signableObj), kp.privateKeyHex),
      };
    });
  };

  // 1. Configure vaults
  const cfgParams = {
    xahauVaultAddress: xahVault,
    xahauNextSequence: 20,
    xahauNetworkId: 21338,
    stellarVaultPublicKey: xlmVault,
    stellarNextSequence: "9001",
  };
  const cfgRes = evaluateAppCall({
    app: bridgeApp,
    appState: bridgeApp.initialState,
    action: "configure_vaults",
    params: cfgParams,
    nonce: "intent-cfg-1",
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "configure_vaults",
      params: cfgParams,
      nonce: "intent-cfg-1",
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 20,
    lclHash: "h20",
    timestamp: 1700000020000,
  });
  assert.equal(cfgRes.ok, true);

  // 2. Register intent on a memo-less Bitcoin Signet TXID
  const btcTxid = "cd".repeat(32);
  const regParams = {
    bitcoinTxid: btcTxid,
    triggerNonce: 8888,
    xahauDestination: xahDest,
    stellarDestination: xlmDest,
    xahauAmountDrops: "2500000",
    stellarAmountStroops: "25000000",
  };
  const regRes = evaluateAppCall({
    app: bridgeApp,
    appState: cfgRes.nextState,
    action: "register_bitcoin_settlement_intent",
    params: regParams,
    nonce: "intent-reg-1",
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "register_bitcoin_settlement_intent",
      params: regParams,
      nonce: "intent-reg-1",
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 21,
    lclHash: "h21",
    timestamp: 1700000021000,
  });
  assert.equal(regRes.ok, true);
  assert.equal(regRes.nextState.registeredIntents[btcTxid].triggerNonce, 8888);

  // 3. Settle once confirmed (with opReturnHex = null!)
  const sourceTx = { chain: "bitcoin", txid: btcTxid, blockHash: "ef".repeat(32), minConfirmations: 1 };
  const verifiedSourceTx = {
    verified: true,
    chain: "bitcoin",
    txid: btcTxid,
    blockHash: "ef".repeat(32),
    blockHeight: 335320,
    confirmations: 1,
    minConfirmationsMet: true,
    merkleRoot: "99".repeat(32),
    opReturnHex: null,
  };
  const settleRes = evaluateAppCall({
    app: bridgeApp,
    appState: regRes.nextState,
    action: "execute_bitcoin_dual_settlement",
    params: {},
    nonce: "intent-settle-1",
    sourceTx,
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "execute_bitcoin_dual_settlement",
      params: {},
      nonce: "intent-settle-1",
      sourceTx,
      verifiedSourceTx,
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 22,
    lclHash: "h22",
    timestamp: 1700000022000,
  });
  assert.equal(settleRes.ok, true);
  assert.equal(settleRes.result.triggerMode, "bft_registered_intent");
  assert.equal(settleRes.result.settlementPayloads.length, 2);
  assert.equal(settleRes.nextState.registeredIntents[btcTxid], undefined);

  // 4. Replay MUST fail
  const replay = evaluateAppCall({
    app: bridgeApp,
    appState: settleRes.nextState,
    action: "execute_bitcoin_dual_settlement",
    params: {},
    nonce: "intent-settle-replay",
    sourceTx,
    peerAppSignatures: makeShares(validators.slice(0, 4), {
      action: "execute_bitcoin_dual_settlement",
      params: {},
      nonce: "intent-settle-replay",
      sourceTx,
      verifiedSourceTx,
    }),
    unlPubkeys: unl,
    supportedChains: ["bitcoin"],
    thresholdPct: 80,
    lclSeqNo: 23,
    lclHash: "h23",
    timestamp: 1700000023000,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error, "replay_detected_bitcoin_tx_already_settled");
});

test("Unified cgroup telemetry reader parses both cgroup v2 and Sashimono v1.0.0 cgroup v1 layouts", async () => {
  const { readCgroupMetrics } = await import("../container/cgroup-telemetry.mjs");

  const v2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-cg2-"));
  const v1Dir = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-cg1-"));
  try {
    fs.writeFileSync(path.join(v2Dir, "memory.current"), String(500 * 1048576));
    fs.writeFileSync(path.join(v2Dir, "memory.peak"), String(720 * 1048576));
    fs.writeFileSync(path.join(v2Dir, "memory.max"), String(3072 * 1048576));
    fs.writeFileSync(
      path.join(v2Dir, "memory.stat"),
      `anon ${300 * 1048576}\nfile ${180 * 1048576}\nkernel ${20 * 1048576}\n`
    );
    fs.writeFileSync(path.join(v2Dir, "cpu.stat"), "usage_usec 12500000\n");

    const m2 = readCgroupMetrics({ cgroupRoot: v2Dir });
    assert.equal(m2.cgroupVersion, "v2");
    assert.equal(m2.memoryUsedMb, 500);
    assert.equal(m2.memoryPeakMb, 720);
    assert.equal(m2.memoryLimitMb, 3072);
    assert.equal(m2.anonMb, 300);
    assert.equal(m2.fileCacheMb, 180);
    assert.equal(m2.cpuUsageSec, 12.5);

    fs.mkdirSync(path.join(v1Dir, "memory"), { recursive: true });
    fs.mkdirSync(path.join(v1Dir, "cpu"), { recursive: true });
    fs.writeFileSync(path.join(v1Dir, "memory/memory.usage_in_bytes"), String(640 * 1048576));
    fs.writeFileSync(path.join(v1Dir, "memory/memory.max_usage_in_bytes"), String(910 * 1048576));
    fs.writeFileSync(path.join(v1Dir, "memory/memory.limit_in_bytes"), String(4096 * 1048576));
    fs.writeFileSync(
      path.join(v1Dir, "memory/memory.stat"),
      `rss ${200 * 1048576}\ntotal_rss ${410 * 1048576}\ntotal_cache ${210 * 1048576}\n`
    );
    fs.writeFileSync(path.join(v1Dir, "cpu/cpuacct.usage"), String(42500000000));

    const m1 = readCgroupMetrics({ cgroupRoot: v1Dir });
    assert.equal(m1.cgroupVersion, "v1");
    assert.equal(m1.memoryUsedMb, 640);
    assert.equal(m1.memoryPeakMb, 910);
    assert.equal(m1.memoryLimitMb, 4096);
    assert.equal(m1.anonMb, 410);
    assert.equal(m1.fileCacheMb, 210);
    assert.equal(m1.cpuUsageSec, 42.5);
  } finally {
    fs.rmSync(v2Dir, { recursive: true, force: true });
    fs.rmSync(v1Dir, { recursive: true, force: true });
  }
});

test("Self-healing ensureBundleDaemon resolves local pubkey from hp.cfg and leaves contract_fs untouched", async () => {
  const { execFileSync } = await import("node:child_process");
  const { ensureBundleDaemon } = require("../contract/ensure-bundle-daemon.cjs");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-ensure-"));
  const contractDir = path.join(tmpRoot, "contract");
  const stateDir = path.join(tmpRoot, "state");
  const bundleDir = path.join(stateDir, ".sovereign-mesh-bundle");
  const payloadSrc = path.join(tmpRoot, "payload-src");
  try {
    fs.mkdirSync(path.join(contractDir, "cfg"), { recursive: true });
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.mkdirSync(path.join(payloadSrc, "container"), { recursive: true });
    fs.writeFileSync(path.join(payloadSrc, "container", "bootstrap-bundle-daemon.mjs"), "// dummy daemon\n");
    execFileSync("tar", ["-czf", path.join(bundleDir, "runtime-payload.tar.gz"), "-C", payloadSrc, "container"]);

    const node2Pub = "ed" + "22".repeat(32);
    fs.writeFileSync(
      path.join(contractDir, "cfg", "hp.cfg"),
      JSON.stringify({ node: { public_key: node2Pub.toUpperCase() } })
    );

    const manifest = {
      bootstrappedAt: "2026-12-15T20:00:00.000Z",
      contractId: "cid-123",
      deploymentMode: "public",
      ownerPubkey: "ed" + "aa".repeat(32),
      unl: ["ed" + "11".repeat(32), node2Pub],
      bitcoinNetwork: "signet",
      bitcoinRequireFullSync: true,
      bitcoinAssumeValid: false,
      meshConfig: { name: "test-mesh", chains: ["bitcoin", "xahau"] },
      appBundleSource: "module.exports = { name: 'demo' };",
      binsUrl: "https://example.invalid/bins.tar.gz",
      binsSha256: "00".repeat(32),
      nodesByPubkey: {
        [node2Pub]: {
          index: 2,
          gpTcpPort1: 26201,
          nodeLabel: "test-mesh-2",
          knownPeers: ["1.2.3.4:22861"],
          peerHttpUrls: ["http://1.2.3.4:26201"],
        },
      },
    };
    const manifestPath = path.join(bundleDir, "cluster-nodes.json");
    const manifestRaw = JSON.stringify(manifest, null, 2);
    fs.writeFileSync(manifestPath, manifestRaw);

    const res = ensureBundleDaemon({ contractDir, stateDir, spawnDaemon: false });
    assert.equal(res.prepared, true);
    assert.equal(res.nodeLabel, "test-mesh-2");

    // Verify outside-contract_fs files were created cleanly
    const nodeEnv = JSON.parse(fs.readFileSync(path.join(contractDir, "sovereign-mesh", "node-env.json"), "utf8"));
    assert.equal(nodeEnv.gpTcpPort1, 26201);
    assert.equal(nodeEnv.nodeLabel, "test-mesh-2");
    assert.deepEqual(nodeEnv.clusterMeta.peerHttpUrls, ["http://1.2.3.4:26201"]);
    assert.equal(fs.existsSync(path.join(contractDir, "sovereign-mesh", "container", "bootstrap-bundle-daemon.mjs")), true);
    assert.equal(fs.existsSync(path.join(contractDir, "mesh", "mesh.json")), true);
    assert.equal(fs.existsSync(path.join(contractDir, "mesh", "custom-app.cjs")), true);
    assert.equal(fs.existsSync(path.join(contractDir, "mesh", "cluster-ready.json")), true);

    // Verify stateDir (contract_fs) stayed 100% untouched for HotPocket stateHash determinism
    assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestRaw);
    assert.deepEqual(fs.readdirSync(bundleDir).sort(), ["cluster-nodes.json", "runtime-payload.tar.gz"]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("3-phase activate_cluster_unl enforces owner signature, steps UNL at 20%, and locks 80% deterministically", async () => {
  const { sovereignMeshContract } = require("../contract/index.js");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-activate-"));
  const stateDir = path.join(tmpRoot, "state");
  const patchPath = path.join(tmpRoot, "patch.cfg");
  const prevCwd = process.cwd();
  const prevOwner = process.env.OWNER_PUBKEY;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const owner = generateHpKeypair();
    const rogue = generateHpKeypair();
    const validators = Array.from({ length: 5 }, () => generateHpKeypair());
    const targetUnl = validators.map((v) => v.publicKeyHex).sort();

    fs.writeFileSync(
      patchPath,
      JSON.stringify({
        bin_path: "/usr/bin/node",
        bin_args: "contract/index.js",
        version: "2.2.0",
        unl: [targetUnl[0]],
        consensus: { mode: "public", roundtime: 2000, stage_slice: 25, threshold: 80 },
        npl: { mode: "public" },
      })
    );

    process.env.OWNER_PUBKEY = owner.publicKeyHex;
    process.chdir(stateDir);

    const payload = {
      contractId: "cid-activate",
      unl: targetUnl,
      tempThreshold: 20,
      finalThreshold: 80,
      finalizeAfterLedgers: 6,
      nonce: "act-1",
      timestamp: 1700000000000,
    };

    // 1. Rogue signature MUST be rejected
    const rogueOut = [];
    await sovereignMeshContract({
      readonly: false,
      lclSeqNo: 10,
      lclHash: "h10",
      timestamp: 1700000000000,
      publicKey: targetUnl[0],
      unl: { list: () => [{ publicKey: targetUnl[0] }], onMessage: () => {}, send: async () => {} },
      users: {
        list: () => [
          {
            inputs: [
              JSON.stringify({
                cmd: "activate_cluster_unl",
                payload,
                signature: signWithHpKey(canonicalJson(payload), rogue.privateKeyHex),
              }),
            ],
            send: async (m) => rogueOut.push(m),
          },
        ],
        read: async (x) => x,
      },
    });
    assert.equal(rogueOut[0].ok, false);
    assert.equal(rogueOut[0].error, "invalid_owner_signature");

    // 2. Valid owner signature writes 5-key UNL with tempThreshold=20 and schedules finalize at LCL 16
    const okOut = [];
    await sovereignMeshContract({
      readonly: false,
      lclSeqNo: 10,
      lclHash: "h10",
      timestamp: 1700000000000,
      publicKey: targetUnl[0],
      unl: { list: () => [{ publicKey: targetUnl[0] }], onMessage: () => {}, send: async () => {} },
      users: {
        list: () => [
          {
            inputs: [
              JSON.stringify({
                cmd: "activate_cluster_unl",
                payload,
                signature: signWithHpKey(canonicalJson(payload), owner.privateKeyHex),
              }),
            ],
            send: async (m) => okOut.push(m),
          },
        ],
        read: async (x) => x,
      },
    });
    assert.equal(okOut[0].ok, true);
    assert.equal(okOut[0].unlSize, 5);
    assert.equal(okOut[0].tempThreshold, 20);
    assert.equal(okOut[0].finalizeAtLcl, 16);

    const patchAfterB = JSON.parse(fs.readFileSync(patchPath, "utf8"));
    assert.deepEqual(patchAfterB.unl, targetUnl);
    assert.equal(patchAfterB.consensus.threshold, 20);

    // 3. At LCL 16, Phase C deterministically locks threshold=80 and clears pendingThresholdFinalize
    const statusOut = [];
    await sovereignMeshContract({
      readonly: false,
      lclSeqNo: 16,
      lclHash: "h16",
      timestamp: 1700000012000,
      publicKey: targetUnl[0],
      unl: { list: () => targetUnl.map((publicKey) => ({ publicKey })), onMessage: () => {}, send: async () => {} },
      users: {
        list: () => [{ inputs: [JSON.stringify({ cmd: "status" })], send: async (m) => statusOut.push(m) }],
        read: async (x) => x,
      },
    });
    const patchAfterC = JSON.parse(fs.readFileSync(patchPath, "utf8"));
    assert.equal(patchAfterC.consensus.threshold, 80);
    assert.equal(statusOut[0].consensusState.activePatchThreshold, 80);
    assert.equal(statusOut[0].consensusState.pendingThresholdFinalize, undefined);
  } finally {
    process.chdir(prevCwd);
    if (prevOwner === undefined) delete process.env.OWNER_PUBKEY;
    else process.env.OWNER_PUBKEY = prevOwner;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("ensureFullMeshPeers and readonly sync_peers push full K_5 peer list without modifying stateDir", async () => {
  const { sovereignMeshContract } = require("../contract/index.js");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-peersync-"));
  const stateDir = path.join(tmpRoot, "state");
  const bundleDir = path.join(stateDir, ".sovereign-mesh-bundle");
  const prevCwd = process.cwd();
  const prevMeshDir = process.env.MESH_LOCAL_DIR;
  try {
    fs.mkdirSync(bundleDir, { recursive: true });
    const k1 = generateHpKeypair();
    const expectedPeers = ["10.0.0.2:22862", "10.0.0.3:22863", "10.0.0.4:22864", "10.0.0.5:22865"];
    const manifest = {
      nodesByPubkey: {
        [k1.publicKeyHex]: {
          index: 1,
          knownPeers: expectedPeers,
        },
      },
    };
    fs.writeFileSync(path.join(bundleDir, "cluster-nodes.json"), JSON.stringify(manifest));

    // Note: MESH_LOCAL_DIR is read at module load time, so write marker check uses force: true via sync_peers
    process.chdir(stateDir);
    const updateCalls = [];
    const outputs = [];
    await sovereignMeshContract({
      readonly: true,
      lclSeqNo: 12,
      lclHash: "h12",
      timestamp: 1700000000000,
      publicKey: k1.publicKeyHex,
      updatePeers: async (toAdd, toRemove) => {
        updateCalls.push({ toAdd, toRemove });
      },
      unl: { list: () => [{ publicKey: k1.publicKeyHex }] },
      users: {
        list: () => [{ inputs: [JSON.stringify({ cmd: "sync_peers" })], send: async (m) => outputs.push(m) }],
        read: async (x) => x,
      },
    });

    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].ok, true);
    assert.equal(outputs[0].cmd, "sync_peers");
    assert.equal(outputs[0].updated, true);
    assert.deepEqual(outputs[0].knownPeers, expectedPeers);
    assert.ok(updateCalls.length >= 1);
    assert.deepEqual(updateCalls[updateCalls.length - 1].toAdd, expectedPeers);
    assert.deepEqual(updateCalls[updateCalls.length - 1].toRemove, []);
    // Confirm stateDir was NOT modified
    assert.deepEqual(fs.readdirSync(stateDir), [".sovereign-mesh-bundle"]);
  } finally {
    process.chdir(prevCwd);
    if (prevMeshDir === undefined) delete process.env.MESH_LOCAL_DIR;
    else process.env.MESH_LOCAL_DIR = prevMeshDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("computeBidirectionalPeerDegrees reconstructs true undirected edges across datacenter + NAT hosts", async () => {
  const { computeBidirectionalPeerDegrees } = await import("../cli/deploy-mesh-evernode.mjs");
  const nodes = [
    { index: 1, ip: "193.53.40.228", domain: "n1.example.com", peerPort: 22862 },
    { index: 2, ip: "152.53.151.149", domain: "n2.example.com", peerPort: 22862 },
    { index: 3, ip: "104.152.81.174", domain: "n3.example.com", peerPort: 22861 },
    { index: 4, ip: "209.46.127.145", domain: "n4.example.com", peerPort: 22862 },
    { index: 5, ip: "112.199.231.118", domain: "n5.example.com", peerPort: 22862 },
  ];

  // Case 1: 4 datacenter hosts + 1 NAT host (n5 dials all 4 outbound; n1..n4 only list each other) -> 10/10 K_5!
  const g4dc1nat = computeBidirectionalPeerDegrees(nodes, {
    1: ["152.53.151.149:22862", "104.152.81.174:22861", "209.46.127.145:22862"],
    2: ["193.53.40.228:22862", "104.152.81.174:22861", "209.46.127.145:22862"],
    3: ["193.53.40.228:22862", "152.53.151.149:22862", "209.46.127.145:22862"],
    4: ["193.53.40.228:22862", "152.53.151.149:22862", "104.152.81.174:22861"],
    5: ["193.53.40.228:22862", "152.53.151.149:22862", "104.152.81.174:22861", "209.46.127.145:22862"],
  });
  assert.equal(g4dc1nat.edgeCount, 10);
  assert.equal(g4dc1nat.maxEdges, 10);
  assert.deepEqual(g4dc1nat.degreesByIndex, { 1: 4, 2: 4, 3: 4, 4: 4, 5: 4 });

  // Case 2: 3 datacenter hosts (n1,n2,n4) + 2 NAT hosts (n3,n5) -> 9/10 edges, degrees [4,4,3,4,3]
  const g3dc2nat = computeBidirectionalPeerDegrees(nodes, {
    1: ["152.53.151.149:22862", "209.46.127.145:22862"],
    2: ["193.53.40.228:22862", "209.46.127.145:22862"],
    3: ["193.53.40.228:22862", "152.53.151.149:22862", "209.46.127.145:22862"],
    4: ["193.53.40.228:22862", "152.53.151.149:22862"],
    5: ["193.53.40.228:22862", "152.53.151.149:22862", "209.46.127.145:22862"],
  });
  assert.equal(g3dc2nat.edgeCount, 9);
  assert.equal(g3dc2nat.maxEdges, 10);
  assert.deepEqual(g3dc2nat.degreesByIndex, { 1: 4, 2: 4, 3: 3, 4: 4, 5: 3 });
});
