/**
 * Pluggable Chain Adapter Registry (ESM).
 *
 * Unifies all 6 built-in L1 verifiers (Bitcoin, Ethereum Helios, Cardano Mithril,
 * Stellar XDR, Midnight Blake2b-256, Xahau UNL) and lets developers register custom
 * chain adapters via `registerAdapter(...)`.
 */

import { createRequire } from "node:module";
import {
  DEFAULT_BEACON_RPCS,
  DEFAULT_EXECUTION_RPC,
  DEFAULT_EXECUTION_RPCS,
  ETHEREUM_DEPOSIT_CONTRACT,
  buildHeliosDaemonSpec,
  formatWeiToEth,
  resolveVerifiedEthereumCheckpoint,
  selectHealthyExecutionRpc,
  verifyEthereumHelios,
} from "./ethereum.mjs";
import {
  verifyAlgorand,
  verifyBitcoinLocal,
  verifyCardanoMithril,
  verifyDogecoin,
  verifyLitecoin,
  verifyMidnightFinalized,
  verifySolanaFinalized,
  verifyStellarXdrQuorum,
  verifyXahauQuorum,
  verifyXrplLedger,
  verifyZcashEquihash,
} from "../container/verifiers.mjs";

const require = createRequire(import.meta.url);
const specs = require("./specs.cjs");

export const ADAPTERS = new Map();

function registerBuiltinAdapters() {
  const builtinVerifiers = {
    bitcoin: verifyBitcoinLocal,
    ethereum: verifyEthereumHelios,
    cardano: verifyCardanoMithril,
    stellar: verifyStellarXdrQuorum,
    midnight: verifyMidnightFinalized,
    xahau: verifyXahauQuorum,
    xrpl: verifyXrplLedger,
    litecoin: verifyLitecoin,
    dogecoin: verifyDogecoin,
    algorand: verifyAlgorand,
    solana: verifySolanaFinalized,
    zcash: verifyZcashEquihash,
  };

  for (const spec of specs.listChainSpecs()) {
    ADAPTERS.set(spec.id, {
      ...spec,
      verify: builtinVerifiers[spec.id],
    });
  }
}

registerBuiltinAdapters();

/**
 * Register a custom chain adapter in both the deterministic CJS spec registry
 * and the async ESM verifier map.
 */
export function registerAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw new Error("Adapter must be an object");
  }
  if (typeof adapter.verify !== "function") {
    throw new Error(`Adapter "${adapter.id}" must implement an async verify(opts) function`);
  }
  const spec = specs.registerChainSpec({
    id: adapter.id,
    title: adapter.title || adapter.id,
    icon: adapter.icon || "⛓",
    requiresDaemon: adapter.requiresDaemon || null,
    defaultNetwork: adapter.defaultNetwork || "mainnet",
    defaultProofMethod: adapter.defaultProofMethod || `${adapter.id}-custom-verifier`,
    trustSummary: adapter.trustSummary || "Custom developer-supplied chain verifier",
    compact:
      typeof adapter.compact === "function"
        ? adapter.compact
        : (c) => specs.compactChainData(adapter.id, c),
    evaluateQuorum:
      typeof adapter.evaluateQuorum === "function"
        ? adapter.evaluateQuorum
        : specs.evaluateGenericChainQuorum,
  });
  const entry = { ...spec, verify: adapter.verify };
  ADAPTERS.set(spec.id, entry);
  return entry;
}

export function getAdapter(id) {
  return ADAPTERS.get(String(id || "").trim().toLowerCase()) || null;
}

export function listAdapters() {
  return [...ADAPTERS.values()];
}

export async function runSelectedAdapters(chainIds, opts = {}) {
  const list = Array.isArray(chainIds) && chainIds.length > 0 ? chainIds : specs.BUILTIN_CHAIN_IDS;
  const entries = await Promise.all(
    list.map(async (rawId) => {
      const id = String(rawId).trim().toLowerCase();
      const adapter = getAdapter(id);
      if (!adapter || typeof adapter.verify !== "function") {
        return [
          id,
          {
            chain: id,
            verified: false,
            error: `No adapter registered for chain "${id}"`,
            checkedAt: new Date().toISOString(),
          },
        ];
      }
      const res = await adapter.verify(opts[id] || {});
      return [id, res];
    })
  );

  const chains = Object.fromEntries(entries);
  const verifiedCount = Object.values(chains).filter((c) => c && c.verified).length;
  return {
    updatedAt: new Date().toISOString(),
    enabledChains: list.map((c) => String(c).trim().toLowerCase()),
    verifiedCount,
    totalChains: list.length,
    allVerified: verifiedCount === list.length && list.length > 0,
    chains,
  };
}

export {
  DEFAULT_BEACON_RPCS,
  DEFAULT_EXECUTION_RPC,
  DEFAULT_EXECUTION_RPCS,
  ETHEREUM_DEPOSIT_CONTRACT,
  buildHeliosDaemonSpec,
  formatWeiToEth,
  resolveVerifiedEthereumCheckpoint,
  selectHealthyExecutionRpc,
  verifyEthereumHelios,
};
