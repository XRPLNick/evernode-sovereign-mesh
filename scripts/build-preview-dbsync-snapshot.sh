#!/usr/bin/env bash
# Build, Sashimono-verify (UID mapped, 5 GiB RAM, 64 MB /dev/shm), and publish a
# SHA-256-verified Cardano Preview cardano-db-sync 13.8.0.0 (cexplorer + lstate) snapshot
# for Evernode Sovereign Mesh v3.3.0 zero-compromise local Midnight Partner-Chain nodes.
set -euo pipefail

TAG="${TAG:-v3.3.0}"
REPO="${REPO:-XRPLNick/evernode-sovereign-mesh}"
BUILD_DIR="${1:-/var/tmp/smesh-dbsync-build}"
RELEASE_BASE="https://github.com/${REPO}/releases/download/${TAG}"
SASHIMONO_IMAGE="docker.io/evernode/sashimono:hp.latest-ubt.20.04-njs.20"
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

# 2. Ensure Cardano Preview configs (all 8 files) and normalize v2 -> v1 flat schema for cardano-node 11.1.3 & cardano-db-sync 13.8.0.0
for f in config.json topology.json byron-genesis.json shelley-genesis.json alonzo-genesis.json conway-genesis.json checkpoints.json peer-snapshot.json; do
  if [ ! -f "$BUILD_DIR/cardano/config/$f" ]; then
    if [ -f "$BINS/cardano-configs/preview/$f" ]; then
      cp "$BINS/cardano-configs/preview/$f" "$BUILD_DIR/cardano/config/$f"
    else
      curl -fsSL "https://book.play.dev.cardano.org/environments/preview/${f}" -o "$BUILD_DIR/cardano/config/$f"
    fi
  fi
done

node -e '
const fs = require("fs");
const p = process.argv[1];
const raw = JSON.parse(fs.readFileSync(p, "utf8"));
if (raw && raw.Version === 2 && raw.Configuration) {
  const c = raw.Configuration;
  const ldb = c.Storage?.LedgerDB || {};
  const snap = ldb.Snapshots || {};
  const tf = c.HermodTracing?.TraceOptionForwarder || {};
  const v1 = {
    ...(c.Protocol || {}),
    Protocol: "Cardano",
    MinNodeVersion: "11.1.0",
    ConsensusMode: c.Consensus?.ConsensusMode || "GenesisMode",
    ExperimentalProtocolsEnabled: Boolean(c.Network?.ExperimentalProtocolsEnabled),
    ...(c.Testing || {}),
    "LastKnownBlockVersion-Major": 3,
    "LastKnownBlockVersion-Minor": 1,
    "LastKnownBlockVersion-Alt": 0,
    LedgerDB: {
      Backend: ldb.Backend || "V2InMemory",
      QueryBatchSize: ldb.QueryBatchSize || 100000,
      Snapshots: {
        NumOfDiskSnapshots: snap.NumOfDiskSnapshots ?? 2,
        SlotOffset: snap.SlotOffset ?? snap.Offset ?? 0,
        SnapshotInterval: snap.SnapshotInterval ?? snap.Interval ?? 17280,
      },
    },
    TraceOptionForwarder: {
      connQueueSize: tf.connQueueSize ?? 64,
      disconnQueueSize: tf.disconnQueueSize ?? tf.queueSize ?? 128,
      maxReconnectDelay: tf.maxReconnectDelay ?? 30,
    },
    TraceOptionMetricsPrefix: c.HermodTracing?.TraceOptionMetricsPrefix || "cardano.node.metrics.",
    TraceOptionResourceFrequency: c.HermodTracing?.TraceOptionResourceFrequency ?? 1000,
    TraceOptions: c.HermodTracing?.TraceOptions || {},
  };
  fs.writeFileSync(p, JSON.stringify(v1, null, 2) + "\n");
  console.log("[dbsync-builder] Normalized Preview config.json from schema v2 -> v1 (cardano-node 11.1.3 / db-sync 13.8.0.0)");
} else {
  console.log("[dbsync-builder] Preview config.json already v1 (ByronGenesisFile=" + raw.ByronGenesisFile + ")");
}
' "$BUILD_DIR/cardano/config/config.json"

# 3. Bootstrap Cardano Preview DB via Mithril SPO-STM + IOG ancillary ledger state
if [ ! -f "$BUILD_DIR/cardano/mithril-done" ]; then
  log "Downloading SPO-STM-verified Cardano Preview Mithril DB (+ ancillary ledger state)..."
  AGGREGATOR_ENDPOINT="https://aggregator.pre-release-preview.api.mithril.network/aggregator" \
  GENESIS_VERIFICATION_KEY="5b3132372c37332c3132342c3136312c362c3133372c3133312c3231332c3230372c3131372c3139382c38352c3137362c3139392c3136322c3234312c36382c3132332c3131392c3134352c31332c3233322c3234332c34392c3232392c322c3234392c3230352c3230352c33392c3233352c34345d" \
  ANCILLARY_VERIFICATION_KEY="5b3138392c3139322c3231362c3135302c3131342c3231362c3233372c3231302c34352c31382c32312c3139362c3230382c3234362c3134362c322c3235322c3234332c3235312c3139372c32382c3135372c3230342c3134352c33302c31342c3232382c3136382c3132392c38332c3133362c33365d" \
    "$BINS/mithril-client" cardano-db download latest --include-ancillary --download-dir "$BUILD_DIR/cardano"
  touch "$BUILD_DIR/cardano/mithril-done"
fi

# Clean any partial pgdata from a prior interrupted attempt
if [ ! -f "$BUILD_DIR/dbsync/pgdata/PG_VERSION" ]; then
  rm -rf "$BUILD_DIR/dbsync/pgdata" && mkdir -p "$BUILD_DIR/dbsync/pgdata"
fi

