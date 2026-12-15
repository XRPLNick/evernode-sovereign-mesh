/**
 * Modular Zero-Dependency Native Multi-Chain Settlement Builders (CJS).
 *
 * Shared cleanly by HotPocket BFT `defineMeshApp` modules (`contract/index.js`),
 * the container co-signer (`supervisor.mjs`), CLI, and developer settlement orchestrators.
 *
 * Supports:
 *   - HotPocket Ed25519 key (`ed<64-hex>`) -> Xahau/XRPL Classic Address (`r...`) & Stellar StrKey (`G...`)
 *   - Canonical Xahau / XRPL binary `Payment` + `Memos` + `MultiSign` (`SMT\0` prefix, `Signers` sorted by 20-byte AccountID)
 *   - Canonical Stellar XDR `Transaction` (`Payment`, `MemoText`, `SetOptions` `4-of-5` vault lock) + `TransactionV1Envelope`
 */

const crypto = require("node:crypto");

const XRPL_B58_ALPHABET = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";
const XRPL_B58_MAP = new Map([...XRPL_B58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]));

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_MAP = new Map([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const STELLAR_TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const STELLAR_PUBNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";
const XAHAU_TESTNET_NETWORK_ID = 21338;
const XAHAU_MAINNET_NETWORK_ID = 21337;

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

function sha512Half(buf) {
  return crypto.createHash("sha512").update(buf).digest().subarray(0, 32);
}

function ripemd160(buf) {
  return crypto.createHash("ripemd160").update(buf).digest();
}

function hpPubkeyToRaw32(hpPubkeyHex) {
  const clean = String(hpPubkeyHex || "").trim().toLowerCase();
  const buf = Buffer.from(clean, "hex");
  if (buf.length === 33 && buf[0] === 0xed) return buf.subarray(1, 33);
  if (buf.length === 32) return buf;
  throw new Error(`Invalid HotPocket Ed25519 public key: "${hpPubkeyHex}"`);
}

function hpPrivkeyToSeed32(hpPrivkeyHex) {
  const clean = String(hpPrivkeyHex || "").trim().toLowerCase();
  const buf = Buffer.from(clean, "hex");
  if ((buf.length === 65 || buf.length === 33) && buf[0] === 0xed) return buf.subarray(1, 33);
  if (buf.length === 64 || buf.length === 32) return buf.subarray(0, 32);
  throw new Error(`Invalid HotPocket Ed25519 private key length (${buf.length})`);
}

function signRawEd25519(messageBuf, seed32OrHpPrivHex) {
  const seed32 = Buffer.isBuffer(seed32OrHpPrivHex)
    ? seed32OrHpPrivHex
    : hpPrivkeyToSeed32(seed32OrHpPrivHex);
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed32]),
    format: "der",
    type: "pkcs8",
  });
  return crypto.sign(null, messageBuf, privKey);
}

function verifyRawEd25519(messageBuf, sigBuf, raw32OrHpPubHex) {
  try {
    const pub32 = Buffer.isBuffer(raw32OrHpPubHex)
      ? raw32OrHpPubHex
      : hpPubkeyToRaw32(raw32OrHpPubHex);
    if (!Buffer.isBuffer(sigBuf) || sigBuf.length !== 64) return false;
    const pubKey = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pub32]),
      format: "der",
      type: "spki",
    });
    return crypto.verify(null, messageBuf, pubKey, sigBuf);
  } catch {
    return false;
  }
}

/* ===========================
 *  XRPL / Xahau Base58Check
 * =========================== */

function xrplBase58Encode(buf) {
  let num = 0n;
  for (const b of buf) num = (num << 8n) | BigInt(b);
  let out = "";
  while (num > 0n) {
    out = XRPL_B58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of buf) {
    if (b === 0) out = XRPL_B58_ALPHABET[0] + out;
    else break;
  }
  return out;
}

function xrplBase58Decode(str) {
  let num = 0n;
  for (const ch of String(str || "")) {
    const val = XRPL_B58_MAP.get(ch);
    if (val === undefined) throw new Error(`Invalid XRPL Base58 character "${ch}"`);
    num = num * 58n + val;
  }
  const bytes = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const ch of String(str || "")) {
    if (ch === XRPL_B58_ALPHABET[0]) leadingZeros++;
    else break;
  }
  return Buffer.concat([Buffer.alloc(leadingZeros, 0), Buffer.from(bytes)]);
}

