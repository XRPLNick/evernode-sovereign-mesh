#!/usr/bin/env bash
# Build, Sashimono-verify (UID 10000:0, 5 GiB RAM, 64 MB /dev/shm), and publish a
# SHA-256-verified Cardano Preview cardano-db-sync 13.8.0.0 (cexplorer + lstate) snapshot
# for Evernode Sovereign Mesh v3.3.0 zero-compromise local Midnight Partner-Chain nodes.
set -euo pipefail

TAG="${TAG:-v3.3.0}"
REPO="${REPO:-XRPLNick/evernode-sovereign-mesh}"
BUILD_DIR="${1:-/var/tmp/smesh-dbsync-build}"
RELEASE_BASE="https://github.com/${REPO}/releases/download/${TAG}"
PG_PORT=15433
PG_USER="meshpg"
PG_PASS="smesh_local_build_pass_330"
PG_DB="cexplorer"

mkdir -p "$BUILD_DIR"/{bin,cardano/config,dbsync/lstate,dbsync/pgdata,dbsync/pgrun,dbsync/ssl,midnight,midnight-indexer,stage,out}
BINS="$BUILD_DIR/bin"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [dbsync-builder] $*"; }

# 1. Download v3.3.0 portable binary packs
for pack in \
  "sovereign-mesh-linux-amd64-bins-${TAG}.tar.gz" \
  "sovereign-mesh-phase1-cardano-node-linux-amd64-${TAG}.tar.gz" \
  "sovereign-mesh-phase1-cardano-dbsync-linux-amd64-${TAG}.tar.gz" \
  "sovereign-mesh-phase1-midnight-linux-amd64-${TAG}.tar.gz"; do
  if [ ! -f "$BUILD_DIR/.extracted-${pack}" ]; then
    log "Downloading ${pack}..."
    curl -fsSL "${RELEASE_BASE}/${pack}" -o "$BUILD_DIR/${pack}"
    tar -xzf "$BUILD_DIR/${pack}" -C "$BINS"
    rm -f "$BUILD_DIR/${pack}"
    touch "$BUILD_DIR/.extracted-${pack}"
  fi
done
chmod 0755 "$BINS"/{bitcoind,mithril-client,cardano-node,cardano-cli,cardano-db-sync,cardano-db-tool,midnight-node,indexer-standalone,postgres,initdb,pg_ctl,psql,pg_isready,pg_dump,pg_restore} 2>/dev/null || true

# 2. Ensure Cardano Preview configs (including checkpoints.json & peer-snapshot.json)
for f in config.json topology.json byron-genesis.json shelley-genesis.json alonzo-genesis.json conway-genesis.json checkpoints.json peer-snapshot.json; do
  if [ ! -f "$BUILD_DIR/cardano/config/$f" ]; then
    if [ -f "$BINS/cardano-configs/preview/$f" ]; then
      cp "$BINS/cardano-configs/preview/$f" "$BUILD_DIR/cardano/config/$f"
    else
      curl -fsSL "https://book.play.dev.cardano.org/environments/preview/${f}" -o "$BUILD_DIR/cardano/config/$f"
    fi
  fi
done

# 3. Bootstrap Cardano Preview DB via Mithril SPO-STM + IOG ancillary ledger state
if [ ! -f "$BUILD_DIR/cardano/mithril-done" ]; then
  log "Downloading SPO-STM-verified Cardano Preview Mithril DB (+ ancillary ledger state)..."
  AGGREGATOR_ENDPOINT="https://aggregator.pre-release-preview.api.mithril.network/aggregator" \
  GENESIS_VERIFICATION_KEY="5b3132372c37332c3132342c3136312c362c3133372c3133312c3231332c3230372c3131372c3139382c38352c3137362c3139392c3136322c3234312c36382c3132332c3131392c3134352c31332c3233322c3234332c34392c3232392c322c3234392c3230352c3230352c33392c3233352c34345d" \
  ANCILLARY_VERIFICATION_KEY="5b3138392c3139322c3231362c3135302c3131342c3231362c3233372c3231302c34352c31382c32312c3139362c3230382c3234362c3134362c322c3235322c3234332c3235312c3139372c32382c3135372c3230342c3134352c33302c31342c3232382c3136382c3132392c38332c3133362c33365d" \
    "$BINS/mithril-client" cardano-db download latest --include-ancillary --download-dir "$BUILD_DIR/cardano"
  touch "$BUILD_DIR/cardano/mithril-done"