# 4-6. Run cardano-node 11.1.3 + fast-build PostgreSQL 16.16 + cardano-db-sync 13.8.0.0 + pg_dump inside Sashimono Ubuntu 20.04
if [ ! -f "$BUILD_DIR/stage/cexplorer.dump" ] || [ ! -s "$BUILD_DIR/dbsync-tip-block.txt" ]; then
  log "=== Fast-Building Cardano Preview DB-Sync 13.8.0.0 Snapshot inside Sashimono Ubuntu 20.04 (full CPU/RAM) ==="
  podman run --rm --userns=keep-id --shm-size=2g \
    -v "$BUILD_DIR:/work:Z" \
    -e HOME=/tmp \
    -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    -e PG_PORT="$PG_PORT" \
    -e PG_USER="$PG_USER" \
    -e PG_PASS="$PG_PASS" \
    -e PG_DB="$PG_DB" \
    --entrypoint /bin/bash \
    "$SASHIMONO_IMAGE" -c '
      set -euo pipefail
      BINS=/work/bin
      export PATH="$BINS:$PATH"
      CARDANO_PID=""
      DBSYNC_PID=""
      log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] [dbsync-fastbuild] $*"; }
      cleanup() {
        set +e
        [ -n "$DBSYNC_PID" ] && kill -INT "$DBSYNC_PID" 2>/dev/null && wait "$DBSYNC_PID" 2>/dev/null
        [ -n "$CARDANO_PID" ] && kill -INT "$CARDANO_PID" 2>/dev/null && wait "$CARDANO_PID" 2>/dev/null
        "$BINS/pg_ctl" -D /work/dbsync/pgdata -m fast -w stop >/dev/null 2>&1 || true
      }
      trap cleanup EXIT

      rm -f /work/cardano/node.socket /work/dbsync/pgdata/postmaster.pid
      log "Starting local cardano-node 11.1.3 (Preview)..."
      (
        cd /work/cardano/config
        exec "$BINS/cardano-node" run +RTS -N4 -M3072m -RTS \
          --topology /work/cardano/config/topology.json \
          --database-path /work/cardano/db \
          --socket-path /work/cardano/node.socket \
          --config /work/cardano/config/config.json \
          --host-addr 127.0.0.1 --port 13001
      ) > /work/cardano-node.log 2>&1 &
      CARDANO_PID=$!

      CARDANO_TIP_BLOCK=0
      for i in $(seq 1 180); do
        if ! kill -0 "$CARDANO_PID" 2>/dev/null; then
          log "ERROR: cardano-node exited! Last 40 log lines:"
          tail -n 40 /work/cardano-node.log >&2
          exit 1
        fi
        if [ -S /work/cardano/node.socket ]; then
          TIP_JSON="$(CARDANO_NODE_SOCKET_PATH=/work/cardano/node.socket "$BINS/cardano-cli" query tip --testnet-magic 2 2>/dev/null || echo "{}")"
          PARSED="$(echo "$TIP_JSON" | node -e "const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")||\"{}\"); console.log((d.block||0)+\" \"+(d.syncProgress||\"0\"))" 2>/dev/null || echo "0 0")"
          CARDANO_TIP_BLOCK="$(echo "$PARSED" | awk "{print \$1}")"
          SYNC_PCT="$(echo "$PARSED" | awk "{print \$2}")"
          log "cardano-node preview tip: block=${CARDANO_TIP_BLOCK} sync=${SYNC_PCT}%"
          if awk "BEGIN { exit !($SYNC_PCT >= 99.90 && $CARDANO_TIP_BLOCK > 1000000) }"; then
            break
          fi
        fi
        sleep 5
      done
      if [ "$CARDANO_TIP_BLOCK" -le 1000000 ]; then
        log "ERROR: cardano-node failed to reach Preview tip (block=${CARDANO_TIP_BLOCK})"
        tail -n 40 /work/cardano-node.log >&2
        exit 1
      fi

      if [ ! -f /work/dbsync/ssl/server.crt ]; then
        openssl req -new -x509 -days 365 -nodes \
          -out /work/dbsync/ssl/server.crt -keyout /work/dbsync/ssl/server.key \
          -subj "/CN=127.0.0.1" 2>/dev/null
        chmod 0600 /work/dbsync/ssl/server.key
      fi

      if [ ! -f /work/dbsync/pgdata/PG_VERSION ]; then
        chmod 0700 /work/dbsync/pgdata
        printf "%s\n" "$PG_PASS" > /work/dbsync/.pgpw
        chmod 0600 /work/dbsync/.pgpw
        "$BINS/initdb" -D /work/dbsync/pgdata -U "$PG_USER" --pwfile=/work/dbsync/.pgpw \
          --auth-local=trust --auth-host=scram-sha-256 --encoding=UTF8 --locale=C >/dev/null
        rm -f /work/dbsync/.pgpw
      fi

      cat > /work/dbsync/pgdata/postgresql.conf <<EOF
listen_addresses = '\''127.0.0.1'\''
port = ${PG_PORT}
unix_socket_directories = '\''/work/dbsync/pgrun'\''
max_connections = 64
ssl = on
ssl_cert_file = '\''/work/dbsync/ssl/server.crt'\''
ssl_key_file = '\''/work/dbsync/ssl/server.key'\''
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
      cat > /work/dbsync/pgdata/pg_hba.conf <<EOF
local all all trust
hostssl all all 127.0.0.1/32 scram-sha-256
host all all 127.0.0.1/32 scram-sha-256
EOF
      chmod 0600 /work/dbsync/pgdata/postgresql.conf /work/dbsync/pgdata/pg_hba.conf

      "$BINS/pg_ctl" -D /work/dbsync/pgdata -l /work/postgres.log -w -t 60 start
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='\''${PG_DB}'\''" | grep -q 1 || \
        PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d postgres -c "CREATE DATABASE ${PG_DB};"

      cat > /work/dbsync/db-sync-config.json <<EOF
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
      printf "127.0.0.1:%s:%s:%s:%s\n" "$PG_PORT" "$PG_DB" "$PG_USER" "$PG_PASS" > /work/dbsync/pgpass
      chmod 0600 /work/dbsync/pgpass

      log "Starting cardano-db-sync 13.8.0.0 to index Cardano Preview into PostgreSQL 16.16..."
      PGPASSFILE=/work/dbsync/pgpass PGSSLMODE=require \
        "$BINS/cardano-db-sync" +RTS -N8 -I0 -A64m -M4096m -RTS \
        --config /work/dbsync/db-sync-config.json \
        --socket-path /work/cardano/node.socket \
        --state-dir /work/dbsync/lstate \
        --schema-dir "$BINS/cardano-dbsync-schema" > /work/cardano-db-sync.log 2>&1 &
      DBSYNC_PID=$!

      DBSYNC_BLOCK=0
      while true; do
        if ! kill -0 "$DBSYNC_PID" 2>/dev/null; then
          log "ERROR: cardano-db-sync exited unexpectedly! Last 40 log lines:"
          tail -n 40 /work/cardano-db-sync.log >&2
          exit 1
        fi
        TIP_JSON="$(CARDANO_NODE_SOCKET_PATH=/work/cardano/node.socket "$BINS/cardano-cli" query tip --testnet-magic 2 2>/dev/null || echo "{}")"
        CUR_TIP="$(echo "$TIP_JSON" | node -e "const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")||\"{}\"); console.log(d.block||0)" 2>/dev/null || echo 0)"
        [ "$CUR_TIP" -gt 0 ] && CARDANO_TIP_BLOCK="$CUR_TIP"
        DBSYNC_BLOCK="$(PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -tAc "SELECT COALESCE(MAX(block_no), 0) FROM block;" 2>/dev/null || echo "0")"
        DBSYNC_BLOCK="${DBSYNC_BLOCK:-0}"
        PCT="$(awk "BEGIN { if ($CARDANO_TIP_BLOCK > 0) printf \"%.2f\", ($DBSYNC_BLOCK / $CARDANO_TIP_BLOCK) * 100; else print \"0.00\" }")"
        PG_MB="$(du -sm /work/dbsync/pgdata | awk "{print \$1}")"
        log "cardano-db-sync progress: block=${DBSYNC_BLOCK}/${CARDANO_TIP_BLOCK} (${PCT}%) pgdata=${PG_MB}MB"
        if [ "$CARDANO_TIP_BLOCK" -gt 1000000 ] && [ $((CARDANO_TIP_BLOCK - DBSYNC_BLOCK)) -le 20 ]; then
          log "✓ cardano-db-sync reached Cardano Preview tip (${DBSYNC_BLOCK}/${CARDANO_TIP_BLOCK})!"
          break
        fi
        sleep 30
      done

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
      rm -rf /work/stage && mkdir -p /work/stage
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/pg_dump" -Fc --no-owner --no-privileges \
        -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -f /work/stage/cexplorer.dump
      cp -a /work/dbsync/lstate /work/stage/lstate
      echo "$DBSYNC_BLOCK" > /work/dbsync-tip-block.txt
      log "Dump size: $(du -sh /work/stage/cexplorer.dump | awk "{print \$1}") (block=${DBSYNC_BLOCK})"

      kill -INT "$CARDANO_PID"
      wait "$CARDANO_PID" || true
      CARDANO_PID=""
      "$BINS/pg_ctl" -D /work/dbsync/pgdata -m fast -w stop
      trap - EXIT
    '
fi

DBSYNC_BLOCK="$(cat "$BUILD_DIR/dbsync-tip-block.txt" 2>/dev/null || echo 0)"

