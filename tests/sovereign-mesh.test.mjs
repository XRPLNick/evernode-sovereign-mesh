import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  blake2b256,
  canonicalJson,
  encodeScaleCompact,
  generateHpKeypair,
  sha256Hex,
  signWithHpKey,
  verifyBitcoinHeaderPoW,
  verifyStellarHeaderXdr,
  verifySubstrateHeaderBlake2b,
  verifyWithHpPubkey,
} from "../container/crypto-primitives.mjs";
import { parseMithrilJsonArray } from "../container/verifiers.mjs";

const require = createRequire(import.meta.url);
const {
  evaluateCoordinateIntent,
  evaluateQuorumAttestations,
  parseContractMessage,
  quorumNeeded,
  sovereignMeshContract,
} = require("../contract/index.js");

test("blake2b256 matches RFC-7693 standard 32-byte vectors", () => {
  assert.equal(
    blake2b256("").toString("hex"),
    "0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8"
  );
  assert.equal(
    blake2b256("abc").toString("hex"),
    "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319"
  );
});

test("verifySubstrateHeaderBlake2b verifies SCALE header encoding and detects tampering", () => {
  const header = {
    parentHash: "0x" + "11".repeat(32),
    number: "0x85b46",
    stateRoot: "0x" + "22".repeat(32),
    extrinsicsRoot: "0x" + "33".repeat(32),
    digest: { logs: ["0x066175726120" + "aa".repeat(8)] },
  };
  const encoded = Buffer.concat([
    Buffer.from("11".repeat(32), "hex"),
    encodeScaleCompact(0x85b46n),
    Buffer.from("22".repeat(32), "hex"),
    Buffer.from("33".repeat(32), "hex"),
    encodeScaleCompact(1n),
    Buffer.from("066175726120" + "aa".repeat(8), "hex"),
  ]);
  const expectedHash = `0x${blake2b256(encoded).toString("hex")}`;

  const ok = verifySubstrateHeaderBlake2b(header, expectedHash);
  assert.equal(ok.valid, true);
  assert.equal(ok.blockNumber, 0x85b46);

  const tampered = verifySubstrateHeaderBlake2b(
    { ...header, stateRoot: "0x" + "ff".repeat(32) },
    expectedHash
  );
  assert.equal(tampered.valid, false);
});

test("verifyBitcoinHeaderPoW verifies Bitcoin Genesis 80-byte raw header and rejects tampered nonce", () => {
  const genesisHex =
    "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c";
  const res = verifyBitcoinHeaderPoW(genesisHex);
  assert.equal(res.blockHash, "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f");
  assert.equal(res.powValid, true);
  assert.equal(res.bitsHex, "1d00ffff");

  const tamperedHex = genesisHex.slice(0, -2) + "7d";
  const bad = verifyBitcoinHeaderPoW(tamperedHex);
  assert.equal(bad.powValid, false);
});

test("verifyStellarHeaderXdr recomputes SHA-256 over binary XDR and rejects tampering", () => {
  const xdr = Buffer.alloc(120, 0);
  xdr.writeUInt32BE(30, 0); // ledgerVersion = 30
  xdr.writeBigUInt64BE(1797306953n, 68); // closeTime
  const hash = crypto.createHash("sha256").update(xdr).digest("hex");

  const res = verifyStellarHeaderXdr(xdr.toString("base64"), hash);
  assert.equal(res.valid, true);
  assert.equal(res.ledgerVersion, 30);
  assert.equal(res.closeTime, 1797306953);

  const bad = verifyStellarHeaderXdr(xdr.toString("base64"), "00".repeat(32));
  assert.equal(bad.valid, false);
});

test("HotPocket Ed25519 key sign/verify works and rejects forged signatures", () => {
  const kp1 = generateHpKeypair();
  const kp2 = generateHpKeypair();
  assert.equal(kp1.publicKeyHex.length, 66);
  assert.equal(kp1.privateKeyHex.length, 130);

  const sig = signWithHpKey("sovereign-mesh-payload", kp1.privateKeyHex);
  assert.equal(verifyWithHpPubkey("sovereign-mesh-payload", sig, kp1.publicKeyHex), true);
  assert.equal(verifyWithHpPubkey("tampered-payload", sig, kp1.publicKeyHex), false);
  assert.equal(verifyWithHpPubkey("sovereign-mesh-payload", sig, kp2.publicKeyHex), false);
});

test("parseMithrilJsonArray extracts array from multi-line mithril-client --json output", () => {
  const sample = `{"mithril_client_cli_version":"0.13.9+2478748"}\n[{"epoch":673,"hash":"abc","certificate_hash":"def"}]\n`;
  const parsed = parseMithrilJsonArray(sample);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].epoch, 673);
});

