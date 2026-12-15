/**
 * Modular 3-Chain Developer Starter: Ethereum (Helios) + Midnight ZK + Xahau Circuit Breaker.
 *
 * Notice that `mesh.json` only lists ["ethereum", "midnight", "xahau"] — so neither `bitcoind`
 * nor `mithril-client` runs inside the containers, minimizing RAM & disk footprint automatically.
 */

const path = require("node:path");
const { defineMeshApp } =
  globalThis.__SOVEREIGN_MESH_SDK__ || require(path.resolve(__dirname, "../../sdk/core.cjs"));

module.exports = defineMeshApp({
  name: "eth-midnight-treasury-circuit-breaker",
  version: "1.0.0",
  description: "Verifies Ethereum Helios BLS/MPT state + Midnight ZK finalized stateRoot before authorizing Xahau settlement.",
  initialState: {
    armed: false,
    minDepositContractEth: 1000000,
    authorizedCount: 0,
    lastAnchor: null,
  },
  actions: {
    check_solvency_and_arm(ctx) {
      const eth = ctx.verifiedChains?.ethereum;
      const night = ctx.verifiedChains?.midnight;
      if (!eth?.verified || !eth?.mptProofVerified) {
        return { ok: false, error: "ethereum_helios_proof_unverified" };
      }
      if (!night?.verified) {
        return { ok: false, error: "midnight_finality_unverified" };
      }
      const depositEth = Number(eth.depositContractEth || 0);
      const minEth = Number(ctx.params.minDepositContractEth ?? ctx.state.minDepositContractEth);
      const armed = depositEth >= minEth;
      const anchor = {
        ethHeight: eth.height,
        ethStateRoot: eth.stateRoot,
        depositContractEth: eth.depositContractEth,
        midnightHeight: night.height,
        midnightStateRoot: night.stateRoot,
        armed,
        lclSeqNo: ctx.lclSeqNo,
      };
      return {
        state: { ...ctx.state, armed, minDepositContractEth: minEth, lastAnchor: anchor },
        result: anchor,
        emitCertificate: true,
      };
    },

    trigger_settlement(ctx) {
      if (!ctx.state.armed) {
        return { ok: false, error: "circuit_breaker_not_armed" };
      }
      if (!ctx.verifiedChains?.xahau?.verified) {
        return { ok: false, error: "xahau_quorum_unverified" };
      }
      const count = Number(ctx.state.authorizedCount || 0) + 1;
      const receipt = {
        settlementId: count,
        recipient: String(ctx.params.recipient || ""),
        amountXah: Number(ctx.params.amountXah || 0),
        xahauLedgerIndex: ctx.verifiedChains.xahau.ledgerIndex,
        ethStateRoot: ctx.verifiedChains.ethereum?.stateRoot || "",
        midnightStateRoot: ctx.verifiedChains.midnight?.stateRoot || "",
      };
      return {
        state: { ...ctx.state, authorizedCount: count },
        result: receipt,
        emitCertificate: true,
      };
    },
  },
});