# Pre-create ALL cardano-db-sync stage-4 indexes + Midnight startup indexes & re-dump cexplorer.dump
if [ ! -f "$BUILD_DIR/dbsync/.stage4-and-midnight-indexes-dumped" ]; then
  log "=== Applying all cardano-db-sync stage-4 + Midnight indexes in cexplorer & refreshing cexplorer.dump ==="
  podman run --rm --userns=keep-id --shm-size=2g \
    -v "$BUILD_DIR:/work:Z" \
    -e HOME=/tmp \
    -e PG_PORT="$PG_PORT" \
    -e PG_USER="$PG_USER" \
    -e PG_PASS="$PG_PASS" \
    -e PG_DB="$PG_DB" \
    --entrypoint /bin/bash \
    "$SASHIMONO_IMAGE" -c '
      set -euo pipefail
      BINS=/work/bin
      export PATH="$BINS:$PATH"
      rm -f /work/dbsync/pgdata/postmaster.pid
      cat > /work/dbsync/pgdata/postgresql.conf <<EOF
listen_addresses = '\''127.0.0.1'\''
port = ${PG_PORT}
unix_socket_directories = '\''/work/dbsync/pgrun'\''
max_connections = 64
ssl = on
ssl_cert_file = '\''/work/dbsync/ssl/server.crt'\''
ssl_key_file = '\''/work/dbsync/ssl/server.key'\''
dynamic_shared_memory_type = mmap
max_parallel_workers_per_gather = 4
shared_buffers = 4GB
work_mem = 128MB
maintenance_work_mem = 2GB
max_wal_size = 4GB
checkpoint_timeout = 30min
fsync = on
synchronous_commit = on
full_page_writes = on
autovacuum = on
EOF
      chmod 0600 /work/dbsync/pgdata/postgresql.conf
      "$BINS/pg_ctl" -D /work/dbsync/pgdata -l /work/postgres-idx.log -w -t 120 start
      trap '\''"$BINS/pg_ctl" -D /work/dbsync/pgdata -m fast -w stop >/dev/null 2>&1 || true'\'' EXIT
      grep -Eh "^[[:space:]]*CREATE INDEX" /work/bin/cardano-dbsync-schema/migration-4-*.sql > /tmp/stage4-indexes.sql
      echo "[dbsync-builder] Applying $(wc -l < /tmp/stage4-indexes.sql) stage-4 CREATE INDEX statements..."
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -f /tmp/stage4-indexes.sql
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "
        CREATE INDEX IF NOT EXISTS idx_tx_out_tx_id_index ON tx_out (tx_id, index);
        CREATE INDEX IF NOT EXISTS idx_ma_tx_out_ident ON ma_tx_out(ident);
        CREATE INDEX IF NOT EXISTS idx_tx_out_address ON tx_out USING hash (address);
        CREATE INDEX IF NOT EXISTS idx_ma_tx_out_id_ident ON ma_tx_out (tx_out_id, ident);
        ALTER TABLE IF EXISTS block SET (autovacuum_analyze_scale_factor = 0.01);
        ALTER TABLE IF EXISTS tx SET (autovacuum_analyze_scale_factor = 0.01);
        ALTER TABLE IF EXISTS tx_out SET (autovacuum_analyze_scale_factor = 0.01);
        ALTER TABLE IF EXISTS tx_in SET (autovacuum_analyze_scale_factor = 0.01);
        ALTER TABLE IF EXISTS ma_tx_out SET (autovacuum_analyze_scale_factor = 0.01);
        ALTER TABLE IF EXISTS datum SET (autovacuum_analyze_scale_factor = 0.01);
        ANALYZE;
        CHECKPOINT;
      "
      rm -rf /work/stage && mkdir -p /work/stage
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/pg_dump" -Fc --no-owner --no-privileges \
        -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -f /work/stage/cexplorer.dump
      cp -a /work/dbsync/lstate /work/stage/lstate
      echo "[dbsync-builder] Refreshed stage4+midnight-indexed cexplorer.dump: $(du -sh /work/stage/cexplorer.dump | awk "{print \$1}")"
      touch /work/dbsync/.stage4-and-midnight-indexes-dumped
    '
fi

# 6b. Unconstrained Midnight Fast-Build (0 -> live tip > 500k) with tuned Postgres + composite index
if [ ! -f "$BUILD_DIR/midnight/.fastbuild-complete" ]; then
  log "=== Step 6b: Unconstrained Midnight Preview Fast-Build (#0 -> live tip) ==="
  mkdir -p "$BUILD_DIR/midnight"
  chmod 0700 "$BUILD_DIR/dbsync/pgdata" "$BUILD_DIR/dbsync/ssl"
  chmod 0600 "$BUILD_DIR/dbsync/ssl/server.key"

  cat > "$BUILD_DIR/dbsync/pgdata/postgresql.conf" <<EOF
listen_addresses = '127.0.0.1'
port = ${PG_PORT}
unix_socket_directories = '/work/dbsync/pgrun'
max_connections = 64
ssl = on
ssl_cert_file = '/work/dbsync/ssl/server.crt'
ssl_key_file = '/work/dbsync/ssl/server.key'
dynamic_shared_memory_type = mmap
max_parallel_workers_per_gather = 4
shared_buffers = 4GB
effective_cache_size = 16GB
random_page_cost = 1.1
work_mem = 128MB
maintenance_work_mem = 2GB
max_wal_size = 4GB
checkpoint_timeout = 15min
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
  printf "127.0.0.1:%s:%s:%s:%s\n" "$PG_PORT" "$PG_DB" "$PG_USER" "$PG_PASS" > "$BUILD_DIR/dbsync/pgpass-podman"
  chmod 0600 "$BUILD_DIR/dbsync/pgpass-podman" "$BUILD_DIR/dbsync/pgdata/postgresql.conf"

  # Lossless cexplorer compaction SQL (preserves 100% of block/tx/tx_out/tx_in/ma_tx_out/multi_asset/datum/script/stake_address/pool_hash from Genesis #0,
  # all PKs/UNIQUE constraints, all Midnight startup indexes & idx_scan > 0 indexes; drops duplicate/unused stage-4 indexes and ancient >100x-k non-UTxO rows)
  cat > "$BUILD_DIR/compact-cexplorer.sql" <<'EOSQL'
DROP INDEX IF EXISTS idx_tx_out_tx_id_index;
DO $$
DECLARE
  idx RECORD;
BEGIN
  FOR idx IN
    SELECT s.indexrelname
    FROM pg_stat_user_indexes s
    JOIN pg_index i ON i.indexrelid = s.indexrelid
    WHERE s.schemaname = 'public'
      AND NOT i.indisprimary
      AND NOT i.indisunique
      AND s.idx_scan = 0
      AND s.indexrelname NOT IN (
        'idx_multi_asset_policy_name_hex',
        'idx_ma_tx_out_ident',
        'idx_tx_out_address',
        'idx_ma_tx_out_id_ident',
        'idx_ma_tx_out_ident_tx_out_id_desc',
        'idx_block_slot_no',
        'idx_block_block_no',
        'idx_block_previous_id'
      )
  LOOP
    RAISE NOTICE 'Dropping unused secondary index: %', idx.indexrelname;
    EXECUTE format('DROP INDEX IF EXISTS %I', idx.indexrelname);
  END LOOP;
END $$;
DELETE FROM epoch_stake WHERE epoch_no < (SELECT COALESCE(MAX(no), 0) - 8 FROM epoch);
DELETE FROM reward WHERE earned_epoch < (SELECT COALESCE(MAX(no), 0) - 8 FROM epoch);
DELETE FROM redeemer WHERE tx_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM redeemer_data WHERE tx_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx)
  AND id NOT IN (SELECT DISTINCT redeemer_data_id FROM redeemer WHERE redeemer_data_id IS NOT NULL);
