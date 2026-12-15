/**
 * Zero-dependency cryptographic verification & HotPocket Ed25519 primitives
 * shared by both the container verifiers (ESM) and HotPocket smart contract (CJS).
 *
 * Includes:
 *   - RFC-7693 Blake2b-256 (32-byte outlen) for Substrate / Midnight block headers
 *   - Substrate SCALE compact integer + header Blake2b-256 verifier
 *   - Bitcoin 80-byte raw block header double-SHA256 + compact nBits PoW verifier
 *   - Stellar raw binary XDR LedgerHeader SHA-256 verifier
 *   - HotPocket `ed...` Ed25519 SPKI / PKCS#8 sign & verify helpers
 *   - Deterministic canonical JSON serializer
 */

const crypto = require("node:crypto");

const MASK64 = 0xffffffffffffffffn;

const BLAKE2B_IV = [
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n,
];

const BLAKE2B_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

function rotr64(x, n) {
  return ((x >> n) | ((x << (64n - n)) & MASK64)) & MASK64;
}

function blake2bCompress(h, block, t, isLast) {
  const v = new Array(16);
  for (let i = 0; i < 8; i++) {
    v[i] = h[i];
    v[i + 8] = BLAKE2B_IV[i];
  }
  v[12] ^= t & MASK64;
  v[13] ^= (t >> 64n) & MASK64;
  if (isLast) v[14] = (~v[14]) & MASK64;

  const m = new Array(16);
  for (let i = 0; i < 16; i++) {
    m[i] = block.readBigUInt64LE(i * 8);
  }

  const G = (a, b, c, d, x, y) => {
    v[a] = (v[a] + v[b] + x) & MASK64;
    v[d] = rotr64(v[d] ^ v[a], 32n);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr64(v[b] ^ v[c], 24n);
    v[a] = (v[a] + v[b] + y) & MASK64;
    v[d] = rotr64(v[d] ^ v[a], 16n);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr64(v[b] ^ v[c], 63n);
  };

  for (let r = 0; r < 12; r++) {
    const s = BLAKE2B_SIGMA[r];
    G(0, 4, 8, 12, m[s[0]], m[s[1]]);
    G(1, 5, 9, 13, m[s[2]], m[s[3]]);
    G(2, 6, 10, 14, m[s[4]], m[s[5]]);
    G(3, 7, 11, 15, m[s[6]], m[s[7]]);
    G(0, 5, 10, 15, m[s[8]], m[s[9]]);
    G(1, 6, 11, 12, m[s[10]], m[s[11]]);
    G(2, 7, 8, 13, m[s[12]], m[s[13]]);
    G(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }

  for (let i = 0; i < 8; i++) {
    h[i] ^= v[i] ^ v[i + 8];
  }
}

/**
 * Compute RFC-7693 Blake2b with outlen = 32 bytes (256-bit digest required by Substrate / Midnight).
 */
function blake2b256(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const outlen = 32;
  const h = BLAKE2B_IV.slice();
  h[0] ^= 0x01010000n ^ BigInt(outlen);

  const len = buf.length;
  let offset = 0;
  let t = 0n;

  if (len === 0) {
    const block = Buffer.alloc(128);
    blake2bCompress(h, block, 0n, true);
  } else {
    while (offset + 128 < len) {
      t += 128n;
      blake2bCompress(h, buf.subarray(offset, offset + 128), t, false);
      offset += 128;
    }
    const rem = len - offset;
    t += BigInt(rem);
    const block = Buffer.alloc(128);
    buf.copy(block, 0, offset, len);
    blake2bCompress(h, block, t, true);
  }

  const out = Buffer.alloc(outlen);
  for (let i = 0; i < 4; i++) {
    out.writeBigUInt64LE(h[i], i * 8);
  }
  return out;
}

function stripHexPrefix(hex) {
  return String(hex || "").replace(/^0x/i, "").toLowerCase();
}

function hexToBuf(hex, expectedBytes = null) {
  const clean = stripHexPrefix(hex);
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error(`Invalid hex string: ${hex}`);
  }
  const buf = Buffer.from(clean, "hex");
  if (expectedBytes !== null && buf.length !== expectedBytes) {
    throw new Error(`Expected ${expectedBytes} bytes, got ${buf.length}`);
  }
  return buf;
}

