/**
 * Evernode Sovereign Mesh v2.0 — Declarative SDK Core (CJS, zero external dependencies).
 *
 * Provides:
 *   - `defineMeshConfig` / `validateMeshConfig` for declarative `mesh.json` manifests
 *   - `defineMeshApp` / `validateMeshApp` for custom deterministic HotPocket BFT applications
 *   - `quorumNeeded` / `computeBftMath` for transparent BFT safety & liveness calculations
 */

const { BUILTIN_CHAIN_IDS, listRegisteredChainIds } = require("../adapters/specs.cjs");
const settlementBuilders = require("./settlement/tx-builders.cjs");

const XAHAU_CLASSIC_ADDR_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,35}$/;
const MESH_NAME_RE = /^[a-z0-9][a-z0-9-_]{1,62}$/;

const DEFAULT_MESH_CONFIG = Object.freeze({
  name: "sovereign-mesh-flagship",
  version: "2.0.0",
  chains: ["bitcoin", "ethereum", "cardano", "stellar", "midnight", "xahau"],
  validators: 3,
  consensus: {
    threshold: 66,
    roundtimeMs: 2000,
  },
  chainOptions: {
    bitcoin: {
      requireFullSync: true,
      assumeValid: false,
    },
  },
  deployment: {
    mode: "public",
    pinnedHosts: [],
    minRamMb: 2048,
    minDiskMb: 12000,
    minReputation: 100,
    maxFeeEvr: 0.05,
    distinctIpPreferred: true,
    distinctIpRequired: false,
    distinctSubnet16Required: false,
    distinctRootDomainRequired: false,
    distinctAsnRequired: false,
    bitcoinNetwork: "signet",
  },
  app: {
    entry: "./examples/flagship-6chain/app.cjs",
  },
});

function quorumNeeded(unlSize, thresholdPct = 66) {
  const n = Math.max(0, Math.floor(Number(unlSize || 0)));
  if (n <= 1) return 1;
  const pct = Math.min(100, Math.max(51, Number(thresholdPct || 66)));
  return Math.min(n, Math.ceil((n * pct) / 100));
}

function computeBftMath(validators, thresholdPct = 66) {
  const n = Math.max(1, Math.floor(Number(validators || 1)));
  const pct = Math.min(100, Math.max(51, Number(thresholdPct || 66)));
  const requiredSigners = quorumNeeded(n, pct);
  const crashFaultTolerance = Math.max(0, n - requiredSigners);
  const byzantineFaultTolerance = pct >= 66 ? Math.floor((n - 1) / 3) : 0;
  return {
    validators: n,
    thresholdPct: pct,
    requiredSigners,
    crashFaultTolerance,
    byzantineFaultTolerance,
  };
}

function normalizeRawMeshConfig(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const consensus = src.consensus && typeof src.consensus === "object" ? src.consensus : {};
  const deployment = src.deployment && typeof src.deployment === "object" ? src.deployment : {};
  const app = src.app && typeof src.app === "object" ? src.app : {};
  const chainOptions = src.chainOptions && typeof src.chainOptions === "object" ? src.chainOptions : {};
  const btcOpts = chainOptions.bitcoin && typeof chainOptions.bitcoin === "object" ? chainOptions.bitcoin : {};

  const chains = Array.isArray(src.chains)
    ? src.chains.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean)
    : DEFAULT_MESH_CONFIG.chains.slice();

  const pinnedHosts = Array.isArray(deployment.pinnedHosts)
    ? deployment.pinnedHosts.map((h) => String(h || "").trim()).filter(Boolean)
    : [];

  return {
    name: String(src.name ?? DEFAULT_MESH_CONFIG.name).trim(),
    version: String(src.version ?? DEFAULT_MESH_CONFIG.version).trim(),
    chains,
    validators: Number(src.validators ?? DEFAULT_MESH_CONFIG.validators),
    consensus: {
      threshold: Number(consensus.threshold ?? DEFAULT_MESH_CONFIG.consensus.threshold),
      roundtimeMs: Number(consensus.roundtimeMs ?? DEFAULT_MESH_CONFIG.consensus.roundtimeMs),
    },
    chainOptions: {
      ...chainOptions,
      bitcoin: {
        requireFullSync:
          btcOpts.requireFullSync !== undefined
            ? Boolean(btcOpts.requireFullSync)
            : DEFAULT_MESH_CONFIG.chainOptions.bitcoin.requireFullSync,
        assumeValid:
          btcOpts.assumeValid !== undefined
            ? Boolean(btcOpts.assumeValid)
            : DEFAULT_MESH_CONFIG.chainOptions.bitcoin.assumeValid,
      },
    },
    deployment: {
      mode: String(deployment.mode ?? DEFAULT_MESH_CONFIG.deployment.mode).trim().toLowerCase(),
      pinnedHosts,
      minRamMb: Number(deployment.minRamMb ?? DEFAULT_MESH_CONFIG.deployment.minRamMb),
      minDiskMb: Number(deployment.minDiskMb ?? DEFAULT_MESH_CONFIG.deployment.minDiskMb),
      minReputation: Number(deployment.minReputation ?? DEFAULT_MESH_CONFIG.deployment.minReputation),
      maxFeeEvr: Number(deployment.maxFeeEvr ?? DEFAULT_MESH_CONFIG.deployment.maxFeeEvr),
      distinctIpPreferred:
        deployment.distinctIpPreferred !== undefined
          ? Boolean(deployment.distinctIpPreferred)
          : DEFAULT_MESH_CONFIG.deployment.distinctIpPreferred,
      distinctIpRequired:
        deployment.distinctIpRequired !== undefined
          ? Boolean(deployment.distinctIpRequired)
          : DEFAULT_MESH_CONFIG.deployment.distinctIpRequired,
      distinctSubnet16Required:
        deployment.distinctSubnet16Required !== undefined
          ? Boolean(deployment.distinctSubnet16Required)
          : DEFAULT_MESH_CONFIG.deployment.distinctSubnet16Required,
      distinctRootDomainRequired:
        deployment.distinctRootDomainRequired !== undefined
          ? Boolean(deployment.distinctRootDomainRequired)
          : DEFAULT_MESH_CONFIG.deployment.distinctRootDomainRequired,
      distinctAsnRequired:
        deployment.distinctAsnRequired !== undefined
          ? Boolean(deployment.distinctAsnRequired)
          : DEFAULT_MESH_CONFIG.deployment.distinctAsnRequired,
      bitcoinNetwork: String(deployment.bitcoinNetwork ?? DEFAULT_MESH_CONFIG.deployment.bitcoinNetwork)
        .trim()
        .toLowerCase(),
    },
    app: {
      entry: String(app.entry ?? DEFAULT_MESH_CONFIG.app.entry).trim(),
    },
  };
}