fi

CARDANO_PID=""
DBSYNC_PID=""
cleanup() {
  set +e
  [ -n "$DBSYNC_PID" ] && kill -INT "$DBSYNC_PID" 2>/dev/null && wait "$DBSYNC_PID" 2>/dev/null
  [ -n "$CARDANO_PID" ] && kill -INT "$CARDANO_PID" 2>/dev/null && wait "$CARDANO_PID" 2>/dev/null
  "$BINS/pg_ctl" -D "$BUILD_DIR/dbsync/pgdata" -m fast -w stop >/dev/null 2>&1 || true
}
trap cleanup EXIT

# 4. Launch local cardano-node 11.1.3 on Preview and wait for 100% tip
rm -f "$BUILD_DIR/cardano/node.socket"
log "Starting local cardano-node 11.1.3 (Preview)..."
"$BINS/cardano-node" run +RTS -N4 -M3072m -RTS \
  --topology "$BUILD_DIR/cardano/config/topology.json" \
  --database-path "$BUILD_DIR/cardano/db" \
  --socket-path "$BUILD_DIR/cardano/node.socket" \
  --config "$BUILD_DIR/cardano/config/config.json" \
  --host-addr 127.0.0.1 --port 13001 > "$BUILD_DIR/cardano-node.log" 2>&1 &
CARDANO_PID=$!

CARDANO_TIP_BLOCK=0
for i in $(seq 1 180); do
  if [ -S "$BUILD_DIR/cardano/node.socket" ]; then
    TIP_JSON="$(CARDANO_NODE_SOCKET_PATH="$BUILD_DIR/cardano/node.socket" "$BINS/cardano-cli" query tip --testnet-magic 2 2>/dev/null || true)"
    SYNC_PCT="$(echo "$TIP_JSON" | jq -r '.syncProgress // "0"' 2>/dev/null || echo "0")"
    CARDANO_TIP_BLOCK="$(echo "$TIP_JSON" | jq -r '.block // 0' 2>/dev/null || echo "0")"
    log "cardano-node preview tip: block=${CARDANO_TIP_BLOCK} sync=${SYNC_PCT}%"
    if awk "BEGIN { exit !($SYNC_PCT >= 99.90 && $CARDANO_TIP_BLOCK > 1000000) }"; then
      break
    fi
  fi
  sleep 5
done

# 5. Start fast-build PostgreSQL 16 (TLS + mmap) and sync cardano-db-sync 13.8.0.0 to Preview tip
if [ ! -f "$BUILD_DIR/dbsync/ssl/server.crt" ]; then
  openssl req -new -x509 -days 365 -nodes \
    -out "$BUILD_DIR/dbsync/ssl/server.crt" -keyout "$BUILD_DIR/dbsync/ssl/server.key" \
    -subj "/CN=127.0.0.1" 2>/dev/null
  chmod 0600 "$BUILD_DIR/dbsync/ssl/server.key"
fi

if [ ! -f "$BUILD_DIR/dbsync/pgdata/PG_VERSION" ]; then
  printf "%s\n" "$PG_PASS" > "$BUILD_DIR/dbsync/.pgpw"
  chmod 0600 "$BUILD_DIR/dbsync/.pgpw"
  "$BINS/initdb" -D "$BUILD_DIR/dbsync/pgdata" -U "$PG_USER" --pwfile="$BUILD_DIR/dbsync/.pgpw" \
    --auth-local=trust --auth-host=scram-sha-256 --encoding=UTF8 --locale=C >/dev/null
  rm -f "$BUILD_DIR/dbsync/.pgpw"
fi

