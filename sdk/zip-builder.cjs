/**
 * Zero-dependency deterministic pure-Node ZIP builder (DEFLATE + CRC32 + Unix permissions).
 *
 * Compatible with `/usr/bin/unzip` inside Evernode Sashimono `evernode/sashimono:hp.latest-ubt.20.04-njs.20`
 * (preserves Unix executable bits like `0755` on `install.sh`).
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Build a ZIP archive Buffer from an array of `{ name, data, mode }` entries.
 * Entries are sorted lexicographically by `name` for byte-for-byte deterministic output.
 */
function buildZipBuffer(entries) {
  const sorted = (entries || [])
    .map((e) => ({
      name: String(e.name || "").replace(/^\/+/, "").replace(/\\/g, "/"),
      data: Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ""), "utf8"),
      mode: Number(e.mode ?? 0o644),
    }))
    .filter((e) => e.name.length > 0)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS timestamp (2026-01-01 00:00:00) for deterministic archives
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed, { level: 6 });
    const useDeflate = compressed.length < uncompressed.length;
    const payload = useDeflate ? compressed : uncompressed;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(uncompressed);

    // Local file header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4); // version needed to extract (2.0)
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra length

    localParts.push(lfh, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // signature
    cdh.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3) + ZIP 2.0
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(uncompressed.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra length
    cdh.writeUInt16LE(0, 32); // comment length
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    // External attributes: regular file (0100000) | Unix mode in upper 16 bits
    const unixAttr = ((0o100000 | (entry.mode & 0o777)) << 16) >>> 0;
    cdh.writeUInt32LE(unixAttr, 38);
    cdh.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Recursively collect files from `dirPath` into `{ name, data, mode }` ZIP entries
 * prefixed by `zipPrefix`.
 */
function collectDirEntries(dirPath, zipPrefix = "", { excludeNames = new Set([".git", ".DS_Store"]) } = {}) {
  const out = [];
  const walk = (absDir, relPrefix) => {
    const names = fs.readdirSync(absDir).sort();
    for (const name of names) {
      if (excludeNames.has(name)) continue;
      const full = path.join(absDir, name);
      const st = fs.lstatSync(full);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        out.push({
          name: rel,
          data: fs.readFileSync(full),
          mode: st.mode & 0o777,
        });
      }
    }
  };
  walk(dirPath, String(zipPrefix || "").replace(/^\/+|\/+$/g, ""));
  return out;
}

module.exports = {
  buildZipBuffer,
  collectDirEntries,
  crc32,
};