function encodeXahauClassicAddress(accountId20) {
  if (!Buffer.isBuffer(accountId20) || accountId20.length !== 20) {
    throw new Error("Xahau AccountID must be exactly 20 bytes");
  }
  const payload = Buffer.concat([Buffer.from([0x00]), accountId20]);
  const checksum = sha256(sha256(payload)).subarray(0, 4);
  return xrplBase58Encode(Buffer.concat([payload, checksum]));
}

function decodeXahauClassicAddress(rAddr) {
  const raw = xrplBase58Decode(rAddr);
  if (raw.length !== 25 || raw[0] !== 0x00) {
    throw new Error(`Invalid Xahau classic address: "${rAddr}"`);
  }
  const payload = raw.subarray(0, 21);
  const checksum = raw.subarray(21, 25);
  const expected = sha256(sha256(payload)).subarray(0, 4);
  if (!checksum.equals(expected)) {
    throw new Error(`Invalid Xahau classic address checksum: "${rAddr}"`);
  }
  return payload.subarray(1, 21);
}

function hpPubkeyToXahauAccountId(hpPubkeyHex) {
  const pub32 = hpPubkeyToRaw32(hpPubkeyHex);
  const prefixed33 = Buffer.concat([Buffer.from([0xed]), pub32]);
  return ripemd160(sha256(prefixed33));
}

function hpPubkeyToXahauAddress(hpPubkeyHex) {
  return encodeXahauClassicAddress(hpPubkeyToXahauAccountId(hpPubkeyHex));
}

/* ===========================
 *  Xahau / XRPL Binary Codec
 * =========================== */

function encodeXrplFieldId(typeCode, fieldCode) {
  if (typeCode < 16 && fieldCode < 16) return Buffer.from([(typeCode << 4) | fieldCode]);
  if (typeCode >= 16 && fieldCode < 16) return Buffer.from([fieldCode, typeCode]);
  if (typeCode < 16 && fieldCode >= 16) return Buffer.from([typeCode << 4, fieldCode]);
  return Buffer.from([0x00, typeCode, fieldCode]);
}

function encodeXrplVl(buf) {
  const len = buf.length;
  let prefix;
  if (len <= 192) {
    prefix = Buffer.from([len]);
  } else if (len <= 12480) {
    const v = len - 193;
    prefix = Buffer.from([193 + (v >> 8), v & 0xff]);
  } else if (len <= 918744) {
    const v = len - 12481;
    prefix = Buffer.from([241 + (v >> 16), (v >> 8) & 0xff, v & 0xff]);
  } else {
    throw new Error(`XRPL VL length too large: ${len}`);
  }
  return Buffer.concat([prefix, buf]);
}

function encodeXrplUInt16(fieldCode, value) {
  const v = Buffer.alloc(2);
  v.writeUInt16BE(Number(value), 0);
  return { typeCode: 1, fieldCode, buf: Buffer.concat([encodeXrplFieldId(1, fieldCode), v]) };
}

function encodeXrplUInt32(fieldCode, value) {
  const v = Buffer.alloc(4);
  v.writeUInt32BE(Number(value) >>> 0, 0);
  return { typeCode: 2, fieldCode, buf: Buffer.concat([encodeXrplFieldId(2, fieldCode), v]) };
}

function encodeXrplNativeAmount(fieldCode, drops) {
  const n = BigInt(drops);
  if (n < 0n || n > 100_000_000_000_000_000n) {
    throw new Error(`Invalid native Xahau drops amount: ${drops}`);
  }
  const v = Buffer.alloc(8);
  v.writeBigUInt64BE(0x4000000000000000n | n, 0);
  return { typeCode: 6, fieldCode, buf: Buffer.concat([encodeXrplFieldId(6, fieldCode), v]) };
}

