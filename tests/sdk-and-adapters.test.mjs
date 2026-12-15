import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatWeiToEth } from "../adapters/ethereum.mjs";
import { getAdapter, registerAdapter } from "../adapters/index.mjs";
import {
  canonicalJson,
  generateHpKeypair,
  sha256Hex,
  signWithHpKey,
} from "../container/crypto-primitives.mjs";
import {
  computeBftMath,
  defineMeshApp,
  defineMeshConfig,
  quorumNeeded,
  validateMeshConfig,
} from "../sdk/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const {
  evaluateAppCall,
  evaluateQuorumAttestations,
  sovereignMeshContract,
} = require("../contract/index.js");

test("validateMeshConfig enforces public vs pinned consortium rules and rejects duplicates", () => {
  const validPublic = validateMeshConfig({
    name: "eth-midnight-net",
    chains: ["ethereum", "midnight", "xahau"],
    validators: 5,
    consensus: { threshold: 66, roundtimeMs: 2500 },
    deployment: { mode: "public" },
    app: { entry: "./examples/eth-midnight-guard/app.cjs" },
  });
  assert.equal(validPublic.valid, true);
  assert.equal(validPublic.bftMath.requiredSigners, 4);
  assert.equal(validPublic.bftMath.byzantineFaultTolerance, 1);
  assert.equal(quorumNeeded(5, 66), 4);
  assert.equal(quorumNeeded(3, 100), 3);
  assert.equal(computeBftMath(7, 66).byzantineFaultTolerance, 2);

  // Pinned mode with wrong host count MUST fail
  const badPinnedCount = validateMeshConfig({
    name: "consortium-mesh",
    chains: ["ethereum", "xahau"],
    validators: 3,
    deployment: {
      mode: "pinned",
      pinnedHosts: ["rattiE73Lp7eCmJkNe5DLVf22xLkeJmNkM"],
    },
    app: { entry: "./app.cjs" },
  });
  assert.equal(badPinnedCount.valid, false);
  assert.match(badPinnedCount.errors.join(" "), /pinnedHosts\.length/);

  // Pinned mode with duplicate host address MUST fail
  const dupPinned = validateMeshConfig({
    name: "consortium-mesh",
    chains: ["ethereum", "xahau"],
    validators: 3,
    deployment: {
      mode: "pinned",
      pinnedHosts: [
        "rattiE73Lp7eCmJkNe5DLVf22xLkeJmNkM",
        "rattiE73Lp7eCmJkNe5DLVf22xLkeJmNkM",
        "rL4XSvxfcLRtTCEVQAk4Gbs24Lr3mrmuuP",
      ],
    },
    app: { entry: "./app.cjs" },
  });
  assert.equal(dupPinned.valid, false);
  assert.match(dupPinned.errors.join(" "), /Duplicate host address/);

  // Valid pinned mode with 3 distinct Xahau hosts passes
  const goodPinned = defineMeshConfig({
    name: "consortium-mesh",
    chains: ["ethereum", "midnight", "xahau"],
    validators: 3,
    deployment: {
      mode: "pinned",
      pinnedHosts: [
        "rattiE73Lp7eCmJkNe5DLVf22xLkeJmNkM",
        "rL4XSvxfcLRtTCEVQAk4Gbs24Lr3mrmuuP",
        "rZErpN53xkrgogtDj3p1qLTHLRcHKoP8m",
      ],
    },
    app: { entry: "./examples/eth-midnight-guard/app.cjs" },
  });
  assert.equal(goodPinned.deployment.mode, "pinned");
  assert.equal(goodPinned.deployment.pinnedHosts.length, 3);

  // Unknown chain adapter fails
  const badChain = validateMeshConfig({
    name: "bad-chain-mesh",
    chains: ["nonexistent_l1"],
    validators: 3,
  });
  assert.equal(badChain.valid, false);
  assert.match(badChain.errors.join(" "), /Unsupported chain adapter/);
});

