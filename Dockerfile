# Evernode Sovereign Mesh — Multi-Chain Validating BFT Coordinator
#
# Co-locates inside every Evernode Sashimono container:
#   1. Evernode HotPocket Core (hpcore, hpfs, hpws) for 3-node BFT consensus + encrypted NPL
#   2. Official Bitcoin Core v28.1 (bitcoind + bitcoin-cli) for real P2P PoW + UTXO validation
#   3. Official IOG Cardano Mithril Client (mithril-client) for live SPO STM certificate verification
#   4. Cryptographic Stellar XDR SHA-256, Midnight SCALE Blake2b-256, & Xahau UNL Quorum verifiers
#   5. Live "Consensus X-Ray" Web Dashboard + 2-of-3 Ed25519 Cross-Chain Settlement API

ARG SASHIMONO_IMAGE=docker.io/evernode/sashimono:hp.latest-ubt.20.04-njs.20
ARG BITCOIN_IMAGE=docker.io/bitcoin/bitcoin:28.1
ARG MITHRIL_IMAGE=ghcr.io/input-output-hk/mithril-client:latest

FROM ${SASHIMONO_IMAGE} AS sashimono
FROM ${BITCOIN_IMAGE} AS bitcoin
FROM ${MITHRIL_IMAGE} AS mithril

FROM docker.io/library/node:20-slim AS contract-deps
WORKDIR /opt/sovereign-mesh/contract
COPY contract/package.json ./package.json
COPY contract/crypto.cjs ./crypto.cjs
COPY contract/index.js ./index.js
RUN npm install --omit=dev --no-audit --no-fund && chmod -R a+rX /opt/sovereign-mesh/contract

FROM docker.io/library/node:20-slim AS container-deps
WORKDIR /opt/sovereign-mesh/container
COPY container/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund && chmod -R a+rX /opt/sovereign-mesh/container

FROM docker.io/library/debian:trixie-slim AS runtime

LABEL org.opencontainers.image.title="evernode-sovereign-mesh" \
      org.opencontainers.image.description="3-Node HotPocket BFT Multi-Chain Coordinator running independently validating Bitcoin, Cardano Mithril, Stellar, Midnight, and Xahau verifiers on Evernode" \
      org.opencontainers.image.source="https://github.com/XRPLNick/evernode-sovereign-mesh" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="1.0.0"

ENV DEBIAN_FRONTEND=noninteractive \
    BITCOIN_NETWORK=signet \
    MESH_CLUSTER_WAIT=false

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      jq \
      libssl3 \
      nodejs \
      openssl \
      procps \
      sqlite3 \
      zlib1g \
      zstd && \
    rm -rf /var/lib/apt/lists/*

# 1. Evernode HotPocket runtime + isolated Ubuntu 20.04 shared libraries
COPY --from=sashimono /usr/local/bin/hotpocket /usr/local/bin/hotpocket
RUN mkdir -p /usr/local/lib/hotpocket
COPY --from=sashimono /usr/local/lib/libblake3.so /usr/local/lib/hotpocket/libblake3.so
COPY --from=sashimono /lib/x86_64-linux-gnu/libssl.so.1.1 /usr/local/lib/hotpocket/libssl.so.1.1
COPY --from=sashimono /lib/x86_64-linux-gnu/libcrypto.so.1.1 /usr/local/lib/hotpocket/libcrypto.so.1.1
COPY --from=sashimono /lib/x86_64-linux-gnu/libfuse3.so.3.9.0 /usr/local/lib/hotpocket/libfuse3.so.3.9.0
RUN ln -sf libfuse3.so.3.9.0 /usr/local/lib/hotpocket/libfuse3.so.3 && \
    echo "/usr/local/lib/hotpocket" > /etc/ld.so.conf.d/hotpocket.conf && ldconfig

# 2. Official Bitcoin Core v28.1 (bitcoind + bitcoin-cli)
COPY --from=bitcoin /opt/bitcoin-28.1/bin/bitcoind /usr/local/bin/bitcoind
COPY --from=bitcoin /opt/bitcoin-28.1/bin/bitcoin-cli /usr/local/bin/bitcoin-cli

# 3. Official IOG Cardano Mithril Client (statically linked)
COPY --from=mithril /app/bin/mithril-client /usr/local/bin/mithril-client

# 4. Contract, Supervisor, Verifiers, and Live Consensus X-Ray Dashboard
COPY --from=contract-deps /opt/sovereign-mesh/contract /opt/sovereign-mesh/contract
COPY --from=container-deps /opt/sovereign-mesh/container/node_modules /opt/sovereign-mesh/container/node_modules
COPY container/package.json /opt/sovereign-mesh/container/package.json
COPY container/entrypoint.sh /opt/sovereign-mesh/container/entrypoint.sh
COPY container/crypto-primitives.mjs /opt/sovereign-mesh/container/crypto-primitives.mjs
COPY container/verifiers.mjs /opt/sovereign-mesh/container/verifiers.mjs
COPY container/supervisor.mjs /opt/sovereign-mesh/container/supervisor.mjs
COPY container/dashboard.html /opt/sovereign-mesh/container/dashboard.html
RUN chmod +x /opt/sovereign-mesh/container/entrypoint.sh /opt/sovereign-mesh/container/supervisor.mjs /usr/local/bin/bitcoind /usr/local/bin/bitcoin-cli /usr/local/bin/mithril-client

# Verify all native binaries resolve cleanly inside Debian Trixie
RUN set -e; \
    for bin in /usr/local/bin/hotpocket/hpcore /usr/local/bin/hotpocket/hpfs /usr/local/bin/hotpocket/hpws /usr/local/bin/bitcoind /usr/local/bin/bitcoin-cli; do \
      echo "Checking ldd $bin"; \
      ldd "$bin" | grep -q "not found" && { ldd "$bin"; exit 1; } || true; \
    done; \
    /usr/local/bin/mithril-client --version

EXPOSE 8080 22860 8088

ENTRYPOINT ["/opt/sovereign-mesh/container/entrypoint.sh"]
CMD ["run", "/contract"]
