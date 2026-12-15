#!/usr/bin/env node
/**
 * Bitcoin Signet Native SegWit v0 (P2WPKH) + 78-Byte `SMESH1` OP_RETURN Trigger Tool.
 *
 * Uses pure Node.js crypto + elliptic (low-S BIP-143 canonical DER signatures) + Bech32 (`tb1q...`)
 * so any developer can create a Signet wallet, fund it from any Signet faucet, and broadcast a
 * single real Bitcoin Signet transaction committing exact Xahau & Stellar settlement instructions.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { settlement } from "../sdk/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRequire = createRequire(path.resolve(__dirname, "../cli/package.json"));

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

function hash160(buf) {
  return crypto.createHash("ripemd160").update(sha256(buf)).digest();
}

function doubleSha256(buf) {
  return sha256(sha256(buf));
}

function bech32Polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >>> i) & 1) chk ^= GEN[i];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data, fromBits, toBits, pad = true) {
  let acc = 0;
  let bits = 0;
  const ret = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >>> bits) & maxv);
    }
  }
  if (pad && bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  return ret;
}

export function encodeBech32SegwitV0(hrp, witnessProgram20) {
  const words = [0, ...convertBits(witnessProgram20, 8, 5, true)];
  const polymod = bech32Polymod([...bech32HrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((polymod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => BECH32_CHARSET[w]).join("")}`;
}

export function generateOrLoadSignetWallet(walletPath = ".btc-signet-wallet.json") {
  const resolved = path.resolve(walletPath);
  if (fs.existsSync(resolved)) {
    return JSON.parse(fs.readFileSync(resolved, "utf8"));
  }
  const EC = cliRequire("elliptic").ec;
  const ec = new EC("secp256k1");
  const privBuf = crypto.randomBytes(32);
  const key = ec.keyFromPrivate(privBuf);
  const pubCompressed = Buffer.from(key.getPublic(true, "array"));
  const pubKeyHash20 = hash160(pubCompressed);
  const address = encodeBech32SegwitV0("tb", pubKeyHash20);

  const wallet = {
    network: "signet",
    createdAt: new Date().toISOString(),
    address,
    pubKeyCompressedHex: pubCompressed.toString("hex"),
    pubKeyHashHex: pubKeyHash20.toString("hex"),
    privateKeyHex: privBuf.toString("hex"),
  };
  fs.writeFileSync(resolved, `${JSON.stringify(wallet, null, 2)}\n`, { mode: 0o600 });
  return wallet;
}

function encodeVarInt(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = 0xfd;
    b.writeUInt16LE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = 0xfe;
  b.writeUInt32LE(n, 1);
  return b;
}

function buildOpReturnScript(dataBuf) {
  if (dataBuf.length <= 0x4b) {
    return Buffer.concat([Buffer.from([0x6a, dataBuf.length]), dataBuf]);
  }
  if (dataBuf.length <= 0xff) {
    return Buffer.concat([Buffer.from([0x6a, 0x4c, dataBuf.length]), dataBuf]);
  }
  throw new Error(`OP_RETURN payload too large (${dataBuf.length} bytes)`);
}

/**
 * Construct and sign a standard SegWit v0 (BIP-143) P2WPKH transaction carrying a 78-byte SMESH1 OP_RETURN.
 */
