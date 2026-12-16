# Evernode Sovereign Mesh v3.1 — Modular Programmable Multi-Chain BFT Platform
#
# Co-locates inside every Evernode Sashimono container (daemons started ONLY for chains enabled in mesh.json):
#   1. Evernode HotPocket Core (hpcore, hpfs, hpws) for N-node BFT consensus + encrypted NPL
#   2. Official Bitcoin Core v32.1 (bitcoind + bitcoin-cli) for real P2P PoW + UTXO validation
#   3. Official a16z Ethereum Helios v0.12.2 Rust Light Client (portable baseline x86-64 BLS12-381 + MPT eth_getProof)
#   4. Official IOG Cardano Mithril Client (mithril-client) for live SPO STM certificate verification
#   5. Cryptographic verifiers across 12 chains (Bitcoin, Ethereum, Cardano, Stellar, Midnight, Xahau,
#      XRP Ledger, Litecoin, Dogecoin, Algorand, Solana, Zcash)
#   6. Modular SDK, Pluggable Chain Adapters, Custom App Runtime & Live "Consensus X-Ray" Web Dashboard

ARG SASHIMONO_IMAGE=docker.io/evernode/sashimono:hp.latest-ubt.20.04-njs.20
ARG BITCOIN_VERSION=32.1
ARG BITCOIN_SHA256=61545c17c3120fb7412f896d248b11993af04ec8817aad3649c55b2afb044963
ARG MITHRIL_IMAGE=ghcr.io/input-output-hk/mithril-client:latest
ARG HELIOS_VERSION=0.12.2
ARG HELIOS_SHA256=1fd773576b54040cd2c6e28d1f5b4103b0bbc22fffe77344ffea8fe9b8f108d8
ARG BUILD_PORTABLE_HELIOS=true

FROM ${SASHIMONO_IMAGE} AS sashimono
FROM ${MITHRIL_IMAGE} AS mithril