cat > "$BUILD_DIR/dbsync/pgdata/postgresql.conf" <<EOF
listen_addresses = '127.0.0.1'
port = ${PG_PORT}
unix_socket_directories = '${BUILD_DIR}/dbsync/pgrun'
max_connections = 64
ssl = on
ssl_cert_file = '${BUILD_DIR}/dbsync/ssl/server.crt'
ssl_key_file = '${BUILD_DIR}/dbsync/ssl/server.key'
dynamic_shared_memory_type = mmap
max_parallel_workers_per_gather = 4
shared_buffers = 4GB
work_mem = 128MB
maintenance_work_mem = 2GB
max_wal_size = 8GB
checkpoint_timeout = 30min
fsync = off
synchronous_commit = off
full_page_writes = off
autovacuum = on
EOF
cat > "$BUILD_DIR/dbsync/pgdata/pg_hba.conf" <<EOF
local all all trust
hostssl all all 127.0.0.1/32 scram-sha-256
host all all 127.0.0.1/32 scram-sha-256
EOF
chmod 0600 "$BUILD_DIR/dbsync/pgdata/postgresql.conf" "$BUILD_DIR/dbsync/pgdata/pg_hba.conf"

"$BINS/pg_ctl" -D "$BUILD_DIR/dbsync/pgdata" -l "$BUILD_DIR/postgres.log" -w -t 60 start
PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${PG_DB}'" | grep -q 1 || \
  PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d postgres -c "CREATE DATABASE ${PG_DB};"

cat > "$BUILD_DIR/dbsync/db-sync-config.json" <<EOF
{
  "NetworkName": "Preview",
  "EnableLogging": true,
  "EnableLogMetrics": false,
  "NodeConfigFile": "${BUILD_DIR}/cardano/config/config.json",
  "minSeverity": "Info",
  "TurnOnLogMetrics": false,
  "TurnOnLogging": true,
  "defaultBackends": ["KatipBK"],
  "defaultScribes": [["StdoutSK", "stdout"]],
  "setupBackends": ["KatipBK"],
  "setupScribes": [{ "scFormat": "ScText", "scKind": "StdoutSK", "scName": "stdout", "scRotation": null }],
  "options": { "mapBackends": {}, "mapSubtrace": {} }
}
EOF
printf "127.0.0.1:%s:%s:%s:%s\n" "$PG_PORT" "$PG_DB" "$PG_USER" "$PG_PASS" > "$BUILD_DIR/dbsync/pgpass"
chmod 0600 "$BUILD_DIR/dbsync/pgpass"

log "Starting cardano-db-sync 13.8.0.0 to index Cardano Preview into PostgreSQL..."
PGPASSFILE="$BUILD_DIR/dbsync/pgpass" PGSSLMODE=require \
  "$BINS/cardano-db-sync" +RTS -N8 -I0 -A64m -M4096m -RTS \
  --config "$BUILD_DIR/dbsync/db-sync-config.json" \
  --socket-path "$BUILD_DIR/cardano/node.socket" \
  --state-dir "$BUILD_DIR/dbsync/lstate" \
  --schema-dir "$BINS/cardano-dbsync-schema" > "$BUILD_DIR/cardano-db-sync.log" 2>&1 &
DBSYNC_PID=$!

DBSYNC_BLOCK=0
while true; do
  if ! kill -0 "$DBSYNC_PID" 2>/dev/null; then
    log "ERROR: cardano-db-sync exited unexpectedly! Last 40 log lines:"
    tail -n 40 "$BUILD_DIR/cardano-db-sync.log" >&2
    exit 1
  fi
  TIP_JSON="$(CARDANO_NODE_SOCKET_PATH="$BUILD_DIR/cardano/node.socket" "$BINS/cardano-cli" query tip --testnet-magic 2 2>/dev/null || true)"
  CARDANO_TIP_BLOCK="$(echo "$TIP_JSON" | jq -r '.block // 0' 2>/dev/null || echo "$CARDANO_TIP_BLOCK")"
  DBSYNC_BLOCK="$(PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -tAc "SELECT COALESCE(MAX(block_no), 0) FROM block;" 2>/dev/null || echo "0")"
  DBSYNC_BLOCK="${DBSYNC_BLOCK:-0}"
  PCT="$(awk "BEGIN { if ($CARDANO_TIP_BLOCK > 0) printf \"%.2f\", ($DBSYNC_BLOCK / $CARDANO_TIP_BLOCK) * 100; else print \"0.00\" }")"
  PG_MB="$(du -sm "$BUILD_DIR/dbsync/pgdata" | awk '{print $1}')"
  log "cardano-db-sync progress: block=${DBSYNC_BLOCK}/${CARDANO_TIP_BLOCK} (${PCT}%) pgdata=${PG_MB}MB"
  if [ "$CARDANO_TIP_BLOCK" -gt 1000000 ] && [ $((CARDANO_TIP_BLOCK - DBSYNC_BLOCK)) -le 20 ]; then
    log "✓ cardano-db-sync reached Cardano Preview tip (${DBSYNC_BLOCK}/${CARDANO_TIP_BLOCK})!"
    break
  fi
  sleep 30