export function buildSignedSegwitOpReturnTx({
  wallet,
  utxo,
  opReturnPayloadBuf,
  feeSats = 400,
}) {
  const EC = cliRequire("elliptic").ec;
  const ec = new EC("secp256k1");
  const key = ec.keyFromPrivate(wallet.privateKeyHex, "hex");
  const pubCompressed = Buffer.from(wallet.pubKeyCompressedHex, "hex");
  const pubKeyHash20 = Buffer.from(wallet.pubKeyHashHex, "hex");

  const inputValueSats = BigInt(utxo.value);
  const fee = BigInt(feeSats);
  const changeSats = inputValueSats - fee;
  if (changeSats < 546n) {
    throw new Error(`UTXO value (${inputValueSats} sats) too small for fee (${fee}) + dust limit (546)`);
  }

  const txidLe = Buffer.from(utxo.txid, "hex").reverse();
  const voutBuf = Buffer.alloc(4);
  voutBuf.writeUInt32LE(Number(utxo.vout), 0);
  const seqBuf = Buffer.from("fdffffff", "hex"); // RBF-enabled sequence

  // Output 0: OP_RETURN (0 sats)
  const opRetScript = buildOpReturnScript(opReturnPayloadBuf);
  const out0Val = Buffer.alloc(8);
  out0Val.writeBigUInt64LE(0n, 0);
  const out0 = Buffer.concat([out0Val, encodeVarInt(opRetScript.length), opRetScript]);

  // Output 1: P2WPKH change back to wallet
  const p2wpkhScript = Buffer.concat([Buffer.from([0x00, 0x14]), pubKeyHash20]);
  const out1Val = Buffer.alloc(8);
  out1Val.writeBigUInt64LE(changeSats, 0);
  const out1 = Buffer.concat([out1Val, encodeVarInt(p2wpkhScript.length), p2wpkhScript]);

  const versionBuf = Buffer.from("02000000", "hex");
  const locktimeBuf = Buffer.from("00000000", "hex");
  const hashPrevouts = doubleSha256(Buffer.concat([txidLe, voutBuf]));
  const hashSequence = doubleSha256(seqBuf);
  const hashOutputs = doubleSha256(Buffer.concat([out0, out1]));
  // BIP-143 P2WPKH scriptCode: OP_DUP OP_HASH160 <20-byte hash> OP_EQUALVERIFY OP_CHECKSIG
  const scriptCode = Buffer.concat([Buffer.from([0x19, 0x76, 0xa9, 0x14]), pubKeyHash20, Buffer.from([0x88, 0xac])]);
  const amountBuf = Buffer.alloc(8);
  amountBuf.writeBigUInt64LE(inputValueSats, 0);
  const sighashTypeBuf = Buffer.from("01000000", "hex"); // SIGHASH_ALL

  const preimage = Buffer.concat([
    versionBuf,
    hashPrevouts,
    hashSequence,
    txidLe,
    voutBuf,
    scriptCode,
    amountBuf,
    seqBuf,
    hashOutputs,
    locktimeBuf,
    sighashTypeBuf,
  ]);
  const sighash32 = doubleSha256(preimage);
  const derSig = Buffer.from(key.sign(sighash32, { canonical: true }).toDER());
  const sigWithHashType = Buffer.concat([derSig, Buffer.from([0x01])]);

  // Witness stack: [sigWithHashType, pubCompressed]
  const witness = Buffer.concat([
    Buffer.from([0x02]),
    encodeVarInt(sigWithHashType.length),
    sigWithHashType,
    encodeVarInt(pubCompressed.length),
    pubCompressed,
  ]);

  const inputSection = Buffer.concat([Buffer.from([0x01]), txidLe, voutBuf, Buffer.from([0x00]), seqBuf]);
  const outputSection = Buffer.concat([Buffer.from([0x02]), out0, out1]);

  // Non-witness serialization for txid calculation
  const legacyRaw = Buffer.concat([versionBuf, inputSection, outputSection, locktimeBuf]);
  const txid = doubleSha256(legacyRaw).reverse().toString("hex");

  // Full SegWit serialization
  const segwitRaw = Buffer.concat([versionBuf, Buffer.from([0x00, 0x01]), inputSection, outputSection, witness, locktimeBuf]);
  return {
    txid,
    rawTxHex: segwitRaw.toString("hex"),
    changeSats: Number(changeSats),
    feeSats: Number(fee),
  };
}