# Universal baseline x86-64 Helios builder (prevents SIGILL on non-ADX/non-AVX2/non-BMI2 Evernode host CPUs)
FROM docker.io/library/rust:1-bookworm AS helios-builder
ARG HELIOS_VERSION=0.12.2
ARG HELIOS_SHA256=1fd773576b54040cd2c6e28d1f5b4103b0bbc22fffe77344ffea8fe9b8f108d8
ARG BUILD_PORTABLE_HELIOS=true
RUN set -e; \
    if [ "${BUILD_PORTABLE_HELIOS}" = "true" ]; then \
      apt-get update && apt-get install -y --no-install-recommends git pkg-config libssl-dev clang cmake make perl && rm -rf /var/lib/apt/lists/*; \
      git clone --depth 1 --branch "${HELIOS_VERSION}" https://github.com/a16z/helios.git /src/helios; \
      cd /src/helios && \
      BLST_PORTABLE=1 \
      CFLAGS="-D__BLST_PORTABLE__ -march=x86-64 -mtune=generic" \
      CXXFLAGS="-D__BLST_PORTABLE__ -march=x86-64 -mtune=generic" \
      RUSTFLAGS="-C target-cpu=x86-64 -C target-feature=-avx,-avx2,-bmi1,-bmi2,-adx,-ssse3" \
      cargo build --release --locked -p helios-cli --bin helios; \
      install -m 0755 /src/helios/target/release/helios /usr/local/bin/helios; \
    else \
      curl -fsSL "https://github.com/a16z/helios/releases/download/${HELIOS_VERSION}/helios_linux_amd64.tar.gz" -o /tmp/helios.tar.gz; \
      echo "${HELIOS_SHA256}  /tmp/helios.tar.gz" | sha256sum -c -; \
      tar -xzf /tmp/helios.tar.gz -C /tmp; \
      install -m 0755 /tmp/helios /usr/local/bin/helios; \
      rm -rf /tmp/helios /tmp/helios.tar.gz; \
    fi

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

ARG BITCOIN_VERSION=32.1
ARG BITCOIN_SHA256=61545c17c3120fb7412f896d248b11993af04ec8817aad3649c55b2afb044963
ARG HELIOS_VERSION=0.12.2
ARG HELIOS_SHA256=1fd773576b54040cd2c6e28d1f5b4103b0bbc22fffe77344ffea8fe9b8f108d8

LABEL org.opencontainers.image.title="evernode-sovereign-mesh" \
      org.opencontainers.image.description="Modular Programmable HotPocket BFT Multi-Chain Platform with Bitcoin Core v32.1, Portable Ethereum Helios v0.12.2, Cardano Relay/Mithril, Stellar Core, Midnight Node+Indexer, Xahaud, and 12 Blockchain Adapters on Evernode" \
      org.opencontainers.image.source="https://github.com/XRPLNick/evernode-sovereign-mesh" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="3.2.0"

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

# 2. Official Bitcoin Core v32.1 (SHA-256 verified bitcoind + bitcoin-cli from bitcoincore.org)
RUN set -e; \
    curl -fsSL "https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_VERSION}/bitcoin-${BITCOIN_VERSION}-x86_64-linux-gnu.tar.gz" -o /tmp/bitcoin.tar.gz; \
    echo "${BITCOIN_SHA256}  /tmp/bitcoin.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/bitcoin.tar.gz -C /tmp; \
    install -m 0755 "/tmp/bitcoin-${BITCOIN_VERSION}/bin/bitcoind" /usr/local/bin/bitcoind; \
    install -m 0755 "/tmp/bitcoin-${BITCOIN_VERSION}/bin/bitcoin-cli" /usr/local/bin/bitcoin-cli; \
    rm -rf /tmp/bitcoin.tar.gz "/tmp/bitcoin-${BITCOIN_VERSION}"

# 3. Official IOG Cardano Mithril Client (statically linked)
COPY --from=mithril /app/bin/mithril-client /usr/local/bin/mithril-client

# 4. Official a16z Ethereum Helios v0.12.2 Rust Light Client (portable baseline x86-64)
COPY --from=helios-builder /usr/local/bin/helios /usr/local/bin/helios

# 5. Modular SDK, Pluggable Adapters, Reference Examples, Contract, Supervisor & Live Consensus X-Ray Dashboard
COPY mesh.json /opt/sovereign-mesh/mesh.json
COPY sdk/ /opt/sovereign-mesh/sdk/
COPY adapters/ /opt/sovereign-mesh/adapters/
COPY examples/ /opt/sovereign-mesh/examples/
COPY --from=contract-deps /opt/sovereign-mesh/contract /opt/sovereign-mesh/contract
COPY --from=container-deps /opt/sovereign-mesh/container/node_modules /opt/sovereign-mesh/container/node_modules
COPY container/package.json /opt/sovereign-mesh/container/package.json
COPY container/entrypoint.sh /opt/sovereign-mesh/container/entrypoint.sh
COPY container/bootstrap-bundle-daemon.mjs /opt/sovereign-mesh/container/bootstrap-bundle-daemon.mjs
COPY container/cgroup-telemetry.mjs /opt/sovereign-mesh/container/cgroup-telemetry.mjs
COPY container/daemons.mjs /opt/sovereign-mesh/container/daemons.mjs
COPY container/mesh-http-get.mjs /opt/sovereign-mesh/container/mesh-http-get.mjs
COPY container/p2p-spv.mjs /opt/sovereign-mesh/container/p2p-spv.mjs
COPY container/log-rotator.mjs /opt/sovereign-mesh/container/log-rotator.mjs
COPY container/crypto-primitives.mjs /opt/sovereign-mesh/container/crypto-primitives.mjs
COPY container/verifiers.mjs /opt/sovereign-mesh/container/verifiers.mjs
COPY container/supervisor.mjs /opt/sovereign-mesh/container/supervisor.mjs
COPY container/dashboard.html /opt/sovereign-mesh/container/dashboard.html
RUN printf '#!/bin/sh\nexec /usr/bin/node /opt/sovereign-mesh/container/mesh-http-get.mjs "$@"\n' > /usr/local/bin/mesh-http-get && \
    chmod +x /usr/local/bin/mesh-http-get /opt/sovereign-mesh/container/entrypoint.sh /opt/sovereign-mesh/container/supervisor.mjs /opt/sovereign-mesh/container/mesh-http-get.mjs /usr/local/bin/bitcoind /usr/local/bin/bitcoin-cli /usr/local/bin/mithril-client /usr/local/bin/helios

# Verify all native binaries resolve cleanly inside Debian Trixie
RUN set -e; \
    for bin in /usr/local/bin/hotpocket/hpcore /usr/local/bin/hotpocket/hpfs /usr/local/bin/hotpocket/hpws /usr/local/bin/bitcoind /usr/local/bin/bitcoin-cli /usr/local/bin/helios; do \
      echo "Checking ldd $bin"; \
      ldd "$bin" | grep -q "not found" && { ldd "$bin"; exit 1; } || true; \
    done; \
    /usr/local/bin/bitcoind --version | head -n 1 | grep -F "v${BITCOIN_VERSION}"; \
    /usr/local/bin/mithril-client --version; \
    /usr/local/bin/helios --version

EXPOSE 8080 22860 8088

ENTRYPOINT ["/opt/sovereign-mesh/container/entrypoint.sh"]
CMD ["run", "/contract"]