/**
 * Substrate SCALE compact-encoded unsigned integer.
 */
function encodeScaleCompact(val) {
  const n = typeof val === "bigint" ? val : BigInt(val);
  if (n < 0n) throw new Error("SCALE compact integer must be non-negative");
  if (n < 64n) {
    return Buffer.from([Number(n << 2n)]);
  }
  if (n < 16384n) {
    const out = Buffer.alloc(2);
    out.writeUInt16LE(Number((n << 2n) | 1n), 0);
    return out;
  }
  if (n < 1073741824n) {
    const out = Buffer.alloc(4);
    out.writeUInt32LE(Number((n << 2n) | 2n), 0);
    return out;
  }
  const bytes = [];
  let tmp = n;
  while (tmp > 0n) {
    bytes.push(Number(tmp & 0xffn));
    tmp >>= 8n;
  }
  const prefix = ((bytes.length - 4) << 2) | 3;
  return Buffer.from([prefix, ...bytes]);
}

/**
 * SCALE-encode a Substrate block header and verify its Blake2b-256 hash matches expectedHashHex.
 */
function verifySubstrateHeaderBlake2b(header, expectedHashHex) {
  if (!header || !header.parentHash || header.number === undefined || !header.stateRoot || !header.extrinsicsRoot) {
    throw new Error("Incomplete Substrate header fields");
  }
  const parentBuf = hexToBuf(header.parentHash, 32);
  const numberVal = typeof header.number === "string" ? BigInt(header.number) : BigInt(header.number);
  const numberBuf = encodeScaleCompact(numberVal);
  const stateRootBuf = hexToBuf(header.stateRoot, 32);
  const extrinsicsRootBuf = hexToBuf(header.extrinsicsRoot, 32);
  const logs = Array.isArray(header.digest?.logs) ? header.digest.logs : [];
  const logsLenBuf = encodeScaleCompact(BigInt(logs.length));
  const logBufs = logs.map((l) => hexToBuf(l));

  const encoded = Buffer.concat([parentBuf, numberBuf, stateRootBuf, extrinsicsRootBuf, logsLenBuf, ...logBufs]);
  const computedHash = `0x${blake2b256(encoded).toString("hex")}`;
  const expectedNorm = `0x${stripHexPrefix(expectedHashHex)}`;
  return {
    valid: computedHash === expectedNorm,
    computedHash,
    expectedHash: expectedNorm,
    blockNumber: Number(numberVal),
    stateRoot: `0x${stripHexPrefix(header.stateRoot)}`,
    extrinsicsRoot: `0x${stripHexPrefix(header.extrinsicsRoot)}`,
    encodedBytes: encoded.length,
  };
}

/**
 * Verify an 80-byte raw Bitcoin block header: double-SHA256 block hash + compact nBits PoW target check.
 */
function verifyBitcoinHeaderPoW(rawHeaderHex80Bytes) {
  const buf = hexToBuf(rawHeaderHex80Bytes, 80);
  const first = crypto.createHash("sha256").update(buf).digest();
  const second = crypto.createHash("sha256").update(first).digest();
  const blockHash = Buffer.from(second).reverse().toString("hex");

  const version = buf.readInt32LE(0);
  const prevBlock = Buffer.from(buf.subarray(4, 36)).reverse().toString("hex");
  const merkleRoot = Buffer.from(buf.subarray(36, 68)).reverse().toString("hex");
  const timestamp = buf.readUInt32LE(68);
  const bits = buf.readUInt32LE(72);
  const nonce = buf.readUInt32LE(76);
  const bitsHex = bits.toString(16).padStart(8, "0");

  const exponent = bits >>> 24;
  const mantissa = bits & 0x007fffff;
  const negative = (bits & 0x00800000) !== 0;
  let target = 0n;
  if (!negative && mantissa !== 0) {
    if (exponent <= 3) {
      target = BigInt(mantissa) >> BigInt(8 * (3 - exponent));
    } else {
      target = BigInt(mantissa) << BigInt(8 * (exponent - 3));
    }
  }
  const hashVal = BigInt(`0x${blockHash}`);
  const powValid = target > 0n && hashVal <= target;

  return {
    blockHash,
    version,
    prevBlock,
    merkleRoot,
    timestamp,
    bitsHex,
    nonce,
    powValid,
  };
}

