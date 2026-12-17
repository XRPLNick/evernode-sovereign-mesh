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

# Pre-create Midnight startup indexes & re-dump cexplorer.dump so every Evernode Stage C validator opens Midnight RPC in seconds
if [ ! -f "$BUILD_DIR/dbsync/.midnight-indexes-dumped" ]; then
  log "=== Ensuring Midnight startup indexes in cexplorer & refreshing pre-indexed cexplorer.dump ==="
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
      PGPASSWORD="$PG_PASS" PGSSLMODE=require "$BINS/psql" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -c "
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
      echo "[dbsync-builder] Refreshed pre-indexed cexplorer.dump: $(du -sh /work/stage/cexplorer.dump | awk "{print \$1}")"
      touch /work/dbsync/.midnight-indexes-dumped
    '
fi

# Clean midnight & indexer dirs so 5 GiB gate proves a fresh --sync fast --blocks-pruning archive-canonical sync
rm -rf "$BUILD_DIR/midnight" "$BUILD_DIR/midnight-indexer"
mkdir -p "$BUILD_DIR/midnight" "$BUILD_DIR/midnight-indexer"

log "=== Running End-to-End Sashimono Podman Gate (5 GiB RAM, 64 MB /dev/shm) ==="
chmod 0700 "$BUILD_DIR/dbsync/pgdata" "$BUILD_DIR/dbsync/ssl"
chmod 0600 "$BUILD_DIR/dbsync/ssl/server.key"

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
chmod 0600 "$BUILD_DIR/dbsync/pgpass-podman" "$BUILD_DIR/dbsync/pgdata/postgresql.conf"

