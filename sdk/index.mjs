/**
 * Evernode Sovereign Mesh v2.0 — ESM Developer SDK Entrypoint.
 *
 * Re-exports all declarative manifest helpers, BFT math utilities, deterministic app builders,
 * and pluggable chain adapter spec registration primitives for ESM consumers.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("./core.cjs");
const specs = require("../adapters/specs.cjs");

export const {
  BUILTIN_CHAIN_IDS,
  DEFAULT_MESH_CONFIG,
  XAHAU_CLASSIC_ADDR_RE,
  quorumNeeded,
  computeBftMath,
  computeRecommendedHostResources,
  validateMeshConfig,
  defineMeshConfig,
  validateMeshApp,
  defineMeshApp,
  settlement,
} = core;

export const {
  registerChainSpec,
  getChainSpec,
  listChainSpecs,
  listRegisteredChainIds,
  compactChainData,
  compactLocalChains,
  evaluateGenericChainQuorum,
} = specs;

export default {
  ...core,
  ...specs,
};
