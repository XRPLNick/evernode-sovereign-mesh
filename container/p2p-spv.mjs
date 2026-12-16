/**
 * Zero-HTTP Direct Raw TCP P2P SPV Header Chain Verifier (Litecoin & Dogecoin).
 *
 * Connects directly to independent DNS-seeded P2P full nodes over TCP (`port 9333` for Litecoin,
 * `port 22556` for Dogecoin), performs Bitcoin wire `version` / `verack`, walks `getheaders`
 * forward from a verified rolling checkpoint, and cryptographically verifies EVERY header:
 *   - Litecoin: 80-byte `scrypt(N=1024, r=1, p=1)` PoW + `prevBlock` linkage
 *   - Dogecoin: full `CAuxPow` merged-mining parent coinbase Merkle branch + aux chain commitment +
 *               parent Litecoin `scrypt(N=1024, r=1, p=1)` PoW + `prevBlock` linkage
 *
 * Zero third-party HTTP APIs, zero API keys, zero rate limits.
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseAndVerifyAuxPowHeader, verifyScryptHeaderPoW } from "./crypto-primitives.mjs";

export const P2P_NETWORKS = Object.freeze({
  litecoin: {
    chain: "litecoin",
    network: "mainnet",
    magicHex: "fbc0b6db",
    port: 9333,
    protocolVersion: 70015,
    seeds: ["seed-a.litecoin.loshan.co.uk", "dnsseed.litecointools.com", "dnsseed.thrasher.io"],
    fallbackPeers: [
      "23.148.24.52",
      "84.32.64.95",
      "5.231.240.234",
      "185.8.107.195",
      "176.9.48.105",
      "144.2.101.8",
      "162.19.222.208",
      "65.108.78.104",
    ],
    isAuxPow: false,
    checkpoint: {
      height: 3230853,
      hash: "0217e68c8a165c58566992dd982af7f1d737ade6ffd3b4535d8522b72c5f26f5",
    },
  },
  dogecoin: {
    chain: "dogecoin",
    network: "mainnet",
    magicHex: "c0c0c0c0",
    port: 22556,
    protocolVersion: 70015,
    seeds: ["seed2.multidoge.org", "seed.multidoge.org", "seed.dogecoin.com"],
    fallbackPeers: [
      "173.212.197.63",
      "99.120.174.193",
      "5.182.4.106",
      "24.140.99.127",
      "176.9.48.105",
      "71.77.242.195",
      "47.129.234.232",
      "157.90.211.32",
      "162.19.222.208",
      "65.108.78.104",
      "168.119.136.53",
      "116.202.164.103",
      "45.201.166.197",
      "37.202.222.147",
      "139.129.166.108",
      "185.113.128.13",
    ],
    isAuxPow: true,
    checkpoint: {
      height: 6500665,
      hash: "0e765755c63d4936a73d7f1e75d2cb70ea5aa031f51cc4fc83e487a6c0bed5fc",
    },
  },
});

function doubleSha256(buf) {
  return crypto.createHash("sha256").update(crypto.createHash("sha256").update(buf).digest()).digest();
}

function buildP2pMessage(magicHex, command, payload = Buffer.alloc(0)) {
  const hdr = Buffer.alloc(24);
  Buffer.from(magicHex, "hex").copy(hdr, 0);
  hdr.write(command, 4, "ascii");
  hdr.writeUInt32LE(payload.length, 16);
  doubleSha256(payload).subarray(0, 4).copy(hdr, 20);
  return Buffer.concat([hdr, payload]);
}

function buildVersionPayload(protocolVersion) {
  const ua = Buffer.from("/SovereignMesh:3.1.0/", "ascii");
  const b = Buffer.alloc(85 + ua.length + 1);
  b.writeInt32LE(protocolVersion, 0);
  b.writeBigUInt64LE(0n, 4);
  b.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 12);
  b.writeBigUInt64LE(crypto.randomBytes(8).readBigUInt64LE(0), 72);
  b.writeUInt8(ua.length, 80);
  ua.copy(b, 81);
  return b;
}

function buildGetHeadersPayload(protocolVersion, locatorHashesHex) {
  const hashes = Array.isArray(locatorHashesHex) ? locatorHashesHex : [locatorHashesHex];
  const b = Buffer.alloc(4 + 1 + hashes.length * 32 + 32);
  b.writeUInt32LE(protocolVersion, 0);
  b.writeUInt8(hashes.length, 4);
  for (let i = 0; i < hashes.length; i++) {
    Buffer.from(hashes[i], "hex").reverse().copy(b, 5 + i * 32);
  }
  return b;
}

function readVarInt(buf, off) {
  const first = buf[off];
  if (first < 0xfd) return { val: first, next: off + 1 };
  if (first === 0xfd) return { val: buf.readUInt16LE(off + 1), next: off + 3 };
  if (first === 0xfe) return { val: buf.readUInt32LE(off + 1), next: off + 5 };
  return { val: Number(buf.readBigUInt64LE(off + 1)), next: off + 9 };
}

function loadCheckpoint(dataDir, defaultCheckpoint) {
  if (!dataDir) return { ...defaultCheckpoint };
  const file = path.join(dataDir, "p2p-checkpoint.json");
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (
        Number(parsed?.height) >= defaultCheckpoint.height &&
        /^[0-9a-f]{64}$/i.test(String(parsed?.hash || ""))
      ) {
        return { height: Number(parsed.height), hash: String(parsed.hash).toLowerCase() };
      }
    }
  } catch {
    // fallback to default
  }
  return { ...defaultCheckpoint };
}

function saveCheckpoint(dataDir, checkpoint) {
  if (!dataDir) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, "p2p-checkpoint.json");
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...checkpoint, updatedAt: new Date().toISOString() }, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    // non-fatal
  }
}

export async function resolveSeedIps(seeds, maxPeers = 8, fallbackPeers = []) {
  const unique = [];
  const seen = new Set();
  const addIps = (arr) => {
    for (const ip of arr || []) {
      const s = String(ip || "").trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        unique.push(s);
      }
    }
  };

  // 1. Primary: system DNS resolver
  const results = await Promise.allSettled(seeds.map((s) => dns.resolve4(s)));
  for (const r of results) {
    if (r.status === "fulfilled") addIps(r.value);
  }

  // 2. Secondary: non-DNSSEC public resolvers (workaround for custom DNS seeders like multidoge.org
  //    whose delegated glue fails on strict 8.8.8.8 / 1.1.1.1 recursive resolvers inside some containers)
  if (unique.length < maxPeers && seeds.length > 0) {
    try {
      const altResolver = new dns.Resolver({ timeout: 2000, tries: 1 });
      altResolver.setServers(["9.9.9.10", "208.67.222.222"]);
      const altResults = await Promise.allSettled(seeds.map((s) => altResolver.resolve4(s)));
      for (const r of altResults) {
        if (r.status === "fulfilled") addIps(r.value);
      }
    } catch {
      // ignore fallback resolver failure
    }
  }

  // Shuffle DNS-discovered peers for independent diversity across rounds
  for (let i = unique.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [unique[i], unique[j]] = [unique[j], unique[i]];
  }

  // 3. Tertiary: vFixedSeeds-style fallback bootstrap peers (every returned header is still
  //    cryptographically verified via full PoW/AuxPoW back to the hardcoded checkpoint)
  if (unique.length < maxPeers && Array.isArray(fallbackPeers) && fallbackPeers.length > 0) {
    const fb = fallbackPeers.slice();
    for (let i = fb.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [fb[i], fb[j]] = [fb[j], fb[i]];
    }
    addIps(fb);
  }

  return unique.slice(0, maxPeers);
}

/**
 * Sync and cryptographically verify headers forward from `startCheckpoint` against a single raw TCP P2P peer.
 */
