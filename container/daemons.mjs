/**
 * Phase 1 & Phase 2 Local L1 Daemon Specification Builders & AssumeUTXO Helper.
 *
 * Generates deterministic, disk-bounded, loopback-only local daemon configs inside `/contract/mesh/<chain>`
 * so validators eliminate external RPC dependencies whenever local binaries are available:
 *   - Phase 1: bitcoind (Signet/Mainnet pruned + AssumeUTXO), stellar-core (SQLite SCP watcher),
 *              xahaud (online_delete=256), midnight-node (--state-pruning 256), cardano-node (pinned high-RAM)
 *   - Phase 2: rippled (online_delete=256), litecoind (-prune=550), dogecoind (-prune=2200), algod (Fast Catchup)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { downloadStreamToFile } from "./mesh-http-get.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_SSL_ENV = {
  SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  SSL_CERT_DIR: "/etc/ssl/certs",
};

function runStreamingProcess(bin, args, { cwd, env, timeout = 2400000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const TAIL_LIMIT = 32768;
    let outTail = "";
    let errTail = "";
    let settled = false;
    const appendTail = (prev, chunk) => {
      const next = prev + chunk.toString("utf8");
      return next.length > TAIL_LIMIT ? next.slice(-TAIL_LIMIT) : next;
    };
    child.stdout.on("data", (d) => {
      outTail = appendTail(outTail, d);
    });
    child.stderr.on("data", (d) => {
      errTail = appendTail(errTail, d);
    });
    const timer =
      timeout > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            reject(
              new Error(
                `Process ${bin} timed out after ${timeout}ms. Tail: ${errTail.slice(-1000) || outTail.slice(-1000)}`
              )
            );
          }, timeout)
        : null;
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout: outTail, stderr: errTail });
      } else {
        reject(
          new Error(
            `Process ${bin} exited with code=${code} signal=${signal}: ${(errTail || outTail).slice(-1200)}`
          )
        );
      }
    });
  });
}

export const DEFAULT_BITCOIN_MAINNET_ASSUMEUTXO_SOURCES = [
  {
    height: 965000,
    blockHash: "00000000000000000001595977e6000ce56129f5c9b4073e31ccc30b90b97da9",
    hashSerialized: "4a8d794337118c0c615b574f817c7306c687584a537184b8d233df42bf477ec2",
    url: "https://utxo.download/mainnet-965000-utxos.dat",
  },
  {
    height: 935000,
    blockHash: "0000000000000000000147034958af1652b2b91bba607beacc5e72a56f0fb5ee",
    hashSerialized: "e4b90ef9eae834f56c4b64d2d50143cee10ad87994c614d7d04125e2a6025050",
    url: "https://files-vps02.jaonoctus.dev/utxo-935000.dat",
  },
];

export const CARDANO_NETWORK_CONFIGS = {
  mainnet: {
    network: "mainnet",
    aggregatorUrl: "https://aggregator.release-mainnet.api.mithril.network/aggregator",
    genesisVk:
      "5b3139312c36362c3134302c3138352c3133382c31312c3233372c3230372c3235302c3134342c32372c322c3138382c33302c31322c38312c3135352c3230342c31302c3137392c37352c32332c3133382c3139362c3231372c352c31342c32302c35372c37392c33392c3137365d",
    ancillaryVk:
      "5b32332c37312c39362c3133332c34372c3235332c3232362c3133362c3233352c35372c3136342c3130362c3138362c322c32312c32392c3132302c3136332c38392c3132312c3137372c3133382c3230382c3133382c3231342c39392c35382c32322c302c35382c332c36395d",
    cliNetworkArgs: ["--mainnet"],
    configBaseUrl: "https://book.play.dev.cardano.org/environments/mainnet",
  },
  preprod: {
    network: "preprod",
    aggregatorUrl: "https://aggregator.release-preprod.api.mithril.network/aggregator",
    genesisVk:
      "5b3132372c37332c3132342c3136312c362c3133372c3133312c3231332c3230372c3131372c3139382c38352c3137362c3139392c3136322c3234312c36382c3132332c3131392c3134352c31332c3233322c3234332c34392c3232392c322c3234392c3230352c3230352c33392c3233352c34345d",
    ancillaryVk:
      "5b3138392c3139322c3231362c3135302c3131342c3231362c3233372c3231302c34352c31382c32312c3139362c3230382c3234362c3134362c322c3235322c3234332c3235312c3139372c32382c3135372c3230342c3134352c33302c31342c3232382c3136382c3132392c38332c3133362c33365d",
    cliNetworkArgs: ["--testnet-magic", "1"],
    configBaseUrl: "https://book.play.dev.cardano.org/environments/preprod",
  },
  preview: {
    network: "preview",
    aggregatorUrl: "https://aggregator.pre-release-preview.api.mithril.network/aggregator",
    genesisVk:
      "5b3132372c37332c3132342c3136312c362c3133372c3133312c3231332c3230372c3131372c3139382c38352c3137362c3139392c3136322c3234312c36382c3132332c3131392c3134352c31332c3233322c3234332c34392c3232392c322c3234392c3230352c3230352c33392c3233352c34345d",
    ancillaryVk:
      "5b3138392c3139322c3231362c3135302c3131342c3231362c3233372c3231302c34352c31382c32312c3139362c3230382c3234362c3134362c322c3235322c3234332c3235312c3139372c32382c3135372c3230342c3134352c33302c31342c3232382c3136382c3132392c38332c3133362c33365d",
    cliNetworkArgs: ["--testnet-magic", "2"],
    configBaseUrl: "https://book.play.dev.cardano.org/environments/preview",
  },
};

export const CARDANO_ENV_FILES = [
  "config.json",
  "topology.json",
  "byron-genesis.json",
  "shelley-genesis.json",
  "alonzo-genesis.json",
  "conway-genesis.json",
  "checkpoints.json",
  "peer-snapshot.json",
];

export function getCardanoNetworkConfig(network = "mainnet") {
  const key = String(network || "mainnet").trim().toLowerCase();
  return CARDANO_NETWORK_CONFIGS[key] || CARDANO_NETWORK_CONFIGS.mainnet;
}

function writeFileIfChanged(filePath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    try {
      if (fs.readFileSync(filePath, "utf8") === content) return filePath;
    } catch {
      // rewrite
    }
  }
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
  return filePath;
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/**
 * Phase 1.1 — Bitcoin Core v32.1 pruned daemon spec (Signet, Testnet4, or Mainnet).
 */
export function buildBitcoindDaemonSpec({
  binPath,
  dataDir,
  rpcPort = 38332,
  rpcUser = "mesh",
  rpcPass,
  network = "signet",
  assumeValid = null,
  autoAssumeUtxo = false,
  dbcacheMb = null,
  dbCacheMb = null,
  pruneMb = 550,
  par = null,
  maxConnections = null,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const netNorm = String(network || "signet").trim().toLowerCase();
  const requestedDbCache = Number(dbCacheMb ?? dbcacheMb ?? 0);
  const defaultDbCache = netNorm === "mainnet" && !autoAssumeUtxo ? 1536 : 512;
  const effectiveDbCache = requestedDbCache > 0 ? requestedDbCache : defaultDbCache;
  const effectivePar = Number(par || (netNorm === "mainnet" ? 4 : 2));
  const effectiveMaxConn = Number(maxConnections || (netNorm === "mainnet" ? 16 : 8));
  // On Mainnet default to Bitcoin Core v32.1's compiled-in defaultAssumeValid (#966,143) unless explicitly disabled;
  // on Signet/Testnet4 default to -assumevalid=0 (full Genesis script validation).
  const effectiveAssumeValid = typeof assumeValid === "boolean" ? assumeValid : netNorm === "mainnet";
  const args = [
    `-datadir=${dataDir}`,
    `-prune=${Math.max(550, Number(pruneMb || 550))}`,
    `-dbcache=${effectiveDbCache}`,
    `-par=${effectivePar}`,
    `-maxconnections=${effectiveMaxConn}`,
    "-server=1",
    "-listen=0",
    "-txindex=0",
    "-disablewallet=1",
    "-nodebuglogfile=1",
    "-rpcbind=127.0.0.1",
    "-rpcallowip=127.0.0.1",
    `-rpcport=${rpcPort}`,
    `-rpcuser=${rpcUser}`,
    `-rpcpassword=${rpcPass}`,
    "-printtoconsole=1",
  ];
  if (!effectiveAssumeValid) args.push("-assumevalid=0");
  if (netNorm === "signet") args.unshift("-signet");
  else if (netNorm === "testnet4") args.unshift("-testnet4");
  else if (netNorm === "testnet") args.unshift("-testnet");

  return {
    cmd: binPath,
    args,
    cwd: dataDir,
    env: { PATH: process.env.PATH, HOME: path.dirname(dataDir) },
    nicePriority: 15,
  };
}

/**
 * Bitcoin Core v32.1 AssumeUTXO snapshot verifier & loader (`loadtxoutset`).
 * Verifies exact SHA-256 of the operator-staged snapshot (caching sidecar `.sha256` so we never
 * re-hash a 9+ GB file on retries) before invoking Bitcoin Core's native hardcoded-hash
 * `loadtxoutset` RPC with a 45-minute timeout.
 */
export async function maybeLoadBitcoinAssumeUtxo({
  rpcCall,
  snapshotPath,
  expectedSha256 = "",
  markerDir,
  minHeaders = 0,
  deleteAfterLoad = false,
  loadTimeoutMs = 2700000,
  log = () => {},
} = {}) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    return { attempted: false, reason: "snapshot_not_staged" };
  }
  const markerPath = path.join(markerDir || path.dirname(snapshotPath), "assumeutxo-loaded.json");
  if (fs.existsSync(markerPath)) {
    return { attempted: false, alreadyLoaded: true };
  }

  if (minHeaders > 0) {
    const info = await rpcCall("getblockchaininfo", [], 8000);
    const headers = Number(info?.headers || 0);
    if (headers < minHeaders) {
      return { attempted: false, reason: "waiting_for_headers", headers, targetHeight: minHeaders };
    }
  }

  const shaSidecar = `${snapshotPath}.sha256`;
  const stat = fs.statSync(snapshotPath);
  let actualSha256 = "";
  if (fs.existsSync(shaSidecar)) {
    try {
      const cached = JSON.parse(fs.readFileSync(shaSidecar, "utf8"));
      if (cached && cached.size === stat.size && /^[0-9a-f]{64}$/.test(cached.sha256 || "")) {
        actualSha256 = cached.sha256;
      }
    } catch {
      // recompute
    }
  }
  if (!actualSha256) {
    actualSha256 = await sha256File(snapshotPath);
    try {
      writeFileIfChanged(shaSidecar, JSON.stringify({ size: stat.size, sha256: actualSha256 }));
    } catch {
      // non-fatal
    }
  }

  const exp = String(expectedSha256 || "").trim().toLowerCase();
  if (exp && actualSha256 !== exp) {
    throw new Error(
      `AssumeUTXO snapshot SHA-256 mismatch! expected=${exp}, got=${actualSha256} (${snapshotPath})`
    );
  }

  log("info", `Loading SHA-256 verified Bitcoin AssumeUTXO snapshot (${actualSha256.slice(0, 16)}...) via loadtxoutset`);
  const result = await rpcCall("loadtxoutset", [snapshotPath], loadTimeoutMs);
  writeFileIfChanged(
    markerPath,
    JSON.stringify({ loadedAt: new Date().toISOString(), snapshotPath, sha256: actualSha256, result }, null, 2)
  );
  if (deleteAfterLoad) {
    fs.rmSync(snapshotPath, { force: true });
    fs.rmSync(shaSidecar, { force: true });
    log("info", `Deleted temporary AssumeUTXO snapshot ${snapshotPath} after loadtxoutset to reclaim disk`);
  }
  return { attempted: true, loaded: true, sha256: actualSha256, result };
}