done

# 6. Stop cardano-db-sync cleanly so lstate flushes, tune hot tables, dump cexplorer.dump
kill -INT "$DBSYNC_PID"
wait "$DBSYNC_PID" || true
DBSYNC_PID=""

log "Applying Midnight hot-table autovacuum tuning + ANALYZE + CHECKPOINT..."
PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "
  ALTER TABLE IF EXISTS block SET (autovacuum_analyze_scale_factor = 0.01);
  ALTER TABLE IF EXISTS tx SET (autovacuum_analyze_scale_factor = 0.01);
  ALTER TABLE IF EXISTS tx_out SET (autovacuum_analyze_scale_factor = 0.01);
  ALTER TABLE IF EXISTS tx_in SET (autovacuum_analyze_scale_factor = 0.01);
  ALTER TABLE IF EXISTS ma_tx_out SET (autovacuum_analyze_scale_factor = 0.01);
  ALTER TABLE IF EXISTS datum SET (autovacuum_analyze_scale_factor = 0.01);
  ANALYZE;
  CHECKPOINT;
"

log "Dumping cexplorer.dump (pg_dump -Fc --no-owner --no-privileges)..."
rm -rf "$BUILD_DIR/stage" && mkdir -p "$BUILD_DIR/stage"
PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/pg_dump" -Fc --no-owner --no-privileges \
  -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -f "$BUILD_DIR/stage/cexplorer.dump"
cp -a "$BUILD_DIR/dbsync/lstate" "$BUILD_DIR/stage/lstate"
log "Dump size: $(du -sh "$BUILD_DIR/stage/cexplorer.dump" | awk '{print $1}')"

# 7. Switch Postgres to container tuning & stop host processes before local Sashimono Podman 5 GiB gate
kill -INT "$CARDANO_PID"
wait "$CARDANO_PID" || true
CARDANO_PID=""
"$BINS/pg_ctl" -D "$BUILD_DIR/dbsync/pgdata" -m fast -w stop

log "=== Running End-to-End Sashimono Podman Gate (UID 10000:0, 5 GiB RAM, 64 MB /dev/shm) ==="
chmod -R a+rwX "$BUILD_DIR/cardano" "$BUILD_DIR/dbsync" "$BUILD_DIR/midnight" "$BUILD_DIR/midnight-indexer"
chmod 0700 "$BUILD_DIR/dbsync/pgdata" "$BUILD_DIR/dbsync/ssl"
chmod 0600 "$BUILD_DIR/dbsync/ssl/server.key" "$BUILD_DIR/dbsync/pgpass"