export async function fetchSignetUtxos(address, apiBase = "https://mempool.space/signet/api") {
  const res = await fetch(`${apiBase}/address/${address}/utxo`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Failed querying Signet UTXOs: HTTP ${res.status}`);
  return res.json();
}

export async function broadcastSignetTx(rawTxHex, apiBase = "https://mempool.space/signet/api") {
  const res = await fetch(`${apiBase}/tx`, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: rawTxHex,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Signet broadcast rejected (HTTP ${res.status}): ${text}`);
  return text.trim();
}

export async function waitForSignetConfirmation(txid, apiBase = "https://mempool.space/signet/api", timeoutMs = 900000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${apiBase}/tx/${txid}/status`, { signal: AbortSignal.timeout(10000) });
    if (res.ok) {
      const st = await res.json();
      if (st?.confirmed && st?.block_hash) {
        return { confirmed: true, blockHash: st.block_hash, blockHeight: st.block_height };
      }
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  throw new Error(`Timed out waiting for Bitcoin Signet block confirmation on ${txid}`);
}

const isDirectMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectMain) {
  const argv = process.argv.slice(2);
  const has = (k) => argv.includes(`--${k}`);
  const get = (k, def = null) => {
    const idx = argv.indexOf(`--${k}`);
    if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) return argv[idx + 1];
    const eq = argv.find((a) => a.startsWith(`--${k}=`));
    return eq ? eq.slice(k.length + 3) : def;
  };

  const walletPath = get("wallet", ".btc-signet-wallet.json");
  const wallet = generateOrLoadSignetWallet(walletPath);

  if (has("init-wallet") || !has("broadcast")) {
    const utxos = await fetchSignetUtxos(wallet.address).catch(() => []);
    const totalSats = utxos.reduce((s, u) => s + Number(u.value || 0), 0);
    console.log(
      JSON.stringify(
        {
          walletFile: path.resolve(walletPath),
          network: "signet",
          address: wallet.address,
          utxoCount: utxos.length,
          balanceSats: totalSats,
          explorerUrl: `https://mempool.space/signet/address/${wallet.address}`,
        },
        null,
        2
      )
    );
    process.exit(0);
  }

  const xahauDest = get("xahau-dest");
  const stellarDest = get("stellar-dest");
  const xahDrops = get("xah-drops", "2500000");
  const xlmStroops = get("xlm-stroops", "25000000");
  const triggerNonce = Number(get("nonce", String(Math.floor(Date.now() / 1000))));
  if (!xahauDest || !stellarDest) {
    console.error("Missing --xahau-dest <r...> and --stellar-dest <G...>");
    process.exit(1);
  }

  const utxos = await fetchSignetUtxos(wallet.address);
  const spendable = utxos.sort((a, b) => Number(b.value) - Number(a.value))[0];
  if (!spendable) {
    console.error(`No Signet UTXOs found on ${wallet.address}. Fund with >= 2,000 Signet sats first.`);
    process.exit(1);
  }

  const opRet = settlement.encodeSmesh1OpReturn({
    triggerNonce,
    xahauDestination: xahauDest,
    stellarDestination: stellarDest,
    xahauAmountDrops: xahDrops,
    stellarAmountStroops: xlmStroops,
  });
  const built = buildSignedSegwitOpReturnTx({
    wallet,
    utxo: spendable,
    opReturnPayloadBuf: opRet.payloadBuf,
    feeSats: 400,
  });
  const broadcastTxid = await broadcastSignetTx(built.rawTxHex);
  console.log(`Broadcast Bitcoin Signet trigger TX: ${broadcastTxid}`);
  console.log(`Explorer: https://mempool.space/signet/tx/${broadcastTxid}`);

  if (has("wait")) {
    console.log("Waiting for Signet block confirmation...");
    const conf = await waitForSignetConfirmation(broadcastTxid);
    console.log(JSON.stringify({ txid: broadcastTxid, ...conf, triggerNonce, explorerUrl: `https://mempool.space/signet/tx/${broadcastTxid}` }, null, 2));
  }
}