function encodeXrplBlob(fieldCode, dataBuf) {
  return {
    typeCode: 7,
    fieldCode,
    buf: Buffer.concat([encodeXrplFieldId(7, fieldCode), encodeXrplVl(dataBuf)]),
  };
}

function encodeXrplAccountId(fieldCode, rAddrOrBuf20) {
  const acc20 = Buffer.isBuffer(rAddrOrBuf20) ? rAddrOrBuf20 : decodeXahauClassicAddress(rAddrOrBuf20);
  return {
    typeCode: 8,
    fieldCode,
    buf: Buffer.concat([encodeXrplFieldId(8, fieldCode), encodeXrplVl(acc20)]),
  };
}

function encodeXrplMemosArray(memoTypeUtf8, memoDataUtf8) {
  if (!memoTypeUtf8 && !memoDataUtf8) return null;
  const memoFields = [];
  if (memoTypeUtf8) memoFields.push(encodeXrplBlob(12, Buffer.from(String(memoTypeUtf8), "utf8")));
  if (memoDataUtf8) memoFields.push(encodeXrplBlob(13, Buffer.from(String(memoDataUtf8), "utf8")));
  memoFields.sort((a, b) => a.typeCode - b.typeCode || a.fieldCode - b.fieldCode);
  const memoObj = Buffer.concat([
    encodeXrplFieldId(14, 10), // Memo STObject
    ...memoFields.map((f) => f.buf),
    Buffer.from([0xe1]),
  ]);
  return {
    typeCode: 15,
    fieldCode: 9, // Memos STArray
    buf: Buffer.concat([encodeXrplFieldId(15, 9), memoObj, Buffer.from([0xf1])]),
  };
}

function encodeXrplSignersArray(signerEntries) {
  // XRPL/Xahau protocol REQUIRES Signers sorted ascending by 20-byte AccountID
  const normalized = signerEntries
    .map((s) => {
      const accountId20 = Buffer.isBuffer(s.accountId20)
        ? s.accountId20
        : s.account
        ? decodeXahauClassicAddress(s.account)
        : hpPubkeyToXahauAccountId(s.signingPubKeyHex || s.nodePubkey);
      const signingPubKeyBuf = Buffer.from(String(s.signingPubKeyHex || s.nodePubkey || "").trim(), "hex");
      const sigBuf = Buffer.from(String(s.signatureHex || s.txnSignatureHex || "").trim(), "hex");
      if (signingPubKeyBuf.length !== 33) {
        throw new Error(`Invalid Xahau Signer SigningPubKey length: ${signingPubKeyBuf.length}`);
      }
      if (sigBuf.length !== 64) {
        throw new Error(`Invalid Xahau Ed25519 TxnSignature length: ${sigBuf.length}`);
      }
      return { accountId20, signingPubKeyBuf, sigBuf };
    })
    .sort((a, b) => Buffer.compare(a.accountId20, b.accountId20));

  const signerObjs = normalized.map(({ accountId20, signingPubKeyBuf, sigBuf }) => {
    const inner = [
      encodeXrplBlob(3, signingPubKeyBuf), // SigningPubKey (7,3)
      encodeXrplBlob(4, sigBuf), // TxnSignature (7,4)
      encodeXrplAccountId(1, accountId20), // Account (8,1)
    ].sort((a, b) => a.typeCode - b.typeCode || a.fieldCode - b.fieldCode);
    return Buffer.concat([
      encodeXrplFieldId(14, 16), // Signer STObject
      ...inner.map((f) => f.buf),
      Buffer.from([0xe1]),
    ]);
  });

  return {
    typeCode: 15,
    fieldCode: 3, // Signers STArray (comes BEFORE Memos (15,9)!)
    buf: Buffer.concat([encodeXrplFieldId(15, 3), ...signerObjs, Buffer.from([0xf1])]),
  };
}