/**
 * Verify raw binary Stellar XDR LedgerHeader via SHA-256 digest recomputation.
 */
function verifyStellarHeaderXdr(headerXdrBase64, expectedHashHex) {
  if (!headerXdrBase64 || typeof headerXdrBase64 !== "string") {
    throw new Error("Missing Stellar header_xdr base64 string");
  }
  const xdrBuf = Buffer.from(headerXdrBase64, "base64");
  if (xdrBuf.length < 76) {
    throw new Error(`Stellar header_xdr too short (${xdrBuf.length} bytes)`);
  }
  const computedHash = crypto.createHash("sha256").update(xdrBuf).digest("hex");
  const expectedNorm = stripHexPrefix(expectedHashHex);
  const ledgerVersion = xdrBuf.readUInt32BE(0);
  const previousLedgerHash = xdrBuf.subarray(4, 36).toString("hex");
  const closeTime = Number(xdrBuf.readBigUInt64BE(68));

  return {
    valid: computedHash === expectedNorm,
    computedHash,
    expectedHash: expectedNorm,
    ledgerVersion,
    previousLedgerHash,
    closeTime,
    xdrBytes: xdrBuf.length,
  };
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function normalizeHpKeyHex(hex) {
  return String(hex || "").trim().toLowerCase();
}

function hpPubkeyToKeyObject(hpPublicKeyHex) {
  const clean = normalizeHpKeyHex(hpPublicKeyHex);
  const buf = Buffer.from(clean, "hex");
  const raw32 = buf.length === 33 && buf[0] === 0xed ? buf.subarray(1, 33) : buf.length === 32 ? buf : null;
  if (!raw32) {
    throw new Error(`Invalid HotPocket Ed25519 public key length (${buf.length} bytes)`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw32]),
    format: "der",
    type: "spki",
  });
}

function hpPrivkeyToKeyObject(hpPrivateKeyHex) {
  const clean = normalizeHpKeyHex(hpPrivateKeyHex);
  const buf = Buffer.from(clean, "hex");
  // HotPocket private_key is 65 bytes (0xed + 32-byte seed + 32-byte pubkey) or 33 bytes (0xed + 32-byte seed)
  let seed32 = null;
  if ((buf.length === 65 || buf.length === 33) && buf[0] === 0xed) {
    seed32 = buf.subarray(1, 33);
  } else if (buf.length === 64 || buf.length === 32) {
    seed32 = buf.subarray(0, 32);
  }
  if (!seed32) {
    throw new Error(`Invalid HotPocket Ed25519 private key length (${buf.length} bytes)`);
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed32]),
    format: "der",
    type: "pkcs8",
  });
}

function signWithHpKey(payload, hpPrivateKeyHex) {
  const privKey = hpPrivkeyToKeyObject(hpPrivateKeyHex);
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  return crypto.sign(null, data, privKey).toString("hex");
}

function verifyWithHpPubkey(payload, sigHex, hpPublicKeyHex) {
  try {
    const pubKey = hpPubkeyToKeyObject(hpPublicKeyHex);
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
    const sigBuf = Buffer.from(String(sigHex || "").trim(), "hex");
    if (sigBuf.length !== 64) return false;
    return crypto.verify(null, data, pubKey, sigBuf);
  } catch {
    return false;
  }
}

function generateHpKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const pub32 = spki.subarray(spki.length - 32);
  const seed32 = pkcs8.subarray(pkcs8.length - 32);
  return {
    publicKeyHex: `ed${pub32.toString("hex")}`,
    privateKeyHex: `ed${seed32.toString("hex")}${pub32.toString("hex")}`,
  };
}

function canonicalSort(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalSort);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        out[key] = canonicalSort(value[key]);
      }
    }
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalSort(value));
}

function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return crypto.createHash("sha256").update(buf).digest("hex");
}

module.exports = {
  blake2b256,
  encodeScaleCompact,
  verifySubstrateHeaderBlake2b,
  verifyBitcoinHeaderPoW,
  verifyStellarHeaderXdr,
  signWithHpKey,
  verifyWithHpPubkey,
  generateHpKeypair,
  canonicalJson,
  sha256Hex,
};