/**
 * Automatic Bitcoin Mainnet AssumeUTXO bootstrapper:
 *   1. Waits until bitcoind P2P headers pass the snapshot height (965,000 primary, 935,000 fallback).
 *   2. Stream-downloads the snapshot into `<dataDir>/utxo-snapshot.dat` (computing SHA-256 once on the fly).
 *   3. Invokes Bitcoin Core v32.1 `loadtxoutset` (verified in C++ against compiled-in AssumeutxoHash).
 *   4. Deletes `utxo-snapshot.dat` immediately after successful load to reclaim ~9.4 GB disk.
 */
export async function bootstrapBitcoinMainnetAssumeUtxo({
  rpcCall,
  dataDir,
  assumeUtxoUrl = "",
  snapshotPath = "",
  expectedSha256 = "",
  targetHeight = 0,
  deleteAfterLoad = true,
  loadTimeoutMs = 2700000,
  downloadFn = downloadStreamToFile,
  log = () => {},
} = {}) {
  const markerPath = path.join(dataDir, "assumeutxo-loaded.json");
  const localSnap = path.join(dataDir, "utxo-snapshot.dat");
  const shaSidecar = `${localSnap}.sha256`;
  const cleanupTempSnap = () => {
    if (deleteAfterLoad && fs.existsSync(localSnap)) {
      fs.rmSync(localSnap, { force: true });
      fs.rmSync(shaSidecar, { force: true });
      log("info", `Deleted temporary AssumeUTXO snapshot ${localSnap} to reclaim disk`);
    }
  };
  if (fs.existsSync(markerPath)) {
    cleanupTempSnap();
    return { attempted: false, alreadyLoaded: true };
  }

  // If bitcoind already has an active AssumeUTXO snapshot chainstate or synced past 935k, mark complete
  try {
    const cs = await rpcCall("getchainstates", [], 8000);
    const states = Array.isArray(cs?.chainstates) ? cs.chainstates : [];
    if (states.length >= 2 || states.some((s) => Number(s?.blocks || 0) >= 935000)) {
      writeFileIfChanged(
        markerPath,
        JSON.stringify({ loadedAt: new Date().toISOString(), alreadyActive: true, chainstates: states }, null, 2)
      );
      cleanupTempSnap();
      return { attempted: false, alreadyLoaded: true, alreadyActive: true };
    }
  } catch {
    // older bitcoind or RPC still warming up
  }

  const chainInfo = await rpcCall("getblockchaininfo", [], 8000);
  const headers = Number(chainInfo?.headers || 0);
  const blocks = Number(chainInfo?.blocks || 0);
  if (!chainInfo?.initialblockdownload && headers > 0 && blocks >= headers) {
    cleanupTempSnap();
    return { attempted: false, alreadyLoaded: true, fullySynced: true };
  }

  // If operator explicitly staged a local snapshot file, use it directly
  if (snapshotPath && fs.existsSync(snapshotPath)) {
    return maybeLoadBitcoinAssumeUtxo({
      rpcCall,
      snapshotPath,
      expectedSha256,
      markerDir: dataDir,
      minHeaders: targetHeight || 840000,
      deleteAfterLoad: false,
      loadTimeoutMs,
      log,
    });
  }

  const sources = assumeUtxoUrl
    ? [{ height: Number(targetHeight || 935000), url: assumeUtxoUrl }]
    : DEFAULT_BITCOIN_MAINNET_ASSUMEUTXO_SOURCES;

  const minSourceHeight = Math.min(...sources.map((s) => s.height));
  if (headers < minSourceHeight) {
    return { attempted: false, reason: "waiting_for_headers", headers, targetHeight: minSourceHeight };
  }

  let chosenSource = sources.find((s) => headers >= s.height) || sources[sources.length - 1];

  if (!fs.existsSync(localSnap)) {
    let downloaded = null;
    let lastErr = null;
    for (const src of sources) {
      if (headers < src.height) continue;
      try {
        log("info", `Streaming Bitcoin Mainnet AssumeUTXO snapshot (height=${src.height}): ${src.url}`);
        downloaded = await downloadFn({
          url: src.url,
          destPath: localSnap,
          expectedSha256,
          timeoutMs: 3600000,
          onProgress: ({ writtenBytes, totalBytes }) => {
            const mb = (writtenBytes / 1048576).toFixed(0);
            const pct = totalBytes > 0 ? ` (${((writtenBytes / totalBytes) * 100).toFixed(1)}%)` : "";
            log("info", `Bitcoin AssumeUTXO download progress: ${mb} MB${pct}`);
          },
        });
        chosenSource = src;
        writeFileIfChanged(
          shaSidecar,
          JSON.stringify({ size: downloaded.bytes, sha256: downloaded.sha256, url: src.url, height: src.height })
        );
        log(
          "info",
          `Downloaded AssumeUTXO snapshot (${(downloaded.bytes / 1048576).toFixed(1)} MB, sha256=${downloaded.sha256.slice(0, 16)}...)`
        );
        break;
      } catch (err) {
        lastErr = err;
        log("warn", `AssumeUTXO download failed from ${src.url}: ${err.message}`);
        fs.rmSync(localSnap, { force: true });
      }
    }
    if (!downloaded) {
      throw lastErr || new Error("All Bitcoin Mainnet AssumeUTXO snapshot downloads failed");
    }
  }

  return maybeLoadBitcoinAssumeUtxo({
    rpcCall,
    snapshotPath: localSnap,
    expectedSha256,
    markerDir: dataDir,
    minHeaders: chosenSource.height,
    deleteAfterLoad,
    loadTimeoutMs,
    log,
  });
}

function resolveStellarHistoryCmd(urlTemplate, httpGetBin) {
  if (httpGetBin) {
    return `${httpGetBin} ${urlTemplate} {1}`;
  }
  return `curl -sf ${urlTemplate} -o {1}`;
}

/**
 * Phase 1.4 — Stellar Core v30.0.0 native SQLite SCP P2P Watcher (`CATCHUP_RECENT=0`, zero Postgres).
 * Uses SDF's official 7-org Tier-1 Pubnet quorum set (full FAILURE_SAFETY without UNSAFE_QUORUM)
 * and zero-curl `mesh-http-get` history downloads compatible with Evernode Ubuntu 20.04 Sashimono.
 */