function serializeXahauPaymentFields(params, signerEntries = null) {
  const {
    account,
    destination,
    amountDrops,
    feeDrops = "1000",
    sequence,
    networkId = XAHAU_TESTNET_NETWORK_ID,
    flags = 0x80000000,
    memoTypeUtf8 = "",
    memoDataUtf8 = "",
  } = params;

  const fields = [
    encodeXrplUInt16(2, 0), // TransactionType = Payment (0)
    encodeXrplUInt32(1, networkId), // NetworkID (2, 1)
    encodeXrplUInt32(2, flags), // Flags (2, 2)
    encodeXrplUInt32(4, sequence), // Sequence (2, 4)
    encodeXrplNativeAmount(1, amountDrops), // Amount (6, 1)
    encodeXrplNativeAmount(8, feeDrops), // Fee (6, 8)
    encodeXrplBlob(3, Buffer.alloc(0)), // SigningPubKey = "" (7, 3) required for MultiSign
    encodeXrplAccountId(1, account), // Account (8, 1)
    encodeXrplAccountId(3, destination), // Destination (8, 3)
  ];

  const memosField = encodeXrplMemosArray(memoTypeUtf8, memoDataUtf8);
  if (memosField) fields.push(memosField);
  if (Array.isArray(signerEntries) && signerEntries.length > 0) {
    fields.push(encodeXrplSignersArray(signerEntries));
  }

  fields.sort((a, b) => a.typeCode - b.typeCode || a.fieldCode - b.fieldCode);
  return Buffer.concat(fields.map((f) => f.buf));
}

function buildDeterministicXahauPayment({
  account,
  destination,
  amountDrops,
  feeDrops = "1000",
  sequence,
  networkId = XAHAU_TESTNET_NETWORK_ID,
  flags = 0x80000000,
  memoTypeUtf8 = "",
  memoDataUtf8 = "",
}) {
  const txParams = {
    account: String(account).trim(),
    destination: String(destination).trim(),
    amountDrops: String(amountDrops),
    feeDrops: String(feeDrops),
    sequence: Number(sequence),
    networkId: Number(networkId),
    flags: Number(flags) >>> 0,
    memoTypeUtf8: String(memoTypeUtf8 || ""),
    memoDataUtf8: String(memoDataUtf8 || ""),
  };
  const unsignedBlob = serializeXahauPaymentFields(txParams, null);
  return {
    chain: "xahau",
    networkId: txParams.networkId,
    signingMode: "xrpl_multisign_txblob",
    ...txParams,
    txBlobHex: unsignedBlob.toString("hex").toUpperCase(),
  };
}

function buildXahauMultisignSigningPayload(txBlobHex, signerAccountOrHpPubkey) {
  const txBuf = Buffer.from(String(txBlobHex || "").trim(), "hex");
  let acc20;
  if (Buffer.isBuffer(signerAccountOrHpPubkey) && signerAccountOrHpPubkey.length === 20) {
    acc20 = signerAccountOrHpPubkey;
  } else if (String(signerAccountOrHpPubkey).startsWith("r")) {
    acc20 = decodeXahauClassicAddress(signerAccountOrHpPubkey);
  } else {
    acc20 = hpPubkeyToXahauAccountId(signerAccountOrHpPubkey);
  }
  return Buffer.concat([Buffer.from("534D5400", "hex"), txBuf, acc20]);
}

function assembleSignedXahauMultisignBlob(paymentSettlement, signerEntries) {
  const signedBuf = serializeXahauPaymentFields(paymentSettlement, signerEntries);
  const txHash = sha512Half(Buffer.concat([Buffer.from("54584E00", "hex"), signedBuf]))
    .toString("hex")
    .toUpperCase();
  return {
    txBlobHex: signedBuf.toString("hex").toUpperCase(),
    txHash,
  };
}

/* ===========================
 *  Stellar StrKey & XDR Codec
 * =========================== */

