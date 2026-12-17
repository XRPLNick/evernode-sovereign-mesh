import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  blake2bPersonalized,
  canonicalJson,
  generateHpKeypair,
  parseAndVerifyAuxPowHeader,
  sha256Hex,
  signWithHpKey,
  verifyScryptHeaderPoW,
  verifyZcashEquihashHeader,
} from "../container/crypto-primitives.mjs";
import {
  bootstrapBitcoinMainnetAssumeUtxo,
  bootstrapCardanoMithrilDb,
  buildAlgodDaemonSpec,
  buildBitcoindDaemonSpec,
  buildCardanoDbSyncSpec,
  buildCardanoRelaySpec,
  buildDogecoindDaemonSpec,
  buildLitecoindDaemonSpec,
  buildMidnightIndexerSpec,
  buildMidnightNodeSpec,
  buildRippledDaemonSpec,
  buildStellarCoreWatcherSpec,
  buildXahaudDaemonSpec,
  CARDANO_ENV_FILES,
  getCardanoNetworkConfig,
  maybeLoadBitcoinAssumeUtxo,
  normalizeCardanoNodeConfigV1,
} from "../container/daemons.mjs";
import { selectRequiredPhase1Packs } from "../container/bootstrap-bundle-daemon.mjs";
import { resolveSeedIps } from "../container/p2p-spv.mjs";
import {
  BUILTIN_CHAIN_IDS,
  computeRecommendedHostResources,
  settlement,
  validateMeshConfig,
} from "../sdk/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const cliRequire = createRequire(path.resolve(__dirname, "../cli/package.json"));
const { evaluateAppCall, evaluateQuorumAttestations } = require("../contract/index.js");

test("Phase 1 hardware guardrails & dynamic per-chain resource sizing protect Evernode containers", () => {
  assert.equal(BUILTIN_CHAIN_IDS.length, 12);
  for (const id of ["xrpl", "litecoin", "dogecoin", "algorand", "solana", "zcash"]) {
    assert.ok(BUILTIN_CHAIN_IDS.includes(id), `missing Phase 2 chain ${id}`);
  }

  // Bitcoin Mainnet with < 22 GB disk MUST be rejected
  const btcMainSmall = validateMeshConfig({
    name: "btc-main-small",
    chains: ["bitcoin", "xahau"],
    validators: 5,
    deployment: { mode: "public", bitcoinNetwork: "mainnet", minDiskMb: 12000 },
    app: { entry: "./examples/btc-xahau-stellar-bridge/app.cjs" },
  });
  assert.equal(btcMainSmall.valid, false);
  assert.match(btcMainSmall.errors.join(" "), /Bitcoin Mainnet pruned mode/);

  // Bitcoin Mainnet with >= 25 GB disk passes
  const btcMainOk = validateMeshConfig({
    name: "btc-main-ok",
    chains: ["bitcoin", "xahau"],
    validators: 5,
    deployment: { mode: "public", bitcoinNetwork: "mainnet", minRamMb: 4096, minDiskMb: 26000 },
    app: { entry: "./examples/btc-xahau-stellar-bridge/app.cjs" },
  });
  assert.equal(btcMainOk.valid, true);
  assert.ok(btcMainOk.resourceEstimate.recommendedDiskMb >= 23000);

  // Cardano full relay on mainnet in public mode MUST fail; preview relay in public mode with >=3GB/28GB passes; mainnet in pinned high-RAM passes
  const cardanoRelayPublic = validateMeshConfig({
    name: "cardano-relay-pub",
    chains: ["cardano"],
    validators: 3,
    chainOptions: { cardano: { mode: "relay", network: "mainnet" } },
    deployment: { mode: "public", minRamMb: 4096, minDiskMb: 50000 },
    app: { entry: "./examples/flagship-6chain/app.cjs" },
  });
  assert.equal(cardanoRelayPublic.valid, false);
  assert.match(cardanoRelayPublic.errors.join(" "), /Cardano full relay mode/);

  const cardanoPreviewRelayPublic = validateMeshConfig({
    name: "cardano-preview-relay-pub",
    chains: ["cardano"],
    validators: 3,
    chainOptions: { cardano: { mode: "relay", network: "preview" } },
    deployment: { mode: "public", minRamMb: 6200, minDiskMb: 48000 },
    app: { entry: "./examples/phase1-full-local-daemons/app.cjs" },
  });
  assert.equal(cardanoPreviewRelayPublic.valid, true);

  const cardanoRelayPinned = validateMeshConfig({
    name: "cardano-relay-pinned",
    chains: ["cardano"],
    validators: 3,
    chainOptions: { cardano: { mode: "relay", network: "mainnet" } },
    deployment: {
      mode: "pinned",
      pinnedHosts: [
        "rattiE73Lp7eCmJkNe5DLVf22xLkeJmNkM",
        "rL4XSvxfcLRtTCEVQAk4Gbs24Lr3mrmuuP",
        "rZErpN53xkrgogtDj3p1qLTHLRcHKoP8m",
      ],
      minRamMb: 24576,
      minDiskMb: 250000,
    },
    app: { entry: "./examples/flagship-6chain/app.cjs" },
  });
  assert.equal(cardanoRelayPinned.valid, true);

  // Solana full validator MUST always fail inside Evernode containers
  const solFull = validateMeshConfig({
    name: "sol-full-bad",
    chains: ["solana"],
    validators: 3,
    chainOptions: { solana: { mode: "full-validator" } },
    deployment: { mode: "public" },
    app: { entry: "./examples/phase2-multichain-expansion/app.cjs" },
  });
  assert.equal(solFull.valid, false);
  assert.match(solFull.errors.join(" "), /Solana full validator/);

  // Resource estimate reflects localDaemon toggles accurately
  const estLocal = computeRecommendedHostResources({
    chains: ["xahau", "stellar", "midnight", "xrpl"],
    chainOptions: {
      xahau: { localDaemon: true },
      stellar: { localDaemon: true },
      midnight: { localDaemon: true },
      xrpl: { localDaemon: true },
    },
  });
  assert.ok(estLocal.recommendedRamMb >= 6000);
  assert.ok(estLocal.recommendedDiskMb >= 22000);
});

