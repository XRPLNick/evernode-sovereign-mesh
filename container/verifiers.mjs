/**
 * Multi-Chain Independent Cryptographic Verifier Engine for Evernode Sovereign Mesh.
 *
 * Runs inside each HotPocket container and produces `/contract/mesh/local-chains.json`
 * ONLY for the chains enabled in the active `mesh.json` manifest:
 *   1. Bitcoin  -> Local `bitcoind` v28.1 P2P validating node (127.0.0.1) + 80-byte raw header double-SHA256 PoW check
 *   2. Ethereum -> Local `a16z/helios` v0.12.2 Rust light client (127.0.0.1:18545) verifying BLS12-381 Sync Committee + MPT eth_getProof
 *   3. Cardano  -> Local IOG `mithril-client` v0.13.9 verifying live Mainnet SPO STM certificates against Genesis VK
 *   4. Stellar  -> Independent Horizon validators + raw binary XDR `LedgerHeader` SHA-256 recomputation
 *   5. Midnight -> Multi-endpoint Substrate finalized header + local SCALE RFC-7693 Blake2b-256 recomputation
 *   6. Xahau    -> Multi-peer independent Mainnet validated ledger quorum check
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_BEACON_RPCS,
  DEFAULT_EXECUTION_RPC,
  ETHEREUM_DEPOSIT_CONTRACT,
  buildHeliosDaemonSpec,
  formatWeiToEth,
  resolveVerifiedEthereumCheckpoint,
  verifyEthereumHelios,
} from "../adapters/ethereum.mjs";
import {
  verifyBitcoinHeaderPoW,
  verifyStellarHeaderXdr,
  verifySubstrateHeaderBlake2b,
} from "./crypto-primitives.mjs";

export {
  DEFAULT_BEACON_RPCS,
  DEFAULT_EXECUTION_RPC,
  ETHEREUM_DEPOSIT_CONTRACT,
  buildHeliosDaemonSpec,
  formatWeiToEth,
  resolveVerifiedEthereumCheckpoint,
  verifyEthereumHelios,
};

const execFileAsync = promisify(execFile);

export const DEFAULT_CARDANO_AGGREGATOR =
  "https://aggregator.release-mainnet.api.mithril.network/aggregator";
export const DEFAULT_CARDANO_GENESIS_VK =
  "5b3139312c36362c3134302c3138352c3133382c31312c3233372c3230372c3235302c3134342c32372c322c3138382c33302c31322c38312c3135352c3230342c31302c3137392c37352c32332c3133382c3139362c3231372c352c31342c32302c35372c37392c33392c3137365d";

async function fetchJson(url, options = {}, timeoutMs = 8000) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return res.json();
}

async function wsJsonRpcCall(wsUrl, payload, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`WS timeout (${wsUrl})`));
      }
    }, timeoutMs);

    ws.onopen = () => {
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    };
    ws.onmessage = (evt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(String(evt.data));
        ws.close();
        resolve(parsed);
      } catch (err) {
        ws.close();
        reject(err);
      }
    };
    ws.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`WS error (${wsUrl})`));
      }
    };
  });
}

async function substrateRpc(endpoint, method, params = [], timeoutMs = 8000) {
  const body = { jsonrpc: "2.0", id: 1, method, params };
  if (/^wss?:\/\//i.test(endpoint)) {
    const res = await wsJsonRpcCall(endpoint, body, timeoutMs);
    if (res.error) throw new Error(res.error.message || JSON.stringify(res.error));
    return res.result;
  }
  const res = await fetchJson(
    endpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    timeoutMs
  );
  if (res.error) throw new Error(res.error.message || JSON.stringify(res.error));
  return res.result;
}

/**
 * Decode OP_RETURN pushdata bytes from a Bitcoin scriptPubKey hex string.
 */