function crc16Xmodem(buf) {
  let crc = 0x0000;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) crc = ((crc << 1) ^ 0x1021) & 0xffff;
      else crc = (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32Decode(str) {
  const clean = String(str || "").trim().toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_MAP.get(ch);
    if (idx === undefined) throw new Error(`Invalid Stellar Base32 character "${ch}"`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function encodeStellarStrKey(versionByte, raw32) {
  if (!Buffer.isBuffer(raw32) || raw32.length !== 32) {
    throw new Error("Stellar StrKey payload must be 32 bytes");
  }
  const payload = Buffer.concat([Buffer.from([versionByte]), raw32]);
  const crcBuf = Buffer.alloc(2);
  crcBuf.writeUInt16LE(crc16Xmodem(payload), 0);
  return base32Encode(Buffer.concat([payload, crcBuf]));
}

function decodeStellarStrKey(str, expectedVersionByte = null) {
  const decoded = base32Decode(str);
  if (decoded.length !== 35) throw new Error(`Invalid Stellar StrKey length (${decoded.length})`);
  const versionByte = decoded[0];
  if (expectedVersionByte !== null && versionByte !== expectedVersionByte) {
    throw new Error(`Unexpected Stellar StrKey version byte ${versionByte} (expected ${expectedVersionByte})`);
  }
  const payload = decoded.subarray(0, 33);
  const crcGot = decoded.readUInt16LE(33);
  const crcExpected = crc16Xmodem(payload);
  if (crcGot !== crcExpected) {
    throw new Error("Invalid Stellar StrKey CRC16 checksum");
  }
  return payload.subarray(1, 33);
}

function hpPubkeyToStellarAddress(hpPubkeyHex) {
  return encodeStellarStrKey(6 << 3, hpPubkeyToRaw32(hpPubkeyHex));
}

function generateStellarKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pub32 = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const seed32 = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  return {
    publicKey: encodeStellarStrKey(6 << 3, pub32),
    secretSeed: encodeStellarStrKey(18 << 3, seed32),
    pub32,
    seed32,
  };
}

function xdrUint32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(Number(n) >>> 0, 0);
  return b;
}

function xdrInt64(n) {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt(n), 0);
  return b;
}

function xdrMuxedEd25519(gAddressOrBuf32) {
  const raw32 = Buffer.isBuffer(gAddressOrBuf32)
    ? gAddressOrBuf32
    : decodeStellarStrKey(gAddressOrBuf32, 6 << 3);
  return Buffer.concat([xdrUint32(0), raw32]); // KEY_TYPE_ED25519 = 0
}

function xdrMemo(memoText) {
  const str = String(memoText || "");
  if (!str) return xdrUint32(0); // MEMO_NONE
  let utf8 = Buffer.from(str, "utf8");
  if (utf8.length > 28) utf8 = utf8.subarray(0, 28);
  const padLen = (4 - (utf8.length % 4)) % 4;
  return Buffer.concat([xdrUint32(1), xdrUint32(utf8.length), utf8, Buffer.alloc(padLen, 0)]);
}

function xdrOptUint32(val) {
  if (val === undefined || val === null) return xdrUint32(0);
  return Buffer.concat([xdrUint32(1), xdrUint32(val)]);
}

function xdrOpPayment(destinationG, amountStroops) {
  return Buffer.concat([
    xdrUint32(0), // op.sourceAccount = null
    xdrUint32(1), // OperationType.PAYMENT = 1
    xdrMuxedEd25519(destinationG),
    xdrUint32(0), // ASSET_TYPE_NATIVE (XLM)
    xdrInt64(amountStroops),
  ]);
}

function xdrOpSetOptions({
  masterWeight = null,
  lowThreshold = null,
  medThreshold = null,
  highThreshold = null,
  signerEd25519Pub32 = null,
  signerWeight = null,
} = {}) {
  const signerBuf =
    signerEd25519Pub32 && signerWeight !== null
      ? Buffer.concat([
          xdrUint32(1), // signer present
          xdrUint32(0), // SIGNER_KEY_TYPE_ED25519 = 0
          signerEd25519Pub32,
          xdrUint32(signerWeight),
        ])
      : xdrUint32(0);

  return Buffer.concat([
    xdrUint32(0), // op.sourceAccount = null
    xdrUint32(5), // OperationType.SET_OPTIONS = 5
    xdrUint32(0), // inflationDest = null
    xdrUint32(0), // clearFlags = null
    xdrUint32(0), // setFlags = null
    xdrOptUint32(masterWeight),
    xdrOptUint32(lowThreshold),
    xdrOptUint32(medThreshold),
    xdrOptUint32(highThreshold),
    xdrUint32(0), // homeDomain = null
    signerBuf,
  ]);
}