export function buildStellarCoreWatcherSpec({
  binPath,
  dataDir,
  httpPort = 11626,
  peerPort = 11625,
  network = "pubnet",
  httpGetBin = "",
  initializeDb = true,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const isTestnet = String(network || "pubnet").toLowerCase().includes("test");
  const passphrase = isTestnet
    ? "Test SDF Network ; September 2015"
    : "Public Global Stellar Network ; September 2015";
  const dbPath = path.join(dataDir, "stellar.db");
  const bucketsDir = path.join(dataDir, "buckets");
  fs.mkdirSync(bucketsDir, { recursive: true });

  let resolvedHttpGet = httpGetBin;
  if (!resolvedHttpGet) {
    for (const cand of [
      path.join(path.dirname(binPath || ""), "mesh-http-get"),
      "/contract/sovereign-mesh/bin/mesh-http-get",
      "/usr/local/bin/mesh-http-get",
    ]) {
      if (cand && fs.existsSync(cand)) {
        resolvedHttpGet = cand;
        break;
      }
    }
  }
  const hist = (u) => resolveStellarHistoryCmd(u, resolvedHttpGet);

  const cfgPath = path.join(dataDir, "stellar-core.cfg");
  const cfg = isTestnet
    ? `# Auto-generated by Sovereign Mesh v3.2 (Stellar Testnet SQLite SCP Watcher)
HTTP_PORT=${httpPort}
PUBLIC_HTTP_PORT=false
PEER_PORT=${peerPort}
RUN_STANDALONE=false
LOG_FILE_PATH=""
NETWORK_PASSPHRASE="${passphrase}"
DATABASE="sqlite3://${dbPath}"
BUCKET_DIR_PATH="${bucketsDir}"
CATCHUP_RECENT=0
MAX_CONCURRENT_SUBPROCESSES=4
BUCKETLIST_DB_INDEX_CUTOFF=0
BUCKETLIST_DB_MEMORY_FOR_CACHING=64
ENTRY_CACHE_SIZE=20000
PREFERRED_PEERS=["core-testnet1.stellar.org:11625","core-testnet2.stellar.org:11625","core-testnet3.stellar.org:11625"]

[[HOME_DOMAINS]]
HOME_DOMAIN="testnet.stellar.org"
QUALITY="HIGH"

[[VALIDATORS]]
NAME="sdftest1"
HOME_DOMAIN="testnet.stellar.org"
PUBLIC_KEY="GDKXE2OZMJIPOSLNA6N6F2BVCI3O777I2OOC4BV7VOYUEHYX7RTRYA7Y"
ADDRESS="core-testnet1.stellar.org:11625"
HISTORY="${hist("https://history.stellar.org/prd/core-testnet/core_testnet_001/{0}")}"

[[VALIDATORS]]
NAME="sdftest2"
HOME_DOMAIN="testnet.stellar.org"
PUBLIC_KEY="GCUCJTIYXSOXKBSNFGNFWW5MUQ54HKRPGJUTQFJ5RQXZXNOLNXYDHRAP"
ADDRESS="core-testnet2.stellar.org:11625"
HISTORY="${hist("https://history.stellar.org/prd/core-testnet/core_testnet_002/{0}")}"

[[VALIDATORS]]
NAME="sdftest3"
HOME_DOMAIN="testnet.stellar.org"
PUBLIC_KEY="GC2V2EFSXN6SQTWVYA5EPJPBWWIMSD2XQNKUOHGEKB535AQE2I6IXV2Z"
ADDRESS="core-testnet3.stellar.org:11625"
HISTORY="${hist("https://history.stellar.org/prd/core-testnet/core_testnet_003/{0}")}"
`
    : `# Auto-generated by Sovereign Mesh v3.2 (Stellar Pubnet SQLite SCP Watcher — Official 7-Org Tier-1 Quorum)
HTTP_PORT=${httpPort}
PUBLIC_HTTP_PORT=false
PEER_PORT=${peerPort}
RUN_STANDALONE=false
LOG_FILE_PATH=""
NETWORK_PASSPHRASE="${passphrase}"
DATABASE="sqlite3://${dbPath}"
BUCKET_DIR_PATH="${bucketsDir}"
CATCHUP_RECENT=0
MAX_CONCURRENT_SUBPROCESSES=4
BUCKETLIST_DB_INDEX_CUTOFF=0
BUCKETLIST_DB_MEMORY_FOR_CACHING=64
ENTRY_CACHE_SIZE=20000
PREFERRED_PEERS=[
  "core-live-a.stellar.org:11625",
  "core-live-b.stellar.org:11625",
  "core-live-c.stellar.org:11625",
  "v1.stellar.lobstr.co:11625",
  "bootes.publicnode.org:11625",
  "stellar-full-validator1.bdnodes.net:11625"
]

[[HOME_DOMAINS]]
HOME_DOMAIN="lobstr.co"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="publicnode.org"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="stellar.blockdaemon.com"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="stellar.creit.tech"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="stellar.withobsrvr.com"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="www.franklintempleton.com"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="www.stellar.org"
QUALITY="HIGH"

[[VALIDATORS]]
NAME="LOBSTR 1 (Europe)"
HOME_DOMAIN="lobstr.co"
PUBLIC_KEY="GCFONE23AB7Y6C5YZOMKUKGETPIAJA4QOYLS5VNS4JHBGKRZCPYHDLW7"
ADDRESS="v1.stellar.lobstr.co:11625"
HISTORY="${hist("https://archive.v1.stellar.lobstr.co/{0}")}"

[[VALIDATORS]]
NAME="LOBSTR 2 (Europe)"
HOME_DOMAIN="lobstr.co"
PUBLIC_KEY="GCB2VSADESRV2DDTIVTFLBDI562K6KE3KMKILBHUHUWFXCUBHGQDI7VL"
ADDRESS="v2.stellar.lobstr.co:11625"
HISTORY="${hist("https://archive.v2.stellar.lobstr.co/{0}")}"

[[VALIDATORS]]
NAME="LOBSTR 5 (India)"
HOME_DOMAIN="lobstr.co"
PUBLIC_KEY="GA5STBMV6QDXFDGD62MEHLLHZTPDI77U3PFOD2SELU5RJDHQWBR5NNK7"
ADDRESS="v5.stellar.lobstr.co:11625"
HISTORY="${hist("https://archive.v5.stellar.lobstr.co/{0}")}"

[[VALIDATORS]]
NAME="Bootes"
HOME_DOMAIN="publicnode.org"
PUBLIC_KEY="GCVJ4Z6TI6Z2SOGENSPXDQ2U4RKH3CNQKYUHNSSPYFPNWTLGS6EBH7I2"
ADDRESS="bootes.publicnode.org:11625"
HISTORY="${hist("https://bootes-history.publicnode.org/{0}")}"

[[VALIDATORS]]
NAME="Hercules"
HOME_DOMAIN="publicnode.org"
PUBLIC_KEY="GBLJNN3AVZZPG2FYAYTYQKECNWTQYYUUY2KVFN2OUKZKBULXIXBZ4FCT"
ADDRESS="hercules.publicnode.org:11625"
HISTORY="${hist("https://hercules-history.publicnode.org/{0}")}"

[[VALIDATORS]]
NAME="Lyra"
HOME_DOMAIN="publicnode.org"
PUBLIC_KEY="GCIXVKNFPKWVMKJKVK2V4NK7D4TC6W3BUMXSIJ365QUAXWBRPPJXIR2Z"
ADDRESS="lyra.publicnode.org:11625"
HISTORY="${hist("https://lyra-history.publicnode.org/{0}")}"

[[VALIDATORS]]
NAME="Blockdaemon Validator 1"
HOME_DOMAIN="stellar.blockdaemon.com"
PUBLIC_KEY="GAAV2GCVFLNN522ORUYFV33E76VPC22E72S75AQ6MBR5V45Z5DWVPWEU"
ADDRESS="stellar-full-validator1.bdnodes.net:11625"
HISTORY="${hist("https://stellar-full-history1.bdnodes.net/{0}")}"

[[VALIDATORS]]
NAME="Blockdaemon Validator 2"
HOME_DOMAIN="stellar.blockdaemon.com"
PUBLIC_KEY="GAVXB7SBJRYHSG6KSQHY74N7JAFRL4PFVZCNWW2ARI6ZEKNBJSMSKW7C"
ADDRESS="stellar-full-validator2.bdnodes.net:11625"
HISTORY="${hist("https://stellar-full-history2.bdnodes.net/{0}")}"

[[VALIDATORS]]
NAME="Blockdaemon Validator 3"
HOME_DOMAIN="stellar.blockdaemon.com"
PUBLIC_KEY="GAYXZ4PZ7P6QOX7EBHPIZXNWY4KCOBYWJCA4WKWRKC7XIUS3UJPT6EZ4"
ADDRESS="stellar-full-validator3.bdnodes.net:11625"
HISTORY="${hist("https://stellar-full-history3.bdnodes.net/{0}")}"

[[VALIDATORS]]
NAME="Alpha Node Validator"
HOME_DOMAIN="stellar.creit.tech"
PUBLIC_KEY="GBPLJDBFZO2H7QQH7YFCH3HFT6EMC42Z2DNJ2QFROCKETAPY54V4DCZD"
ADDRESS="alpha.validator.stellar.creit.tech:11625"
HISTORY="${hist("https://alpha-history.validator.stellar.creit.tech/{0}")}"

[[VALIDATORS]]
NAME="Beta Node Validator"
HOME_DOMAIN="stellar.creit.tech"
PUBLIC_KEY="GDDANSYOYSY5EPSFHBRPCLX6XMHPPLIMHVIDXG6IPQLVVLRI2BN4HMH3"
ADDRESS="beta.validator.stellar.creit.tech:11625"
HISTORY="${hist("https://beta-history.validator.stellar.creit.tech/{0}")}"

[[VALIDATORS]]
NAME="Gamma Node Validator"
HOME_DOMAIN="stellar.creit.tech"
PUBLIC_KEY="GBF7QOLFPTHUEDUPTT4ZTULDTA3QXDIO75JHKJN2IYD7YGQLYUTR75BT"
ADDRESS="gamma.validator.stellar.creit.tech:11625"
HISTORY="${hist("https://gamma-history.validator.stellar.creit.tech/{0}")}"

[[VALIDATORS]]
NAME="OBSRVR Validator 1"
HOME_DOMAIN="stellar.withobsrvr.com"
PUBLIC_KEY="GDRCZ4IPJR7V3HK4GR45CRTE72SDAOZUF2TDBQ5E5IGWC4KM5TSKU2LS"
ADDRESS="core-live-1.nodeswithobsrvr.co:11625"
HISTORY="${hist("https://history-1.nodeswithobsrvr.co/obsrvr-core-1/{0}")}"

[[VALIDATORS]]
NAME="OBSRVR Validator 2"
HOME_DOMAIN="stellar.withobsrvr.com"
PUBLIC_KEY="GA2PU4UGMLSFUXGZATHPTDXXX7FOHBAQC57RSJCQUN72WFKTD6CEPQSF"
ADDRESS="core-live-2.nodeswithobsrvr.co:11625"
HISTORY="${hist("https://history-2.nodeswithobsrvr.co/obsrvr-core-2/{0}")}"

[[VALIDATORS]]
NAME="OBSRVR Validator 3"
HOME_DOMAIN="stellar.withobsrvr.com"
PUBLIC_KEY="GACM6GIRMLXBBZIYJXBDTAEYZ2GJP3JJP5G5K4WDPBS6QFHPJNK6S2FB"
ADDRESS="core-live-3.nodeswithobsrvr.co:11625"
HISTORY="${hist("https://history-3.nodeswithobsrvr.co/obsrvr-core-3/{0}")}"

[[VALIDATORS]]
NAME="FT SCV 1"
HOME_DOMAIN="www.franklintempleton.com"
PUBLIC_KEY="GARYGQ5F2IJEBCZJCBNPWNWVDOFK7IBOHLJKKSG2TMHDQKEEC6P4PE4V"
ADDRESS="stellar1.franklintempleton.com:11625"
HISTORY="${hist("https://stellar-history1.franklintempleton.com/history1/{0}")}"

[[VALIDATORS]]
NAME="FT SCV 2"
HOME_DOMAIN="www.franklintempleton.com"
PUBLIC_KEY="GCMSM2VFZGRPTZKPH5OABHGH4F3AVS6XTNJXDGCZ3MKCOSUBH3FL6DOB"
ADDRESS="stellar2.franklintempleton.com:11625"
HISTORY="${hist("https://stellar-history2.franklintempleton.com/history2/{0}")}"

[[VALIDATORS]]
NAME="FT SCV 3"
HOME_DOMAIN="www.franklintempleton.com"
PUBLIC_KEY="GA7DV63PBUUWNUFAF4GAZVXU2OZMYRATDLKTC7VTCG7AU4XUPN5VRX4A"
ADDRESS="stellar3.franklintempleton.com:11625"
HISTORY="${hist("https://stellar-history3.franklintempleton.com/history3/{0}")}"

[[VALIDATORS]]
NAME="SDF 1"
HOME_DOMAIN="www.stellar.org"
PUBLIC_KEY="GCGB2S2KGYARPVIA37HYZXVRM2YZUEXA6S33ZU5BUDC6THSB62LZSTYH"
ADDRESS="core-live-a.stellar.org:11625"
HISTORY="${hist("https://history.stellar.org/prd/core-live/core_live_001/{0}")}"

[[VALIDATORS]]
NAME="SDF 2"
HOME_DOMAIN="www.stellar.org"
PUBLIC_KEY="GCM6QMP3DLRPTAZW2UZPCPX2LF3SXWXKPMP3GKFZBDSF3QZGV2G5QSTK"
ADDRESS="core-live-b.stellar.org:11625"
HISTORY="${hist("https://history.stellar.org/prd/core-live/core_live_002/{0}")}"

[[VALIDATORS]]
NAME="SDF 3"
HOME_DOMAIN="www.stellar.org"
PUBLIC_KEY="GABMKJM6I25XI4K7U6XWMULOUQIQ27BCTMLS6BYYSOWKTBUXVRJSXHYQ"
ADDRESS="core-live-c.stellar.org:11625"
HISTORY="${hist("https://history.stellar.org/prd/core-live/core_live_003/{0}")}"
`;

  writeFileIfChanged(cfgPath, cfg);
  if (initializeDb && binPath && fs.existsSync(binPath) && !fs.existsSync(dbPath)) {
    try {
      execFileSync(binPath, ["new-db", "--conf", cfgPath], { cwd: dataDir, stdio: "pipe", timeout: 30000 });
    } catch {
      // caller handles daemon startup log
    }
  }

  return {
    cmd: binPath,
    args: ["run", "--conf", cfgPath],
    cwd: dataDir,
    cfgPath,
    httpGetBin: resolvedHttpGet || null,
    env: { PATH: process.env.PATH, HOME: dataDir, ...DEFAULT_SSL_ENV },
    nicePriority: 10,
  };
}

/**
 * Phase 1.6 — Xahau Local `xahaud` P2P Tracking Node (NuDB `online_delete=256`, loopback RPC).
 */
export function buildXahaudDaemonSpec({
  binPath,
  dataDir,
  rpcPort = 16005,
  peerPort = 21337,
  network = "mainnet",
} = {}) {
  fs.mkdirSync(path.join(dataDir, "db", "nudb"), { recursive: true });
  const isTestnet = String(network || "mainnet").toLowerCase().includes("test");
  const networkId = isTestnet ? 21338 : 21337;
  const validatorsFile = path.join(dataDir, "validators-xahau.txt");
  const cfgPath = path.join(dataDir, "xahaud.cfg");

  const validatorsTxt = isTestnet
    ? `[validator_list_sites]
https://vl.xahau-test.net

[validator_list_keys]
ED74D4036C6591A4BDF9C54CEFA39B996A5DCE5F86D11FDA1874481CE9D5A1CDC1
`
    : `[validator_list_sites]
https://vl.xahau.org

[validator_list_keys]
EDA46E9C39B1389894E690E58914DC1029602870370A0993E5B87C4A24EAF4A8E8

[import_vl_keys]
ED45D1840EE724BE327ABE9146503D5848EFD5F38B6D5FEDE71E80ACCE5E6E738B
ED2677ABFFD1B33AC6FBC3062B71F1E8397C1505E1C42C64D11AD1B28FF73F4734
`;

  const cfg = `# Auto-generated by Sovereign Mesh v3.2 (Xahau P2P Tracking Node, online_delete=256)
[server]
port_rpc_admin_local
port_peer

[port_rpc_admin_local]
port = ${rpcPort}
ip = 127.0.0.1
admin = 127.0.0.1
protocol = http

[port_peer]
port = ${peerPort}
ip = 0.0.0.0
protocol = peer

[network_id]
${networkId}

[node_size]
tiny

[node_db]
type=NuDB
path=${path.join(dataDir, "db", "nudb")}
online_delete=256
advisory_delete=0

[database_path]
${path.join(dataDir, "db")}

[ledger_history]
256

[fetch_depth]
256

[ips]
${isTestnet ? "xahau-test.net 21338" : "bacab.alloy.ee 21337\nhubs.xahau.as16089.net 21337"}

[validators_file]
${validatorsFile}

[rpc_startup]
{ "command": "log_level", "severity": "warning" }
`;

  writeFileIfChanged(validatorsFile, validatorsTxt);
  writeFileIfChanged(cfgPath, cfg);

  return {
    cmd: binPath,
    args: ["--conf", cfgPath],
    cwd: dataDir,
    cfgPath,
    validatorsFile,
    env: { PATH: process.env.PATH, HOME: dataDir, ...DEFAULT_SSL_ENV },
    nicePriority: 10,
  };
}

/**
 * Phase 1.5A — Midnight Local Pruned `midnight-node` (v2.1.101).
 * Uses upstream `CFG_PRESET`, `BASE_PATH`, `RPC_PORT`, and `APPEND_ARGS` env interface.
 * Note: On live Partner Chain networks (`preview`/`preprod`/`mainnet`), upstream `midnight-node`
 * requires `DB_SYNC_POSTGRES_CONNECTION_STRING` (Cardano `cardano-db-sync` Postgres); on `dev`
 * it runs 100% locally with zero external dependencies.
 */
export function buildMidnightNodeSpec({
  binPath,
  resDir = "",
  dataDir,
  rpcPort = 19944,
  p2pPort = 30333,
  chain = "dev",
  dbSyncPostgresUrl = "",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const preset = String(chain || "dev").trim().toLowerCase();
  const needsDbSync = !["dev", "local", "undeployed"].includes(preset);
  if (needsDbSync && !dbSyncPostgresUrl) {
    return { skipReason: "midnight_live_network_requires_db_sync_postgres" };
  }

  const effectivePreset = preset === "undeployed" ? "dev" : preset;
  let resolvedResRoot = "";
  if (resDir && fs.existsSync(resDir)) {
    resolvedResRoot = path.basename(resDir) === "res" ? path.dirname(resDir) : resDir;
  } else {
    for (const cand of [
      path.join(path.dirname(binPath || ""), "midnight-res"),
      "/contract/sovereign-mesh/bin/midnight-res",
      "/",
    ]) {
      if (cand && fs.existsSync(path.join(cand, "res", "cfg"))) {
        resolvedResRoot = cand;
        break;
      }
    }
  }

  const appendArgs = [
    "--rpc-port",
    String(rpcPort),
    "--port",
    String(p2pPort),
    "--db-cache",
    "32",
    "--no-mdns",
  ];
  if (effectivePreset !== "dev") {
    appendArgs.push(
      "--rpc-cors",
      "all",
      "--state-pruning",
      "archive-canonical",
      "--blocks-pruning",
      "archive-canonical",
      "--trie-cache-size",
      "8388608",
      "--no-prometheus"
    );
  }
  if (effectivePreset === "preview") {
    appendArgs.push(
      "--bootnodes",
      "/dns/bootnode-1.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWK66i7dtGVNSwDh9tTeqov1q6LSdWsRLJvTyzTCaywYgK",
      "--bootnodes",
      "/dns/bootnode-2.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWHqFfXFwb7WW4jwR8pr4BEf562v5M6c8K3CXAJq4Wx6ym"
    );
  }

  const env = {
    PATH: process.env.PATH,
    HOME: dataDir,
    ...DEFAULT_SSL_ENV,
    RUST_BACKTRACE: "1",
    CFG_PRESET: effectivePreset,
    BASE_PATH: dataDir,
    RPC_PORT: String(rpcPort),
    LANDLOCK: "false",
    SHOW_CONFIG: "false",
    SHOW_SECRETS: "false",
    STORAGE_CACHE_SIZE: "2000",
    TRIE_CACHE_SIZE: "8388608",
    APPEND_ARGS: appendArgs.join(" "),
  };
  if (effectivePreset === "preview") {
    env.CARDANO_SECURITY_PARAMETER = "432";
    env.CARDANO_ACTIVE_SLOTS_COEFF = "0.05";
  }
  if (effectivePreset !== "dev") {
    env.VALIDATOR = "false";
    env.DB_SYNC_POSTGRES_CONNECTION_STRING = dbSyncPostgresUrl;
  }

  return {
    cmd: binPath,
    args: [],
    cwd: resolvedResRoot || dataDir,
    env,
    nicePriority: 10,
  };
}

/**
 * Phase 1.5B — Midnight Local Standalone SQLite Indexer (`indexer-standalone` v4.4.200-rc.1).
 * Runs natively inside every validator container on loopback (`127.0.0.1:18088`), storing
 * `indexer.sqlite` + `ledger-db.sqlite` locally and serving `/live` + `/api/v4/graphql`.
 */
export function buildMidnightIndexerSpec({
  binPath,
  configDir = "",
  dataDir,
  apiPort = 18088,
  network = "preview",
  nodeWsUrl = "wss://rpc.preview.midnight.network",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const secretsDir = path.join(dataDir, "secrets");
  fs.mkdirSync(secretsDir, { recursive: true });
  try {
    fs.chmodSync(secretsDir, 0o700);
  } catch {
    // ignore
  }

  const secretPath = path.join(secretsDir, "indexer_secret");
  if (!fs.existsSync(secretPath)) {
    fs.writeFileSync(secretPath, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  const blockfrostPath = path.join(secretsDir, "blockfrost_id");
  if (!fs.existsSync(blockfrostPath)) {
    fs.writeFileSync(blockfrostPath, "dummy-not-using-spo", { mode: 0o600 });
  }

  const targetConfigYaml = path.join(dataDir, "config.yaml");
  if (!fs.existsSync(targetConfigYaml)) {
    const candidates = [
      configDir ? path.join(configDir, "config.yaml") : "",
      path.join(path.dirname(binPath || ""), "midnight-indexer-config", "config.yaml"),
      "/contract/sovereign-mesh/bin/midnight-indexer-config/config.yaml",
      "/opt/indexer-standalone/config.yaml",
    ].filter(Boolean);
    for (const src of candidates) {
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, targetConfigYaml);
        break;
      }
    }
  }

  const netNorm = String(network || "preview").trim().toLowerCase();
  const networkId = netNorm === "dev" || netNorm === "local" ? "undeployed" : netNorm;

  return {
    cmd: binPath,
    args: [],
    cwd: dataDir,
    configYaml: targetConfigYaml,
    secretPath,
    blockfrostPath,
    env: {
      PATH: process.env.PATH,
      HOME: dataDir,
      ...DEFAULT_SSL_ENV,
      RUST_LOG: "info",
      APP__APPLICATION__NETWORK_ID: networkId,
      APP__INFRA__NODE__URL: nodeWsUrl,
      APP__INFRA__SPO_NODE__URL: nodeWsUrl,
      APP__INFRA__SPO_NODE__BLOCKFROST_ID_FILE: blockfrostPath,
      APP__INFRA__SECRET_FILE: secretPath,
      APP__INFRA__STORAGE__CNN_URL: path.join(dataDir, "indexer.sqlite"),
      APP__INFRA__LEDGER_DB__CNN_URL: path.join(dataDir, "ledger-db.sqlite"),
      APP__INFRA__LEDGER_DB__CACHE_MAX_NODES: "5000",
      APP__INFRA__API__ADDRESS: "127.0.0.1",
      APP__INFRA__API__PORT: String(apiPort),
      APP__INFRA__API__CONTRACT_STATE_CACHE__MAX_CAPACITY: "16MiB",
      APP__MAX_BLOCKING_THREADS: "8",
    },
    nicePriority: 10,
  };
}

/**
 * Convert IntersectMBO `cardano-config/v2` nested JSON (`Version: 2`, `MinNodeVersion: "11.2.0"`)
 * into the flat `v1` config JSON expected by `cardano-node 11.1.3` and `cardano-db-sync 13.8.0.0`.
 */
export function normalizeCardanoNodeConfigV1(raw) {
  if (!raw || typeof raw !== "object" || raw.Version !== 2 || !raw.Configuration) {
    return raw;
  }
  const c = raw.Configuration || {};
  const ldb = c.Storage?.LedgerDB || {};
  const snap = ldb.Snapshots || {};
  const tf = c.HermodTracing?.TraceOptionForwarder || {};
  return {
    ...(c.Protocol || {}),
    Protocol: "Cardano",
    MinNodeVersion: "11.1.0",
    ConsensusMode: c.Consensus?.ConsensusMode || "GenesisMode",
    ExperimentalProtocolsEnabled: Boolean(c.Network?.ExperimentalProtocolsEnabled),
    ...(c.Testing || {}),
    "LastKnownBlockVersion-Major": 3,
    "LastKnownBlockVersion-Minor": 1,
    "LastKnownBlockVersion-Alt": 0,
    LedgerDB: {
      Backend: ldb.Backend || "V2InMemory",
      QueryBatchSize: ldb.QueryBatchSize || 100000,
      Snapshots: {
        NumOfDiskSnapshots: snap.NumOfDiskSnapshots ?? 2,
        SlotOffset: snap.SlotOffset ?? snap.Offset ?? 0,
        SnapshotInterval: snap.SnapshotInterval ?? snap.Interval ?? 17280,
      },
    },
    TraceOptionForwarder: {
      connQueueSize: tf.connQueueSize ?? 64,
      disconnQueueSize: tf.disconnQueueSize ?? tf.queueSize ?? 128,
      maxReconnectDelay: tf.maxReconnectDelay ?? 30,
    },
    TraceOptionMetricsPrefix: c.HermodTracing?.TraceOptionMetricsPrefix || "cardano.node.metrics.",
    TraceOptionResourceFrequency: c.HermodTracing?.TraceOptionResourceFrequency ?? 1000,
    TraceOptions: c.HermodTracing?.TraceOptions || {},
  };
}

export function normalizeCardanoConfigFileInPlace(configPath) {
  if (!configPath || !fs.existsSync(configPath)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (raw && raw.Version === 2 && raw.Configuration) {
      const v1 = normalizeCardanoNodeConfigV1(raw);
      writeFileIfChanged(configPath, `${JSON.stringify(v1, null, 2)}\n`, 0o644);
      return true;
    }
  } catch {
    // ignore non-JSON or unreadable config
  }
  return false;
}

/**
 * Ensure official Cardano environment config + genesis JSON files exist in `<dataDir>/config/`.
 * Copies from packaged `cardano-configs/<network>/` first, downloading any missing files from
 * IOG's official `book.play.dev.cardano.org` as fallback.
 */
export async function ensureCardanoEnvConfigs({
  dataDir,
  network = "preview",
  envBaseDir = "",
  downloadFn = downloadStreamToFile,
  log = () => {},
} = {}) {
  const netCfg = getCardanoNetworkConfig(network);
  const cfgDir = path.join(dataDir, "config");
  fs.mkdirSync(cfgDir, { recursive: true });

  const searchDirs = [
    envBaseDir ? path.join(envBaseDir, netCfg.network) : "",
    path.join("/contract/sovereign-mesh/bin/cardano-configs", netCfg.network),
    path.join("/usr/local/share/cardano-configs", netCfg.network),
  ].filter(Boolean);

  for (const fname of CARDANO_ENV_FILES) {
    const dest = path.join(cfgDir, fname);
    if (fs.existsSync(dest)) continue;
    let copied = false;
    for (const dir of searchDirs) {
      const src = path.join(dir, fname);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dest);
        copied = true;
        break;
      }
    }
    if (!copied) {
      const url = `${netCfg.configBaseUrl}/${fname}`;
      log("info", `Downloading Cardano ${netCfg.network} config file: ${fname}`);
      await downloadFn({ url, destPath: dest, timeoutMs: 30000 });
    }
  }
  const configPath = path.join(cfgDir, "config.json");
  if (normalizeCardanoConfigFileInPlace(configPath)) {
    log("info", `Normalized Cardano ${netCfg.network} config.json from schema v2 -> v1 for cardano-node 11.1.3 / db-sync 13.8.0.0`);
  }
  return {
    cfgDir,
    configPath,
    topologyPath: path.join(cfgDir, "topology.json"),
  };
}

/**
 * Phase 1.3A — Mithril cryptographic `cardano-db` fast-bootstrap for `cardano-node 11.1.3`.
 * Downloads and SPO-STM-verifies the latest Cardano snapshot against the hardcoded official IOG
 * `GENESIS_VERIFICATION_KEY` so `cardano-node` starts near live tip (~3m instead of multi-day sync).
 */
export async function bootstrapCardanoMithrilDb({
  mithrilBin,
  dataDir,
  network = "preview",
  execFileFn = runStreamingProcess,
  log = () => {},
} = {}) {
  const netCfg = getCardanoNetworkConfig(network);
  const markerPath = path.join(dataDir, "mithril-db-bootstrapped.json");
  const immutableDir = path.join(dataDir, "db", "immutable");
  const ledgerDir = path.join(dataDir, "db", "ledger");
  if (fs.existsSync(markerPath)) {
    return { attempted: false, alreadyBootstrapped: true };
  }
  if (fs.existsSync(immutableDir) && fs.readdirSync(immutableDir).length > 10 && fs.existsSync(ledgerDir)) {
    writeFileIfChanged(
      markerPath,
      JSON.stringify({ bootstrappedAt: new Date().toISOString(), network: netCfg.network, existingDb: true }, null, 2)
    );
    return { attempted: false, alreadyBootstrapped: true };
  }

  fs.mkdirSync(dataDir, { recursive: true });
  log(
    "info",
    `Bootstrapping Cardano ${netCfg.network} relay DB via Mithril SPO-STM verified cardano-db download latest --include-ancillary...`
  );
  const env = {
    ...process.env,
    ...DEFAULT_SSL_ENV,
    HOME: dataDir,
    AGGREGATOR_ENDPOINT: netCfg.aggregatorUrl,
    GENESIS_VERIFICATION_KEY: netCfg.genesisVk,
    ANCILLARY_VERIFICATION_KEY: netCfg.ancillaryVk,
  };
  await execFileFn(
    mithrilBin,
    ["cardano-db", "download", "latest", "--include-ancillary", "--download-dir", dataDir],
    {
      cwd: dataDir,
      env,
      timeout: 2400000,
    }
  );
  writeFileIfChanged(
    markerPath,
    JSON.stringify(
      {
        bootstrappedAt: new Date().toISOString(),
        network: netCfg.network,
        aggregatorUrl: netCfg.aggregatorUrl,
        includeAncillary: true,
      },
      null,
      2
    )
  );
  log("info", `Cardano ${netCfg.network} Mithril cardano-db (+ ancillary ledger state) verified & extracted into ${dataDir}/db`);
  return { attempted: true, bootstrapped: true, network: netCfg.network };
}

/**
 * Phase 1.3B — Cardano Full Relay Spec (`cardano-node 11.1.3`, Ouroboros P2P).
 * Supports `preview`/`preprod` on `>=6 GB RAM / >=45 GB Disk` Evernode hosts (with bounded GHC RTS heap)
 * and `mainnet` on high-RAM `>=18 GB RAM / >=220 GB Disk` hosts.
 */
export function buildCardanoRelaySpec({
  binPath,
  envBaseDir = "",
  dataDir,
  network = "preview",
  socketPath = null,
  port = 3001,
  configPath = null,
  topologyPath = null,
  rtsMaxHeap = "",
} = {}) {
  const netCfg = getCardanoNetworkConfig(network);
  const dbDir = path.join(dataDir, "db");
  const cfgDir = path.join(dataDir, "config");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  // Synchronously copy packaged configs if present
  const searchDirs = [
    envBaseDir ? path.join(envBaseDir, netCfg.network) : "",
    path.join(path.dirname(binPath || ""), "cardano-configs", netCfg.network),
    path.join("/contract/sovereign-mesh/bin/cardano-configs", netCfg.network),
    path.join("/usr/local/share/cardano-configs", netCfg.network),
  ].filter(Boolean);
  for (const fname of CARDANO_ENV_FILES) {
    const dest = path.join(cfgDir, fname);
    if (fs.existsSync(dest)) continue;
    for (const dir of searchDirs) {
      const src = path.join(dir, fname);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dest);
        break;
      }
    }
  }

  const sock = socketPath || path.join(dataDir, "node.socket");
  const cfg = configPath || path.join(cfgDir, "config.json");
  const topo = topologyPath || path.join(cfgDir, "topology.json");
  normalizeCardanoConfigFileInPlace(cfg);
  if (netCfg.network !== "mainnet" && fs.existsSync(cfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfg, "utf8"));
      if (parsed?.LedgerDB?.Snapshots && typeof parsed.LedgerDB.Snapshots === "object") {
        parsed.LedgerDB.Snapshots.NumOfDiskSnapshots = 1;
        parsed.LedgerDB.Snapshots.SnapshotInterval = Math.max(
          86400,
          Number(parsed.LedgerDB.Snapshots.SnapshotInterval || 0)
        );
        writeFileIfChanged(cfg, `${JSON.stringify(parsed, null, 2)}\n`, 0o644);
      }
    } catch {
      // ignore non-JSON or unreadable config
    }
  }
  const args = [
    "run",
    "--topology",
    topo,
    "--database-path",
    dbDir,
    "--socket-path",
    sock,
    "--host-addr",
    "0.0.0.0",
    "--port",
    String(port),
    "--config",
    cfg,
  ];
  if (netCfg.network !== "mainnet") {
    args.push("+RTS", "-N2", "-c", "-F1.1", "-I2", "-A4m", `-M${rtsMaxHeap || "1536m"}`, "-RTS");
  }
  return {
    cmd: binPath,
    args,
    cwd: cfgDir,
    network: netCfg.network,
    socketPath: sock,
    configPath: cfg,
    topologyPath: topo,
    env: { PATH: process.env.PATH, HOME: dataDir },
    nicePriority: 10,
  };
}