# Run full 5-process Midnight Partner-Chain stack inside 5 GiB / 64 MB shm Sashimono container (zero curl dependency; uses Node.js 20 fetch!)
podman run --rm --userns=keep-id --memory=5g --shm-size=64m \
  -v "$BUILD_DIR:/work:Z" \
  -e HOME=/tmp \
  -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  --entrypoint /bin/bash \
  "$SASHIMONO_IMAGE" -c '
    set -euo pipefail
    BINS=/work/bin
    export PATH="$BINS:$PATH"
    rm -f /work/cardano/node.socket /work/dbsync/pgdata/postmaster.pid
    "$BINS/pg_ctl" -D /work/dbsync/pgdata -l /work/podman-pg.log -w -t 60 start
    (
      cd /work/cardano/config
      exec "$BINS/cardano-node" run +RTS -N2 -M1280m -RTS \
        --topology /work/cardano/config/topology.json \
        --database-path /work/cardano/db \
        --socket-path /work/cardano/node.socket \
        --config /work/cardano/config/config.json \
        --host-addr 127.0.0.1 --port 13001
    ) > /work/podman-cardano.log 2>&1 &
    CPID=$!
    for i in $(seq 1 90); do
      [ -S /work/cardano/node.socket ] && break
      sleep 2
    done
    PGPASSFILE=/work/dbsync/pgpass-podman PGSSLMODE=require \
      "$BINS/cardano-db-sync" +RTS -N2 -I0 -A16m -M1536m -RTS \
      --config /work/dbsync/db-sync-config-podman.json \
      --socket-path /work/cardano/node.socket \
      --state-dir /work/dbsync/lstate \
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
        BASE_PATH=/work/midnight \
        RPC_PORT=19944 \
        LANDLOCK=false \
        SHOW_CONFIG=false \
        SHOW_SECRETS=false \
        STORAGE_CACHE_SIZE=25000 \
        TRIE_CACHE_SIZE=67108864 \
        DB_SYNC_POSTGRES_CONNECTION_STRING="postgres://meshpg:smesh_local_build_pass_330@127.0.0.1:15432/cexplorer" \
        APPEND_ARGS="--sync fast --rpc-port 19944 --port 30333 --db-cache 128 --no-mdns --rpc-cors all --state-pruning 256 --blocks-pruning archive-canonical --trie-cache-size 67108864 --no-prometheus --bootnodes /dns/bootnode-1.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWK66i7dtGVNSwDh9tTeqov1q6LSdWsRLJvTyzTCaywYgK --bootnodes /dns/bootnode-2.preview.midnight.network/tcp/30333/ws/p2p/12D3KooWHqFfXFwb7WW4jwR8pr4BEf562v5M6c8K3CXAJq4Wx6ym" \
        "$BINS/midnight-node"
    ) > /work/podman-midnight.log 2>&1 &
    MPID=$!

    mkdir -p /work/midnight-indexer/secrets
    node -e "const fs=require(\"fs\"),c=require(\"crypto\"); fs.writeFileSync(\"/work/midnight-indexer/secrets/indexer_secret\",c.randomBytes(32).toString(\"hex\"),{mode:0o600}); fs.writeFileSync(\"/work/midnight-indexer/secrets/blockfrost_id\",\"dummy\",{mode:0o600});"
    sed "s/^# max_blocking_threads: 64/max_blocking_threads: 8/" "$BINS/midnight-indexer-config/config.yaml" > /work/midnight-indexer/config.yaml

    # Wait up to 600s for midnight-node RPC via Node.js fetch before launching indexer-standalone
    for i in $(seq 1 200); do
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

    start_indexer() {
      (
        cd /work/midnight-indexer
        exec env \
          RUST_LOG=info \
          APP__MAX_BLOCKING_THREADS=8 \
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
          "$BINS/indexer-standalone"
      ) >> /work/podman-indexer.log 2>&1 &
      IPID=$!
    }
    start_indexer

    SYNCED_MID=0
    for tick in $(seq 1 720); do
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
        echo "[podman-gate] indexer-standalone exited; restarting..."
        start_indexer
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
      ELAPSED=$(( $(date +%s) - MID_T0 ))
      echo "[podman-gate t=${ELAPSED}s] midnight peers=${PEERS} syncing=${SYNCING} best=${BEST_NUM} indexer=${IDX_NUM} cgroupRAM=${MEM_MB}MB (cardano+dbsync+mid+idx ALIVE)"
      if [ "$SYNCING" = "false" ] && [ "$PEERS" -ge 1 ] && [ "$BEST_NUM" -gt 500000 ] && [ "$IDX_NUM" -ge 1 ]; then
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

# If midnight-node took > 900s (15m) to P2P sync 0->tip, include its ParityDB checkpoint
MID_ELAPSED="$(cut -d: -f1 "$BUILD_DIR/midnight-sync-meta.txt" 2>/dev/null || echo 0)"
MID_BEST="$(cut -d: -f2 "$BUILD_DIR/midnight-sync-meta.txt" 2>/dev/null || echo 0)"
MID_CHECKPOINT_INCLUDED="false"
if [ "$MID_ELAPSED" -gt 900 ] && [ -d "$BUILD_DIR/midnight/chains" ]; then
  log "midnight-node initial P2P sync took ${MID_ELAPSED}s (>900s); staging midnight-paritydb checkpoint (height=${MID_BEST})..."
  mkdir -p "$BUILD_DIR/stage/midnight-paritydb"
  cp -a "$BUILD_DIR/midnight/chains" "$BUILD_DIR/stage/midnight-paritydb/chains"
  MID_CHECKPOINT_INCLUDED="true"
fi

# 8. Pack & split into <= 1800 MiB chunks + SHA-256 manifest, upload to GitHub Releases
rm -rf "$BUILD_DIR/out" && mkdir -p "$BUILD_DIR/out"
PREFIX="$BUILD_DIR/out/sovereign-mesh-dbsync-preview-${TAG}.tar.gz.part-"
log "Packing & splitting snapshot archive into <= 1800 MiB chunks..."
tar -czf - -C "$BUILD_DIR/stage" . | split -b 1800m -d -a 2 - "$PREFIX"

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