function encodeStellarTransactionBody({
  sourceAccount,
  feeStroops,
  sequenceNumber,
  memoText = "",
  operations,
}) {
  return Buffer.concat([
    xdrMuxedEd25519(sourceAccount),
    xdrUint32(feeStroops),
    xdrInt64(sequenceNumber),
    xdrUint32(0), // Preconditions = PRECOND_NONE
    xdrMemo(memoText),
    xdrUint32(operations.length),
    ...operations,
    xdrUint32(0), // Transaction.ext = 0
  ]);
}

function computeStellarTxHash(txBodyXdrBuf, networkPassphrase = STELLAR_TESTNET_PASSPHRASE) {
  const networkId = sha256(Buffer.from(networkPassphrase, "utf8"));
  const sigBase = Buffer.concat([networkId, xdrUint32(2), txBodyXdrBuf]); // ENVELOPE_TYPE_TX = 2
  return sha256(sigBase);
}

function buildDeterministicStellarPayment({
  sourceAccount,
  destination,
  amountStroops,
  feeStroops = 1000,
  sequenceNumber,
  memoText = "",
  networkPassphrase = STELLAR_TESTNET_PASSPHRASE,
}) {
  const op = xdrOpPayment(destination, amountStroops);
  const txBodyXdr = encodeStellarTransactionBody({
    sourceAccount,
    feeStroops,
    sequenceNumber,
    memoText,
    operations: [op],
  });
  const txHashBuf = computeStellarTxHash(txBodyXdr, networkPassphrase);
  const txHashHex = txHashBuf.toString("hex");
  return {
    chain: "stellar",
    networkPassphrase,
    signingMode: "raw_digest_hex",
    sourceAccount: String(sourceAccount).trim(),
    destination: String(destination).trim(),
    amountStroops: String(amountStroops),
    feeStroops: Number(feeStroops),
    sequenceNumber: String(sequenceNumber),
    memoText: String(memoText || "").slice(0, 28),
    digestHex: txHashHex,
    expectedTxHash: txHashHex,
    txBodyXdrHex: txBodyXdr.toString("hex"),
  };
}

function assembleSignedStellarEnvelopeXdr(txBodyXdrHex, signatures) {
  const txBodyBuf = Buffer.from(String(txBodyXdrHex || "").trim(), "hex");
  const decorated = signatures.map((s) => {
    const pub32 = Buffer.isBuffer(s.pub32)
      ? s.pub32
      : s.stellarAddress
      ? decodeStellarStrKey(s.stellarAddress, 6 << 3)
      : hpPubkeyToRaw32(s.nodePubkey);
    const sigBuf = Buffer.from(String(s.signatureHex || "").trim(), "hex");
    if (sigBuf.length !== 64) {
      throw new Error(`Invalid Stellar Ed25519 signature length: ${sigBuf.length}`);
    }
    const hint4 = pub32.subarray(28, 32);
    return Buffer.concat([hint4, xdrUint32(64), sigBuf]);
  });

  const envelopeBuf = Buffer.concat([
    xdrUint32(2), // ENVELOPE_TYPE_TX = 2
    txBodyBuf,
    xdrUint32(decorated.length),
    ...decorated,
  ]);
  return envelopeBuf.toString("base64");
}

function buildStellarVaultSetupTx({
  vaultPublicKey,
  vaultSecretSeed,
  sequenceNumber,
  validatorHpPubkeys,
  threshold = 4,
  feePerOpStroops = 200,
  networkPassphrase = STELLAR_TESTNET_PASSPHRASE,
}) {
  const ops = validatorHpPubkeys.map((hpPk) =>
    xdrOpSetOptions({ signerEd25519Pub32: hpPubkeyToRaw32(hpPk), signerWeight: 1 })
  );
  ops.push(
    xdrOpSetOptions({
      masterWeight: 0,
      lowThreshold: threshold,
      medThreshold: threshold,
      highThreshold: threshold,
    })
  );

  const txBodyXdr = encodeStellarTransactionBody({
    sourceAccount: vaultPublicKey,
    feeStroops: ops.length * feePerOpStroops,
    sequenceNumber,
    memoText: `SMESH:${threshold}of${validatorHpPubkeys.length}`,
    operations: ops,
  });
  const txHashBuf = computeStellarTxHash(txBodyXdr, networkPassphrase);
  const seed32 = decodeStellarStrKey(vaultSecretSeed, 18 << 3);
  const pub32 = decodeStellarStrKey(vaultPublicKey, 6 << 3);
  const sigBuf = signRawEd25519(txHashBuf, seed32);
  const envelopeXdrBase64 = assembleSignedStellarEnvelopeXdr(txBodyXdr.toString("hex"), [
    { pub32, signatureHex: sigBuf.toString("hex") },
  ]);
  return {
    txHash: txHashBuf.toString("hex"),
    envelopeXdrBase64,
  };
}

