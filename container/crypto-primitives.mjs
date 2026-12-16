import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cryptoLib = require("../contract/crypto.cjs");

export const {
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
} = cryptoLib;
