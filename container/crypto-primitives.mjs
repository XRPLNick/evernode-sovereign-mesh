import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cryptoLib = require("../contract/crypto.cjs");

export const {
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
} = cryptoLib;
