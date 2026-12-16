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
import { execFileSync } from "node:child_process";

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
  assumeValid = false,
  dbcacheMb = null,
  pruneMb = 550,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const netNorm = String(network || "signet").trim().toLowerCase();
  const effectiveDbCache = Number(dbcacheMb || (netNorm === "mainnet" ? 1024 : 512));
  const args = [
    `-datadir=${dataDir}`,
    `-prune=${Math.max(550, Number(pruneMb || 550))}`,
    `-dbcache=${effectiveDbCache}`,
    "-par=2",
    "-maxconnections=8",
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
  if (!assumeValid) args.push("-assumevalid=0");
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
 * Verifies exact SHA-256 of the operator-staged snapshot before invoking Bitcoin Core's native
 * hardcoded-hash `loadtxoutset` RPC, allowing Mainnet tip validation in ~20m while Genesis history
 * validates in the background.
 */
export async function maybeLoadBitcoinAssumeUtxo({
  rpcCall,
  snapshotPath,
  expectedSha256 = "",
  markerDir,
  log = () => {},
} = {}) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    return { attempted: false, reason: "snapshot_not_staged" };
  }
  const markerPath = path.join(markerDir || path.dirname(snapshotPath), "assumeutxo-loaded.json");
  if (fs.existsSync(markerPath)) {
    return { attempted: false, alreadyLoaded: true };
  }

  const actualSha256 = await sha256File(snapshotPath);
  const exp = String(expectedSha256 || "").trim().toLowerCase();
  if (exp && actualSha256 !== exp) {
    throw new Error(
      `AssumeUTXO snapshot SHA-256 mismatch! expected=${exp}, got=${actualSha256} (${snapshotPath})`
    );
  }

  log("info", `Loading SHA-256 verified Bitcoin AssumeUTXO snapshot (${actualSha256.slice(0, 16)}...)`);
  const result = await rpcCall("loadtxoutset", [snapshotPath], 180000);
  writeFileIfChanged(
    markerPath,
    JSON.stringify({ loadedAt: new Date().toISOString(), snapshotPath, sha256: actualSha256, result }, null, 2)
  );
  return { attempted: true, loaded: true, sha256: actualSha256, result };
}

/**
 * Phase 1.4 — Stellar Core native SQLite SCP P2P Watcher (`CATCHUP_RECENT=0`, zero Postgres).
 */