test("Phase 1 & Phase 2 local daemon spec builders write bounded configs & verify AssumeUTXO SHA-256", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-daemons-"));
  try {
    const btcMain = buildBitcoindDaemonSpec({
      binPath: "/usr/local/bin/bitcoind",
      dataDir: path.join(tmp, "btc"),
      rpcPass: "secret123",
      network: "mainnet",
      assumeValid: false,
    });
    assert.ok(btcMain.args.includes("-prune=550"));
    assert.ok(btcMain.args.includes("-dbcache=1536"));
    assert.ok(btcMain.args.includes("-par=4"));
    assert.ok(btcMain.args.includes("-maxconnections=16"));
    assert.ok(btcMain.args.includes("-assumevalid=0"));
    assert.ok(!btcMain.args.includes("-signet"));

    // Mainnet with AssumeUTXO defaults to -dbcache=512 (dual chainstate RAM bound)
    const btcMainAssume = buildBitcoindDaemonSpec({
      binPath: "/usr/local/bin/bitcoind",
      dataDir: path.join(tmp, "btc-au"),
      rpcPass: "secret123",
      network: "mainnet",
      autoAssumeUtxo: true,
    });
    assert.ok(btcMainAssume.args.includes("-dbcache=512"));

    const dbsync = buildCardanoDbSyncSpec({
      binPath: "/contract/sovereign-mesh/bin/cardano-db-sync",
      schemaDir: path.join(tmp, "schema"),
      cardanoConfigPath: path.join(tmp, "cardano/config/config.json"),
      socketPath: path.join(tmp, "cardano/node.socket"),
      dbsyncDir: path.join(tmp, "dbsync"),
      dbPass: "pgsecret123",
      network: "preview",
    });
    assert.ok(dbsync.args.includes("-M1536m"));
    assert.ok(dbsync.args.includes("-c"));
    assert.ok(dbsync.args.includes("-I2"));
    assert.ok(dbsync.args.includes("--disable-cache"));
    assert.ok(fs.existsSync(dbsync.cfgPath));
    assert.ok(fs.existsSync(dbsync.pgpassPath));
    assert.equal(dbsync.env.PGSSLMODE, "require");

    // Mainnet defaults to Bitcoin Core's compiled-in assumevalid unless explicitly disabled
    const btcMainDefault = buildBitcoindDaemonSpec({
      binPath: "/usr/local/bin/bitcoind",
      dataDir: path.join(tmp, "btc2"),
      rpcPass: "secret123",
      network: "mainnet",
    });
    assert.ok(!btcMainDefault.args.includes("-assumevalid=0"));

    const stellar = buildStellarCoreWatcherSpec({
      binPath: "/usr/local/bin/stellar-core",
      dataDir: path.join(tmp, "stellar"),
      httpGetBin: "/contract/sovereign-mesh/bin/mesh-http-get",
      initializeDb: false,
    });
    const stellarCfg = fs.readFileSync(stellar.cfgPath, "utf8");
    assert.match(stellarCfg, /CATCHUP_RECENT=0/);
    assert.match(stellarCfg, /MAX_CONCURRENT_SUBPROCESSES=4/);
    assert.match(stellarCfg, /BUCKETLIST_DB_INDEX_CUTOFF=0/);
    assert.match(stellarCfg, /BUCKETLIST_DB_MEMORY_FOR_CACHING=64/);
    assert.match(stellarCfg, /ENTRY_CACHE_SIZE=20000/);
    assert.match(stellarCfg, /sqlite3:\/\//);
    assert.match(stellarCfg, /LOG_FILE_PATH=""/);
    assert.doesNotMatch(stellarCfg, /AUTOMATIC_MAINTENANCE_/);
    assert.match(stellarCfg, /mesh-http-get https:\/\/history\.stellar\.org/);
    assert.match(stellarCfg, /www\.franklintempleton\.com/);
    assert.equal(stellar.env.SSL_CERT_FILE, "/etc/ssl/certs/ca-certificates.crt");

    const xahau = buildXahaudDaemonSpec({
      binPath: "/usr/local/bin/xahaud",
      dataDir: path.join(tmp, "xahau"),
    });
    const xahauCfg = fs.readFileSync(xahau.cfgPath, "utf8");
    const xahauValidators = fs.readFileSync(xahau.validatorsFile, "utf8");
    assert.match(xahauCfg, /online_delete=256/);
    assert.match(xahauCfg, /bacab\.alloy\.ee 21337/);
    assert.match(xahauCfg, /hubs\.xahau\.as16089\.net 21337/);
    assert.match(xahauValidators, /EDA46E9C39B1389894E690E58914DC1029602870370A0993E5B87C4A24EAF4A8E8/);
    assert.match(xahauValidators, /\[import_vl_keys\]/);
    assert.equal(xahau.env.SSL_CERT_FILE, "/etc/ssl/certs/ca-certificates.crt");

    const midDev = buildMidnightNodeSpec({
      binPath: "/usr/local/bin/midnight-node",
      dataDir: path.join(tmp, "midnight-dev"),
      chain: "dev",
    });
    assert.equal(midDev.env.CFG_PRESET, "dev");
    assert.match(midDev.env.APPEND_ARGS, /--rpc-port 19944/);

    const midPreviewDb = buildMidnightNodeSpec({
      binPath: "/usr/local/bin/midnight-node",
      dataDir: path.join(tmp, "midnight-prev-db"),
      chain: "preview",
      dbSyncPostgresUrl: "postgres://user:pass@127.0.0.1:5432/cexplorer",
    });
    assert.equal(midPreviewDb.env.CFG_PRESET, "preview");
    assert.equal(midPreviewDb.env.STORAGE_CACHE_SIZE, "2000");
    assert.match(midPreviewDb.env.APPEND_ARGS, /--db-cache 32/);
    assert.match(midPreviewDb.env.APPEND_ARGS, /--state-pruning archive-canonical/);
    assert.match(midPreviewDb.env.APPEND_ARGS, /--blocks-pruning archive-canonical/);

    const midPreviewSkip = buildMidnightNodeSpec({
      binPath: "/usr/local/bin/midnight-node",
      dataDir: path.join(tmp, "midnight-prev"),
      chain: "preview",
    });
    assert.equal(midPreviewSkip.skipReason, "midnight_live_network_requires_db_sync_postgres");

    const midIdx = buildMidnightIndexerSpec({
      binPath: "/usr/local/bin/indexer-standalone",
      dataDir: path.join(tmp, "midnight-idx"),
      network: "preview",
      apiPort: 18088,
    });
    assert.equal(midIdx.env.APP__APPLICATION__NETWORK_ID, "preview");
    assert.equal(midIdx.env.APP__INFRA__API__PORT, "18088");
    assert.equal(midIdx.env.APP__INFRA__LEDGER_DB__CACHE_MAX_NODES, "5000");
    assert.equal(midIdx.env.APP__INFRA__API__CONTRACT_STATE_CACHE__MAX_CAPACITY, "16MiB");
    assert.equal(midIdx.env.APP__MAX_BLOCKING_THREADS, "8");
    assert.ok(fs.existsSync(midIdx.secretPath));
    assert.ok(fs.existsSync(midIdx.blockfrostPath));

    const cardanoSpec = buildCardanoRelaySpec({
      binPath: "/usr/local/bin/cardano-node",
      dataDir: path.join(tmp, "cardano"),
      network: "preview",
    });
    assert.equal(cardanoSpec.network, "preview");
    assert.ok(cardanoSpec.args.includes("-M1536m"));
    assert.ok(cardanoSpec.args.includes("-c"));
    assert.ok(cardanoSpec.args.includes("-I2"));
    assert.deepEqual(getCardanoNetworkConfig("preview").cliNetworkArgs, ["--testnet-magic", "2"]);
    assert.deepEqual(getCardanoNetworkConfig("mainnet").cliNetworkArgs, ["--mainnet"]);
    assert.ok(CARDANO_ENV_FILES.includes("checkpoints.json"));
    assert.ok(CARDANO_ENV_FILES.includes("peer-snapshot.json"));

    let mithrilCalledArgs = null;
    const mithrilBoot = await bootstrapCardanoMithrilDb({
      mithrilBin: "/usr/local/bin/mithril-client",
      dataDir: path.join(tmp, "cardano-mithril"),
      network: "preview",
      execFileFn: async (_bin, args, opts) => {
        mithrilCalledArgs = { args, env: opts.env };
        return { stdout: "ok", stderr: "" };
      },
    });
    assert.equal(mithrilBoot.bootstrapped, true);
    assert.deepEqual(mithrilCalledArgs.args.slice(0, 4), ["cardano-db", "download", "latest", "--include-ancillary"]);
    assert.match(mithrilCalledArgs.env.AGGREGATOR_ENDPOINT, /pre-release-preview/);
    assert.ok(mithrilCalledArgs.env.ANCILLARY_VERIFICATION_KEY.length > 20);

    // Verify Phase 1 v3.3.0 mesh.json validates cleanly with zero-compromise Bitcoin Genesis & Midnight Partner-Chain stack
    const phase1MeshRaw = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../examples/phase1-full-local-daemons/mesh.json"), "utf8")
    );
    const phase1Check = validateMeshConfig(phase1MeshRaw);
    assert.equal(phase1Check.valid, true, `phase1 mesh.json invalid: ${phase1Check.errors.join("; ")}`);
    assert.equal(phase1Check.config.chainOptions.bitcoin.assumeValid, false);
    assert.equal(phase1Check.config.chainOptions.bitcoin.autoAssumeUtxo, false);
    assert.equal(phase1Check.config.chainOptions.bitcoin.requireHistoricalValidation, true);
    assert.equal(phase1Check.config.chainOptions.bitcoin.dbCacheMb, 1536);
    assert.equal(phase1Check.config.chainOptions.midnight.localDaemon, true);
    assert.equal(phase1Check.config.chainOptions.midnight.localDbSync, true);
    const packsAll = selectRequiredPhase1Packs(phase1MeshRaw);
    assert.deepEqual(packsAll.sort(), ["cardano", "dbsync", "midnight", "stellar", "xahau"]);

    // Verify optional AssumeUTXO fields are also preserved when explicitly configured
    const auCheck = validateMeshConfig({
      ...phase1MeshRaw,
      chainOptions: {
        ...phase1MeshRaw.chainOptions,
        bitcoin: { ...phase1MeshRaw.chainOptions.bitcoin, autoAssumeUtxo: true, deleteAssumeUtxoAfterLoad: true },
      },
    });
    assert.equal(auCheck.valid, true);
    assert.equal(auCheck.config.chainOptions.bitcoin.autoAssumeUtxo, true);
    assert.equal(auCheck.config.chainOptions.bitcoin.deleteAssumeUtxoAfterLoad, true);

    const xrpl = buildRippledDaemonSpec({
      binPath: "/usr/local/bin/rippled",
      dataDir: path.join(tmp, "xrpl"),
    });
    assert.match(fs.readFileSync(xrpl.cfgPath, "utf8"), /online_delete=256/);
    assert.match(fs.readFileSync(xrpl.validatorsFile, "utf8"), /vl\.xrplf\.org/);

    const ltc = buildLitecoindDaemonSpec({ binPath: "/bin/litecoind", dataDir: path.join(tmp, "ltc"), rpcPass: "p" });
    assert.ok(ltc.args.includes("-prune=550"));
    const doge = buildDogecoindDaemonSpec({ binPath: "/bin/dogecoind", dataDir: path.join(tmp, "doge"), rpcPass: "p" });
    assert.ok(doge.args.includes("-prune=2200"));
    const algo = buildAlgodDaemonSpec({ binPath: "/bin/algod", dataDir: path.join(tmp, "algo"), token: "tok1" });
    assert.equal(JSON.parse(fs.readFileSync(algo.cfgPath, "utf8")).Archival, false);

    // AssumeUTXO SHA-256 verification (pass & mismatch rejection) + automatic bootstrapper
    const snapFile = path.join(tmp, "utxo.dat");
    fs.writeFileSync(snapFile, "mock-utxo-snapshot-bytes");
    const goodSha = crypto.createHash("sha256").update("mock-utxo-snapshot-bytes").digest("hex");
    await assert.rejects(
      () =>
        maybeLoadBitcoinAssumeUtxo({
          rpcCall: async () => ({ loaded: true }),
          snapshotPath: snapFile,
          expectedSha256: "00".repeat(32),
          markerDir: tmp,
        }),
      /SHA-256 mismatch/
    );
    let rpcTimeoutSeen = 0;
    const loaded = await maybeLoadBitcoinAssumeUtxo({
      rpcCall: async (method, _params, timeoutMs) => {
        if (method === "loadtxoutset") rpcTimeoutSeen = timeoutMs;
        return { coins_loaded: 100 };
      },
      snapshotPath: snapFile,
      expectedSha256: goodSha,
      markerDir: tmp,
    });
    assert.equal(rpcTimeoutSeen, 2700000);
    assert.equal(loaded.loaded, true);

    // bootstrapBitcoinMainnetAssumeUtxo waits for headers, downloads once, loads, and deletes .dat
    const autoDir = path.join(tmp, "btc-auto");
    fs.mkdirSync(autoDir, { recursive: true });
    const waitRes = await bootstrapBitcoinMainnetAssumeUtxo({
      rpcCall: async (m) => (m === "getblockchaininfo" ? { headers: 100000, blocks: 0, initialblockdownload: true } : { chainstates: [] }),
      dataDir: autoDir,
    });
    assert.equal(waitRes.reason, "waiting_for_headers");

    let autoLoadTimeout = 0;
    const autoRes = await bootstrapBitcoinMainnetAssumeUtxo({
      rpcCall: async (m, _p, t) => {
        if (m === "getchainstates") return { chainstates: [{ blocks: 0 }] };
        if (m === "getblockchaininfo") return { headers: 980404, blocks: 0, initialblockdownload: true };
        if (m === "loadtxoutset") {
          autoLoadTimeout = t;
          return { coins_loaded: 150000000 };
        }
        return {};
      },
      dataDir: autoDir,
      deleteAfterLoad: true,
      downloadFn: async ({ destPath }) => {
        fs.writeFileSync(destPath, "mock-965000-utxo");
        return { destPath, bytes: 16, sha256: crypto.createHash("sha256").update("mock-965000-utxo").digest("hex") };
      },
    });
    assert.equal(autoRes.loaded, true);
    assert.equal(autoLoadTimeout, 2700000);
    assert.equal(fs.existsSync(path.join(autoDir, "utxo-snapshot.dat")), false);

    // Also cleans up leftover utxo-snapshot.dat when bitcoind reports chainstates.length >= 2 (alreadyActive)
    const activeDir = path.join(tmp, "btc-already-active");
    fs.mkdirSync(activeDir, { recursive: true });
    fs.writeFileSync(path.join(activeDir, "utxo-snapshot.dat"), "leftover-bytes");
    const activeRes = await bootstrapBitcoinMainnetAssumeUtxo({
      rpcCall: async (m) => (m === "getchainstates" ? { chainstates: [{ blocks: 100 }, { blocks: 965100 }] } : {}),
      dataDir: activeDir,
      deleteAfterLoad: true,
    });
    assert.equal(activeRes.alreadyActive, true);
    assert.equal(fs.existsSync(path.join(activeDir, "utxo-snapshot.dat")), false);

    // normalizeCardanoNodeConfigV1 converts IntersectMBO v2 nested config -> flat v1 for cardano-node 11.1.3 & db-sync 13.8.0.0
    const v1 = normalizeCardanoNodeConfigV1({
      Version: 2,
      MinNodeVersion: "11.2.0",
      Configuration: {
        Consensus: { ConsensusMode: "GenesisMode" },
        Network: { ExperimentalProtocolsEnabled: false },
        Protocol: {
          ByronGenesisFile: "byron-genesis.json",
          ShelleyGenesisFile: "shelley-genesis.json",
          RequiresNetworkMagic: "RequiresMagic",
        },
        Storage: {
          LedgerDB: {
            Backend: "V2InMemory",
            QueryBatchSize: 100000,
            Snapshots: { Interval: 17280, NumOfDiskSnapshots: 2, Offset: 0 },
          },
        },
        Testing: { TestShelleyHardForkAtEpoch: 0 },
        HermodTracing: { TraceOptionForwarder: { queueSize: 128, maxReconnectDelay: 30 }, TraceOptions: {} },
      },
    });
    assert.equal(v1.ByronGenesisFile, "byron-genesis.json");
    assert.equal(v1.Protocol, "Cardano");
    assert.equal(v1.MinNodeVersion, "11.1.0");
    assert.equal(v1.LedgerDB.Snapshots.SnapshotInterval, 17280);
    assert.equal(v1.LedgerDB.Snapshots.SlotOffset, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Litecoin & Dogecoin Genesis 80-byte scrypt(1024,1,1) PoW and AuxPoW verification work & reject tampering", () => {
  // Litecoin Mainnet Genesis block #0
  const ltcGenesisHex =
    "010000000000000000000000000000000000000000000000000000000000000000000000d9ced4ed1130f7b7faad9be25323ffafa33232a17c3edf6cfd97bee6bafbdd97b9aa8e4ef0ff0f1ecd513f7c";
  const ltcCheck = verifyScryptHeaderPoW(ltcGenesisHex);
  assert.equal(ltcCheck.blockHash, "12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2");
  assert.equal(ltcCheck.powValid, true);

  // Tampered nonce MUST fail Litecoin scrypt PoW
  const badLtc = `${ltcGenesisHex.slice(0, 152)}00000000`;
  assert.equal(verifyScryptHeaderPoW(badLtc).powValid, false);

  // Dogecoin Mainnet Genesis block #0
  const dogeGenesisHex =
    "010000000000000000000000000000000000000000000000000000000000000000000000696ad20e2dd4365c7459b4a4a5af743d5e92c6da3229e6532cd605f6533f2a5b24a6a152f0ff0f1e67860100";
  const dogeCheck = verifyScryptHeaderPoW(dogeGenesisHex);
  assert.equal(dogeCheck.blockHash, "1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691");
  assert.equal(dogeCheck.powValid, true);

  // Non-AuxPoW header through parseAndVerifyAuxPowHeader
  const dogeParsed = parseAndVerifyAuxPowHeader(Buffer.concat([Buffer.from(dogeGenesisHex, "hex"), Buffer.from([0x00])]));
  assert.equal(dogeParsed.isAuxPow, false);
  assert.equal(dogeParsed.powValid, true);
  assert.equal(dogeParsed.nextOffset, 81);

  // Synthesize a valid AuxPoW merged-mined header (version = 0x00620104, easy regtest-like target 0x207fffff)
  const dsha = (b) => crypto.createHash("sha256").update(crypto.createHash("sha256").update(b).digest()).digest();
  const childHdr = Buffer.alloc(80);
  childHdr.writeInt32LE(0x00620104, 0);
  childHdr.writeUInt32LE(0x207fffff, 72); // easy target for deterministic unit test
  const childHashLE = dsha(childHdr);
  // Minimal coinbase tx containing childHashLE in scriptSig
  const scriptSig = Buffer.concat([Buffer.from("fabe6d6d", "hex"), childHashLE]);
  const coinbaseTx = Buffer.concat([
    Buffer.from("0100000001", "hex"),
    Buffer.alloc(32, 0),
    Buffer.from("ffffffff", "hex"),
    Buffer.from([scriptSig.length]),
    scriptSig,
    Buffer.from("ffffffff0100000000000000000000000000", "hex"),
  ]);
  const cbHashLE = dsha(coinbaseTx);
  const parentHdr = Buffer.alloc(80);
  parentHdr.writeInt32LE(1, 0);
  cbHashLE.copy(parentHdr, 36); // parent merkleRoot = cbHashLE (0-length coinbase branch)
  parentHdr.writeUInt32LE(0x207fffff, 72);
  // Find nonce where scrypt(parentHdr) <= 0x7fffff << (8*29) (usually nonce=0..3)
  let found = false;
  for (let n = 0; n < 100; n++) {
    parentHdr.writeUInt32LE(n, 76);
    if (verifyScryptHeaderPoW(parentHdr).powValid) {
      found = true;
      break;
    }
  }
  assert.equal(found, true);
  const auxSerialized = Buffer.concat([
    childHdr,
    coinbaseTx,
    Buffer.alloc(32, 0), // hashBlock
    Buffer.from([0x00]), // cbBranch len=0
    Buffer.alloc(4, 0), // cbIndex=0
    Buffer.from([0x00]), // chainBranch len=0
    Buffer.alloc(4, 0), // chainIndex=0
    parentHdr,
    Buffer.from([0x00]), // txn_count=0
  ]);
  const auxOk = parseAndVerifyAuxPowHeader(auxSerialized, 0);
  assert.equal(auxOk.isAuxPow, true);
  assert.equal(auxOk.chainId, 0x62);
  assert.equal(auxOk.parentMerkleMatch, true);
  assert.equal(auxOk.auxCommittedInCoinbase, true);
  assert.equal(auxOk.scryptPowValid, true);
  assert.equal(auxOk.powValid, true);
  assert.equal(auxOk.nextOffset, auxSerialized.length);

  // Tamper parent merkle root -> MUST fail!
  const tamperedAux = Buffer.from(auxSerialized);
  tamperedAux[tamperedAux.length - 81 + 36] ^= 0xff;
  const auxBad = parseAndVerifyAuxPowHeader(tamperedAux, 0);
  assert.equal(auxBad.parentMerkleMatch, false);
  assert.equal(auxBad.powValid, false);
});

test("Zcash RFC-7693 ZcashPoW personalized Blake2b & Equihash(200,9) verifier rejects invalid solutions", () => {
  const pers = Buffer.alloc(16);
  pers.write("ZcashPoW", 0, "ascii");
  pers.writeUInt32LE(200, 8);
  pers.writeUInt32LE(9, 12);
  const d50 = blake2bPersonalized(Buffer.alloc(144), 50, pers);
  assert.equal(d50.length, 50);

  // Build synthetic 1,487-byte header with dummy solution -> MUST fail equihashValid cleanly
  const badZcash = Buffer.alloc(1487, 0);
  badZcash[140] = 0xfd;
  badZcash.writeUInt16LE(1344, 141);
  badZcash.writeUInt32LE(0x1f07ffff, 104);
  const check = verifyZcashEquihashHeader(badZcash);
  assert.equal(check.equihashValid, false);
  assert.equal(check.powValid, false);
});

test("Phase 2 XRPL 4-of-5 MultiSign binary codec omits NetworkID and matches ripple-binary-codec byte-for-byte", () => {
  const rippleBinaryCodec = cliRequire("ripple-binary-codec");
  const validators = Array.from({ length: 5 }, () => generateHpKeypair()).sort((a, b) =>
    a.publicKeyHex.localeCompare(b.publicKeyHex)
  );
  const vault = settlement.hpPubkeyToXrplAddress(generateHpKeypair().publicKeyHex);
  const dest = settlement.hpPubkeyToXrplAddress(generateHpKeypair().publicKeyHex);

  const payment = settlement.buildDeterministicXrplPayment({
    account: vault,
    destination: dest,
    amountDrops: "1500000",
    feeDrops: "100",
    sequence: 42,
    memoTypeUtf8: "smesh_xrpl",
    memoDataUtf8: "phase2-test",
  });
  assert.equal(payment.chain, "xrpl");
  assert.equal(payment.networkId, null);

  // Verify official ripple-binary-codec decodes cleanly WITHOUT NetworkID!
  const decodedUnsigned = rippleBinaryCodec.decode(payment.txBlobHex);
  assert.equal(decodedUnsigned.TransactionType, "Payment");
  assert.equal(decodedUnsigned.NetworkID, undefined);
  assert.equal(decodedUnsigned.Account, vault);
  assert.equal(decodedUnsigned.Destination, dest);
  assert.equal(decodedUnsigned.Amount, "1500000");

  // Co-sign with 4 of 5 validators (simulating offline 5th validator)
  const shares = validators.slice(0, 4).map((v) => {
    const payload = settlement.buildXahauMultisignSigningPayload(payment.txBlobHex, v.publicKeyHex);
    return {
      signingPubKeyHex: v.publicKeyHex.toUpperCase(),
      signatureHex: settlement.signRawEd25519(payload, v.privateKeyHex).toString("hex").toUpperCase(),
    };
  });
  const assembled = settlement.assembleSignedXrplMultisignBlob(payment, shares);
  const decodedSigned = rippleBinaryCodec.decode(assembled.txBlobHex);
  assert.equal(decodedSigned.Signers.length, 4);
  assert.equal(decodedSigned.NetworkID, undefined);
  // Re-encode with official ripple-binary-codec and assert EXACT byte-for-byte equality!
  assert.equal(rippleBinaryCodec.encode(decodedSigned), assembled.txBlobHex);
});

test("Phase 2 Algorand 4-of-5 MultisigAddr, canonical MsgPack & Ed25519 msig assembly verify cleanly", () => {
  const validators = Array.from({ length: 5 }, () => generateHpKeypair()).sort((a, b) =>
    a.publicKeyHex.localeCompare(b.publicKeyHex)
  );
  const pubkeys = validators.map((v) => v.publicKeyHex);
  const msig = settlement.deriveAlgorandMultisigAddress(pubkeys, 4, 1);
  assert.equal(msig.address.length, 58);
  assert.equal(settlement.decodeAlgorandAddress(msig.address).equals(msig.raw32), true);

  // Solana address helper also produces valid Base58 32-byte key
  const solAddr = settlement.hpPubkeyToSolanaAddress(pubkeys[0]);
  assert.ok(solAddr.length >= 32 && solAddr.length <= 44);

  const dest = settlement.hpPubkeyToAlgorandAddress(generateHpKeypair().publicKeyHex);
  const genesisHashBase64 = crypto.createHash("sha256").update("testnet-v1.0-genesis").digest("base64");
  const algoPay = settlement.buildDeterministicAlgorandPayment({
    multisigAddress: msig.address,
    validatorHpPubkeys: pubkeys,
    threshold: 4,
    destination: dest,
    amountMicroAlgos: "250000",
    feeMicroAlgos: 1000,
    firstValid: 50000000,
    lastValid: 50001000,
    genesisId: "testnet-v1.0",
    genesisHashBase64,
    noteUtf8: "SMESH:phase2",
  });
  assert.equal(algoPay.chain, "algorand");
  assert.equal(algoPay.expectedTxId.length, 52);

  // 3 of 5 signatures MUST fail threshold 4
  const signingBuf = Buffer.from(algoPay.digestHex, "hex");
  const sigShares = validators.slice(0, 4).map((v) => ({
    nodePubkey: v.publicKeyHex,
    signatureHex: settlement.signRawEd25519(signingBuf, v.privateKeyHex).toString("hex"),
  }));
  assert.throws(() => settlement.assembleSignedAlgorandMultisigBlob(algoPay, sigShares.slice(0, 3)), /Insufficient valid Algorand/);

  // 4 of 5 signatures MUST succeed and produce canonical MsgPack SignedTransaction (`0x82 "msig" ... "txn" ...`)
  const assembled = settlement.assembleSignedAlgorandMultisigBlob(algoPay, sigShares);
  assert.equal(assembled.signersUsedCount, 4);
  assert.equal(assembled.txId, algoPay.expectedTxId);
  assert.equal(assembled.signedTxnBytes[0], 0x82);
  assert.ok(assembled.signedTxnBytes.includes(Buffer.from("msig", "ascii")));
  assert.ok(assembled.signedTxnBytes.includes(Buffer.from("txn", "ascii")));
});

test("Phase 2 6-chain BFT quorum & phase2-multichain-expansion app commit deterministically and reject forks/replays", () => {
  const validators = Array.from({ length: 5 }, () => generateHpKeypair()).sort((a, b) =>
    a.publicKeyHex.localeCompare(b.publicKeyHex)
  );
  const unl = validators.map((v) => v.publicKeyHex);
  const phase2Chains = ["xrpl", "litecoin", "dogecoin", "algorand", "solana", "zcash"];
  const verifiedChains = {
    xrpl: { verified: true, network: "mainnet", ledgerIndex: 109000000, ledgerHash: "AA".repeat(32) },
    litecoin: { verified: true, network: "mainnet", height: 3230854, bestHash: "bb".repeat(32), powValid: true },
    dogecoin: { verified: true, network: "mainnet", height: 6500672, bestHash: "cc".repeat(32), powValid: true, auxPowValid: true },
    algorand: { verified: true, network: "mainnet", round: 52000000, blockHash: "dd".repeat(32), latestStateProofRound: 51999744 },
    solana: { verified: true, network: "mainnet-beta", slot: 482141504, blockHeight: 460144015, epoch: 1116, blockHash: "So1anaHash111" },
    zcash: { verified: true, network: "mainnet", height: 3682307, blockHash: "ee".repeat(32), finalSaplingRoot: "ff".repeat(32), powValid: true },
  };

  const atts = validators.slice(0, 4).map((kp) => {
    const attestation = { nodePubkey: kp.publicKeyHex, lclSeqNo: 50, timestamp: 1797410000000, chains: verifiedChains };
    return { attestation, signature: signWithHpKey(canonicalJson(attestation), kp.privateKeyHex) };
  });
  const q = evaluateQuorumAttestations(atts, unl, { chains: phase2Chains, thresholdPct: 80 });
  assert.equal(q.quorumReached, true);
  assert.equal(q.quorumChainsVerified, 6);

  // Evaluate Phase 2 router app (configure_phase2_vaults -> execute_xrpl_algorand_settlement -> replay rejection)
  const app = require("../examples/phase2-multichain-expansion/app.cjs");
  const msig = settlement.deriveAlgorandMultisigAddress(unl, 4, 1);
  const xrplVault = settlement.hpPubkeyToXrplAddress(generateHpKeypair().publicKeyHex);
  const xrplDest = settlement.hpPubkeyToXrplAddress(generateHpKeypair().publicKeyHex);
  const algoDest = settlement.hpPubkeyToAlgorandAddress(generateHpKeypair().publicKeyHex);
  const ghB64 = crypto.createHash("sha256").update("testnet-v1.0").digest("base64");

  const runAction = (state, action, params, nonce) => {
    const callHash = sha256Hex(canonicalJson({ appName: app.name, action, nonce, params }));
    const shares = validators.slice(0, 4).map((kp) => ({
      nodePubkey: kp.publicKeyHex,
      callHash,
      verifiedChains,
      signature: signWithHpKey(canonicalJson({ callHash, nodePubkey: kp.publicKeyHex, verifiedChains }), kp.privateKeyHex),
    }));
    return evaluateAppCall({
      app,
      appState: state,
      action,
      params,
      nonce,
      peerAppSignatures: shares,
      unlPubkeys: unl,
      supportedChains: phase2Chains,
      thresholdPct: 80,
      lclSeqNo: 51,
      lclHash: "lcl51",
      timestamp: 1797410001000,
    });
  };

  const cfgRes = runAction(
    app.initialState,
    "configure_phase2_vaults",
    {
      xrplVaultAddress: xrplVault,
      xrplNextSequence: 10,
      algorandMultisigAddress: msig.address,
      algorandValidatorPubkeys: unl,
      algorandThreshold: 4,
      algorandGenesisId: "testnet-v1.0",
      algorandGenesisHashBase64: ghB64,
    },
    "n-cfg"
  );
  assert.equal(cfgRes.ok, true);

  const settleRes = runAction(
    cfgRes.nextState,
    "execute_xrpl_algorand_settlement",
    {
      triggerId: "ltc-doge-zcash-trigger-1",
      requiredChains: phase2Chains,
      xrplDestination: xrplDest,
      xrplAmountDrops: "1000000",
      algorandDestination: algoDest,
      algorandAmountMicroAlgos: "100000",
    },
    "n-settle-1"
  );
  assert.equal(settleRes.ok, true);
  assert.equal(settleRes.certificate.result.settlementPayloads.length, 2);
  assert.equal(settleRes.certificate.result.settlementPayloads[0].chain, "xrpl");
  assert.equal(settleRes.certificate.result.settlementPayloads[1].chain, "algorand");

  // Replaying same triggerId MUST fail deterministically
  const replayRes = runAction(
    settleRes.nextState,
    "execute_xrpl_algorand_settlement",
    {
      triggerId: "ltc-doge-zcash-trigger-1",
      requiredChains: phase2Chains,
      xrplDestination: xrplDest,
      xrplAmountDrops: "1000000",
      algorandDestination: algoDest,
      algorandAmountMicroAlgos: "100000",
    },
    "n-settle-2"
  );
  assert.equal(replayRes.ok, false);
  assert.equal(replayRes.error, "replay_detected_trigger_already_settled");
});

test("v3.1 all-12-chains-mainnet validator app verifies 12/12 chains, preserves Bitcoin v32.1 subversion, and emits tri-chain MultiSig payloads", () => {
  const manifestPath = path.resolve(__dirname, "../examples/all-12-chains-mainnet/mesh.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const v = validateMeshConfig(manifest);
  assert.equal(v.valid, true, `manifest invalid: ${v.errors.join("; ")}`);
  assert.equal(manifest.chains.length, 12);

  const validators = Array.from({ length: 5 }, () => generateHpKeypair());
  const unl = validators.map((k) => k.publicKeyHex).sort();
  const verified12 = {
    bitcoin: {
      verified: true,
      network: "signet",
      daemonSubversion: "/Satoshi:32.1.0/",
      height: 335500,
      headers: 335500,
      bestHash: "00".repeat(32),
      p2pPeers: 8,
      powValid: true,
      proofMethod: "bitcoind-v32.1-p2p+full-sync+assumevalid=0+double-sha256-pow",
    },
    ethereum: {
      verified: true,
      network: "mainnet",
      chainId: 1,
      height: 22000000,
      finalizedHeight: 21999936,
      blockHash: `0x${"11".repeat(32)}`,
      stateRoot: `0x${"22".repeat(32)}`,
      depositContractEth: "58000000.0",
      mptProofVerified: true,
    },
    cardano: { verified: true, network: "mainnet", epoch: 600, artifactHash: "aa".repeat(32), certificateHash: "bb".repeat(32) },
    stellar: { verified: true, network: "pubnet", sequence: 60000000, hash: "cc".repeat(32), quorumSources: 2 },
    midnight: { verified: true, network: "preview", height: 90100, finalizedHash: `0x${"33".repeat(32)}`, stateRoot: `0x${"44".repeat(32)}`, quorumSources: 2 },
    xahau: { verified: true, network: "mainnet", ledgerIndex: 25000000, ledgerHash: "DD".repeat(32), quorumSources: 2 },
    xrpl: { verified: true, network: "mainnet", ledgerIndex: 95000000, ledgerHash: "AA".repeat(32), quorumSources: 2 },
    litecoin: { verified: true, network: "mainnet", height: 2900000, bestHash: "bb".repeat(32), powValid: true, p2pPeers: 2 },
    dogecoin: { verified: true, network: "mainnet", height: 5700000, bestHash: "cc".repeat(32), powValid: true, p2pPeers: 2 },
    algorand: { verified: true, network: "mainnet", round: 50000000, blockHash: "dd".repeat(32), quorumSources: 2 },
    solana: { verified: true, network: "mainnet-beta", slot: 340000000, epoch: 780, blockhash: "11111111111111111111111111111111", quorumSources: 2 },
    zcash: { verified: true, network: "mainnet", height: 2950000, bestHash: "ee".repeat(32), equihashValid: true, powValid: true, finalSaplingRoot: "ff".repeat(32) },
  };

  // Confirm 12/12 quorum evaluation preserves Bitcoin Core v32.1 daemonSubversion
  const atts = validators.slice(0, 4).map((kp) => {
    const attestation = { nodePubkey: kp.publicKeyHex, lclSeqNo: 100, timestamp: 1797411000000, chains: verified12 };
    return { attestation, signature: signWithHpKey(canonicalJson(attestation), kp.privateKeyHex) };
  });
  const q = evaluateQuorumAttestations(atts, unl, { chains: BUILTIN_CHAIN_IDS, thresholdPct: 80 });
  assert.equal(q.quorumReached, true);
  assert.equal(q.quorumChainsVerified, 12);
  assert.equal(q.chains.bitcoin.daemonSubversion, "/Satoshi:32.1.0/");

  const app = require("../examples/all-12-chains-mainnet/app.cjs");
  const runAction = (state, action, params, nonce, vc = verified12) => {
    const callHash = sha256Hex(canonicalJson({ appName: app.name, action, nonce, params }));
    const shares = validators.slice(0, 4).map((kp) => ({
      nodePubkey: kp.publicKeyHex,
      callHash,
      verifiedChains: vc,
      signature: signWithHpKey(canonicalJson({ callHash, nodePubkey: kp.publicKeyHex, verifiedChains: vc }), kp.privateKeyHex),
    }));
    return evaluateAppCall({
      app,
      appState: state,
      action,
      params,
      nonce,
      peerAppSignatures: shares,
      unlPubkeys: unl,
      supportedChains: BUILTIN_CHAIN_IDS,
      thresholdPct: 80,
      lclSeqNo: 101,
      lclHash: "lcl101",
      timestamp: 1797411001000,
    });
  };

  // 1. attest_all_12_chains passes with 12/12 and fails if any chain is unverified
  const partialChains = { ...verified12, zcash: { ...verified12.zcash, verified: false } };
  const badAtt = runAction(app.initialState, "attest_all_12_chains", { note: "partial" }, "n-bad", partialChains);
  assert.equal(badAtt.ok, false);
  assert.equal(badAtt.error, "not_all_12_chains_verified");

  const goodAtt = runAction(app.initialState, "attest_all_12_chains", { note: "all-12" }, "n-good");
  assert.equal(goodAtt.ok, true);
  assert.equal(goodAtt.certificate.result.attestation.chainsVerifiedCount, 12);
  assert.equal(goodAtt.certificate.result.attestation.bitcoinSubversion, "/Satoshi:32.1.0/");

  // 2. configure_trichain_vaults -> authorize_trichain_testnet_settlement -> replay rejection
  const xrplVault = settlement.hpPubkeyToXrplAddress(generateHpKeypair().publicKeyHex);
  const xahauVault = settlement.hpPubkeyToXahauAddress(generateHpKeypair().publicKeyHex);
  const stellarVault = settlement.hpPubkeyToStellarAddress(generateHpKeypair().publicKeyHex);
  const xrplDest = settlement.hpPubkeyToXrplAddress(generateHpKeypair().publicKeyHex);
  const xahauDest = settlement.hpPubkeyToXahauAddress(generateHpKeypair().publicKeyHex);
  const stellarDest = settlement.hpPubkeyToStellarAddress(generateHpKeypair().publicKeyHex);

  const cfgRes = runAction(
    goodAtt.nextState,
    "configure_trichain_vaults",
    {
      xrplVaultAddress: xrplVault,
      xrplNextSequence: 5,
      xahauVaultAddress: xahauVault,
      xahauNextSequence: 7,
      stellarVaultPublicKey: stellarVault,
      stellarNextSequence: "9001",
    },
    "n-cfg"
  );
  assert.equal(cfgRes.ok, true);

  const settleRes = runAction(
    cfgRes.nextState,
    "authorize_trichain_testnet_settlement",
    {
      triggerId: "all-12-trigger-1",
      xrplDestination: xrplDest,
      xrplAmountDrops: "12000000",
      xahauDestination: xahauDest,
      xahauAmountDrops: "2000000",
      stellarDestination: stellarDest,
      stellarAmountStroops: "50000000",
    },
    "n-tri-1"
  );
  assert.equal(settleRes.ok, true);
  assert.deepEqual(
    settleRes.certificate.result.settlementPayloads.map((p) => p.chain),
    ["xrpl", "xahau", "stellar"]
  );
  assert.equal(settleRes.nextState.vaults.xrplNextSequence, 6);
  assert.equal(settleRes.nextState.vaults.xahauNextSequence, 8);
  assert.equal(settleRes.nextState.vaults.stellarNextSequence, "9002");

  const replayTri = runAction(
    settleRes.nextState,
    "authorize_trichain_testnet_settlement",
    {
      triggerId: "all-12-trigger-1",
      xrplDestination: xrplDest,
      xahauDestination: xahauDest,
      stellarDestination: stellarDest,
    },
    "n-tri-2"
  );
  assert.equal(replayTri.ok, false);
  assert.equal(replayTri.error, "replay_detected_trigger_already_settled");
});

test("v3.1 hardening: resolveSeedIps fallbackPeers & 20%->60%->80% activate_cluster_unl ladder", async () => {
  // 1. resolveSeedIps must fall back to fallbackPeers when DNS seeds do not resolve
  const fallback = ["198.51.100.1", "198.51.100.2", "198.51.100.3", "198.51.100.4"];
  const ips = await resolveSeedIps(["nonexistent.invalid"], 3, fallback);
  assert.equal(ips.length, 3);
  assert.ok(ips.every((ip) => fallback.includes(ip)));

  // 1b. Sliding-window quorum spread: 4 tightly synced Solana validators + 1 lagging 5th MUST pass 4-of-5 (80%)
  const solVals = Array.from({ length: 5 }, () => generateHpKeypair());
  const solUnl = solVals.map((v) => v.publicKeyHex).sort();
  const solSlots = [1019, 1015, 1010, 1000, 820]; // 4 within 19 slots, 5th lags by 199 slots (> 150)
  const solAtts = solVals.map((kp, idx) => {
    const attestation = {
      nodePubkey: kp.publicKeyHex,
      lclSeqNo: 200,
      timestamp: 1797412000000,
      chains: {
        solana: { verified: true, network: "mainnet-beta", slot: solSlots[idx], epoch: 780, blockHash: `hash-${solSlots[idx]}`, quorumSources: 2 },
      },
    };
    return { attestation, signature: signWithHpKey(canonicalJson(attestation), kp.privateKeyHex) };
  });
  const solQuorum = evaluateQuorumAttestations(solAtts, solUnl, { chains: ["solana"], thresholdPct: 80 });
  assert.equal(solQuorum.chains.solana.quorumVerified, true);
  assert.equal(solQuorum.chains.solana.spreadSlots, 19);

  // 2. activate_cluster_unl with midThreshold=60 steps deterministically 20% -> 60% -> 80%
  const { sovereignMeshContract } = require("../contract/index.js");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "smesh-ladder-"));
  const stateDir = path.join(tmpRoot, "state");
  const patchPath = path.join(tmpRoot, "patch.cfg");
  const prevCwd = process.cwd();
  const prevOwner = process.env.OWNER_PUBKEY;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const owner = generateHpKeypair();
    const validators = Array.from({ length: 5 }, () => generateHpKeypair());
    const targetUnl = validators.map((v) => v.publicKeyHex).sort();
    fs.writeFileSync(
      patchPath,
      JSON.stringify({ bin_path: "/usr/bin/node", bin_args: "contract/index.js", version: "3.1.0", unl: [targetUnl[0]], consensus: { mode: "private", roundtime: 4000, stage_slice: 25, threshold: 20 } })
    );
    process.chdir(stateDir);
    process.env.OWNER_PUBKEY = owner.publicKeyHex;

    const payload = {
      contractId: "ladder-test",
      unl: targetUnl,
      tempThreshold: 20,
      midThreshold: 60,
      midAfterLedgers: 4,
      finalThreshold: 80,
      finalizeAfterLedgers: 10,
      roundtime: 4000,
      nonce: "ladder-1",
      timestamp: 1797412000000,
    };
    const out = [];
    await sovereignMeshContract({
      readonly: false,
      lclSeqNo: 100,
      lclHash: "h100",
      timestamp: 1797412000000,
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
            send: async (m) => out.push(m),
          },
        ],
        read: async (x) => x,
      },
    });
    assert.equal(out[0].ok, true);
    assert.equal(out[0].midThreshold, 60);
    assert.equal(out[0].midAtLcl, 104);
    assert.equal(out[0].finalizeAtLcl, 110);
    assert.equal(JSON.parse(fs.readFileSync(patchPath, "utf8")).consensus.threshold, 20);

    // At LCL 104, threshold deterministically steps to 60%
    await sovereignMeshContract({
      readonly: false,
      lclSeqNo: 104,
      lclHash: "h104",
      timestamp: 1797412016000,
      publicKey: targetUnl[0],
      unl: { list: () => targetUnl.map((publicKey) => ({ publicKey })), onMessage: () => {}, send: async () => {} },
      users: { list: () => [], read: async (x) => x },
    });
    assert.equal(JSON.parse(fs.readFileSync(patchPath, "utf8")).consensus.threshold, 60);
    const midState = JSON.parse(fs.readFileSync(path.join(stateDir, "mesh-consensus.json"), "utf8"));
    assert.equal(midState.activePatchThreshold, 60);
    assert.equal(midState.pendingThresholdFinalize.midApplied, true);

    // At LCL 110, threshold deterministically locks to 80% and clears pendingThresholdFinalize
    await sovereignMeshContract({
      readonly: false,
      lclSeqNo: 110,
      lclHash: "h110",
      timestamp: 1797412040000,
      publicKey: targetUnl[0],
      unl: { list: () => targetUnl.map((publicKey) => ({ publicKey })), onMessage: () => {}, send: async () => {} },
      users: { list: () => [], read: async (x) => x },
    });
    assert.equal(JSON.parse(fs.readFileSync(patchPath, "utf8")).consensus.threshold, 80);
    const finState = JSON.parse(fs.readFileSync(path.join(stateDir, "mesh-consensus.json"), "utf8"));
    assert.equal(finState.activePatchThreshold, 80);
    assert.equal(finState.pendingThresholdFinalize, undefined);
  } finally {
    process.chdir(prevCwd);
    if (prevOwner === undefined) delete process.env.OWNER_PUBKEY;
    else process.env.OWNER_PUBKEY = prevOwner;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("v3.2 phase1-local-daemons-validator app strictly requires all 6 local daemons and emits canonical MultiSig payloads", () => {
  const phase1App = require("../examples/phase1-full-local-daemons/app.cjs");
  const keys = Array.from({ length: 3 }, () => generateHpKeypair());
  const unl = keys.map((k) => k.publicKeyHex);
  const fullLocalChains = {
    bitcoin: {
      verified: true,
      localDaemon: true,
      network: "main",
      daemonSubversion: "/Satoshi:32.1.0/",
      height: 980404,
      headers: 980404,
      bestHash: "00000000000000000001" + "a".repeat(44),
      powValid: true,
      pruned: true,
      assumeUtxoActive: false,
      chainstateValidated: true,
      historicalValidationPending: false,
      assumeValidDisabled: true,
      fullySynced: true,
      proofMethod: "bitcoind-v32.1-p2p+full-sync+assumevalid=0+genesis-validated+double-sha256-pow",
    },
    ethereum: {
      verified: true,
      network: "mainnet",
      chainId: 1,
      height: 26642379,
      finalizedHeight: 26642299,
      blockHash: "0x" + "1".repeat(64),
      stateRoot: "0x" + "2".repeat(64),
      depositContractEth: "94666623.3493",
      mptProofVerified: true,
      proofMethod: "helios-v0.12.2-bls12-381-sync-committee+mpt-proof",
    },
    cardano: {
      verified: true,
      network: "preview",
      localDaemon: true,
      relayBlock: 4123456,
      relaySlot: 123456789,
      relayHash: "3".repeat(64),
      relaySyncProgress: "100.00",
      epoch: 1513,
      certificateHash: "4".repeat(64),
      artifactHash: "5".repeat(64),
      proofMethod: "cardano-node-v11.1.3-ouroboros-p2p-relay+mithril-spo-stm",
    },
    stellar: {
      verified: true,
      network: "pubnet",
      localDaemon: true,
      sequence: 66025342,
      hash: "6".repeat(64),
      ledgerVersion: 30,
      quorumSources: 1,
      proofMethod: "stellar-core-local-scp-p2p-watcher",
    },
    midnight: {
      verified: true,
      network: "preview",
      localDaemon: true,
      localIndexer: true,
      localDbSync: true,
      dbSyncBlockNo: 4965300,
      indexedHeight: 108000,
      height: 566900,
      finalizedHash: "0x" + "7".repeat(64),
      stateRoot: "0x" + "8".repeat(64),
      quorumSources: 1,
      proofMethod: "midnight-node-v2.1.300+cardano-dbsync+indexer-local-sqlite",
    },
    xahau: {
      verified: true,
      network: "mainnet",
      localDaemon: true,
      ledgerIndex: 27883400,
      ledgerHash: "9".repeat(64).toUpperCase(),
      quorumSources: 1,
      proofMethod: "xahaud-local-p2p-unl",
    },
  };

  const supported = ["bitcoin", "ethereum", "cardano", "stellar", "midnight", "xahau"];
  const runAction = (state, action, params, nonce, vc = fullLocalChains) => {
    const callHash = sha256Hex(canonicalJson({ appName: phase1App.name, action, nonce, params }));
    const shares = keys.map((kp) => ({
      nodePubkey: kp.publicKeyHex,
      callHash,
      verifiedChains: vc,
      signature: signWithHpKey(canonicalJson({ callHash, nodePubkey: kp.publicKeyHex, verifiedChains: vc }), kp.privateKeyHex),
    }));
    return evaluateAppCall({
      app: phase1App,
      appState: state,
      action,
      params,
      nonce,
      peerAppSignatures: shares,
      unlPubkeys: unl,
      supportedChains: supported,
      thresholdPct: 66,
      lclSeqNo: 11,
      lclHash: "h11",
      timestamp: 1797420004000,
    });
  };

  // Reject when Stellar localDaemon is false (zero remote fallback allowed!)
  const remoteStellar = { ...fullLocalChains, stellar: { ...fullLocalChains.stellar, localDaemon: false } };
  const badRes = runAction(phase1App.initialState, "attest_phase1_local_daemons", { note: "should-reject" }, "n1", remoteStellar);
  assert.equal(badRes.ok, false);
  assert.match(String(badRes.error), /stellar_local_core_required/);

  // Reject when Bitcoin historical Genesis validation is incomplete or assumeValid is still enabled
  const unvalidatedBtc = {
    ...fullLocalChains,
    bitcoin: { ...fullLocalChains.bitcoin, chainstateValidated: false, historicalValidationPending: true },
  };
  const badBtcRes = runAction(phase1App.initialState, "attest_phase1_local_daemons", { note: "should-reject-btc" }, "n1b", unvalidatedBtc);
  assert.equal(badBtcRes.ok, false);
  assert.match(String(badBtcRes.error), /bitcoin_historical_genesis_validation_incomplete/);

  // Reject when Midnight lacks local P2P midnight-node + cardano-db-sync (indexer-only fallback forbidden!)
  const indexerOnlyMidnight = {
    ...fullLocalChains,
    midnight: { ...fullLocalChains.midnight, localDaemon: false, localDbSync: false },
  };
  const badMidRes = runAction(phase1App.initialState, "attest_phase1_local_daemons", { note: "should-reject-mid" }, "n1c", indexerOnlyMidnight);
  assert.equal(badMidRes.ok, false);
  assert.match(String(badMidRes.error), /midnight_full_local_node_dbsync_and_indexer_required/);

  // Verify selectRequiredPhase1Packs pulls cardano + dbsync + midnight for local Partner-Chain Midnight
  const midPacks = selectRequiredPhase1Packs({
    chains: ["midnight"],
    chainOptions: { midnight: { network: "preview", localDaemon: true, localIndexer: true, localDbSync: true } },
  });
  assert.ok(midPacks.includes("midnight") && midPacks.includes("cardano") && midPacks.includes("dbsync"));

  // Pass when all 6 local daemons verified
  const attRes = runAction(phase1App.initialState, "attest_phase1_local_daemons", { note: "all-6-local" }, "n2", fullLocalChains);
  assert.equal(attRes.ok, true);
  assert.equal(attRes.certificate.result.attestation.chainsVerifiedCount, 6);
  assert.equal(attRes.certificate.result.attestation.anchors.bitcoin.network, "main");
  assert.equal(attRes.certificate.result.attestation.anchors.cardano.localDaemon, true);
  assert.equal(attRes.certificate.result.attestation.anchors.stellar.localDaemon, true);
  assert.equal(attRes.certificate.result.attestation.anchors.midnight.localIndexer, true);
  assert.equal(attRes.certificate.result.attestation.anchors.xahau.localDaemon, true);

  // Configure vaults -> authorize MultiSig settlement -> verify replay rejection
  const vaultParams = {
    xahauVaultAddress: settlement.hpPubkeyToXahauAddress(keys[0].publicKeyHex),
    xahauNextSequence: 42,
    stellarVaultPublicKey: settlement.hpPubkeyToStellarAddress(keys[0].publicKeyHex),
    stellarNextSequence: "9001",
  };
  const cfgRes = runAction(attRes.nextState, "configure_phase1_vaults", vaultParams, "n3", fullLocalChains);
  assert.equal(cfgRes.ok, true);

  const settleParams = {
    triggerId: "p1-unit-trigger-1",
    xahauDestination: settlement.hpPubkeyToXahauAddress(keys[1].publicKeyHex),
    xahauAmountDrops: "2000000",
    stellarDestination: settlement.hpPubkeyToStellarAddress(keys[1].publicKeyHex),
    stellarAmountStroops: "50000000",
  };
  const authRes = runAction(cfgRes.nextState, "authorize_phase1_multisig_settlement", settleParams, "n4", fullLocalChains);
  assert.equal(authRes.ok, true);
  assert.equal(authRes.certificate.result.settlementPayloads.length, 2);
  assert.deepEqual(
    authRes.certificate.result.settlementPayloads.map((p) => p.chain),
    ["xahau", "stellar"]
  );

  const replayRes = runAction(authRes.nextState, "authorize_phase1_multisig_settlement", settleParams, "n5", fullLocalChains);
  assert.equal(replayRes.ok, false);
  assert.match(String(replayRes.error), /replay_detected/);
});