function validateMeshConfig(rawConfig, { customChainIds = [] } = {}) {
  const errors = [];
  const warnings = [];
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    return {
      valid: false,
      errors: ["mesh.json root must be a JSON object"],
      warnings,
      config: null,
      bftMath: null,
    };
  }

  const config = normalizeRawMeshConfig(rawConfig);
  const allowedChains = new Set([
    ...BUILTIN_CHAIN_IDS,
    ...listRegisteredChainIds(),
    ...customChainIds.map((c) => String(c).trim().toLowerCase()),
  ]);

  if (!MESH_NAME_RE.test(config.name)) {
    errors.push(`Invalid mesh name "${config.name}": must match ${MESH_NAME_RE}`);
  }

  if (!Array.isArray(config.chains) || config.chains.length === 0) {
    errors.push("chains must be a non-empty array of chain adapter IDs");
  } else {
    const seenChains = new Set();
    for (const chain of config.chains) {
      if (!allowedChains.has(chain)) {
        errors.push(`Unsupported chain adapter "${chain}". Supported: ${[...allowedChains].join(", ")}`);
      }
      if (seenChains.has(chain)) {
        errors.push(`Duplicate chain adapter "${chain}" in chains[]`);
      }
      seenChains.add(chain);
    }
  }

  if (!Number.isInteger(config.validators) || config.validators < 1 || config.validators > 15) {
    errors.push(`validators must be an integer between 1 and 15 (got ${config.validators})`);
  } else {
    if (config.validators < 3) {
      warnings.push(
        `validators=${config.validators} does not provide Byzantine fault tolerance; use >= 3 (odd count recommended: 3, 5, 7)`
      );
    } else if (config.validators % 2 === 0) {
      warnings.push(`validators=${config.validators} is even; odd validator counts (3, 5, 7) maximize BFT quorum efficiency`);
    }
  }

  if (!Number.isInteger(config.consensus.threshold) || config.consensus.threshold < 51 || config.consensus.threshold > 100) {
    errors.push(`consensus.threshold must be an integer between 51 and 100 (got ${config.consensus.threshold})`);
  } else if (config.consensus.threshold < 66) {
    warnings.push(
      `consensus.threshold=${config.consensus.threshold}% is below the classic 66% BFT supermajority threshold`
    );
  }

  if (
    !Number.isInteger(config.consensus.roundtimeMs) ||
    config.consensus.roundtimeMs < 1500 ||
    config.consensus.roundtimeMs > 15000
  ) {
    errors.push(`consensus.roundtimeMs must be an integer between 1500 and 15000 ms (got ${config.consensus.roundtimeMs})`);
  }

  if (config.deployment.mode !== "public" && config.deployment.mode !== "pinned") {
    errors.push(`deployment.mode must be "public" or "pinned" (got "${config.deployment.mode}")`);
  }

  if (config.deployment.mode === "pinned") {
    if (config.deployment.pinnedHosts.length !== config.validators) {
      errors.push(
        `deployment.mode="pinned" requires pinnedHosts.length (${config.deployment.pinnedHosts.length}) === validators (${config.validators}); public fallback is forbidden in pinned mode`
      );
    }
    const seenHosts = new Set();
    for (const addr of config.deployment.pinnedHosts) {
      if (!XAHAU_CLASSIC_ADDR_RE.test(addr)) {
        errors.push(`Invalid Xahau host address in deployment.pinnedHosts: "${addr}"`);
      }
      if (seenHosts.has(addr)) {
        errors.push(`Duplicate host address in deployment.pinnedHosts: "${addr}"`);
      }
      seenHosts.add(addr);
    }
  } else if (config.deployment.mode === "public" && config.deployment.pinnedHosts.length > 0) {
    warnings.push(
      `deployment.pinnedHosts has ${config.deployment.pinnedHosts.length} entries but deployment.mode is "public" (pinnedHosts are ignored in public mode)`
    );
  }

  if (!Number.isFinite(config.deployment.minRamMb) || config.deployment.minRamMb < 512) {
    errors.push(`deployment.minRamMb must be >= 512 (got ${config.deployment.minRamMb})`);
  }
  if (!Number.isFinite(config.deployment.minDiskMb) || config.deployment.minDiskMb < 2048) {
    errors.push(`deployment.minDiskMb must be >= 2048 (got ${config.deployment.minDiskMb})`);
  }
  if (!Number.isFinite(config.deployment.minReputation) || config.deployment.minReputation < 0 || config.deployment.minReputation > 255) {
    errors.push(`deployment.minReputation must be between 0 and 255 (got ${config.deployment.minReputation})`);
  }
  if (!Number.isFinite(config.deployment.maxFeeEvr) || config.deployment.maxFeeEvr <= 0) {
    errors.push(`deployment.maxFeeEvr must be > 0 (got ${config.deployment.maxFeeEvr})`);
  }
  if (!["signet", "mainnet", "testnet4", "testnet"].includes(config.deployment.bitcoinNetwork)) {
    errors.push(`Unsupported deployment.bitcoinNetwork "${config.deployment.bitcoinNetwork}"`);
  }

  if (!config.app.entry || typeof config.app.entry !== "string") {
    errors.push("app.entry must be a non-empty relative path to a defineMeshApp CJS module");
  }

  const bftMath = computeBftMath(config.validators, config.consensus.threshold);
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    config,
    bftMath,
  };
}