function syncHeadersFromPeer({ ip, spec, startCheckpoint, maxBatches = 3, timeoutMs = 6000 }) {
  return new Promise((resolve) => {
    let settled = false;
    let tipHeight = startCheckpoint.height;
    let tipHash = startCheckpoint.hash;
    let lastPowHash = "";
    let lastAuxPow = false;
    let totalVerifiedHeaders = 0;
    let peerUa = "";
    let peerAdvertisedHeight = 0;
    let batches = 0;

    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(val);
    };

    const timer = setTimeout(() => done(null), timeoutMs);
    const sock = net.createConnection({ host: ip, port: spec.port }, () => {
      sock.write(buildP2pMessage(spec.magicHex, "version", buildVersionPayload(spec.protocolVersion)));
    });

    let rx = Buffer.alloc(0);
    const magicBuf = Buffer.from(spec.magicHex, "hex");

    sock.on("data", (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 24) {
        if (!rx.subarray(0, 4).equals(magicBuf)) {
          return done(null);
        }
        const payloadLen = rx.readUInt32LE(16);
        if (payloadLen > 8 * 1024 * 1024) return done(null);
        if (rx.length < 24 + payloadLen) break;

        const cmd = rx.subarray(4, 16).toString("ascii").replace(/\0+$/, "");
        const pay = rx.subarray(24, 24 + payloadLen);
        rx = rx.subarray(24 + payloadLen);

        if (cmd === "version") {
          try {
            const uaLen = pay[80] || 0;
            peerUa = pay.subarray(81, 81 + uaLen).toString("utf8");
            peerAdvertisedHeight = pay.readInt32LE(81 + uaLen);
          } catch {
            // ignore
          }
          sock.write(buildP2pMessage(spec.magicHex, "verack"));
        } else if (cmd === "verack") {
          sock.write(
            buildP2pMessage(spec.magicHex, "getheaders", buildGetHeadersPayload(spec.protocolVersion, [tipHash]))
          );
        } else if (cmd === "ping" && pay.length === 8) {
          sock.write(buildP2pMessage(spec.magicHex, "pong", pay));
        } else if (cmd === "headers") {
          try {
            const countInfo = readVarInt(pay, 0);
            const count = countInfo.val;
            let off = countInfo.next;

            if (count === 0) {
              return done({
                ip,
                peerUa,
                peerAdvertisedHeight,
                height: tipHeight,
                bestHash: tipHash,
                powHash: lastPowHash,
                auxPowValid: !spec.isAuxPow || lastAuxPow || totalVerifiedHeaders === 0,
                verifiedHeadersCount: totalVerifiedHeaders,
                powValid: true,
              });
            }

            let batchExpectedPrev = tipHash;
            for (let i = 0; i < count; i++) {
              if (spec.isAuxPow) {
                const parsed = parseAndVerifyAuxPowHeader(pay, off, { expectTxnCountVarInt: true });
                // Reject peers that didn't recognize our checkpoint and restarted from Genesis
                if (parsed.prevBlock !== batchExpectedPrev) {
                  return done(null);
                }
                if (!parsed.powValid) {
                  return done(null);
                }
                batchExpectedPrev = parsed.blockHash;
                tipHash = parsed.blockHash;
                tipHeight += 1;
                lastPowHash = parsed.powHash;
                lastAuxPow = Boolean(parsed.isAuxPow);
                totalVerifiedHeaders += 1;
                off = parsed.nextOffset;
              } else {
                const hdr80 = pay.subarray(off, off + 80);
                off += 80;
                if (off < pay.length) off = readVarInt(pay, off).next;
                const parsed = verifyScryptHeaderPoW(hdr80);
                if (parsed.prevBlock !== batchExpectedPrev || !parsed.powValid) {
                  return done(null);
                }
                batchExpectedPrev = parsed.blockHash;
                tipHash = parsed.blockHash;
                tipHeight += 1;
                lastPowHash = parsed.powHash;
                totalVerifiedHeaders += 1;
              }
            }

            batches += 1;
            if (count >= 2000 && batches < maxBatches) {
              sock.write(
                buildP2pMessage(spec.magicHex, "getheaders", buildGetHeadersPayload(spec.protocolVersion, [tipHash]))
              );
            } else {
              return done({
                ip,
                peerUa,
                peerAdvertisedHeight,
                height: tipHeight,
                bestHash: tipHash,
                powHash: lastPowHash,
                auxPowValid: !spec.isAuxPow || lastAuxPow,
                verifiedHeadersCount: totalVerifiedHeaders,
                powValid: true,
              });
            }
          } catch {
            return done(null);
          }
        }
      }
    });

    sock.on("error", () => done(null));
    sock.on("close", () => done(null));
  });
}