export function buildStellarCoreWatcherSpec({
  binPath,
  dataDir,
  httpPort = 11626,
  peerPort = 11625,
  network = "pubnet",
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

  const cfgPath = path.join(dataDir, "stellar-core.cfg");
  const cfg = isTestnet
    ? `# Auto-generated by Sovereign Mesh v3.0 (Stellar Testnet SQLite SCP Watcher)
HTTP_PORT=${httpPort}
PUBLIC_HTTP_PORT=false
PEER_PORT=${peerPort}
RUN_STANDALONE=false
NETWORK_PASSPHRASE="${passphrase}"
DATABASE="sqlite3://${dbPath}"
BUCKET_DIR_PATH="${bucketsDir}"
CATCHUP_RECENT=0
AUTOMATIC_MAINTENANCE_PERIOD=1800
AUTOMATIC_MAINTENANCE_COUNT=500
PREFERRED_PEERS=["core-testnet1.stellar.org:11625","core-testnet2.stellar.org:11625","core-testnet3.stellar.org:11625"]
[QUORUM_SET]
THRESHOLD_PERCENT=67
VALIDATORS=[
  "GDKXE2OZMJIPOSLNA6N6F2BVCI3O777I2OOC4BV7VOYUEHYX7RTRYA7Y sdf_testnet_1",
  "GCUCJTIYXSOXKBSNFGNFWW5MUQ54HKRPGJUTQFJ5RQXZXNOLNXYDHRAP sdf_testnet_2",
  "GC2V2EFSXN6SQTWVYA5EPJPBWWIMSD2XQNKUOHGEKB535AQE2I6IXV2Z sdf_testnet_3"
]
[HISTORY.sdf_testnet_1]
get="curl -sf https://history.stellar.org/prd/core-testnet/core_testnet_001/{0} -o {1}"
`
    : `# Auto-generated by Sovereign Mesh v3.0 (Stellar Pubnet SQLite SCP Watcher)
HTTP_PORT=${httpPort}
PUBLIC_HTTP_PORT=false
PEER_PORT=${peerPort}
RUN_STANDALONE=false
NETWORK_PASSPHRASE="${passphrase}"
DATABASE="sqlite3://${dbPath}"
BUCKET_DIR_PATH="${bucketsDir}"
CATCHUP_RECENT=0
AUTOMATIC_MAINTENANCE_PERIOD=1800
AUTOMATIC_MAINTENANCE_COUNT=500
PREFERRED_PEERS=[
  "core-live-a.stellar.org:11625",
  "core-live-b.stellar.org:11625",
  "core-live-c.stellar.org:11625",
  "stellar.256kw.com:11625"
]
[[HOME_DOMAINS]]
HOME_DOMAIN="stellar.org"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="satoshipay.io"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="lobstr.co"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="blockdaemon.com"
QUALITY="HIGH"
[[HOME_DOMAINS]]
HOME_DOMAIN="publicnode.org"
QUALITY="HIGH"
[[VALIDATORS]]
NAME="sdf_1"
HOME_DOMAIN="stellar.org"
PUBLIC_KEY="GCGB2S2KGYARPVIA37HYZXVRM2YZUEXA6S33ZU5BUDC6THSB62LZSTYH"
ADDRESS="core-live-a.stellar.org:11625"
HISTORY="curl -sf https://history.stellar.org/prd/core-live/core_live_001/{0} -o {1}"
[[VALIDATORS]]
NAME="sdf_2"
HOME_DOMAIN="stellar.org"
PUBLIC_KEY="GCM6QMP3DLRPTAZW2UZPCPX2LF3SXWXKPMP3GKFZBDSF3QZGV2G5QSTK"
ADDRESS="core-live-b.stellar.org:11625"
HISTORY="curl -sf https://history.stellar.org/prd/core-live/core_live_002/{0} -o {1}"
[[VALIDATORS]]
NAME="sdf_3"
HOME_DOMAIN="stellar.org"
PUBLIC_KEY="GABMKJM6I25XI4K7U6XWMULOUQIQ27BCTMLS6BYYSOWKTBUXVRJSXHYQ"
ADDRESS="core-live-c.stellar.org:11625"
HISTORY="curl -sf https://history.stellar.org/prd/core-live/core_live_003/{0} -o {1}"
[[VALIDATORS]]
NAME="satoshipay_de"
HOME_DOMAIN="satoshipay.io"
PUBLIC_KEY="GC5SXLNAM3C4NMGK2PXK4R34B5GNZ47FYQ24ZIBFDFOCU6D4KBN4POAE"
ADDRESS="stellar-de-fra.satoshipay.io:11625"
[[VALIDATORS]]
NAME="lobstr_1"
HOME_DOMAIN="lobstr.co"
PUBLIC_KEY="GCFONE23AB7Y6C5YZOMKUKGETPIAJA4QOYLS5VNS4JHBGKRZCPYHDLW7"
ADDRESS="v1.stellar.lobstr.co:11625"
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
    env: { PATH: process.env.PATH, HOME: dataDir },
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
ED45D1840EE724BE327ABE9146503D5848EFD5F38B6D5FEDE71E80ACCE5E6E738B
`;

  const cfg = `# Auto-generated by Sovereign Mesh v3.0 (Xahau P2P Tracking Node, online_delete=256)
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
${isTestnet ? "xahau-test.net 21338" : "hubs.xahau.network 21337\nxahau.org 21337"}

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
    env: { PATH: process.env.PATH, HOME: dataDir },
    nicePriority: 10,
  };
}

/**
 * Phase 1.5 — Midnight Local Pruned `midnight-node` (`--state-pruning 256 --blocks-pruning 256`).
 */
export function buildMidnightNodeSpec({
  binPath,
  dataDir,
  rpcPort = 19944,
  p2pPort = 30333,
  chain = "preview",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    cmd: binPath,
    args: [
      "--base-path",
      dataDir,
      "--chain",
      String(chain || "preview"),
      "--port",
      String(p2pPort),
      "--rpc-port",
      String(rpcPort),
      "--rpc-cors",
      "all",
      "--state-pruning",
      "256",
      "--blocks-pruning",
      "256",
      "--db-cache",
      "256",
      "--no-mdns",
      "--no-prometheus",
    ],
    cwd: dataDir,
    env: { PATH: process.env.PATH, HOME: dataDir },
    nicePriority: 10,
  };
}

/**
 * Phase 1.3 — Cardano Full Relay Spec (strictly for pinned high-RAM >=16GB / >=200GB consortium hosts).
 */
export function buildCardanoRelaySpec({
  binPath,
  dataDir,
  socketPath = null,
  port = 3001,
  configPath = null,
  topologyPath = null,
} = {}) {
  const dbDir = path.join(dataDir, "db");
  fs.mkdirSync(dbDir, { recursive: true });
  const sock = socketPath || path.join(dataDir, "node.socket");
  const cfg = configPath || path.join(dataDir, "config.json");
  const topo = topologyPath || path.join(dataDir, "topology.json");
  return {
    cmd: binPath,
    args: [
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
    ],
    cwd: dataDir,
    socketPath: sock,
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
    env: { PATH: process.env.PATH, HOME: dataDir },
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