test("Ethereum Helios adapter formats Wei deterministically and evaluates BFT quorum + rejects conflicting block hashes", () => {
  assert.equal(formatWeiToEth("0xde0b6b3a7640000"), "1.0000");
  assert.equal(formatWeiToEth("0x4e475222387117f5b194d7"), "94633017.0490");

  const n1 = generateHpKeypair();
  const n2 = generateHpKeypair();
  const n3 = generateHpKeypair();
  const unl = [n1.publicKeyHex, n2.publicKeyHex, n3.publicKeyHex];

  const makeEthAtt = (kp, height, hashHex, mpt = true) => {
    const attestation = {
      nodePubkey: kp.publicKeyHex,
      lclSeqNo: 20,
      timestamp: 1700000000000,
      chains: {
        ethereum: {
          verified: true,
          network: "mainnet",
          chainId: 1,
          height,
          finalizedHeight: height - 64,
          blockHash: hashHex,
          stateRoot: "0x" + "ab".repeat(32),
          depositContractEth: "38073412.5021",
          mptProofVerified: mpt,
        },
      },
    };
    return { attestation, signature: signWithHpKey(canonicalJson(attestation), kp.privateKeyHex) };
  };

  // Consistent Helios BLS + MPT reports pass 2/3 quorum
  const okQ = evaluateQuorumAttestations(
    [makeEthAtt(n1, 26633320, "0x" + "11".repeat(32)), makeEthAtt(n2, 26633321, "0x" + "22".repeat(32))],
    unl,
    { chains: ["ethereum"], thresholdPct: 66 }
  );
  assert.equal(okQ.quorumReached, true);
  assert.equal(okQ.chains.ethereum.quorumVerified, true);
  assert.equal(okQ.chains.ethereum.mptProofVerified, true);
  assert.equal(okQ.chains.ethereum.height, 26633321);

  // Conflicting blockHash at the SAME Ethereum block height MUST fail quorum!
  const conflictQ = evaluateQuorumAttestations(
    [makeEthAtt(n1, 26633320, "0x" + "11".repeat(32)), makeEthAtt(n2, 26633320, "0x" + "ff".repeat(32))],
    unl,
    { chains: ["ethereum"], thresholdPct: 66 }
  );
  assert.equal(conflictQ.chains.ethereum.quorumVerified, false);

  // Missing MPT proof MUST fail quorum
  const noMptQ = evaluateQuorumAttestations(
    [makeEthAtt(n1, 26633320, "0x" + "11".repeat(32), false), makeEthAtt(n2, 26633321, "0x" + "22".repeat(32), true)],
    unl,
    { chains: ["ethereum"], thresholdPct: 66 }
  );
  assert.equal(noMptQ.chains.ethereum.quorumVerified, false);
});

test("registerAdapter lets developers plug in custom chain verifiers cleanly", async () => {
  registerAdapter({
    id: "algorand_demo",
    title: "Algorand Demo",
    icon: "Ⱥ",
    defaultNetwork: "mainnet",
    defaultProofMethod: "state-proof-falcon-demo",
    async verify() {
      return { verified: true, height: 42000000, hash: "0x" + "99".repeat(32) };
    },
  });
  const adapter = getAdapter("algorand_demo");
  assert.ok(adapter);
  const res = await adapter.verify();
  assert.equal(res.verified, true);
  assert.equal(res.height, 42000000);
});