function defineMeshConfig(rawConfig, opts = {}) {
  const result = validateMeshConfig(rawConfig, opts);
  if (!result.valid) {
    throw new Error(`Invalid mesh config:\n  - ${result.errors.join("\n  - ")}`);
  }
  return result.config;
}

function validateMeshApp(appObj) {
  const errors = [];
  if (!appObj || typeof appObj !== "object" || Array.isArray(appObj)) {
    return { valid: false, errors: ["Mesh app must export an object created with defineMeshApp(...)"] };
  }
  if (!appObj.name || typeof appObj.name !== "string") {
    errors.push("app.name must be a non-empty string");
  }
  if (appObj.initialState === undefined || typeof appObj.initialState !== "object" || appObj.initialState === null || Array.isArray(appObj.initialState)) {
    errors.push("app.initialState must be a plain JSON-serializable object");
  } else {
    try {
      JSON.stringify(appObj.initialState);
    } catch {
      errors.push("app.initialState must be JSON-serializable");
    }
  }
  if (!appObj.actions || typeof appObj.actions !== "object" || Array.isArray(appObj.actions)) {
    errors.push("app.actions must be a map of deterministic action handlers");
  } else {
    const actionNames = Object.keys(appObj.actions);
    if (actionNames.length === 0) {
      errors.push("app.actions must define at least one action");
    }
    for (const k of actionNames) {
      if (typeof appObj.actions[k] !== "function") {
        errors.push(`app.actions.${k} must be a synchronous function(ctx)`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function defineMeshApp(def) {
  const normalized = {
    __sovereignMeshApp: true,
    name: String(def?.name || "").trim(),
    version: String(def?.version || "1.0.0").trim(),
    description: String(def?.description || "").trim(),
    initialState:
      def?.initialState && typeof def.initialState === "object" && !Array.isArray(def.initialState)
        ? JSON.parse(JSON.stringify(def.initialState))
        : {},
    actions: def?.actions || {},
  };
  const check = validateMeshApp(normalized);
  if (!check.valid) {
    throw new Error(`Invalid mesh app definition:\n  - ${check.errors.join("\n  - ")}`);
  }
  return normalized;
}

module.exports = {
  BUILTIN_CHAIN_IDS,
  DEFAULT_MESH_CONFIG,
  XAHAU_CLASSIC_ADDR_RE,
  quorumNeeded,
  computeBftMath,
  validateMeshConfig,
  defineMeshConfig,
  validateMeshApp,
  defineMeshApp,
  settlement: settlementBuilders,
};