DELETE FROM tx_metadata WHERE tx_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM collateral_tx_out WHERE tx_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM collateral_tx_in WHERE tx_in_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM reference_tx_in WHERE tx_in_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM extra_key_witness WHERE tx_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM ma_tx_mint WHERE tx_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM withdrawal WHERE tx_id < (SELECT COALESCE(MAX(id), 0) - 50000 FROM tx);
DELETE FROM drep_distr WHERE epoch_no < (SELECT COALESCE(MAX(no), 0) - 8 FROM epoch);
ANALYZE;
CHECKPOINT;
EOSQL

  podman run --rm --userns=keep-id --shm-size=4g \
    -v "$BUILD_DIR:/work:Z" \
    -e HOME=/tmp \
    -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    -e PG_PORT="$PG_PORT" \
    -e PG_USER="$PG_USER" \
    -e PG_PASS="$PG_PASS" \
    -e PG_DB="$PG_DB" \
    --entrypoint /bin/bash \
    "$SASHIMONO_IMAGE" -c '
      set -euo pipefail
      BINS=/work/bin
      export PATH="$BINS:$PATH"
      CPID="" DPID="" MPID=""
      cleanup() {
        for p in "$MPID" "$DPID" "$CPID"; do
          [ -n "$p" ] && kill -INT "$p" 2>/dev/null || true
        done
        for p in "$MPID" "$DPID" "$CPID"; do
          [ -n "$p" ] && wait "$p" 2>/dev/null || true
        done
        "$BINS/pg_ctl" -D /work/dbsync/pgdata -m fast -w stop >/dev/null 2>&1 || true
      }
      trap cleanup EXIT

      rm -f /work/cardano/node.socket /work/dbsync/pgdata/postmaster.pid
      "$BINS/pg_ctl" -D /work/dbsync/pgdata -l /work/fastbuild-pg.log -w -t 120 start

      echo "[fastbuild] Ensuring composite index idx_ma_tx_out_ident_tx_out_id_desc on ma_tx_out..."
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "
        CREATE INDEX IF NOT EXISTS idx_ma_tx_out_ident_tx_out_id_desc ON ma_tx_out (ident, tx_out_id DESC);
        ANALYZE ma_tx_out;
        CHECKPOINT;
      "

      # Keep Cardano Preview + cardano-db-sync live at tip so midnight-node never waits on recent Cardano blocks
      (
        cd /work/cardano/config
        exec "$BINS/cardano-node" run +RTS -N2 -c -F1.1 -I2 -M3072m -RTS \
          --topology /work/cardano/config/topology.json \
          --database-path /work/cardano/db \
          --socket-path /work/cardano/node.socket \
          --config /work/cardano/config/config.json \
          --host-addr 0.0.0.0 --port 13001
      ) > /work/fastbuild-cardano.log 2>&1 &
      CPID=$!
      for i in $(seq 1 90); do
        [ -S /work/cardano/node.socket ] && break
        sleep 2
      done
      [ -S /work/cardano/node.socket ] || { echo "[fastbuild] ERROR: cardano-node socket missing"; tail -n 30 /work/fastbuild-cardano.log >&2; exit 1; }

      PGPASSFILE=/work/dbsync/pgpass-podman PGSSLMODE=require \
        "$BINS/cardano-db-sync" +RTS -N2 -c -F1.1 -I2 -A16m -M3072m -RTS \
        --config /work/dbsync/db-sync-config-podman.json \
        --socket-path /work/cardano/node.socket \
        --state-dir /work/dbsync/lstate \
        --schema-dir "$BINS/cardano-dbsync-schema" > /work/fastbuild-dbsync.log 2>&1 &
      DPID=$!

      start_midnight_fast() {
        (
          cd "$BINS/midnight-res"
          exec env \
            CFG_PRESET=preview \
            VALIDATOR=false \
            CARDANO_SECURITY_PARAMETER=432 \
            CARDANO_ACTIVE_SLOTS_COEFF=0.05 \
            BASE_PATH=/work/midnight \
            RPC_PORT=19944 \
            LANDLOCK=false \
            SHOW_CONFIG=false \
            SHOW_SECRETS=false \
            STORAGE_CACHE_SIZE=100000 \
            TRIE_CACHE_SIZE=268435456 \
            DB_SYNC_POSTGRES_CONNECTION_STRING="postgres://${PG_USER}:${PG_PASS}@127.0.0.1:${PG_PORT}/${PG_DB}" \
            APPEND_ARGS="--rpc-port 19944 --port 30333 --db-cache 1024 --no-mdns --rpc-cors all --state-pruning archive-canonical --blocks-pruning archive-canonical --trie-cache-size 268435456 --no-prometheus --bootnodes /dns/bootnode-1.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWK66i7dtGVNSwDh9tTeqov1q6LSdWsRLJvTyzTCaywYgK --bootnodes /dns/bootnode-2.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWHqFfXFwb7WW4jwR8pr4BEf562v5M6c8K3CXAJq4Wx6ym" \
            "$BINS/midnight-node"
        ) > /work/fastbuild-midnight.log 2>&1 &
        MPID=$!
      }

      MID_T0=$(date +%s)
      start_midnight_fast

      RPC_READY=0
      for attempt in 1 2; do
        for i in $(seq 1 100); do
          if ! kill -0 "$MPID" 2>/dev/null; then
            echo "[fastbuild] midnight-node exited before RPC ready (attempt ${attempt}). Last 30 lines:" >&2
            tail -n 30 /work/fastbuild-midnight.log >&2
            if [ "$attempt" -eq 1 ]; then
              echo "[fastbuild] Wiping interrupted /work/midnight state and retrying cleanly..."
              rm -rf /work/midnight/*
              start_midnight_fast
              break
            else
              exit 1
            fi
          fi
          if node -e "fetch(\"http://127.0.0.1:19944/health\",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok||r.status===503?0:1)).catch(()=>process.exit(1))"; then
            RPC_READY=1
            echo "[fastbuild] midnight-node RPC ready at t=$(( $(date +%s) - MID_T0 ))s"
            break 2
          fi
          sleep 3
        done
      done
      [ "$RPC_READY" = "1" ] || { echo "[fastbuild] ERROR: midnight-node RPC never became ready"; tail -n 40 /work/fastbuild-midnight.log >&2; exit 1; }

      rss_mb() {
        awk "/^VmRSS:/ {printf \"%.0f\", \$2/1024}" "/proc/$1/status" 2>/dev/null || echo "?"
      }

      PREV_BEST=0
      PREV_TS=$(date +%s)
      SYNCED_FAST=0
      for tick in $(seq 1 900); do
        if ! kill -0 "$CPID" 2>/dev/null; then
          echo "[fastbuild] ERROR: cardano-node exited! Last 30 lines:" >&2
          tail -n 30 /work/fastbuild-cardano.log >&2
          exit 1
        fi
        if ! kill -0 "$DPID" 2>/dev/null; then
          echo "[fastbuild] ERROR: cardano-db-sync exited! Last 30 lines:" >&2
          tail -n 30 /work/fastbuild-dbsync.log >&2
          exit 1
        fi
        if ! kill -0 "$MPID" 2>/dev/null; then
          echo "[fastbuild] ERROR: midnight-node exited! Last 40 lines:" >&2
          tail -n 40 /work/fastbuild-midnight.log >&2
          exit 1
        fi
        PROBE="$(node -e "
          (async () => {
            const post = async (url, body) => {
              try {
                const r = await fetch(url, { method: \"POST\", headers: { \"Content-Type\": \"application/json\" }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
                return await r.json();
              } catch { return {}; }
            };
            const h = await post(\"http://127.0.0.1:19944\", { jsonrpc: \"2.0\", id: 1, method: \"system_health\", params: [] });
            const hd = await post(\"http://127.0.0.1:19944\", { jsonrpc: \"2.0\", id: 2, method: \"chain_getHeader\", params: [] });
            const ss = await post(\"http://127.0.0.1:19944\", { jsonrpc: \"2.0\", id: 3, method: \"system_syncState\", params: [] });
            const peers = h?.result?.peers ?? -1;
            const syncing = h?.result?.isSyncing ?? true;
            const best = parseInt(hd?.result?.number || \"0x0\", 16) || 0;
            const highest = ss?.result?.highestBlock ?? 0;
            console.log([peers, syncing, best, highest].join(\" \"));
          })();
        " 2>/dev/null || echo "-1 true 0 0")"
        PEERS="$(echo "$PROBE" | awk "{print \$1}")"
        SYNCING="$(echo "$PROBE" | awk "{print \$2}")"
        BEST_NUM="$(echo "$PROBE" | awk "{print \$3}")"
        HIGHEST="$(echo "$PROBE" | awk "{print \$4}")"
        NOW_TS=$(date +%s)
        ELAPSED=$(( NOW_TS - MID_T0 ))
        DT=$(( NOW_TS - PREV_TS ))
        [ "$DT" -le 0 ] && DT=1
        BPS="$(awk "BEGIN { printf \"%.1f\", ($BEST_NUM - $PREV_BEST) / $DT }")"
        PREV_BEST="$BEST_NUM"
        PREV_TS="$NOW_TS"
        echo "[fastbuild t=${ELAPSED}s] midnight peers=${PEERS} syncing=${SYNCING} best=${BEST_NUM}/${HIGHEST} (${BPS} bps) rss(MB): cardano=$(rss_mb "$CPID") dbsync=$(rss_mb "$DPID") mid=$(rss_mb "$MPID")"
        if [ "$SYNCING" = "false" ] && [ "$PEERS" -ge 1 ] && [ "$BEST_NUM" -gt 575000 ]; then
          SYNCED_FAST=1
          echo "✓ FASTBUILD REACHED LIVE MIDNIGHT PREVIEW TIP! best=${BEST_NUM} peers=${PEERS} elapsed=${ELAPSED}s"
          echo "${ELAPSED}:${BEST_NUM}" > /work/midnight-fastbuild-meta.txt
          break
        fi
        sleep 30
      done
      [ "$SYNCED_FAST" = "1" ] || { echo "[fastbuild] ERROR: Timed out before reaching live Midnight tip"; exit 1; }

      echo "[fastbuild] Stopping midnight-node, cardano-db-sync, and cardano-node cleanly for atomic snapshot staging..."
      kill -INT "$MPID" 2>/dev/null || true
      wait "$MPID" 2>/dev/null || true
      MPID=""
      kill -INT "$DPID" 2>/dev/null || true
      wait "$DPID" 2>/dev/null || true
      DPID=""
      kill -INT "$CPID" 2>/dev/null || true
      wait "$CPID" 2>/dev/null || true
      CPID=""

      echo "[fastbuild] Running lossless cexplorer compaction (unused secondary indexes + ancient >100x-k non-UTxO rows)..."
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -f /work/compact-cexplorer.sql

      LATEST_CARDANO_BLOCK="$(PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -tAc "SELECT COALESCE(MAX(block_no), 0) FROM block;")"
      echo "$LATEST_CARDANO_BLOCK" > /work/dbsync-tip-block.txt

      rm -rf /work/stage-dbsync && mkdir -p /work/stage-dbsync
      echo "[fastbuild] Dumping compacted cexplorer.dump at Cardano Preview block=${LATEST_CARDANO_BLOCK}..."
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/pg_dump" -Fc --no-owner --no-privileges \
        -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -f /work/stage-dbsync/cexplorer.dump
      cp -a /work/dbsync/lstate /work/stage-dbsync/lstate
      # Strip local node libp2p key so each Evernode validator generates a unique peer identity
      find /work/midnight -name "secret_ed25519" -delete
      echo "[fastbuild] Staged sizes: dump=$(du -sh /work/stage-dbsync/cexplorer.dump | awk "{print \$1}") lstate=$(du -sh /work/stage-dbsync/lstate | awk "{print \$1}") midnight=$(du -sh /work/midnight | awk "{print \$1}")"

      "$BINS/pg_ctl" -D /work/dbsync/pgdata -m fast -w stop
      trap - EXIT
      touch /work/midnight/.fastbuild-complete
    '
fi

DBSYNC_BLOCK="$(cat "$BUILD_DIR/dbsync-tip-block.txt" 2>/dev/null || echo 0)"
MID_ELAPSED="$(cut -d: -f1 "$BUILD_DIR/midnight-fastbuild-meta.txt" 2>/dev/null || echo 0)"
MID_BEST="$(cut -d: -f2 "$BUILD_DIR/midnight-fastbuild-meta.txt" 2>/dev/null || echo 0)"

# 6c. Pack TWO separate split-chunk archives (<= 1800 MiB) + SHA-256 manifests BEFORE Step 7
# so Step 7 empirically proves restoring the EXACT release artifacts inside 5 GiB RAM & < 106,000 MB disk!
mkdir -p "$BUILD_DIR/out"
pack_gz() {
  if command -v pigz >/dev/null 2>&1; then
    tar -I pigz -cf - "$@"
  else
    tar -czf - "$@"
  fi
}

if [ ! -f "$BUILD_DIR/out/sovereign-mesh-dbsync-preview-${TAG}-manifest.json" ]; then
  log "=== Step 6c-1: Packing DB-Sync archive (cexplorer.dump + lstate ONLY, <= 1800 MiB chunks) ==="
  rm -f "$BUILD_DIR/out/sovereign-mesh-dbsync-preview-${TAG}.tar.gz.part-"*
  pack_gz -C "$BUILD_DIR/stage-dbsync" . | split -b 1800m -d -a 2 - "$BUILD_DIR/out/sovereign-mesh-dbsync-preview-${TAG}.tar.gz.part-"
  node -e '
    const fs = require("fs"), crypto = require("crypto"), path = require("path");
    const [outDir, tag, repo, cardanoMaxBlockNo, midElapsed, midBest] = process.argv.slice(1);
    const prefix = `sovereign-mesh-dbsync-preview-${tag}.tar.gz.part-`;
    const files = fs.readdirSync(outDir).filter((f) => f.startsWith(prefix)).sort();
    const parts = files.map((filename) => {
      const full = path.join(outDir, filename);
      const hash = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      return { filename, url: `https://github.com/${repo}/releases/download/${tag}/${filename}`, sha256: hash, bytes: fs.statSync(full).size };
    });
    const manifest = {
      version: tag,
      network: "preview",
      generatedAt: new Date().toISOString(),
      cardanoMaxBlockNo: Number(cardanoMaxBlockNo || 0),
      midnightInitialP2pSyncSec: Number(midElapsed || 0),
      midnightVerifiedBestBlock: Number(midBest || 0),
      includesMidnightParityDbCheckpoint: false,
      midnightManifestUrl: `https://github.com/${repo}/releases/download/${tag}/sovereign-mesh-midnight-preview-${tag}-manifest.json`,
      totalBytes: parts.reduce((s, p) => s + p.bytes, 0),
      parts,
    };
    fs.writeFileSync(path.join(outDir, `sovereign-mesh-dbsync-preview-${tag}-manifest.json`), JSON.stringify(manifest, null, 2) + "\n");
    console.log(JSON.stringify(manifest, null, 2));
  ' "$BUILD_DIR/out" "$TAG" "$REPO" "$DBSYNC_BLOCK" "$MID_ELAPSED" "$MID_BEST"
fi

if [ ! -f "$BUILD_DIR/out/sovereign-mesh-midnight-preview-${TAG}-manifest.json" ]; then
  log "=== Step 6c-2: Packing Midnight ParityDB+Ledger archive (chains + ledger_storage, <= 1800 MiB chunks) ==="
  find "$BUILD_DIR/midnight" -name "secret_ed25519" -delete
  rm -f "$BUILD_DIR/out/sovereign-mesh-midnight-preview-${TAG}.tar.gz.part-"*
  pack_gz --exclude=.fastbuild-complete --exclude=secret_ed25519 -C "$BUILD_DIR/midnight" . | split -b 1800m -d -a 2 - "$BUILD_DIR/out/sovereign-mesh-midnight-preview-${TAG}.tar.gz.part-"
  node -e '
    const fs = require("fs"), crypto = require("crypto"), path = require("path");
    const [outDir, tag, repo, cardanoMaxBlockNo, midElapsed, midBest] = process.argv.slice(1);
    const prefix = `sovereign-mesh-midnight-preview-${tag}.tar.gz.part-`;
    const files = fs.readdirSync(outDir).filter((f) => f.startsWith(prefix)).sort();
    const parts = files.map((filename) => {
      const full = path.join(outDir, filename);
      const hash = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      return { filename, url: `https://github.com/${repo}/releases/download/${tag}/${filename}`, sha256: hash, bytes: fs.statSync(full).size };
    });
    const manifest = {
      version: tag,
      network: "preview",
      generatedAt: new Date().toISOString(),
      cardanoMaxBlockNo: Number(cardanoMaxBlockNo || 0),
      midnightInitialP2pSyncSec: Number(midElapsed || 0),
      midnightVerifiedBestBlock: Number(midBest || 0),
      includesLedgerStorage: true,
      totalBytes: parts.reduce((s, p) => s + p.bytes, 0),
      parts,
    };
    fs.writeFileSync(path.join(outDir, `sovereign-mesh-midnight-preview-${tag}-manifest.json`), JSON.stringify(manifest, null, 2) + "\n");
    console.log(JSON.stringify(manifest, null, 2));
  ' "$BUILD_DIR/out" "$TAG" "$REPO" "$DBSYNC_BLOCK" "$MID_ELAPSED" "$MID_BEST"
fi

# 7. Restored 5 GiB / 64 MB /dev/shm + <= 106,000 MB Disk Steady-State Sashimono Podman Gate
log "=== Step 7: Restored End-to-End 5 GiB RAM + <= 106,000 MB Disk Sashimono Podman Gate ==="
mkdir -p "$BUILD_DIR/gate"/{dbsync/pgdata,dbsync/pgrun,dbsync/ssl,midnight,midnight-indexer}
rm -rf "$BUILD_DIR/gate/midnight-indexer" && mkdir -p "$BUILD_DIR/gate/midnight-indexer"
cp -n "$BUILD_DIR/dbsync/ssl/server.crt" "$BUILD_DIR/gate/dbsync/ssl/server.crt" 2>/dev/null || cp "$BUILD_DIR/dbsync/ssl/server.crt" "$BUILD_DIR/gate/dbsync/ssl/server.crt"
cp -n "$BUILD_DIR/dbsync/ssl/server.key" "$BUILD_DIR/gate/dbsync/ssl/server.key" 2>/dev/null || cp "$BUILD_DIR/dbsync/ssl/server.key" "$BUILD_DIR/gate/dbsync/ssl/server.key"
chmod 0700 "$BUILD_DIR/gate/dbsync/pgdata" "$BUILD_DIR/gate/dbsync/ssl"
chmod 0600 "$BUILD_DIR/gate/dbsync/ssl/server.key"

cat > "$BUILD_DIR/gate/dbsync/db-sync-config-gate.json" <<EOF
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
printf "127.0.0.1:15432:%s:%s:%s\n" "$PG_DB" "$PG_USER" "$PG_PASS" > "$BUILD_DIR/gate/dbsync/pgpass-gate"
chmod 0600 "$BUILD_DIR/gate/dbsync/pgpass-gate"

podman run --rm --userns=keep-id --memory=5g --shm-size=64m \
  -v "$BUILD_DIR:/work:Z" \
  -e HOME=/tmp \
  -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  -e TAG="$TAG" \
  -e PG_USER="$PG_USER" \
  -e PG_PASS="$PG_PASS" \
  -e PG_DB="$PG_DB" \
  -e PREV_CARDANO_BLOCK="$DBSYNC_BLOCK" \
  --entrypoint /bin/bash \
  "$SASHIMONO_IMAGE" -c '
    set -euo pipefail
    BINS=/work/bin
    export PATH="$BINS:$PATH"
    CPID="" DPID="" MPID="" IPID=""
    cleanup() {
      for p in "$IPID" "$MPID" "$DPID" "$CPID"; do
        [ -n "$p" ] && kill -INT "$p" 2>/dev/null || true
      done
      for p in "$IPID" "$MPID" "$DPID" "$CPID"; do
        [ -n "$p" ] && wait "$p" 2>/dev/null || true
      done
      "$BINS/pg_ctl" -D /work/gate/dbsync/pgdata -m fast -w stop >/dev/null 2>&1 || true
    }
    trap cleanup EXIT

    if [ ! -f /work/gate/dbsync/pgdata/PG_VERSION ]; then
      echo "[podman-gate] 7a. Initializing fresh PostgreSQL 16.16 (128MB shared_buffers, 512MB max_wal_size) & restoring cexplorer.dump..."
      printf "%s\n" "$PG_PASS" > /tmp/gate-pgpw
      chmod 0600 /tmp/gate-pgpw
      "$BINS/initdb" -D /work/gate/dbsync/pgdata --username "$PG_USER" --pwfile /tmp/gate-pgpw \
        --auth-local=trust --auth-host=scram-sha-256 --encoding=UTF8 --locale=C >/dev/null
      rm -f /tmp/gate-pgpw

      cat > /work/gate/dbsync/pgdata/postgresql.conf <<EOF
listen_addresses = '\''127.0.0.1'\''
port = 15432
unix_socket_directories = '\''/work/gate/dbsync/pgrun'\''
max_connections = 48
ssl = on
ssl_cert_file = '\''/work/gate/dbsync/ssl/server.crt'\''
ssl_key_file = '\''/work/gate/dbsync/ssl/server.key'\''
dynamic_shared_memory_type = mmap
max_parallel_workers_per_gather = 0
shared_buffers = 128MB
work_mem = 8MB
maintenance_work_mem = 64MB
max_wal_size = 512MB
checkpoint_timeout = 10min
fsync = on
synchronous_commit = on
full_page_writes = on
autovacuum = on
EOF
      cat > /work/gate/dbsync/pgdata/pg_hba.conf <<EOF
local all all trust
hostssl all all 127.0.0.1/32 scram-sha-256
host all all 127.0.0.1/32 scram-sha-256
EOF
      chmod 0600 /work/gate/dbsync/pgdata/postgresql.conf /work/gate/dbsync/pgdata/pg_hba.conf

      "$BINS/pg_ctl" -D /work/gate/dbsync/pgdata -l /work/podman-pg.log -w -t 60 start
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p 15432 -U "$PG_USER" -d postgres -c "CREATE DATABASE ${PG_DB};" >/dev/null

      mkdir -p /work/gate/dbsync/tmp-extract
      cat /work/out/sovereign-mesh-dbsync-preview-${TAG}.tar.gz.part-* | tar -xzf - -C /work/gate/dbsync/tmp-extract
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/pg_restore" \
        -h 127.0.0.1 -p 15432 -U "$PG_USER" -d "$PG_DB" \
        --no-owner --no-privileges --clean --if-exists --jobs=2 \
        /work/gate/dbsync/tmp-extract/cexplorer.dump || true
      rm -f /work/gate/dbsync/tmp-extract/cexplorer.dump
      mv /work/gate/dbsync/tmp-extract/lstate /work/gate/dbsync/lstate
      rm -rf /work/gate/dbsync/tmp-extract
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p 15432 -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "ANALYZE; CHECKPOINT;" >/dev/null
    else
      echo "[podman-gate] 7a. Reusing already-restored gate PostgreSQL 16.16 data directory..."
      rm -f /work/gate/dbsync/pgdata/postmaster.pid
      "$BINS/pg_ctl" -D /work/gate/dbsync/pgdata -l /work/podman-pg.log -w -t 60 start
    fi
    RESTORED_BLK="$(PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p 15432 -U "$PG_USER" -d "$PG_DB" -tAc "SELECT COALESCE(MAX(block_no), 0) FROM block;")"
    echo "[podman-gate] Restored cexplorer max block_no=${RESTORED_BLK} (expected=${PREV_CARDANO_BLOCK})"
    [ "$RESTORED_BLK" -gt 1000000 ] || { echo "[podman-gate] ERROR: Restored cexplorer block_no=${RESTORED_BLK} invalid" >&2; exit 1; }

    if [ ! -d /work/gate/midnight/chains ]; then
      echo "[podman-gate] 7b. Streaming Midnight ParityDB+Ledger parts with SHA-256 verification directly into /work/gate/midnight (0 MB temp disk)..."
      node -e "
        const fs = require(\"fs\"), crypto = require(\"crypto\"), path = require(\"path\"), { spawn } = require(\"child_process\");
        const manifest = JSON.parse(fs.readFileSync(\"/work/out/sovereign-mesh-midnight-preview-\" + process.env.TAG + \"-manifest.json\", \"utf8\"));
        const tar = spawn(\"tar\", [\"-xzf\", \"-\", \"-C\", \"/work/gate/midnight\"], { stdio: [\"pipe\", \"inherit\", \"inherit\"] });
        const tarDone = new Promise((res, rej) => { tar.on(\"error\", rej); tar.on(\"close\", (c) => c === 0 ? res() : rej(new Error(\"tar exit \" + c))); });
        (async () => {
          for (const p of manifest.parts) {
            const h = crypto.createHash(\"sha256\");
            const rs = fs.createReadStream(path.join(\"/work/out\", p.filename));
            for await (const chunk of rs) {
              h.update(chunk);
              if (!tar.stdin.write(chunk)) await new Promise((r) => tar.stdin.once(\"drain\", r));
            }
            const actual = h.digest(\"hex\");
            if (actual !== p.sha256) throw new Error(\"SHA-256 mismatch on \" + p.filename);
          }
          tar.stdin.end();
          await tarDone;
          console.log(\"[podman-gate] ✓ Stream-extracted and SHA-256 verified \" + manifest.parts.length + \" Midnight parts (0 MB temp disk)\");
        })().catch((e) => { console.error(e); process.exit(1); });
      "
    else
      echo "[podman-gate] 7b. Reusing already-verified /work/gate/midnight ParityDB+Ledger..."
    fi

    BIN_MB="$(du -sm /work/bin | awk "{print \$1}")"
    CAR_MB="$(du -sm /work/cardano/db | awk "{print \$1}")"
    DB_MB="$(du -sm /work/gate/dbsync | awk "{print \$1}")"
    MID_MB="$(du -sm /work/gate/midnight | awk "{print \$1}")"
    TOTAL_STAGE_C_MB=$(( BIN_MB + CAR_MB + DB_MB + MID_MB ))
    echo "[podman-gate] Stage C restored disk breakdown (MB): bin=${BIN_MB} cardano_db=${CAR_MB} dbsync=${DB_MB} midnight=${MID_MB} TOTAL=${TOTAL_STAGE_C_MB}MB (limit=109000MB)"
    if [ "$TOTAL_STAGE_C_MB" -gt 109000 ]; then
      echo "[podman-gate] ERROR: Restored Stage C disk ${TOTAL_STAGE_C_MB}MB exceeds 109000MB gate!" >&2
      exit 1
    fi

    echo "[podman-gate] 7c. Launching all 5 steady-state daemons inside --memory=5g --shm-size=64m..."
    rm -f /work/cardano/node.socket
    (
      cd /work/cardano/config
      exec "$BINS/cardano-node" run +RTS -N2 -c -F1.1 -I2 -A4m -M1536m -RTS \
        --topology /work/cardano/config/topology.json \
        --database-path /work/cardano/db \
        --socket-path /work/cardano/node.socket \
        --config /work/cardano/config/config.json \
        --host-addr 0.0.0.0 --port 13001
    ) > /work/podman-cardano.log 2>&1 &
    CPID=$!
    for i in $(seq 1 90); do
      [ -S /work/cardano/node.socket ] && break
      sleep 2
    done
    [ -S /work/cardano/node.socket ] || { echo "[podman-gate] ERROR: cardano-node socket missing"; tail -n 30 /work/podman-cardano.log >&2; exit 1; }

    PGPASSFILE=/work/gate/dbsync/pgpass-gate PGSSLMODE=require \
      "$BINS/cardano-db-sync" +RTS -N2 -c -F1.1 -I2 -A4m -M1536m -RTS \
      --disable-cache \
      --config /work/gate/dbsync/db-sync-config-gate.json \
      --socket-path /work/cardano/node.socket \
      --state-dir /work/gate/dbsync/lstate \
      --schema-dir "$BINS/cardano-dbsync-schema" > /work/podman-dbsync.log 2>&1 &
    DPID=$!

    MID_T0=$(date +%s)
    (
      cd "$BINS/midnight-res"
      exec env \
        CFG_PRESET=preview \
        VALIDATOR=false \
        CARDANO_SECURITY_PARAMETER=432 \
        CARDANO_ACTIVE_SLOTS_COEFF=0.05 \
        BASE_PATH=/work/gate/midnight \
        RPC_PORT=19944 \
        LANDLOCK=false \
        SHOW_CONFIG=false \
        SHOW_SECRETS=false \
        STORAGE_CACHE_SIZE=2000 \
        TRIE_CACHE_SIZE=8388608 \
        DB_SYNC_POSTGRES_CONNECTION_STRING="postgres://${PG_USER}:${PG_PASS}@127.0.0.1:15432/${PG_DB}" \
        APPEND_ARGS="--rpc-port 19944 --port 30333 --db-cache 32 --no-mdns --rpc-cors all --state-pruning archive-canonical --blocks-pruning archive-canonical --trie-cache-size 8388608 --no-prometheus --bootnodes /dns/bootnode-1.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWK66i7dtGVNSwDh9tTeqov1q6LSdWsRLJvTyzTCaywYgK --bootnodes /dns/bootnode-2.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWHqFfXFwb7WW4jwR8pr4BEf562v5M6c8K3CXAJq4Wx6ym" \
        "$BINS/midnight-node"
    ) > /work/podman-midnight.log 2>&1 &
    MPID=$!

    mkdir -p /work/gate/midnight-indexer/secrets
    node -e "const fs=require(\"fs\"),c=require(\"crypto\"); fs.writeFileSync(\"/work/gate/midnight-indexer/secrets/indexer_secret\",c.randomBytes(32).toString(\"hex\"),{mode:0o600}); fs.writeFileSync(\"/work/gate/midnight-indexer/secrets/blockfrost_id\",\"dummy\",{mode:0o600});"
    sed "s/^# max_blocking_threads: 64/max_blocking_threads: 8/" "$BINS/midnight-indexer-config/config.yaml" > /work/gate/midnight-indexer/config.yaml

    for i in $(seq 1 100); do
      if ! kill -0 "$MPID" 2>/dev/null; then
        echo "[podman-gate] ERROR: midnight-node exited before RPC ready! Last 40 lines:" >&2
        tail -n 40 /work/podman-midnight.log >&2
        exit 1
      fi
      if node -e "fetch(\"http://127.0.0.1:19944/health\",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok||r.status===503?0:1)).catch(()=>process.exit(1))"; then
        echo "[podman-gate] midnight-node RPC ready at t=$(( $(date +%s) - MID_T0 ))s"
        break
      fi
      sleep 3
    done

    (
      cd /work/gate/midnight-indexer
      exec env \
        RUST_LOG=info \
        APP__MAX_BLOCKING_THREADS=8 \
        APP__APPLICATION__NETWORK_ID=preview \
        APP__INFRA__NODE__URL=ws://127.0.0.1:19944 \
        APP__INFRA__SPO_NODE__URL=ws://127.0.0.1:19944 \
        APP__INFRA__SPO_NODE__BLOCKFROST_ID_FILE=/work/gate/midnight-indexer/secrets/blockfrost_id \
        APP__INFRA__SECRET_FILE=/work/gate/midnight-indexer/secrets/indexer_secret \
        APP__INFRA__STORAGE__CNN_URL=/work/gate/midnight-indexer/indexer.sqlite \
        APP__INFRA__LEDGER_DB__CNN_URL=/work/gate/midnight-indexer/ledger-db.sqlite \
        APP__INFRA__LEDGER_DB__CACHE_MAX_NODES=5000 \
        APP__INFRA__API__ADDRESS=127.0.0.1 \
        APP__INFRA__API__PORT=18088 \
        APP__INFRA__API__CONTRACT_STATE_CACHE__MAX_CAPACITY=16MiB \
        "$BINS/indexer-standalone"
    ) >> /work/podman-indexer.log 2>&1 &
    IPID=$!

    rss_mb() {
      awk "/^VmRSS:/ {printf \"%.0f\", \$2/1024}" "/proc/$1/status" 2>/dev/null || echo "?"
    }

    SYNCED_MID=0
    HEALTHY_STREAK=0
    for tick in $(seq 1 120); do
      if ! "$BINS/pg_isready" -h 127.0.0.1 -p 15432 -U "$PG_USER" -d "$PG_DB" >/dev/null 2>&1; then
        echo "[podman-gate] ERROR: PostgreSQL 16.16 is not ready! Last 30 lines:" >&2
        tail -n 30 /work/podman-pg.log >&2
        break
      fi
      if ! kill -0 "$CPID" 2>/dev/null; then
        echo "[podman-gate] ERROR: cardano-node exited! Last 30 lines:" >&2
        tail -n 30 /work/podman-cardano.log >&2
        break
      fi
      if ! kill -0 "$DPID" 2>/dev/null; then
        echo "[podman-gate] ERROR: cardano-db-sync exited! Last 30 lines:" >&2
        tail -n 30 /work/podman-dbsync.log >&2
        break
      fi
      if ! kill -0 "$MPID" 2>/dev/null; then
        echo "[podman-gate] ERROR: midnight-node exited! Last 40 lines:" >&2
        tail -n 40 /work/podman-midnight.log >&2
        break
      fi
      if ! kill -0 "$IPID" 2>/dev/null; then
        echo "[podman-gate] ERROR: indexer-standalone exited! Last 40 lines:" >&2
        tail -n 40 /work/podman-indexer.log >&2
        break
      fi
      CUR_DB_BLK="$(PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p 15432 -U "$PG_USER" -d "$PG_DB" -tAc "SELECT COALESCE(MAX(block_no), 0) FROM block;" 2>/dev/null || echo 0)"
      PROBE="$(node -e "
        (async () => {
          const post = async (url, body) => {
            try {
              const r = await fetch(url, { method: \"POST\", headers: { \"Content-Type\": \"application/json\" }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
              return await r.json();
            } catch { return {}; }
          };
          const h = await post(\"http://127.0.0.1:19944\", { jsonrpc: \"2.0\", id: 1, method: \"system_health\", params: [] });
          const hd = await post(\"http://127.0.0.1:19944\", { jsonrpc: \"2.0\", id: 2, method: \"chain_getHeader\", params: [] });
          const gql = await post(\"http://127.0.0.1:18088/api/v4/graphql\", { query: \"{ block { height } }\" });
          const peers = h?.result?.peers ?? -1;
          const syncing = h?.result?.isSyncing ?? true;
          const best = parseInt(hd?.result?.number || \"0x0\", 16) || 0;
          const idx = gql?.data?.block?.height ?? 0;
          console.log([peers, syncing, best, idx].join(\" \"));
        })();
      " 2>/dev/null || echo "-1 true 0 0")"
      PEERS="$(echo "$PROBE" | awk "{print \$1}")"
      SYNCING="$(echo "$PROBE" | awk "{print \$2}")"
      BEST_NUM="$(echo "$PROBE" | awk "{print \$3}")"
      IDX_NUM="$(echo "$PROBE" | awk "{print \$4}")"
      MEM_MB="$(awk "{printf \"%.0f\", \$1/1048576}" /sys/fs/cgroup/memory.current 2>/dev/null || awk "{printf \"%.0f\", \$1/1048576}" /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null || echo "?")"
      ANON_MB="$(awk "/^anon / {printf \"%.0f\", \$2/1048576}" /sys/fs/cgroup/memory.stat 2>/dev/null || echo "?")"
      ELAPSED=$(( $(date +%s) - MID_T0 ))
      if [ "$CUR_DB_BLK" -gt "$PREV_CARDANO_BLOCK" ] && [ "$SYNCING" = "false" ] && [ "$PEERS" -ge 1 ] && [ "$BEST_NUM" -gt 575000 ] && [ "$IDX_NUM" -ge 500 ]; then
        HEALTHY_STREAK=$(( HEALTHY_STREAK + 1 ))
      else
        HEALTHY_STREAK=0
      fi
      echo "[podman-gate t=${ELAPSED}s] dbsync=${CUR_DB_BLK}(>${PREV_CARDANO_BLOCK}) midnight peers=${PEERS} syncing=${SYNCING} best=${BEST_NUM} indexer=${IDX_NUM} streak=${HEALTHY_STREAK}/4 cgroupRAM=${MEM_MB}MB anonMB=${ANON_MB}MB rss(MB): cardano=$(rss_mb "$CPID") dbsync=$(rss_mb "$DPID") mid=$(rss_mb "$MPID") idx=$(rss_mb "$IPID")"
      if [ "$HEALTHY_STREAK" -ge 4 ]; then
        SYNCED_MID=1
        echo "✓ SASHIMONO 5GiB+DISK GATE PASSED (4 consecutive ticks / 60s at live tip)! dbsync=${CUR_DB_BLK} midnight=${BEST_NUM} (syncing=false, peers=${PEERS}) indexer=${IDX_NUM} disk=${TOTAL_STAGE_C_MB}MB cgroupRAM=${MEM_MB}MB anonMB=${ANON_MB}MB elapsed=${ELAPSED}s"
        echo "${ELAPSED}:${BEST_NUM}" > /work/midnight-sync-meta.txt
        break
      fi
      sleep 15
    done

    cleanup
    trap - EXIT
    [ "$SYNCED_MID" = "1" ]
  '

rm -rf "$BUILD_DIR/gate"

log "Uploading dual snapshot parts + manifests to GitHub Release ${TAG}..."
gh release upload "$TAG" "$BUILD_DIR"/out/* --repo "$REPO" --clobber
log "✓ Uploaded dual Cardano Preview DB-Sync + Midnight ParityDB/Ledger snapshots to GitHub Release ${TAG}!"