/**
 * Compact 78-byte binary SMESH1 OP_RETURN payload (strictly <= Bitcoin's 80-byte OP_RETURN relay limit):
 *   [0..5]   "SMESH1" (6 bytes ASCII)
 *   [6..9]   uint32BE triggerNonce (4 bytes)
 *   [10..29] Xahau recipient AccountID (20 bytes)
 *   [30..61] Stellar recipient Ed25519 public key (32 bytes)
 *   [62..69] uint64BE xahauAmountDrops (8 bytes)
 *   [70..77] uint64BE stellarAmountStroops (8 bytes)
 */
function encodeSmesh1OpReturn({
  triggerNonce,
  xahauDestination,
  stellarDestination,
  xahauAmountDrops,
  stellarAmountStroops,
}) {
  const magic = Buffer.from("SMESH1", "ascii");
  const nonceBuf = Buffer.alloc(4);
  nonceBuf.writeUInt32BE(Number(triggerNonce) >>> 0, 0);
  const xah20 = decodeXahauClassicAddress(xahauDestination);
  const xlm32 = decodeStellarStrKey(stellarDestination, 6 << 3);
  const xahAmt = Buffer.alloc(8);
  xahAmt.writeBigUInt64BE(BigInt(xahauAmountDrops), 0);
  const xlmAmt = Buffer.alloc(8);
  xlmAmt.writeBigUInt64BE(BigInt(stellarAmountStroops), 0);
  const payload = Buffer.concat([magic, nonceBuf, xah20, xlm32, xahAmt, xlmAmt]);
  return {
    payloadBuf: payload,
    payloadHex: payload.toString("hex"),
    byteLength: payload.length,
  };
}

function decodeSmesh1OpReturn(payloadHex) {
  const buf = Buffer.from(String(payloadHex || "").trim(), "hex");
  if (buf.length !== 78) return null;
  if (buf.subarray(0, 6).toString("ascii") !== "SMESH1") return null;
  return {
    version: "SMESH1",
    triggerNonce: buf.readUInt32BE(6),
    xahauDestination: encodeXahauClassicAddress(buf.subarray(10, 30)),
    stellarDestination: encodeStellarStrKey(6 << 3, buf.subarray(30, 62)),
    xahauAmountDrops: buf.readBigUInt64BE(62).toString(),
    stellarAmountStroops: buf.readBigUInt64BE(70).toString(),
  };
}

module.exports = {
  STELLAR_TESTNET_PASSPHRASE,
  STELLAR_PUBNET_PASSPHRASE,
  XAHAU_TESTNET_NETWORK_ID,
  XAHAU_MAINNET_NETWORK_ID,
  hpPubkeyToRaw32,
  hpPrivkeyToSeed32,
  signRawEd25519,
  verifyRawEd25519,
  encodeXahauClassicAddress,
  decodeXahauClassicAddress,
  hpPubkeyToXahauAccountId,
  hpPubkeyToXahauAddress,
  buildDeterministicXahauPayment,
  buildXahauMultisignSigningPayload,
  assembleSignedXahauMultisignBlob,
  crc16Xmodem,
  encodeStellarStrKey,
  decodeStellarStrKey,
  hpPubkeyToStellarAddress,
  generateStellarKeypair,
  buildDeterministicStellarPayment,
  assembleSignedStellarEnvelopeXdr,
  buildStellarVaultSetupTx,
  encodeSmesh1OpReturn,
  decodeSmesh1OpReturn,
};