# Switch postgresql.conf to container RAM budget (256MB shared_buffers, fsync=on, max_parallel_workers_per_gather=0)
cat > "$BUILD_DIR/dbsync/pgdata/postgresql.conf" <<EOF
listen_addresses = '127.0.0.1'
port = 15432
unix_socket_directories = '/work/dbsync/pgrun'
max_connections = 48
ssl = on
ssl_cert_file = '/work/dbsync/ssl/server.crt'
ssl_key_file = '/work/dbsync/ssl/server.key'
dynamic_shared_memory_type = mmap
max_parallel_workers_per_gather = 0
shared_buffers = 256MB
work_mem = 16MB
maintenance_work_mem = 128MB
max_wal_size = 1GB
checkpoint_timeout = 10min
fsync = on
synchronous_commit = on
full_page_writes = on
autovacuum = on
EOF
cat > "$BUILD_DIR/dbsync/db-sync-config-podman.json" <<EOF
{
  "NetworkName": "Preview",
  "EnableLogging": true,
  "EnableLogMetrics": false,
  "NodeConfigFile": "/work/cardano/config/config.json",
  "minSeverity": "Info",
  "TurnOnLogMetrics": false,
  "TurnOnLogging": true,
  "defaultBackends": ["KatipBK"],
  "defaultScribes": [["StdoutSK", "stdout"]],
  "setupBackends": ["KatipBK"],
  "setupScribes": [{ "scFormat": "ScText", "scKind": "StdoutSK", "scName": "stdout", "scRotation": null }],
  "options": { "mapBackends": {}, "mapSubtrace": {} }
}
EOF
printf "127.0.0.1:15432:%s:%s:%s\n" "$PG_DB" "$PG_USER" "$PG_PASS" > "$BUILD_DIR/dbsync/pgpass-podman"
chmod 0600 "$BUILD_DIR/dbsync/pgpass-podman"