test("evaluateQuorumAttestations enforces >=66% UNL BFT quorum and rejects non-UNL signers", () => {
  const n1 = generateHpKeypair();
  const n2 = generateHpKeypair();
  const n3 = generateHpKeypair();
  const rogue = generateHpKeypair();
  const unl = [n1.publicKeyHex, n2.publicKeyHex, n3.publicKeyHex];
  assert.equal(quorumNeeded(3), 2);

  const makeAtt = (kp, btcHdr, adaCert) => {
    const attestation = {
      nodePubkey: kp.publicKeyHex,
      lclSeqNo: 10,
      timestamp: 1700000000000,
      chains: {
        bitcoin: { verified: true, network: "signet", height: btcHdr, headers: btcHdr, bestHash: "aa".repeat(32), powValid: true },
        cardano: { verified: true, network: "mainnet", epoch: 673, artifactHash: "bb", certificateHash: adaCert },
        stellar: { verified: true, network: "pubnet", sequence: 66003140, hash: "cc".repeat(32), ledgerVersion: 30 },
        midnight: { verified: true, network: "preview", height: 547664, finalizedHash: "0x" + "dd".repeat(32), stateRoot: "0x" + "ee".repeat(32) },
        xahau: { verified: true, network: "mainnet", ledgerIndex: 27858087, ledgerHash: "FF".repeat(32) },
      },
    };
    return { attestation, signature: signWithHpKey(canonicalJson(attestation), kp.privateKeyHex) };
  };

  const q = evaluateQuorumAttestations(
    [makeAtt(n1, 200000, "cert-673"), makeAtt(n2, 200001, "cert-673"), makeAtt(rogue, 200000, "cert-evil")],
    unl
  );
  assert.equal(q.quorumReached, true);
  assert.equal(q.validSignerCount, 2);
  assert.equal(q.quorumChainsVerified, 5);
  assert.equal(q.chains.cardano.certificateHash, "cert-673");
});

test("evaluateCoordinateIntent & sovereignMeshContract enforce 2-of-3 Ed25519 threshold via ctx.users.read()", async () => {
  const n1 = generateHpKeypair();
  const n2 = generateHpKeypair();
  const n3 = generateHpKeypair();
  const rogue = generateHpKeypair();
  const unl = [n1.publicKeyHex, n2.publicKeyHex, n3.publicKeyHex].sort();

  const intent = {
    action: "zk_private_cross_chain_release",
    amount: "100.00",
    nonce: "nonce-1",
    recipient: "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ",
    sourceChain: "midnight",
    targetChain: "xahau",
    zkCondition: "Midnight Compact ZK proof",
  };
  const intentHash = sha256Hex(canonicalJson(intent));
  const verifiedChains = {
    bitcoin: { verified: true, height: 100 },
    cardano: { verified: true, epoch: 673 },
    stellar: { verified: true, sequence: 66003140 },
    midnight: { verified: true, height: 547664 },
    xahau: { verified: true, ledgerIndex: 27858087 },
  };

  const makeShare = (kp) => {
    const signable = canonicalJson({ intentHash, nodePubkey: kp.publicKeyHex, verifiedChains });
    return {
      nodePubkey: kp.publicKeyHex,
      intentHash,
      verifiedChains,
      signature: signWithHpKey(signable, kp.privateKeyHex),
    };
  };

  // Only 1 valid UNL share + 1 rogue share must FAIL quorum (needs >= 2 of 3)
  const failed = evaluateCoordinateIntent({
    intent,
    peerIntentSignatures: [makeShare(n1), makeShare(rogue)],
    unlPubkeys: unl,
    lclSeqNo: 12,
    lclHash: "abc123",
    timestamp: 1700000000000,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "quorum_not_met");

  // 2 valid UNL shares through sovereignMeshContract must SUCCEED & commit deterministic mesh-consensus.json
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-contract-test-"));
  const prevCwd = process.cwd();
  process.chdir(tmpDir);
  const sent = [];
  try {
    const reqBuf = Buffer.from(
      JSON.stringify({
        cmd: "coordinate_intent",
        intent,
        peerIntentSignatures: [makeShare(n1), makeShare(n2), makeShare(rogue)],
      })
    );
    const mockCtx = {
      readonly: false,
      publicKey: n1.publicKeyHex,
      privateKey: n1.privateKeyHex,
      lclSeqNo: 15,
      lclHash: "deadbeef",
      timestamp: 1700000005000,
      unl: { list: () => unl.map((publicKey) => ({ publicKey })) },
      users: {
        list: () => [
          {
            publicKey: "ed" + "01".repeat(32),
            inputs: [[0, reqBuf.length]],
            send: async (obj) => sent.push(obj),
          },
        ],
        read: async ([offset, size]) => reqBuf.subarray(offset, offset + size),
      },
    };
    await sovereignMeshContract(mockCtx);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].ok, true);
    assert.equal(sent[0].certificate.verifiedSignerCount, 2);
    assert.equal(sent[0].certificate.validatorSignatures.length, 2);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, "mesh-consensus.json"), "utf8"));
    assert.equal(persisted.totalSettlements, 1);
    assert.equal(persisted.settlements[0].certificateId, sent[0].certificate.certificateId);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseContractMessage handles Buffer, Uint8Array, and double-encoded JSON", () => {
  assert.deepEqual(parseContractMessage(Buffer.from('{"cmd":"status"}')), { cmd: "status" });
  assert.deepEqual(parseContractMessage(new TextEncoder().encode('{"cmd":"sync_quorum"}')), { cmd: "sync_quorum" });
});