/**
 * Phase 2 #1 — XRP Ledger Local `rippled` P2P Tracking Node (NuDB `online_delete=256`).
 */
export function buildRippledDaemonSpec({
  binPath,
  dataDir,
  rpcPort = 15005,
  peerPort = 51235,
  network = "mainnet",
} = {}) {
  fs.mkdirSync(path.join(dataDir, "db", "nudb"), { recursive: true });
  const isTestnet = String(network || "mainnet").toLowerCase().includes("test");
  const validatorsFile = path.join(dataDir, "validators-xrpl.txt");
  const cfgPath = path.join(dataDir, "rippled.cfg");

  const validatorsTxt = isTestnet
    ? `[validator_list_sites]
https://vl.altnet.rippletest.net

[validator_list_keys]
ED264807102805220DA0F312E71FC2C69E1552C9C5790F6C25E3729DEB573D5860
`
    : `[validator_list_sites]
https://vl.xrplf.org
https://vl.ripple.com

[validator_list_keys]
ED45D1840EE724BE327ABE9146503D5848EFD5F38B6D5FEDE71E80ACCE5E6E738B
ED2677ABFFD1B33AC6FBC3062B71F1E8397C1505E1C42C64D11AD1B28FF73F4734
`;

  const cfg = `# Auto-generated by Sovereign Mesh v3.0 (XRPL P2P Tracking Node, online_delete=256)
[server]
port_rpc_admin_local
port_peer

[port_rpc_admin_local]
port = ${rpcPort}
ip = 127.0.0.1
admin = 127.0.0.1
protocol = http

[port_peer]
port = ${peerPort}
ip = 0.0.0.0
protocol = peer

[node_size]
tiny

[node_db]
type=NuDB
path=${path.join(dataDir, "db", "nudb")}
online_delete=256
advisory_delete=0

[database_path]
${path.join(dataDir, "db")}

[ledger_history]
256

[fetch_depth]
256

[ips]
${isTestnet ? "s.altnet.rippletest.net 51235" : "r.ripple.com 51235\nzaphod.alloy.ee 51235"}

[validators_file]
${validatorsFile}

[rpc_startup]
{ "command": "log_level", "severity": "warning" }
`;

  writeFileIfChanged(validatorsFile, validatorsTxt);
  writeFileIfChanged(cfgPath, cfg);

  return {
    cmd: binPath,
    args: ["--conf", cfgPath],
    cwd: dataDir,
    cfgPath,
    validatorsFile,
    env: { PATH: process.env.PATH, HOME: dataDir, ...DEFAULT_SSL_ENV },
    nicePriority: 10,
  };
}