test("defineMeshApp & evaluateAppCall execute custom logic deterministically in HotPocket BFT and reject rogue/async handlers", async () => {
  const n1 = generateHpKeypair();
  const n2 = generateHpKeypair();
  const n3 = generateHpKeypair();
  const rogue = generateHpKeypair();
  const unl = [n1.publicKeyHex, n2.publicKeyHex, n3.publicKeyHex].sort();

  const flagshipApp = require("../examples/flagship-6chain/app.cjs");
  const action = "authorize_multichain_release";
  const params = {
    amount: 500,
    recipient: "r3qWXmpXcD7Q7VVf7uzrJcLejdf34W5RrJ",
    targetChain: "xahau",
    memo: "unit-test-release",
  };
  const nonce = "app-nonce-1";
  const callHash = sha256Hex(
    canonicalJson({ appName: flagshipApp.name, action, nonce, params })
  );

  const verifiedChains = {
    bitcoin: { verified: true, network: "signet", height: 220000, headers: 220000, bestHash: "aa".repeat(32), powValid: true },
    ethereum: {
      verified: true,
      network: "mainnet",
      chainId: 1,
      height: 26633320,
      finalizedHeight: 26633256,
      blockHash: "0x" + "11".repeat(32),
      stateRoot: "0x" + "22".repeat(32),
      depositContractEth: "38073412.5021",
      mptProofVerified: true,
    },
    cardano: { verified: true, network: "mainnet", epoch: 673, artifactHash: "art1", certificateHash: "cert1" },
    stellar: { verified: true, network: "pubnet", sequence: 66003140, hash: "cc".repeat(32), ledgerVersion: 30 },
    midnight: { verified: true, network: "preview", height: 547664, finalizedHash: "0x" + "dd".repeat(32), stateRoot: "0x" + "ee".repeat(32) },
    xahau: { verified: true, network: "mainnet", ledgerIndex: 27858087, ledgerHash: "FF".repeat(32) },
  };

  const makeShare = (kp) => {
    const signable = canonicalJson({ callHash, nodePubkey: kp.publicKeyHex, verifiedChains });
    return {
      nodePubkey: kp.publicKeyHex,
      callHash,
      verifiedChains,
      signature: signWithHpKey(signable, kp.privateKeyHex),
    };
  };

  // 1 UNL + 1 rogue MUST fail quorum
  const failRes = evaluateAppCall({
    app: flagshipApp,
    appState: flagshipApp.initialState,
    action,
    params,
    nonce,
    peerAppSignatures: [makeShare(n1), makeShare(rogue)],
    unlPubkeys: unl,
    supportedChains: ["bitcoin", "ethereum", "cardano", "stellar", "midnight", "xahau"],
    thresholdPct: 66,
    lclSeqNo: 42,
    lclHash: "hash42",
    timestamp: 1700000000000,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, "quorum_not_met");

  // Async app handler MUST be rejected for BFT determinism safety
  const asyncApp = defineMeshApp({
    name: "bad-async-app",
    initialState: {},
    actions: {
      async bad() {
        return { state: {}, result: {} };
      },
    },
  });
  const asyncCallHash = sha256Hex(canonicalJson({ appName: asyncApp.name, action: "bad", nonce: "n1", params: {} }));
  const makeAsyncShare = (kp) => ({
    nodePubkey: kp.publicKeyHex,
    callHash: asyncCallHash,
    verifiedChains,
    signature: signWithHpKey(canonicalJson({ callHash: asyncCallHash, nodePubkey: kp.publicKeyHex, verifiedChains }), kp.privateKeyHex),
  });
  const asyncRes = evaluateAppCall({
    app: asyncApp,
    appState: {},
    action: "bad",
    params: {},
    nonce: "n1",
    peerAppSignatures: [makeAsyncShare(n1), makeAsyncShare(n2)],
    unlPubkeys: unl,
  });
  assert.equal(asyncRes.ok, false);
  assert.equal(asyncRes.error, "async_app_handler_forbidden");

  // Full HotPocket contract round with 2 valid UNL shares commits deterministic appState & appCertificate
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-app-contract-test-"));
  const prevCwd = process.cwd();
  process.chdir(tmpDir);
  const sent = [];
  try {
    const reqBuf = Buffer.from(
      JSON.stringify({
        cmd: "app_call",
        action,
        params,
        nonce,
        peerAppSignatures: [makeShare(n1), makeShare(n2), makeShare(rogue)],
      })
    );
    const mockCtx = {
      readonly: false,
      publicKey: n1.publicKeyHex,
      privateKey: n1.privateKeyHex,
      lclSeqNo: 55,
      lclHash: "deadbeef55",
      timestamp: 1700000055000,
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
    assert.equal(sent[0].result.releaseId, 1);
    assert.equal(sent[0].result.proofAnchors.ethereum.depositContractEth, "38073412.5021");
    assert.equal(sent[0].certificate.verifiedSignerCount, 2);

    const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, "mesh-consensus.json"), "utf8"));
    assert.equal(persisted.totalAppCalls, 1);
    assert.equal(persisted.appState.totalAuthorized, 1);
    assert.equal(persisted.appCertificates[0].certificateId, sent[0].certificate.certificateId);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI init + validate scaffolds and verifies a new modular mesh project cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-cli-init-test-"));
  try {
    const initOut = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "cli/sovereign-mesh.mjs"),
        "init",
        tmpDir,
        "--name",
        "demo-helios-mesh",
        "--chains",
        "ethereum,midnight,xahau",
        "--validators",
        "3",
        "--threshold",
        "66",
        "--mode",
        "public",
      ],
      { encoding: "utf8" }
    );
    assert.match(initOut, /Initialized Sovereign Mesh project/);
    assert.equal(fs.existsSync(path.join(tmpDir, "mesh.json")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "app.cjs")), true);

    const valOut = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "cli/sovereign-mesh.mjs"),
        "validate",
        "--config",
        path.join(tmpDir, "mesh.json"),
      ],
      { encoding: "utf8" }
    );
    assert.match(valOut, /VALID Sovereign Mesh Manifest: demo-helios-mesh/);
    assert.match(valOut, /verify_and_commit/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
