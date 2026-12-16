#!/usr/bin/env bash
# Package a Linux x86_64 ELF binary so it executes portably on Ubuntu 20.04+ (GLIBC 2.31)
# Evernode Sashimono containers as non-root UID 10000:0.
#
# Usage:
#   package-portable-elf.sh <src-binary> <out-dir> <bin-name> <libs-subdir> [extra-lib-dir]
set -euo pipefail

SRC_BIN="${1:?src-binary required}"
OUT_DIR="${2:?out-dir required}"
BIN_NAME="${3:?bin-name required}"
LIBS_SUBDIR="${4:?libs-subdir required}"
EXTRA_LIB_DIR="${5:-}"

mkdir -p "$OUT_DIR"

if [ -n "$EXTRA_LIB_DIR" ] && [ -d "$EXTRA_LIB_DIR" ]; then
  LDD_OUT="$(LD_LIBRARY_PATH="${EXTRA_LIB_DIR}:${LD_LIBRARY_PATH:-}" ldd "$SRC_BIN" 2>&1 || true)"
else
  LDD_OUT="$(ldd "$SRC_BIN" 2>&1 || true)"
fi

if echo "$LDD_OUT" | grep -qiE "not a dynamic executable|statically linked"; then
  cp -L "$SRC_BIN" "${OUT_DIR}/${BIN_NAME}"
  chmod 0755 "${OUT_DIR}/${BIN_NAME}"
  echo "[portable-elf] ${BIN_NAME}: static ELF copied directly"
  exit 0
fi

if echo "$LDD_OUT" | grep -q "not found"; then
  echo "[portable-elf] ERROR: unresolved shared libraries for ${SRC_BIN}:" >&2
  echo "$LDD_OUT" >&2
  exit 1
fi

LIBS_DIR="${OUT_DIR}/${LIBS_SUBDIR}"
mkdir -p "$LIBS_DIR"
cp -L "$SRC_BIN" "${OUT_DIR}/${BIN_NAME}.elf"
chmod 0755 "${OUT_DIR}/${BIN_NAME}.elf"

# Copy every resolved shared library + dynamic linker
echo "$LDD_OUT" | awk '{
  if ($3 ~ /^\//) print $3;
  else if ($1 ~ /^\//) print $1;
}' | sort -u | while IFS= read -r lib; do
  if [ -f "$lib" ]; then
    cp -L "$lib" "${LIBS_DIR}/$(basename "$lib")"
  fi
done

# Also copy matching glibc NSS & resolver shared objects from the same glibc dir so DNS works cleanly on Ubuntu 20.04
LIBC_SRC="$(echo "$LDD_OUT" | awk '/libc\.so\.6/ {print $3; exit}')"
if [ -n "$LIBC_SRC" ] && [ -f "$LIBC_SRC" ]; then
  LIBC_DIR="$(dirname "$LIBC_SRC")"
  for nss in "${LIBC_DIR}"/libnss_files.so* "${LIBC_DIR}"/libnss_dns.so* "${LIBC_DIR}"/libresolv.so*; do
    if [ -f "$nss" ]; then
      cp -L "$nss" "${LIBS_DIR}/$(basename "$nss")" 2>/dev/null || true
    fi
  done
fi

# Ensure ld-linux-x86-64.so.2 is present in LIBS_DIR
if [ ! -f "${LIBS_DIR}/ld-linux-x86-64.so.2" ]; then
  for cand in /lib64/ld-linux-x86-64.so.2 /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2; do
    if [ -f "$cand" ]; then
      cp -L "$cand" "${LIBS_DIR}/ld-linux-x86-64.so.2"
      break
    fi
  done
fi
chmod 0755 "${LIBS_DIR}/ld-linux-x86-64.so.2"

cat > "${OUT_DIR}/${BIN_NAME}" <<EOF
#!/bin/sh
DIR="\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)"
exec "\$DIR/${LIBS_SUBDIR}/ld-linux-x86-64.so.2" --library-path "\$DIR/${LIBS_SUBDIR}" "\$DIR/${BIN_NAME}.elf" "\$@"
EOF
chmod 0755 "${OUT_DIR}/${BIN_NAME}"
echo "[portable-elf] ${BIN_NAME}: wrapped dynamically linked ELF with $(ls -1 "${LIBS_DIR}" | wc -l) libs in ${LIBS_SUBDIR}/"