/**
 * Phase 2 #2 — Litecoin Core (`litecoind`) pruned P2P validating daemon (`-prune=550`).
 */
export function buildLitecoindDaemonSpec({
  binPath,
  dataDir,
  rpcPort = 19332,
  rpcUser = "mesh",
  rpcPass,
  network = "mainnet",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const args = [
    `-datadir=${dataDir}`,
    "-prune=550",
    "-dbcache=512",
    "-par=2",
    "-maxconnections=8",
    "-server=1",
    "-listen=0",
    "-txindex=0",
    "-disablewallet=1",
    "-rpcbind=127.0.0.1",
    "-rpcallowip=127.0.0.1",
    `-rpcport=${rpcPort}`,
    `-rpcuser=${rpcUser}`,
    `-rpcpassword=${rpcPass}`,
    "-printtoconsole=1",
  ];
  if (String(network || "mainnet").toLowerCase().includes("test")) args.unshift("-testnet");
  return {
    cmd: binPath,
    args,
    cwd: dataDir,
    env: { PATH: process.env.PATH, HOME: path.dirname(dataDir) },
    nicePriority: 15,
  };
}

/**
 * Phase 2 #3 — Dogecoin Core (`dogecoind`) pruned P2P validating daemon (`-prune=2200`).
 */
export function buildDogecoindDaemonSpec({
  binPath,
  dataDir,
  rpcPort = 22555,
  rpcUser = "mesh",
  rpcPass,
  network = "mainnet",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const args = [
    `-datadir=${dataDir}`,
    "-prune=2200",
    "-dbcache=512",
    "-par=2",
    "-maxconnections=8",
    "-server=1",
    "-listen=0",
    "-txindex=0",
    "-disablewallet=1",
    "-rpcbind=127.0.0.1",
    "-rpcallowip=127.0.0.1",
    `-rpcport=${rpcPort}`,
    `-rpcuser=${rpcUser}`,
    `-rpcpassword=${rpcPass}`,
    "-printtoconsole=1",
  ];
  if (String(network || "mainnet").toLowerCase().includes("test")) args.unshift("-testnet");
  return {
    cmd: binPath,
    args,
    cwd: dataDir,
    env: { PATH: process.env.PATH, HOME: path.dirname(dataDir) },
    nicePriority: 15,
  };
}

/**
 * Phase 2 #4 — Algorand (`algod`) non-archival Fast-Catchup daemon (`Archival: false`).
 */
export function buildAlgodDaemonSpec({
  binPath,
  dataDir,
  rpcPort = 18080,
  token = "",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgPath = path.join(dataDir, "config.json");
  writeFileIfChanged(
    cfgPath,
    JSON.stringify(
      {
        Version: 30,
        Archival: false,
        IsIndexerActive: false,
        EndpointAddress: `127.0.0.1:${rpcPort}`,
        EnableMetricReporting: false,
      },
      null,
      2
    )
  );
  if (token) {
    writeFileIfChanged(path.join(dataDir, "algod.token"), `${token}\n`, 0o600);
  }
  return {
    cmd: binPath,
    args: ["-d", dataDir],
    cwd: dataDir,
    cfgPath,
    env: { PATH: process.env.PATH, HOME: dataDir },
    nicePriority: 10,
  };
}

export const DEFAULT_DBSYNC_PREVIEW_MANIFEST_URL =
  "https://github.com/XRPLNick/evernode-sovereign-mesh/releases/download/v3.3.0/sovereign-mesh-dbsync-preview-v3.3.0-manifest.json";

export function readPostgresMasterPid(dbsyncDir) {
  try {
    const pidFile = path.join(dbsyncDir, "pgdata", "postmaster.pid");
    if (!fs.existsSync(pidFile)) return null;
    const pid = Number(fs.readFileSync(pidFile, "utf8").split("\n")[0].trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
      return pid;
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

/**
 * Initialize & start a local TLS-enabled PostgreSQL 16 server for Cardano DB-Sync (`cexplorer`).
 * Uses `ssl=on` (mandatory for midnight-node PgSslMode::Require) and `dynamic_shared_memory_type=mmap`
 * so parallel queries never exhaust Docker/Sashimono's 64 MB `/dev/shm` limit.
 */
export async function ensureLocalPostgresCexplorer({
  binsDir,
  dataDir,
  port = 15432,
  dbUser = "meshpg",
  dbPass,
  dbName = "cexplorer",
  tuning = "container",
  log = () => {},
} = {}) {
  const pgDataDir = path.join(dataDir, "pgdata");
  const runDir = path.join(dataDir, "pgrun");
  const sslDir = path.join(dataDir, "ssl");
  const logPath = path.join(dataDir, "postgres.log");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(sslDir, { recursive: true });
  try {
    fs.chmodSync(sslDir, 0o700);
  } catch {
    // ignore
  }

  const bin = (name) => {
    const p = path.join(binsDir, name);
    if (fs.existsSync(p)) return p;
    return name;
  };
  const baseEnv = {
    PATH: `${binsDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
    HOME: dataDir,
    ...DEFAULT_SSL_ENV,
  };

  const certPath = path.join(sslDir, "server.crt");
  const keyPath = path.join(sslDir, "server.key");
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    const opensslBin = fs.existsSync(path.join(binsDir, "pg-openssl"))
      ? path.join(binsDir, "pg-openssl")
      : "openssl";
    await runStreamingProcess(
      opensslBin,
      [
        "req",
        "-new",
        "-x509",
        "-days",
        "365",
        "-nodes",
        "-out",
        certPath,
        "-keyout",
        keyPath,
        "-subj",
        "/CN=127.0.0.1",
      ],
      { cwd: sslDir, env: baseEnv, timeout: 30000 }
    );
    fs.chmodSync(keyPath, 0o600);
    fs.chmodSync(certPath, 0o644);
  }

  if (!fs.existsSync(path.join(pgDataDir, "PG_VERSION"))) {
    fs.mkdirSync(pgDataDir, { recursive: true });
    try {
      fs.chmodSync(pgDataDir, 0o700);
    } catch {
      // ignore
    }
    const pwFile = path.join(dataDir, `.pgpw-${process.pid}`);
    fs.writeFileSync(pwFile, `${dbPass}\n`, { mode: 0o600 });
    try {
      log("info", `Initializing local PostgreSQL 16 data directory in ${pgDataDir}...`);
      await runStreamingProcess(
        bin("initdb"),
        [
          "-D",
          pgDataDir,
          "--username",
          dbUser,
          "--pwfile",
          pwFile,
          "--auth-local=trust",
          "--auth-host=scram-sha-256",
          "--encoding=UTF8",
          "--locale=C",
        ],
        { cwd: dataDir, env: baseEnv, timeout: 120000 }
      );
    } finally {
      fs.rmSync(pwFile, { force: true });
    }
  }

  const fastBuild = tuning === "fast-build";
  const pgConf = `listen_addresses = '127.0.0.1'
port = ${port}
unix_socket_directories = '${runDir}'
max_connections = 48
ssl = on
ssl_cert_file = '${certPath}'
ssl_key_file = '${keyPath}'
dynamic_shared_memory_type = mmap
max_parallel_workers_per_gather = ${fastBuild ? 4 : 0}
shared_buffers = ${fastBuild ? "4GB" : "128MB"}
work_mem = ${fastBuild ? "128MB" : "8MB"}
maintenance_work_mem = ${fastBuild ? "2GB" : "64MB"}
max_wal_size = ${fastBuild ? "8GB" : "512MB"}
checkpoint_timeout = ${fastBuild ? "30min" : "10min"}
fsync = ${fastBuild ? "off" : "on"}
synchronous_commit = ${fastBuild ? "off" : "on"}
full_page_writes = ${fastBuild ? "off" : "on"}
autovacuum = on
logging_collector = off
`;
  const pgHba = `local all all trust
hostssl all all 127.0.0.1/32 scram-sha-256
host all all 127.0.0.1/32 scram-sha-256
`;
  writeFileIfChanged(path.join(pgDataDir, "postgresql.conf"), pgConf, 0o600);
  writeFileIfChanged(path.join(pgDataDir, "pg_hba.conf"), pgHba, 0o600);

  if (!readPostgresMasterPid(dataDir)) {
    fs.rmSync(path.join(pgDataDir, "postmaster.pid"), { force: true });
    log("info", `Starting local PostgreSQL 16 (127.0.0.1:${port}, ssl=on, dsm=mmap, tuning=${tuning})...`);
    await runStreamingProcess(
      bin("pg_ctl"),
      ["-D", pgDataDir, "-l", logPath, "-w", "-t", "60", "start"],
      { cwd: dataDir, env: baseEnv, timeout: 90000 }
    );
  }

  const psqlEnv = { ...baseEnv, PGPASSWORD: dbPass, PGSSLMODE: "require" };
  const existsOut = await runStreamingProcess(
    bin("psql"),
    [
      "-h",
      "127.0.0.1",
      "-p",
      String(port),
      "-U",
      dbUser,
      "-d",
      "postgres",
      "-tAc",
      `SELECT 1 FROM pg_database WHERE datname='${dbName.replace(/'/g, "")}'`,
    ],
    { cwd: dataDir, env: psqlEnv, timeout: 30000 }
  );
  if (existsOut.stdout.trim() !== "1") {
    log("info", `Creating local PostgreSQL database '${dbName}'...`);
    await runStreamingProcess(
      bin("psql"),
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(port),
        "-U",
        dbUser,
        "-d",
        "postgres",
        "-c",
        `CREATE DATABASE "${dbName.replace(/"/g, "")}";`,
      ],
      { cwd: dataDir, env: psqlEnv, timeout: 30000 }
    );
  }

  await runStreamingProcess(
    bin("psql"),
    ["-h", "127.0.0.1", "-p", String(port), "-U", dbUser, "-d", dbName, "-tAc", "SELECT 1"],
    { cwd: dataDir, env: psqlEnv, timeout: 15000 }
  );

  return {
    running: true,
    pid: readPostgresMasterPid(dataDir),
    port,
    dbName,
    dbUser,
    dsn: `postgres://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPass)}@127.0.0.1:${port}/${dbName}`,
  };
}

export async function stopLocalPostgres({ binsDir, dataDir, log = () => {} } = {}) {
  const pgDataDir = path.join(dataDir, "pgdata");
  if (!readPostgresMasterPid(dataDir)) return false;
  const pgCtl = fs.existsSync(path.join(binsDir, "pg_ctl")) ? path.join(binsDir, "pg_ctl") : "pg_ctl";
  try {
    await runStreamingProcess(pgCtl, ["-D", pgDataDir, "-m", "fast", "-w", "-t", "30", "stop"], {
      cwd: dataDir,
      env: { PATH: `${binsDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`, HOME: dataDir },
      timeout: 40000,
    });
    log("info", "Stopped local PostgreSQL 16 cleanly");
    return true;
  } catch (err) {
    log("warn", `Failed stopping PostgreSQL cleanly: ${err.message}`);
    return false;
  }
}

export async function queryLocalDbSyncMaxBlock({
  binsDir,
  dataDir,
  port = 15432,
  dbUser = "meshpg",
  dbPass,
  dbName = "cexplorer",
} = {}) {
  if (!readPostgresMasterPid(dataDir)) return { ok: false, blockNo: 0 };
  const psql = fs.existsSync(path.join(binsDir, "psql")) ? path.join(binsDir, "psql") : "psql";
  try {
    const res = await runStreamingProcess(
      psql,
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(port),
        "-U",
        dbUser,
        "-d",
        dbName,
        "-tAc",
        "SELECT COALESCE(MAX(block_no), 0) FROM block;",
      ],
      {
        cwd: dataDir,
        env: {
          PATH: `${binsDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
          HOME: dataDir,
          PGPASSWORD: dbPass,
          PGSSLMODE: "require",
        },
        timeout: 10000,
      }
    );
    const blockNo = Number(res.stdout.trim() || 0);
    return { ok: Number.isFinite(blockNo) && blockNo > 0, blockNo: Number.isFinite(blockNo) ? blockNo : 0 };
  } catch {
    return { ok: false, blockNo: 0 };
  }
}

/**
 * Bootstrap local Cardano DB-Sync (`cexplorer` PostgreSQL + `lstate` ledger state + optional Midnight pre-tip paritydb)
 * from a SHA-256-verified split-chunk release manifest, keeping peak disk usage minimal by cleaning temporary archives
 * immediately after extraction and restore.
 */
export async function bootstrapCardanoDbSyncSnapshot({
  binsDir,
  dbsyncDir,
  pgPort = 15432,
  dbUser = "meshpg",
  dbPass,
  dbName = "cexplorer",
  manifestUrl = DEFAULT_DBSYNC_PREVIEW_MANIFEST_URL,
  midnightDataDir = "",
  downloadFn = downloadStreamToFile,
  log = () => {},
} = {}) {
  fs.mkdirSync(dbsyncDir, { recursive: true });
  const markerPath = path.join(dbsyncDir, "dbsync-snapshot-bootstrapped.json");
  if (fs.existsSync(markerPath)) {
    const cur = await queryLocalDbSyncMaxBlock({ binsDir, dataDir: dbsyncDir, port: pgPort, dbUser, dbPass, dbName });
    if (cur.ok && cur.blockNo > 1000) {
      return { alreadyBootstrapped: true, blockNo: cur.blockNo };
    }
  }

  if (!manifestUrl) {
    return { skipped: true, reason: "no_manifest_url" };
  }

  log("info", `Fetching Cardano DB-Sync snapshot manifest: ${manifestUrl}`);
  const manifestRes = await fetch(manifestUrl, { signal: AbortSignal.timeout(30000) });
  if (!manifestRes.ok) {
    throw new Error(`Failed fetching DB-Sync manifest HTTP ${manifestRes.status}: ${manifestUrl}`);
  }
  const manifest = await manifestRes.json();
  const parts = Array.isArray(manifest?.parts) ? manifest.parts : [];
  if (parts.length === 0) {
    throw new Error(`DB-Sync manifest contains no snapshot parts: ${manifestUrl}`);
  }

  const tmpDir = path.join(dbsyncDir, "tmp-snapshot-parts");
  const extractDir = path.join(dbsyncDir, "tmp-snapshot-extract");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    const partPaths = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const dest = path.join(tmpDir, part.filename || `part-${String(i).padStart(2, "0")}`);
      log("info", `Downloading DB-Sync snapshot part ${i + 1}/${parts.length}: ${part.filename || part.url}`);
      await downloadFn({
        url: part.url,
        destPath: dest,
        expectedSha256: String(part.sha256 || "").trim().toLowerCase(),
        timeoutMs: 1800000,
      });
      partPaths.push(dest);
    }

    log("info", `Streaming & extracting ${partPaths.length} verified DB-Sync snapshot part(s) into ${extractDir}...`);
    await runStreamingProcess(
      "/bin/sh",
      ["-c", 'OUT="$1"; shift; cat "$@" | tar -xzf - -C "$OUT"', "_", extractDir, ...partPaths],
      { cwd: dbsyncDir, env: process.env, timeout: 1800000 }
    );
    fs.rmSync(tmpDir, { recursive: true, force: true });

    const dumpPath = path.join(extractDir, "cexplorer.dump");
    if (!fs.existsSync(dumpPath)) {
      throw new Error(`Snapshot archive missing cexplorer.dump in ${extractDir}`);
    }

    const baseEnv = {
      PATH: `${binsDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
      HOME: dbsyncDir,
      PGPASSWORD: dbPass,
      PGSSLMODE: "require",
      ...DEFAULT_SSL_ENV,
    };
    const pgRestore = fs.existsSync(path.join(binsDir, "pg_restore")) ? path.join(binsDir, "pg_restore") : "pg_restore";
    const psql = fs.existsSync(path.join(binsDir, "psql")) ? path.join(binsDir, "psql") : "psql";

    log("info", `Restoring cexplorer PostgreSQL snapshot via pg_restore (--jobs=2)...`);
    await runStreamingProcess(
      pgRestore,
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(pgPort),
        "-U",
        dbUser,
        "-d",
        dbName,
        "--no-owner",
        "--no-privileges",
        "--clean",
        "--if-exists",
        "--jobs=2",
        dumpPath,
      ],
      { cwd: dbsyncDir, env: baseEnv, timeout: 3600000 }
    ).catch(async (err) => {
      // pg_restore returns non-zero on harmless schema warnings (e.g. DROP IF EXISTS notices); verify block count!
      const check = await queryLocalDbSyncMaxBlock({ binsDir, dataDir: dbsyncDir, port: pgPort, dbUser, dbPass, dbName });
      if (check.ok && check.blockNo > 1000) {
        log("warn", `pg_restore exited with non-fatal warnings (verified block_no=${check.blockNo}): ${err.message.slice(0, 200)}`);
        return;
      }
      throw err;
    });
    fs.rmSync(dumpPath, { force: true });

    // Place matching cardano-db-sync ledger state files (`lstate/`)
    const srcLstate = path.join(extractDir, "lstate");
    const dstLstate = path.join(dbsyncDir, "lstate");
    if (fs.existsSync(srcLstate)) {
      fs.rmSync(dstLstate, { recursive: true, force: true });
      fs.renameSync(srcLstate, dstLstate);
    }

    // Place optional pre-tip Midnight ParityDB checkpoint via zero-copy rename (avoids doubling 61 GiB on disk)
    const srcMidnight = path.join(extractDir, "midnight-paritydb");
    if (midnightDataDir && fs.existsSync(srcMidnight) && !fs.existsSync(path.join(midnightDataDir, "chains"))) {
      fs.mkdirSync(midnightDataDir, { recursive: true });
      for (const entry of fs.readdirSync(srcMidnight)) {
        const srcEntry = path.join(srcMidnight, entry);
        const dstEntry = path.join(midnightDataDir, entry);
        fs.rmSync(dstEntry, { recursive: true, force: true });
        fs.renameSync(srcEntry, dstEntry);
      }
      log("info", `Staged optional pre-tip Midnight ParityDB checkpoint into ${midnightDataDir}`);
    }

    // Apply Midnight's recommended planner tuning on hot cardano-db-sync tables
    const tuneSql = [
      "ALTER TABLE IF EXISTS block SET (autovacuum_analyze_scale_factor = 0.01);",
      "ALTER TABLE IF EXISTS tx SET (autovacuum_analyze_scale_factor = 0.01);",
      "ALTER TABLE IF EXISTS tx_out SET (autovacuum_analyze_scale_factor = 0.01);",
      "ALTER TABLE IF EXISTS tx_in SET (autovacuum_analyze_scale_factor = 0.01);",
      "ALTER TABLE IF EXISTS ma_tx_out SET (autovacuum_analyze_scale_factor = 0.01);",
      "ALTER TABLE IF EXISTS datum SET (autovacuum_analyze_scale_factor = 0.01);",
      "ANALYZE;",
    ].join(" ");
    await runStreamingProcess(
      psql,
      ["-h", "127.0.0.1", "-p", String(pgPort), "-U", dbUser, "-d", dbName, "-c", tuneSql],
      { cwd: dbsyncDir, env: baseEnv, timeout: 600000 }
    );

    const check = await queryLocalDbSyncMaxBlock({ binsDir, dataDir: dbsyncDir, port: pgPort, dbUser, dbPass, dbName });
    writeFileIfChanged(
      markerPath,
      JSON.stringify(
        {
          bootstrappedAt: new Date().toISOString(),
          manifestUrl,
          cardanoMaxBlockNo: check.blockNo,
          manifestVersion: manifest.version || "v3.3.0",
        },
        null,
        2
      )
    );
    log("info", `Cardano DB-Sync snapshot restored cleanly (cexplorer max block_no=${check.blockNo})`);
    return { restored: true, blockNo: check.blockNo };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

/**
 * Phase 1.5C — Cardano DB-Sync (`cardano-db-sync 13.8.0.0`) feeding local PostgreSQL `cexplorer`
 * directly from local `cardano-node 11.1.3`'s Unix domain socket.
 */
export function buildCardanoDbSyncSpec({
  binPath,
  schemaDir = "",
  cardanoConfigPath,
  socketPath,
  dbsyncDir,
  pgPort = 15432,
  dbUser = "meshpg",
  dbPass,
  dbName = "cexplorer",
  network = "preview",
  rtsMaxHeap = "1536m",
  rtsCores = 2,
} = {}) {
  fs.mkdirSync(dbsyncDir, { recursive: true });
  const lstateDir = path.join(dbsyncDir, "lstate");
  fs.mkdirSync(lstateDir, { recursive: true });

  let resolvedSchemaDir = schemaDir;
  if (!resolvedSchemaDir || !fs.existsSync(resolvedSchemaDir)) {
    for (const cand of [
      path.join(path.dirname(binPath || ""), "cardano-dbsync-schema"),
      "/contract/sovereign-mesh/bin/cardano-dbsync-schema",
    ]) {
      if (cand && fs.existsSync(cand)) {
        resolvedSchemaDir = cand;
        break;
      }
    }
  }

  const netCap = String(network || "preview").trim().toLowerCase();
  const networkName = netCap === "mainnet" ? "Mainnet" : netCap === "preprod" ? "Preprod" : "Preview";
  const cfgPath = path.join(dbsyncDir, "db-sync-config.json");
  const dbSyncCfg = {
    NetworkName: networkName,
    EnableLogging: true,
    EnableLogMetrics: false,
    NodeConfigFile: cardanoConfigPath,
    minSeverity: "Info",
    TurnOnLogMetrics: false,
    TurnOnLogging: true,
    defaultBackends: ["KatipBK"],
    defaultScribes: [["StdoutSK", "stdout"]],
    setupBackends: ["KatipBK"],
    setupScribes: [
      {
        scFormat: "ScText",
        scKind: "StdoutSK",
        scName: "stdout",
        scRotation: null,
      },
    ],
    options: {
      mapBackends: {},
      mapSubtrace: {},
    },
  };
  writeFileIfChanged(cfgPath, JSON.stringify(dbSyncCfg, null, 2));

  const pgpassPath = path.join(dbsyncDir, "pgpass");
  writeFileIfChanged(pgpassPath, `127.0.0.1:${pgPort}:${dbName}:${dbUser}:${dbPass}\n`, 0o600);

  return {
    cmd: binPath,
    args: [
      "+RTS",
      `-N${Math.max(1, Number(rtsCores || 2))}`,
      "-c",
      "-F1.1",
      "-I2",
      "-A4m",
      `-M${rtsMaxHeap}`,
      "-RTS",
      "--disable-cache",
      "--config",
      cfgPath,
      "--socket-path",
      socketPath,
      "--state-dir",
      lstateDir,
      "--schema-dir",
      resolvedSchemaDir,
    ],
    cwd: dbsyncDir,
    cfgPath,
    pgpassPath,
    env: {
      PATH: `${path.dirname(binPath || "")}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
      HOME: dbsyncDir,
      PGPASSFILE: pgpassPath,
      PGSSLMODE: "require",
      ...DEFAULT_SSL_ENV,
    },
    nicePriority: 10,
  };
}