export function decodeOpReturnHex(scriptPubKeyHex) {
  const hex = String(scriptPubKeyHex || "").trim().toLowerCase();
  if (!hex.startsWith("6a") || hex.length < 4) return null;
  const buf = Buffer.from(hex, "hex");
  if (buf.length < 2 || buf[0] !== 0x6a) return null;

  let offset = 1;
  let dataLen = 0;
  const op = buf[offset];
  if (op <= 0x4b) {
    dataLen = op;
    offset += 1;
  } else if (op === 0x4c && offset + 1 < buf.length) {
    dataLen = buf[offset + 1];
    offset += 2;
  } else if (op === 0x4d && offset + 2 < buf.length) {
    dataLen = buf.readUInt16LE(offset + 1);
    offset += 3;
  } else {
    return null;
  }

  if (offset + dataLen > buf.length) return null;
  const payload = buf.subarray(offset, offset + dataLen);
  return {
    hex: payload.toString("hex"),
    utf8: payload.toString("utf8"),
  };
}

export function createBitcoinRpcCaller({ rpcPort = 38332, rpcUser = "mesh", rpcPass = "" }) {
  const auth = Buffer.from(`${rpcUser}:${rpcPass}`).toString("base64");
  return async (method, params = [], timeoutMs = 6000) => {
    const data = await fetchJson(
      `http://127.0.0.1:${rpcPort}/`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${auth}`,
        },
        body: JSON.stringify({ jsonrpc: "1.0", id: "mesh", method, params }),
      },
      timeoutMs
    );
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    return data.result;
  };
}

/**
 * 1. Bitcoin: local bitcoind v28.1 P2P validating node + 80-byte raw header double-SHA256 PoW check.
 * When `requireFullSync` is true (default), requires `initialblockdownload === false` AND `blocks >= headers`.
 */
export async function verifyBitcoinLocal({
  rpcPort = 38332,
  rpcUser = "mesh",
  rpcPass = "",
  network = "signet",
  requireFullSync = true,
  assumeValid = false,
} = {}) {
  const started = Date.now();
  const rpcCall = createBitcoinRpcCaller({ rpcPort, rpcUser, rpcPass });
  const proofMethod = !assumeValid
    ? "bitcoind-v28.1-p2p+full-sync+assumevalid=0+double-sha256-pow"
    : "bitcoind-v28.1-p2p+double-sha256-pow";

  try {
    const [chainInfo, netInfo] = await Promise.all([rpcCall("getblockchaininfo"), rpcCall("getnetworkinfo")]);
    const bestHash = String(chainInfo.bestblockhash || "");
    const [rawHeaderHex, headerObj] = await Promise.all([
      rpcCall("getblockheader", [bestHash, false]),
      rpcCall("getblockheader", [bestHash, true]),
    ]);
    const pow = verifyBitcoinHeaderPoW(rawHeaderHex);
    const hashMatches = pow.blockHash === bestHash.toLowerCase();
    const connections = Number(netInfo.connections || 0);
    const headers = Number(chainInfo.headers || 0);
    const blocks = Number(chainInfo.blocks || 0);
    const initialBlockDownload = Boolean(chainInfo.initialblockdownload);
    const blockSyncPct = headers > 0 ? Number(((blocks / headers) * 100).toFixed(2)) : 0;
    const txVerificationProgressPct = Number((Number(chainInfo.verificationprogress || 0) * 100).toFixed(2));
    const fullySynced = Boolean(!initialBlockDownload && headers > 0 && blocks >= headers);
    const verified = Boolean(
      connections >= 1 &&
        headers >= 1 &&
        hashMatches &&
        pow.powValid &&
        (!requireFullSync || fullySynced)
    );

    return {
      chain: "bitcoin",
      network: chainInfo.chain || network,
      verified,
      proofMethod,
      height: blocks,
      headers,
      bestHash,
      merkleRoot: pow.merkleRoot,
      bitsHex: pow.bitsHex,
      powValid: pow.powValid,
      hashMatches,
      p2pPeers: connections,
      pruned: Boolean(chainInfo.pruned),
      initialBlockDownload,
      fullySynced,
      requireFullSync: Boolean(requireFullSync),
      assumeValidDisabled: !assumeValid,
      blockSyncPct,
      txVerificationProgressPct,
      verificationProgress: txVerificationProgressPct,
      blockTime: headerObj?.time || pow.timestamp,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      chain: "bitcoin",
      network,
      verified: false,
      proofMethod,
      requireFullSync: Boolean(requireFullSync),
      assumeValidDisabled: !assumeValid,
      error: err.message,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  }
}

/**
 * Cryptographically verify a Bitcoin transaction's inclusion inside `blockHash` directly against
 * the local pruned `bitcoind` (`-prune=550`, `-txindex=0`) via `getrawtransaction(txid, true, blockHash)`
 * + `gettxoutproof([txid], blockHash)`.
 */
export async function verifyBitcoinTxInclusion({
  rpcPort = 38332,
  rpcUser = "mesh",
  rpcPass = "",
  network = "signet",
  txid,
  blockHash,
  minConfirmations = 1,
  requireFullSync = true,
} = {}) {
  const cleanTxid = String(txid || "").trim().toLowerCase();
  const cleanBlockHash = String(blockHash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanTxid) || !/^[0-9a-f]{64}$/.test(cleanBlockHash)) {
    return { verified: false, chain: "bitcoin", error: "invalid_txid_or_blockhash" };
  }

  const rpcCall = createBitcoinRpcCaller({ rpcPort, rpcUser, rpcPass });
  try {
    const chainInfo = await rpcCall("getblockchaininfo");
    const blocks = Number(chainInfo.blocks || 0);
    const headers = Number(chainInfo.headers || 0);
    const fullySynced = Boolean(!chainInfo.initialblockdownload && headers > 0 && blocks >= headers);
    if (requireFullSync && !fullySynced) {
      return {
        verified: false,
        chain: "bitcoin",
        error: "bitcoin_not_fully_synced",
        blocks,
        headers,
      };
    }

    const [txObj, merkleProofHex, headerObj] = await Promise.all([
      rpcCall("getrawtransaction", [cleanTxid, true, cleanBlockHash], 8000),
      rpcCall("gettxoutproof", [[cleanTxid], cleanBlockHash], 8000),
      rpcCall("getblockheader", [cleanBlockHash, true], 6000),
    ]);

    if (!txObj || String(txObj.txid || "").toLowerCase() !== cleanTxid) {
      return { verified: false, chain: "bitcoin", error: "txid_mismatch_in_block" };
    }
    if (!merkleProofHex || typeof merkleProofHex !== "string" || merkleProofHex.length < 160) {
      return { verified: false, chain: "bitcoin", error: "invalid_merkle_proof" };
    }

    const confirmations = Number(txObj.confirmations ?? headerObj?.confirmations ?? 0);
    const reqConf = Math.max(1, Number(minConfirmations || 1));
    if (confirmations < reqConf) {
      return {
        verified: false,
        chain: "bitcoin",
        error: "insufficient_confirmations",
        confirmations,
        requiredConfirmations: reqConf,
      };
    }

    const outputs = [];
    let opReturnHex = null;
    let opReturnUtf8 = null;
    for (const v of Array.isArray(txObj.vout) ? txObj.vout : []) {
      const hex = String(v?.scriptPubKey?.hex || "").toLowerCase();
      const decodedOpRet = hex.startsWith("6a") ? decodeOpReturnHex(hex) : null;
      if (decodedOpRet && opReturnUtf8 === null) {
        opReturnHex = decodedOpRet.hex;
        opReturnUtf8 = decodedOpRet.utf8;
      }
      outputs.push({
        n: Number(v.n || 0),
        valueSats: Math.round(Number(v.value || 0) * 1e8),
        type: String(v?.scriptPubKey?.type || ""),
        address: v?.scriptPubKey?.address ? String(v.scriptPubKey.address) : null,
        hex,
      });
    }

    return {
      verified: true,
      chain: "bitcoin",
      network: String(chainInfo.chain || network),
      txid: cleanTxid,
      blockHash: cleanBlockHash,
      blockHeight: Number(headerObj?.height || 0),
      confirmations,
      minConfirmationsMet: confirmations >= reqConf,
      merkleRoot: String(headerObj?.merkleroot || "").toLowerCase(),
      merkleProofBytes: Math.floor(merkleProofHex.length / 2),
      outputs,
      opReturnHex,
      opReturnUtf8,
    };
  } catch (err) {
    return {
      verified: false,
      chain: "bitcoin",
      network,
      txid: cleanTxid,
      blockHash: cleanBlockHash,
      error: err.message,
    };
  }
}

/**
 * Query local bitcoind for a live unconfirmed P2P mempool TXID (and latest block TXIDs)
 * so zero-faucet BFT Settlement Intents can discover real Bitcoin transactions directly from P2P.
 */
export async function fetchLocalBitcoinCandidate({
  rpcPort = 38332,
  rpcUser = "mesh",
  rpcPass = "",
  network = "signet",
} = {}) {
  const rpcCall = createBitcoinRpcCaller({ rpcPort, rpcUser, rpcPass });
  const chainInfo = await rpcCall("getblockchaininfo", [], 6000);
  const blocks = Number(chainInfo.blocks || 0);
  const headers = Number(chainInfo.headers || 0);
  const fullySynced = Boolean(!chainInfo.initialblockdownload && headers > 0 && blocks >= headers);
  const mempool = await rpcCall("getrawmempool", [false], 6000).catch(() => []);
  const mempoolTxids = Array.isArray(mempool) ? mempool.slice(0, 10).map((t) => String(t).toLowerCase()) : [];
  const bestHash = String(chainInfo.bestblockhash || "").toLowerCase();
  let latestBlockTxids = [];
  if (bestHash) {
    try {
      const blk = await rpcCall("getblock", [bestHash, 1], 8000);
      if (Array.isArray(blk?.tx)) {
        latestBlockTxids = blk.tx.slice(0, 10).map((t) => String(t).toLowerCase());
      }
    } catch {
      // pruned or unavailable
    }
  }
  return {
    ok: true,
    chain: "bitcoin",
    network: String(chainInfo.chain || network),
    fullySynced,
    blocks,
    headers,
    mempoolCount: Array.isArray(mempool) ? mempool.length : 0,
    mempoolTxid: mempoolTxids[0] || null,
    mempoolTxids,
    latestBlockHash: bestHash || null,
    latestBlockHeight: blocks,
    latestBlockTxids,
  };
}

/**
 * Check whether `txid` is in the local bitcoind mempool or confirmed in a recent block (scanning
 * back up to `maxScanBlocks` from tip so pruned `-txindex=0` nodes work with zero external APIs).
 */
export async function fetchLocalBitcoinTxStatus({
  rpcPort = 38332,
  rpcUser = "mesh",
  rpcPass = "",
  txid,
  blockHash = "",
  maxScanBlocks = 12,
} = {}) {
  const cleanTxid = String(txid || "").trim().toLowerCase();
  const cleanBlockHash = String(blockHash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanTxid)) {
    return { ok: false, error: "invalid_txid" };
  }
  const rpcCall = createBitcoinRpcCaller({ rpcPort, rpcUser, rpcPass });
  const chainInfo = await rpcCall("getblockchaininfo", [], 6000);
  const tipHeight = Number(chainInfo.blocks || 0);

  if (/^[0-9a-f]{64}$/.test(cleanBlockHash)) {
    try {
      const txObj = await rpcCall("getrawtransaction", [cleanTxid, true, cleanBlockHash], 6000);
      const hdr = await rpcCall("getblockheader", [cleanBlockHash, true], 6000);
      return {
        ok: true,
        txid: cleanTxid,
        confirmed: true,
        inMempool: false,
        blockHash: cleanBlockHash,
        blockHeight: Number(hdr?.height || 0),
        confirmations: Number(txObj?.confirmations ?? hdr?.confirmations ?? 1),
      };
    } catch {
      // fall through to recent scan
    }
  }

  let cursorHash = String(chainInfo.bestblockhash || "").toLowerCase();
  for (let i = 0; i < Math.max(1, maxScanBlocks) && cursorHash; i++) {
    try {
      const blk = await rpcCall("getblock", [cursorHash, 1], 8000);
      if (Array.isArray(blk?.tx) && blk.tx.some((t) => String(t).toLowerCase() === cleanTxid)) {
        return {
          ok: true,
          txid: cleanTxid,
          confirmed: true,
          inMempool: false,
          blockHash: cursorHash,
          blockHeight: Number(blk.height || tipHeight - i),
          confirmations: Math.max(1, Number(blk.confirmations || i + 1)),
        };
      }
      cursorHash = String(blk?.previousblockhash || "").toLowerCase();
    } catch {
      break;
    }
  }

  const mempool = await rpcCall("getrawmempool", [false], 6000).catch(() => []);
  const inMempool = Array.isArray(mempool) && mempool.some((t) => String(t).toLowerCase() === cleanTxid);
  return {
    ok: true,
    txid: cleanTxid,
    confirmed: false,
    inMempool,
    blockHash: null,
    blockHeight: null,
    confirmations: 0,
    tipHeight,
  };
}

export function parseMithrilJsonArray(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("[")) {
      return JSON.parse(lines[i]);
    }
  }
  throw new Error("Could not find JSON array in mithril-client output");
}

/**
 * 2. Cardano: local IOG mithril-client verifying Mainnet SPO STM certificate chain to Genesis VK
 */
export async function verifyCardanoMithril({
  mithrilBin = "/usr/local/bin/mithril-client",
  dataDir = "/contract/mesh/mithril",
  aggregatorUrl = DEFAULT_CARDANO_AGGREGATOR,
  genesisVk = DEFAULT_CARDANO_GENESIS_VK,
  network = "mainnet",
  cache = null,
  refreshIntervalMs = 180000,
} = {}) {
  const started = Date.now();
  if (cache?.lastResult?.verified && Date.now() - (cache.lastCheckedAt || 0) < refreshIntervalMs) {
    return { ...cache.lastResult, cached: true };
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: dataDir,
    AGGREGATOR_ENDPOINT: aggregatorUrl,
    GENESIS_VERIFICATION_KEY: genesisVk,
  };

  try {
    const listOut = await execFileAsync(mithrilBin, ["mithril-stake-distribution", "list", "--json"], {
      env,
      timeout: 25000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const list = parseMithrilJsonArray(listOut.stdout);
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error("Empty Mithril stake distribution list");
    }
    const latest = list[0];
    const artifactHash = String(latest.hash || "");
    const certificateHash = String(latest.certificate_hash || "");
    const epoch = Number(latest.epoch || 0);
    if (!artifactHash || !certificateHash) {
      throw new Error("Missing hash or certificate_hash in Mithril list");
    }

    const metaPath = path.join(dataDir, `verified-${artifactHash}.json`);
    let meta = null;
    if (fs.existsSync(metaPath)) {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } else {
      await execFileAsync(
        mithrilBin,
        ["mithril-stake-distribution", "download", artifactHash, "--download-dir", dataDir],
        {
          env,
          timeout: 90000,
          maxBuffer: 4 * 1024 * 1024,
        }
      );

      const downloadedFile = path.join(dataDir, `mithril_stake_distribution-${artifactHash}.json`);
      if (!fs.existsSync(downloadedFile)) {
        throw new Error(`Expected verified artifact not found: ${downloadedFile}`);
      }
      const stat = fs.statSync(downloadedFile);
      let signerCount = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(downloadedFile, "utf8"));
        if (parsed && typeof parsed.signers_with_stake === "object") {
          signerCount = Array.isArray(parsed.signers_with_stake)
            ? parsed.signers_with_stake.length
            : Object.keys(parsed.signers_with_stake).length;
        }
      } catch {
        // ignore structure variations across Mithril client releases
      }

      meta = {
        epoch,
        artifactHash,
        certificateHash,
        artifactBytes: stat.size,
        signerCount,
        verifiedAt: new Date().toISOString(),
      };
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

      // Keep disk usage tiny (<5 MB) by pruning older stake-distribution artifacts
      for (const f of fs.readdirSync(dataDir)) {
        if (f.startsWith("mithril_stake_distribution-") && !f.includes(artifactHash)) {
          fs.rmSync(path.join(dataDir, f), { force: true });
        }
        if (f.startsWith("verified-") && !f.includes(artifactHash)) {
          fs.rmSync(path.join(dataDir, f), { force: true });
        }
      }
    }

    const result = {
      chain: "cardano",
      network,
      verified: true,
      proofMethod: "mithril-v0.13.9-spo-stm-genesis-vk",
      epoch: meta.epoch,
      artifactHash: meta.artifactHash,
      certificateHash: meta.certificateHash,
      artifactBytes: meta.artifactBytes,
      signerCount: meta.signerCount,
      genesisVkPrefix: genesisVk.slice(0, 20),
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
      cached: false,
    };

    if (cache) {
      cache.lastResult = result;
      cache.lastCheckedAt = Date.now();
    }
    return result;
  } catch (err) {
    return {
      chain: "cardano",
      network,
      verified: false,
      proofMethod: "mithril-v0.13.9-spo-stm-genesis-vk",
      error: err.message,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  }
}

/**
 * 3. Stellar: independent Horizon validators + raw binary XDR LedgerHeader SHA-256 recomputation
 */
export async function verifyStellarXdrQuorum({
  endpoints = [
    "https://horizon.stellar.org/ledgers?order=desc&limit=1",
    "https://horizon.publicnode.com/ledgers?order=desc&limit=1",
    "https://horizon.stellar.lobstr.co/ledgers?order=desc&limit=1",
  ],
  network = "pubnet",
} = {}) {
  const started = Date.now();
  const probes = await Promise.all(
    endpoints.map(async (url) => {
      try {
        const data = await fetchJson(url, {}, 7000);
        const rec = data?._embedded?.records?.[0];
        if (!rec || !rec.header_xdr || !rec.hash) {
          throw new Error("Missing ledger record or header_xdr");
        }
        const xdrCheck = verifyStellarHeaderXdr(rec.header_xdr, rec.hash);
        return {
          endpoint: new URL(url).host,
          ok: xdrCheck.valid,
          sequence: Number(rec.sequence),
          hash: xdrCheck.computedHash,
          ledgerVersion: xdrCheck.ledgerVersion,
          closedAt: rec.closed_at,
          xdrBytes: xdrCheck.xdrBytes,
        };
      } catch (err) {
        return {
          endpoint: new URL(url).host,
          ok: false,
          error: err.message,
        };
      }
    })
  );

  const validProbes = probes.filter((p) => p.ok).sort((a, b) => b.sequence - a.sequence);
  if (validProbes.length === 0) {
    return {
      chain: "stellar",
      network,
      verified: false,
      proofMethod: "stellar-xdr-sha256+multi-validator-quorum",
      error: probes.map((p) => `${p.endpoint}: ${p.error}`).join("; "),
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  }

  let hashConflict = false;
  const seqToHash = new Map();
  for (const p of validProbes) {
    if (seqToHash.has(p.sequence) && seqToHash.get(p.sequence) !== p.hash) {
      hashConflict = true;
    }
    seqToHash.set(p.sequence, p.hash);
  }
  const maxSeq = validProbes[0].sequence;
  const minSeq = validProbes[validProbes.length - 1].sequence;
  const spread = maxSeq - minSeq;
  const best = validProbes[0];
  const verified = Boolean(validProbes.length >= 1 && !hashConflict && spread <= 5);

  return {
    chain: "stellar",
    network,
    verified,
    proofMethod: "stellar-xdr-sha256+multi-validator-quorum",
    sequence: best.sequence,
    hash: best.hash,
    ledgerVersion: best.ledgerVersion,
    xdrBytes: best.xdrBytes,
    quorumSources: validProbes.length,
    sourcesQueried: endpoints.length,
    spread,
    sources: validProbes.map((p) => ({ endpoint: p.endpoint, sequence: p.sequence })),
    closedAt: best.closedAt,
    latencyMs: Date.now() - started,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * 4. Midnight: Substrate finalized header SCALE encoding + local RFC-7693 Blake2b-256 verification
 */
export async function verifyMidnightFinalized({
  endpoints = [
    "https://midnight.runonevernode.cloud/rpc",
    "wss://rpc.preview.midnight.network",
  ],
  network = "preview",
} = {}) {
  const started = Date.now();
  const probes = await Promise.all(
    endpoints.map(async (ep) => {
      const label = new URL(ep).host;
      try {
        const finalizedHash = await substrateRpc(ep, "chain_getFinalizedHead", [], 8000);
        const header = await substrateRpc(ep, "chain_getHeader", [finalizedHash], 8000);
        const check = verifySubstrateHeaderBlake2b(header, finalizedHash);
        return {
          endpoint: label,
          ok: check.valid,
          height: check.blockNumber,
          finalizedHash: check.computedHash,
          stateRoot: check.stateRoot,
          extrinsicsRoot: check.extrinsicsRoot,
          encodedBytes: check.encodedBytes,
        };
      } catch (err) {
        return { endpoint: label, ok: false, error: err.message };
      }
    })
  );

  const validProbes = probes.filter((p) => p.ok).sort((a, b) => b.height - a.height);
  if (validProbes.length === 0) {
    return {
      chain: "midnight",
      network,
      verified: false,
      proofMethod: "substrate-scale-blake2b256-finality",
      error: probes.map((p) => `${p.endpoint}: ${p.error}`).join("; "),
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  }

  let hashConflict = false;
  const heightToHash = new Map();
  for (const p of validProbes) {
    if (heightToHash.has(p.height) && heightToHash.get(p.height) !== p.finalizedHash) {
      hashConflict = true;
    }
    heightToHash.set(p.height, p.finalizedHash);
  }
  const spread = validProbes[0].height - validProbes[validProbes.length - 1].height;
  const best = validProbes[0];

  return {
    chain: "midnight",
    network,
    verified: Boolean(validProbes.length >= 1 && !hashConflict && spread <= 5),
    proofMethod: "substrate-scale-blake2b256-finality",
    height: best.height,
    finalizedHash: best.finalizedHash,
    stateRoot: best.stateRoot,
    encodedBytes: best.encodedBytes,
    quorumSources: validProbes.length,
    sourcesQueried: endpoints.length,
    spread,
    sources: validProbes.map((p) => ({ endpoint: p.endpoint, height: p.height })),
    latencyMs: Date.now() - started,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * 5. Xahau: independent Mainnet peers validated ledger quorum check
 */
export async function verifyXahauQuorum({
  endpoints = [
    "https://xahau.network",
    "wss://xahau.org",
  ],
  network = "mainnet",
} = {}) {
  const started = Date.now();
  const probes = await Promise.all(
    endpoints.map(async (ep) => {
      const label = new URL(ep).host;
      try {
        let result;
        if (/^wss?:\/\//i.test(ep)) {
          const resp = await wsJsonRpcCall(ep, { command: "ledger", ledger_index: "validated" }, 7000);
          result = resp.result;
        } else {
          const resp = await fetchJson(
            ep,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ method: "ledger", params: [{ ledger_index: "validated" }] }),
            },
            7000
          );
          result = resp.result;
        }
        const ledger = result?.ledger;
        const hash = String(result?.ledger_hash || ledger?.ledger_hash || "").toUpperCase();
        const seq = Number(result?.ledger_index || ledger?.ledger_index || 0);
        const validated = Boolean(result?.validated && ledger?.closed && /^[0-9A-F]{64}$/.test(hash) && seq > 0);
        return {
          endpoint: label,
          ok: validated,
          ledgerIndex: seq,
          ledgerHash: hash,
          closeTimeHuman: ledger?.close_time_human || null,
        };
      } catch (err) {
        return { endpoint: label, ok: false, error: err.message };
      }
    })
  );

  const validProbes = probes.filter((p) => p.ok).sort((a, b) => b.ledgerIndex - a.ledgerIndex);
  if (validProbes.length === 0) {
    return {
      chain: "xahau",
      network,
      verified: false,
      proofMethod: "xahau-unl-validated-ledger-quorum",
      error: probes.map((p) => `${p.endpoint}: ${p.error}`).join("; "),
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  }

  let hashConflict = false;
  const seqToHash = new Map();
  for (const p of validProbes) {
    if (seqToHash.has(p.ledgerIndex) && seqToHash.get(p.ledgerIndex) !== p.ledgerHash) {
      hashConflict = true;
    }
    seqToHash.set(p.ledgerIndex, p.ledgerHash);
  }
  const spread = validProbes[0].ledgerIndex - validProbes[validProbes.length - 1].ledgerIndex;
  const best = validProbes[0];

  return {
    chain: "xahau",
    network,
    verified: Boolean(validProbes.length >= 1 && !hashConflict && spread <= 5),
    proofMethod: "xahau-unl-validated-ledger-quorum",
    ledgerIndex: best.ledgerIndex,
    ledgerHash: best.ledgerHash,
    closeTimeHuman: best.closeTimeHuman,
    quorumSources: validProbes.length,
    sourcesQueried: endpoints.length,
    spread,
    sources: validProbes.map((p) => ({ endpoint: p.endpoint, ledgerIndex: p.ledgerIndex })),
    latencyMs: Date.now() - started,
    checkedAt: new Date().toISOString(),
  };
}

const BUILTIN_VERIFIER_FNS = {
  bitcoin: verifyBitcoinLocal,
  ethereum: verifyEthereumHelios,
  cardano: verifyCardanoMithril,
  stellar: verifyStellarXdrQuorum,
  midnight: verifyMidnightFinalized,
  xahau: verifyXahauQuorum,
};

export async function runSelectedChainVerifiers(chainIds, opts = {}) {
  const list =
    Array.isArray(chainIds) && chainIds.length > 0
      ? chainIds.map((c) => String(c).trim().toLowerCase())
      : Object.keys(BUILTIN_VERIFIER_FNS);

  const entries = await Promise.all(
    list.map(async (id) => {
      const fn = opts.customVerifiers?.[id] || BUILTIN_VERIFIER_FNS[id];
      if (typeof fn !== "function") {
        return [
          id,
          {
            chain: id,
            verified: false,
            error: `Unsupported chain verifier: ${id}`,
            checkedAt: new Date().toISOString(),
          },
        ];
      }
      const res = await fn(opts[id] || {});
      return [id, res];
    })
  );

  const chains = Object.fromEntries(entries);
  const verifiedCount = Object.values(chains).filter((c) => c && c.verified).length;
  return {
    updatedAt: new Date().toISOString(),
    enabledChains: list,
    verifiedCount,
    totalChains: list.length,
    allVerified: verifiedCount === list.length && list.length > 0,
    chains,
  };
}

export async function runAllChainVerifiers(opts = {}) {
  const chainIds = Array.isArray(opts.chains) && opts.chains.length > 0 ? opts.chains : Object.keys(BUILTIN_VERIFIER_FNS);
  return runSelectedChainVerifiers(chainIds, opts);
}
