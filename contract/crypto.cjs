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
 * Compute RFC-7693 Blake2b with configurable outlen (1..64 bytes) and optional 16-byte personalization.
 */
function blake2bPersonalized(input, outlen = 32, personalization16 = null) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const outBytes = Math.max(1, Math.min(64, Number(outlen || 32)));
  const h = BLAKE2B_IV.slice();
  h[0] ^= 0x01010000n ^ BigInt(outBytes);
  if (personalization16 !== null && personalization16 !== undefined) {
    const pers = Buffer.isBuffer(personalization16)
      ? personalization16
      : Buffer.from(personalization16);
    if (pers.length !== 16) {
      throw new Error(`Blake2b personalization must be exactly 16 bytes (got ${pers.length})`);
    }
    h[6] ^= pers.readBigUInt64LE(0);
    h[7] ^= pers.readBigUInt64LE(8);
  }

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

  const full = Buffer.alloc(64);
  for (let i = 0; i < 8; i++) {
    full.writeBigUInt64LE(h[i], i * 8);
  }
  return full.subarray(0, outBytes);
}

/**
 * Compute RFC-7693 Blake2b with outlen = 32 bytes (256-bit digest required by Substrate / Midnight).
 */
function blake2b256(input) {
  return blake2bPersonalized(input, 32, null);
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

function doubleSha256(buf) {
  return crypto.createHash("sha256").update(crypto.createHash("sha256").update(buf).digest()).digest();
}

function compactBitsToTarget(bits) {
  const u = Number(bits) >>> 0;
  const exponent = u >>> 24;
  const mantissa = u & 0x007fffff;
  const negative = (u & 0x00800000) !== 0;
  if (negative || mantissa === 0) return 0n;
  if (exponent <= 3) {
    return BigInt(mantissa) >> BigInt(8 * (3 - exponent));
  }
  return BigInt(mantissa) << BigInt(8 * (exponent - 3));
}

function readBitcoinVarInt(buf, offset) {
  if (offset >= buf.length) throw new Error("Unexpected EOF reading varint");
  const first = buf[offset];
  if (first < 0xfd) return { val: first, next: offset + 1 };
  if (first === 0xfd) return { val: buf.readUInt16LE(offset + 1), next: offset + 3 };
  if (first === 0xfe) return { val: buf.readUInt32LE(offset + 1), next: offset + 5 };
  return { val: Number(buf.readBigUInt64LE(offset + 1)), next: offset + 9 };
}

function parseSerializedBitcoinTx(buf, offset) {
  const start = offset;
  let off = offset;
  const versionBuf = buf.subarray(off, off + 4);
  off += 4;
  let hasWitness = false;
  if (buf[off] === 0x00 && buf[off + 1] !== 0x00) {
    hasWitness = true;
    off += 2;
  }
  const coreStart = off;
  const vin = readBitcoinVarInt(buf, off);
  off = vin.next;
  for (let i = 0; i < vin.val; i++) {
    off += 36; // prevout hash (32) + index (4)
    const sl = readBitcoinVarInt(buf, off);
    off = sl.next + sl.val + 4; // scriptSig + sequence (4)
  }
  const vout = readBitcoinVarInt(buf, off);
  off = vout.next;
  for (let i = 0; i < vout.val; i++) {
    off += 8; // value (8)
    const sl = readBitcoinVarInt(buf, off);
    off = sl.next + sl.val; // scriptPubKey
  }
  const coreEnd = off;
  if (hasWitness) {
    for (let i = 0; i < vin.val; i++) {
      const wc = readBitcoinVarInt(buf, off);
      off = wc.next;
      for (let j = 0; j < wc.val; j++) {
        const wl = readBitcoinVarInt(buf, off);
        off = wl.next + wl.val;
      }
    }
  }
  const locktimeBuf = buf.subarray(off, off + 4);
  off += 4;
  const txBuf = buf.subarray(start, off);
  const nonWitnessBuf = hasWitness
    ? Buffer.concat([versionBuf, buf.subarray(coreStart, coreEnd), locktimeBuf])
    : txBuf;
  return { txBuf, nonWitnessBuf, hasWitness, next: off };
}

function computeMerkleRootFromBranch(leafLE32, branchLE32Arr, index) {
  let cur = Buffer.from(leafLE32);
  let idx = Number(index) >>> 0;
  for (const sib of branchLE32Arr) {
    cur = idx & 1 ? doubleSha256(Buffer.concat([sib, cur])) : doubleSha256(Buffer.concat([cur, sib]));
    idx >>>= 1;
  }
  return cur;
}

/**
 * Verify an 80-byte raw Bitcoin block header: double-SHA256 block hash + compact nBits PoW target check.
 */
function verifyBitcoinHeaderPoW(rawHeaderHex80Bytes) {
  const buf = Buffer.isBuffer(rawHeaderHex80Bytes)
    ? rawHeaderHex80Bytes
    : hexToBuf(rawHeaderHex80Bytes, 80);
  if (buf.length !== 80) throw new Error(`Expected 80-byte header, got ${buf.length}`);
  const second = doubleSha256(buf);
  const blockHash = Buffer.from(second).reverse().toString("hex");

  const version = buf.readInt32LE(0);
  const prevBlock = Buffer.from(buf.subarray(4, 36)).reverse().toString("hex");
  const merkleRoot = Buffer.from(buf.subarray(36, 68)).reverse().toString("hex");
  const timestamp = buf.readUInt32LE(68);
  const bits = buf.readUInt32LE(72);
  const nonce = buf.readUInt32LE(76);
  const bitsHex = bits.toString(16).padStart(8, "0");

  const target = compactBitsToTarget(bits);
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
 * Verify an 80-byte raw Litecoin / pre-AuxPoW Dogecoin block header using scrypt(N=1024, r=1, p=1) PoW.
 */
function verifyScryptHeaderPoW(rawHeaderHex80Bytes) {
  const buf = Buffer.isBuffer(rawHeaderHex80Bytes)
    ? rawHeaderHex80Bytes
    : hexToBuf(rawHeaderHex80Bytes, 80);
  if (buf.length !== 80) throw new Error(`Expected 80-byte scrypt header, got ${buf.length}`);
  const blockHash = Buffer.from(doubleSha256(buf)).reverse().toString("hex");
  const scryptRaw = crypto.scryptSync(buf, buf, 32, { N: 1024, r: 1, p: 1 });
  const powHash = Buffer.from(scryptRaw).reverse().toString("hex");

  const version = buf.readInt32LE(0);
  const prevBlock = Buffer.from(buf.subarray(4, 36)).reverse().toString("hex");
  const merkleRoot = Buffer.from(buf.subarray(36, 68)).reverse().toString("hex");
  const timestamp = buf.readUInt32LE(68);
  const bits = buf.readUInt32LE(72);
  const nonce = buf.readUInt32LE(76);
  const bitsHex = bits.toString(16).padStart(8, "0");

  const target = compactBitsToTarget(bits);
  const powValid = target > 0n && BigInt(`0x${powHash}`) <= target;

  return {
    blockHash,
    powHash,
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
 * Parse and cryptographically verify a Dogecoin (or AuxPoW merged-mined) header serialized
 * in Bitcoin/Dogecoin P2P `headers` format (80-byte pure header + optional CAuxPow + optional txn_count).
 */
function parseAndVerifyAuxPowHeader(rawBytesOrHex, offset = 0, { expectTxnCountVarInt = true } = {}) {
  const buf = Buffer.isBuffer(rawBytesOrHex) ? rawBytesOrHex : hexToBuf(rawBytesOrHex);
  if (offset + 80 > buf.length) {
    throw new Error(`Truncated header at offset ${offset} (buffer length ${buf.length})`);
  }
  let off = offset;
  const childHdr80 = buf.subarray(off, off + 80);
  off += 80;

  const version = childHdr80.readInt32LE(0);
  const childHashLE = doubleSha256(childHdr80);
  const blockHash = Buffer.from(childHashLE).reverse().toString("hex");
  const prevBlock = Buffer.from(childHdr80.subarray(4, 36)).reverse().toString("hex");
  const merkleRoot = Buffer.from(childHdr80.subarray(36, 68)).reverse().toString("hex");
  const timestamp = childHdr80.readUInt32LE(68);
  const bits = childHdr80.readUInt32LE(72);
  const nonce = childHdr80.readUInt32LE(76);
  const bitsHex = bits.toString(16).padStart(8, "0");
  const target = compactBitsToTarget(bits);
  const isAuxPow = (version & 0x100) !== 0;

  if (!isAuxPow) {
    const pure = verifyScryptHeaderPoW(childHdr80);
    if (expectTxnCountVarInt && off < buf.length) {
      off = readBitcoinVarInt(buf, off).next;
    }
    return {
      isAuxPow: false,
      blockHash: pure.blockHash,
      powHash: pure.powHash,
      version,
      prevBlock,
      merkleRoot,
      timestamp,
      bitsHex,
      nonce,
      parentMerkleMatch: true,
      auxCommittedInCoinbase: true,
      scryptPowValid: pure.powValid,
      powValid: pure.powValid,
      nextOffset: off,
    };
  }

  const cb = parseSerializedBitcoinTx(buf, off);
  off = cb.next;
  off += 32; // CMerkleTx::hashBlock (unused for validation)

  const cbBranchCount = readBitcoinVarInt(buf, off);
  off = cbBranchCount.next;
  const cbBranch = [];
  for (let i = 0; i < cbBranchCount.val; i++) {
    cbBranch.push(buf.subarray(off, off + 32));
    off += 32;
  }
  const cbIndex = buf.readUInt32LE(off);
  off += 4;

  const chainBranchCount = readBitcoinVarInt(buf, off);
  off = chainBranchCount.next;
  const chainBranch = [];
  for (let i = 0; i < chainBranchCount.val; i++) {
    chainBranch.push(buf.subarray(off, off + 32));
    off += 32;
  }
  const chainIndex = buf.readUInt32LE(off);
  off += 4;

  if (off + 80 > buf.length) {
    throw new Error(`Truncated AuxPoW parentBlock header at offset ${off}`);
  }
  const parentHdr80 = buf.subarray(off, off + 80);
  off += 80;

  if (expectTxnCountVarInt && off < buf.length) {
    off = readBitcoinVarInt(buf, off).next;
  }

  const cbTxHashLE = doubleSha256(cb.nonWitnessBuf);
  const computedParentMerkleLE = computeMerkleRootFromBranch(cbTxHashLE, cbBranch, cbIndex);
  const parentMerkleMatch = computedParentMerkleLE.equals(parentHdr80.subarray(36, 68));

  const auxRootLE = computeMerkleRootFromBranch(childHashLE, chainBranch, chainIndex);
  const auxRootBE = Buffer.from(auxRootLE).reverse();
  const auxCommittedInCoinbase = cb.txBuf.includes(auxRootLE) || cb.txBuf.includes(auxRootBE);

  const parentScryptRaw = crypto.scryptSync(parentHdr80, parentHdr80, 32, { N: 1024, r: 1, p: 1 });
  const powHash = Buffer.from(parentScryptRaw).reverse().toString("hex");
  const scryptPowValid = target > 0n && BigInt(`0x${powHash}`) <= target;
  const parentBlockHash = Buffer.from(doubleSha256(parentHdr80)).reverse().toString("hex");

  return {
    isAuxPow: true,
    chainId: version >>> 16,
    blockHash,
    parentBlockHash,
    powHash,
    version,
    prevBlock,
    merkleRoot,
    timestamp,
    bitsHex,
    nonce,
    parentMerkleMatch,
    auxCommittedInCoinbase,
    scryptPowValid,
    powValid: Boolean(parentMerkleMatch && auxCommittedInCoinbase && scryptPowValid),
    nextOffset: off,
  };
}

function unpackBitsBE(buf, bitLen) {
  const out = [];
  let acc = 0;
  let bits = 0;
  const mask = (1 << bitLen) - 1;
  for (let i = 0; i < buf.length; i++) {
    acc = (acc << 8) | buf[i];
    bits += 8;
    while (bits >= bitLen) {
      bits -= bitLen;
      out.push((acc >>> bits) & mask);
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

/**
 * Cryptographically verify a Zcash Mainnet 1,487-byte block header (or raw block prefix):
 *   1. Equihash (n=200, k=9) Wagner 9-level binary-tree XOR collision proof via RFC-7693 ZcashPoW Blake2b
 *   2. Compact nBits PoW target check over double-SHA256 of the full 1,487-byte header
 *   3. Extraction of finalSaplingRoot / blockCommitmentsRoot for shielded-pool anchoring
 */
function verifyZcashEquihashHeader(rawHeaderOrBlockHex) {
  const fullBuf = Buffer.isBuffer(rawHeaderOrBlockHex)
    ? rawHeaderOrBlockHex
    : hexToBuf(rawHeaderOrBlockHex);
  if (fullBuf.length < 1487) {
    throw new Error(`Zcash Equihash(200,9) header requires >= 1487 bytes (got ${fullBuf.length})`);
  }
  const hdr1487 = fullBuf.subarray(0, 1487);
  if (hdr1487[140] !== 0xfd || hdr1487.readUInt16LE(141) !== 1344) {
    throw new Error("Invalid Zcash Equihash(200,9) solution length varint (expected 1344 bytes)");
  }

  const hdr140 = hdr1487.subarray(0, 140);
  const sol1344 = hdr1487.subarray(143, 1487);
  const blockHash = Buffer.from(doubleSha256(hdr1487)).reverse().toString("hex");
  const version = hdr140.readInt32LE(0);
  const prevBlock = Buffer.from(hdr140.subarray(4, 36)).reverse().toString("hex");
  const merkleRoot = Buffer.from(hdr140.subarray(36, 68)).reverse().toString("hex");
  const finalSaplingRoot = Buffer.from(hdr140.subarray(68, 100)).reverse().toString("hex");
  const timestamp = hdr140.readUInt32LE(100);
  const bits = hdr140.readUInt32LE(104);
  const bitsHex = bits.toString(16).padStart(8, "0");
  const nonceHex = hdr140.subarray(108, 140).toString("hex");

  const pers = Buffer.alloc(16);
  pers.write("ZcashPoW", 0, "ascii");
  pers.writeUInt32LE(200, 8);
  pers.writeUInt32LE(9, 12);

  const indices = unpackBitsBE(sol1344, 21);
  let validTree = indices.length === 512 && new Set(indices).size === 512;
  if (validTree) {
    let cur = indices.map((idx) => {
      const inBuf = Buffer.alloc(144);
      hdr140.copy(inBuf, 0);
      inBuf.writeUInt32LE(idx >>> 1, 140);
      const digest50 = blake2bPersonalized(inBuf, 50, pers);
      const half25 = (idx & 1) === 0 ? digest50.subarray(0, 25) : digest50.subarray(25, 50);
      return { limbs: unpackBitsBE(half25, 20), minIdx: idx };
    });

    for (let step = 0; step < 9 && validTree; step++) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) {
        const a = cur[i];
        const b = cur[i + 1];
        if (a.minIdx >= b.minIdx || (a.limbs[step] ^ b.limbs[step]) !== 0) {
          validTree = false;
          break;
        }
        const xored = new Array(10);
        for (let k = 0; k < 10; k++) xored[k] = a.limbs[k] ^ b.limbs[k];
        next.push({ limbs: xored, minIdx: a.minIdx });
      }
      cur = next;
    }
    if (validTree) {
      validTree = cur.length === 1 && cur[0].limbs.every((x) => x === 0);
    }
  }

  const target = compactBitsToTarget(bits);
  const targetValid = target > 0n && BigInt(`0x${blockHash}`) <= target;
  const powValid = Boolean(validTree && targetValid);

  return {
    blockHash,
    version,
    prevBlock,
    merkleRoot,
    finalSaplingRoot,
    timestamp,
    bitsHex,
    nonceHex,
    equihashValid: validTree,
    targetValid,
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
  blake2bPersonalized,
  blake2b256,
  compactBitsToTarget,
  encodeScaleCompact,
  verifySubstrateHeaderBlake2b,
  verifyBitcoinHeaderPoW,
  verifyScryptHeaderPoW,
  parseAndVerifyAuxPowHeader,
  verifyZcashEquihashHeader,
  verifyStellarHeaderXdr,
  signWithHpKey,
  verifyWithHpPubkey,
  generateHpKeypair,
  canonicalJson,
  sha256Hex,
};