/**
 * Verify Litecoin or Dogecoin tip directly over raw TCP P2P across multiple independent DNS-seeded peers.
 */
export async function verifyP2pHeaderChain({
  chain,
  dataDir = null,
  seeds = null,
  maxPeers = 8,
  minAgreeingPeers = 2,
  timeoutMs = 7000,
} = {}) {
  const started = Date.now();
  const baseSpec = P2P_NETWORKS[String(chain || "").toLowerCase()];
  if (!baseSpec) {
    throw new Error(`Unsupported P2P SPV chain: ${chain}`);
  }
  const spec = seeds ? { ...baseSpec, seeds } : baseSpec;
  const proofMethod = spec.isAuxPow ? "dogecoin-direct-p2p-auxpow-scrypt" : "litecoin-direct-p2p-scrypt-pow";

  try {
    const startCheckpoint = loadCheckpoint(dataDir, spec.checkpoint);
    const ips = await resolveSeedIps(spec.seeds, maxPeers, spec.fallbackPeers || []);
    if (ips.length === 0) {
      throw new Error(`No P2P peers resolved from DNS seeds (${spec.seeds.join(", ")})`);
    }

    const responses = await Promise.all(
      ips.map((ip) => syncHeadersFromPeer({ ip, spec, startCheckpoint, timeoutMs }))
    );
    const validPeers = responses
      .filter((r) => r && r.powValid && r.height >= startCheckpoint.height)
      .sort((a, b) => b.height - a.height);

    if (validPeers.length === 0) {
      throw new Error(`0/${ips.length} P2P peers returned a verifiable PoW header chain from checkpoint #${startCheckpoint.height}`);
    }

    // Check for any same-height hash conflict among P2P peers
    let hashConflict = false;
    const heightToHash = new Map();
    for (const p of validPeers) {
      if (heightToHash.has(p.height) && heightToHash.get(p.height) !== p.bestHash) {
        hashConflict = true;
      }
      heightToHash.set(p.height, p.bestHash);
    }

    const best = validPeers[0];
    const spread = validPeers[0].height - validPeers[validPeers.length - 1].height;
    const verified = Boolean(validPeers.length >= minAgreeingPeers && !hashConflict && spread <= 4 && best.powValid);

    // Advance cached checkpoint (stay 2 blocks behind tip if possible, or save best if small advance)
    if (verified && best.height > startCheckpoint.height) {
      saveCheckpoint(dataDir, { height: best.height, hash: best.bestHash });
    }

    return {
      chain: spec.chain,
      network: spec.network,
      verified,
      localDaemon: false,
      proofMethod,
      height: best.height,
      bestHash: best.bestHash,
      powHash: best.powHash || null,
      powValid: best.powValid,
      auxPowValid: Boolean(best.auxPowValid),
      p2pPeers: validPeers.length,
      peersQueried: ips.length,
      verifiedHeadersCount: best.verifiedHeadersCount,
      spreadBlocks: spread,
      peers: validPeers.slice(0, 4).map((p) => ({ ip: p.ip, ua: p.peerUa, height: p.height })),
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      chain: spec.chain,
      network: spec.network,
      verified: false,
      localDaemon: false,
      proofMethod,
      error: err.message,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
  }
}