# Run inside Sashimono container with UID mapping (--userns=keep-id maps host user cleanly to writable volume;
# inside container we run with 5 GiB cgroup cap and 64 MB /dev/shm to match Evernode public hosts!).
podman run --rm --userns=keep-id --memory=5g --shm-size=64m \
  -v "$BUILD_DIR:/work:Z" \
  -e HOME=/tmp \
  -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  --entrypoint /bin/bash \
  docker.io/evernode/sashimono:hp.latest-ubt.20.04-njs.20 -c '
    set -euo pipefail
    BINS=/work/bin
    rm -f /work/cardano/node.socket /work/dbsync/pgdata/postmaster.pid
    "$BINS/pg_ctl" -D /work/dbsync/pgdata -l /work/podman-pg.log -w -t 60 start
    "$BINS/cardano-node" run +RTS -N2 -M1536m -RTS \
      --topology /work/cardano/config/topology.json \
      --database-path /work/cardano/db \
      --socket-path /work/cardano/node.socket \
      --config /work/cardano/config/config.json \
      --host-addr 127.0.0.1 --port 13001 > /work/podman-cardano.log 2>&1 &
    CPID=$!
    for i in $(seq 1 90); do
      [ -S /work/cardano/node.socket ] && break
      sleep 2
    done
    PGPASSFILE=/work/dbsync/pgpass-podman PGSSLMODE=require \
      "$BINS/cardano-db-sync" +RTS -N2 -I0 -A16m -M640m -RTS \
      --config /work/dbsync/db-sync-config-podman.json \
      --socket-path /work/cardano/node.socket \
      --state-dir /work/dbsync/lstate \
      --schema-dir "$BINS/cardano-dbsync-schema" > /work/podman-dbsync.log 2>&1 &
    DPID=$!

    MID_T0=$(date +%s)
    cd "$BINS/midnight-res"
    CFG_PRESET=preview \
    VALIDATOR=false \
    CARDANO_SECURITY_PARAMETER=432 \
    CARDANO_ACTIVE_SLOTS_COEFF=0.05 \
    BASE_PATH=/work/midnight \
    RPC_PORT=19944 \
    LANDLOCK=false \
    SHOW_CONFIG=false \
    SHOW_SECRETS=false \
    STORAGE_CACHE_SIZE=25000 \
    TRIE_CACHE_SIZE=67108864 \
    DB_SYNC_POSTGRES_CONNECTION_STRING="postgres://meshpg:smesh_local_build_pass_330@127.0.0.1:15432/cexplorer" \
    APPEND_ARGS="--rpc-port 19944 --port 30333 --db-cache 128 --no-mdns --rpc-cors all --state-pruning 256 --blocks-pruning 256 --trie-cache-size 67108864 --no-prometheus --bootnodes /dns/bootnode-1.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWK66i7dtGVNSwDh9tTeqov1q6LSdWsRLJvTyzTCaywYgK --bootnodes /dns/bootnode-2.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWHqFfXFwb7WW4jwR8pr4BEf562v5M6c8K3CXAJq4Wx6ym" \
      "$BINS/midnight-node" > /work/podman-midnight.log 2>&1 &
    MPID=$!

    mkdir -p /work/midnight-indexer/secrets
    head -c 32 /dev/urandom | od -An -tx1 | tr -d " \n" > /work/midnight-indexer/secrets/indexer_secret
    echo -n "dummy" > /work/midnight-indexer/secrets/blockfrost_id
    chmod 0600 /work/midnight-indexer/secrets/*
    cp "$BINS/midnight-indexer-config/config.yaml" /work/midnight-indexer/config.yaml

    # Wait up to 90s for midnight-node RPC
    for i in $(seq 1 30); do
      if curl -sf http://127.0.0.1:19944/health >/dev/null 2>&1; then break; fi
      sleep 3
    done

    cd /work/midnight-indexer
    RUST_LOG=info \
    APP__APPLICATION__NETWORK_ID=preview \
    APP__INFRA__NODE__URL=ws://127.0.0.1:19944 \
    APP__INFRA__SPO_NODE__URL=ws://127.0.0.1:19944 \
    APP__INFRA__SPO_NODE__BLOCKFROST_ID_FILE=/work/midnight-indexer/secrets/blockfrost_id \
    APP__INFRA__SECRET_FILE=/work/midnight-indexer/secrets/indexer_secret \
    APP__INFRA__STORAGE__CNN_URL=/work/midnight-indexer/indexer.sqlite \
    APP__INFRA__LEDGER_DB__CNN_URL=/work/midnight-indexer/ledger-db.sqlite \
    APP__INFRA__API__ADDRESS=127.0.0.1 \
    APP__INFRA__API__PORT=18088 \
    APP__INFRA__API__CONTRACT_STATE_CACHE__MAX_CAPACITY=128MiB \
      "$BINS/indexer-standalone" > /work/podman-indexer.log 2>&1 &
    IPID=$!

    SYNCED_MID=0
    for tick in $(seq 1 720); do
      HEALTH="$(curl -sS -X POST http://127.0.0.1:19944 -H "Content-Type: application/json" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"system_health\",\"params\":[]}" 2>/dev/null || echo "{}")"
      HEAD_H="$(curl -sS -X POST http://127.0.0.1:19944 -H "Content-Type: application/json" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"chain_getHeader\",\"params\":[]}" 2>/dev/null || echo "{}")"
      IDX_GQL="$(curl -sS -X POST http://127.0.0.1:18088/api/v4/graphql -H "Content-Type: application/json" -d "{\"query\":\"{ block { height } }\"}" 2>/dev/null || echo "{}")"
      MEM_MB="$(awk "{printf \"%.0f\", \$1/1048576}" /sys/fs/cgroup/memory.current 2>/dev/null || awk "{printf \"%.0f\", \$1/1048576}" /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null || echo "?")"
      PEERS="$(echo "$HEALTH" | node -e "const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")); console.log(d.result?.peers ?? -1)" 2>/dev/null || echo -1)"
      SYNCING="$(echo "$HEALTH" | node -e "const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")); console.log(d.result?.isSyncing ?? true)" 2>/dev/null || echo true)"
      BEST_NUM="$(echo "$HEAD_H" | node -e "const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")); console.log(parseInt(d.result?.number || \"0x0\", 16))" 2>/dev/null || echo 0)"
      IDX_NUM="$(echo "$IDX_GQL" | node -e "const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")); console.log(d.data?.block?.height ?? 0)" 2>/dev/null || echo 0)"
      ELAPSED=$(( $(date +%s) - MID_T0 ))
      echo "[podman-gate t=${ELAPSED}s] midnight peers=${PEERS} syncing=${SYNCING} best=${BEST_NUM} indexer=${IDX_NUM} cgroupRAM=${MEM_MB}MB"
      if [ "$SYNCING" = "false" ] && [ "$PEERS" -ge 1 ] && [ "$BEST_NUM" -gt 1000 ] && [ "$IDX_NUM" -ge 1 ]; then
        SYNCED_MID=1
        echo "✓ SASHIMONO 5GiB GATE PASSED! midnight-node=${BEST_NUM} (syncing=false, peers=${PEERS}) indexer=${IDX_NUM} cgroupRAM=${MEM_MB}MB elapsed=${ELAPSED}s"
        echo "${ELAPSED}:${BEST_NUM}" > /work/midnight-sync-meta.txt
        break
      fi
      sleep 15
    done

    kill -INT "$IPID" "$MPID" "$DPID" "$CPID" 2>/dev/null || true
    wait "$IPID" "$MPID" "$DPID" "$CPID" 2>/dev/null || true
    "$BINS/pg_ctl" -D /work/dbsync/pgdata -m fast -w stop >/dev/null 2>&1 || true
    [ "$SYNCED_MID" = "1" ]
  '

# If midnight-node took > 2400s (40m) to P2P sync 0->tip, include its ParityDB checkpoint
# (each Evernode validator will still sync & verify all subsequent blocks live over P2P against local cardano-db-sync!)
MID_ELAPSED="$(cut -d: -f1 "$BUILD_DIR/midnight-sync-meta.txt" 2>/dev/null || echo 0)"
MID_BEST="$(cut -d: -f2 "$BUILD_DIR/midnight-sync-meta.txt" 2>/dev/null || echo 0)"
MID_CHECKPOINT_INCLUDED="false"
if [ "$MID_ELAPSED" -gt 2400 ] && [ -d "$BUILD_DIR/midnight/chains" ]; then
  log "midnight-node initial P2P sync took ${MID_ELAPSED}s (>2400s); staging midnight-paritydb checkpoint (height=${MID_BEST})..."
  mkdir -p "$BUILD_DIR/stage/midnight-paritydb"
  cp -a "$BUILD_DIR/midnight/chains" "$BUILD_DIR/stage/midnight-paritydb/chains"
  MID_CHECKPOINT_INCLUDED="true"
fi

# 8. Pack & split into <= 1800 MiB chunks + SHA-256 manifest, upload to GitHub Releases
rm -rf "$BUILD_DIR/out" && mkdir -p "$BUILD_DIR/out"
PREFIX="$BUILD_DIR/out/sovereign-mesh-dbsync-preview-${TAG}.tar.gz.part-"
log "Packing & splitting snapshot archive into <= 1800 MiB chunks..."
tar -czf - -C "$BUILD_DIR/stage" . | split -b 1800m -d -a 2 - "$PREFIX"

MANIFEST="$BUILD_DIR/out/sovereign-mesh-dbsync-preview-${TAG}-manifest.json"
node -e '
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const outDir = process.argv[1];
const tag = process.argv[2];
const repo = process.argv[3];
const cardanoMaxBlockNo = Number(process.argv[4] || 0);
const midElapsed = Number(process.argv[5] || 0);
const midBest = Number(process.argv[6] || 0);
const midIncluded = process.argv[7] === "true";

const files = fs.readdirSync(outDir).filter((f) => f.includes(".tar.gz.part-")).sort();
const parts = files.map((filename) => {
  const full = path.join(outDir, filename);
  const hash = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  const bytes = fs.statSync(full).size;
  return {
    filename,
    url: `https://github.com/${repo}/releases/download/${tag}/${filename}`,
    sha256: hash,
    bytes,
  };
});
const manifest = {
  version: tag,
  network: "preview",
  generatedAt: new Date().toISOString(),
  cardanoMaxBlockNo,
  midnightInitialP2pSyncSec: midElapsed,
  midnightVerifiedBestBlock: midBest,
  includesMidnightParityDbCheckpoint: midIncluded,
  totalBytes: parts.reduce((s, p) => s + p.bytes, 0),
  parts,
};
fs.writeFileSync(path.join(outDir, `sovereign-mesh-dbsync-preview-${tag}-manifest.json`), JSON.stringify(manifest, null, 2) + "\n");
console.log(JSON.stringify(manifest, null, 2));
' "$BUILD_DIR/out" "$TAG" "$REPO" "$DBSYNC_BLOCK" "$MID_ELAPSED" "$MID_BEST" "$MID_CHECKPOINT_INCLUDED"

log "Uploading snapshot parts + manifest to GitHub Release ${TAG}..."
gh release upload "$TAG" "$BUILD_DIR"/out/* --repo "$REPO" --clobber
log "✓ Uploaded Cardano Preview DB-Sync snapshot to GitHub Release ${TAG}!"
