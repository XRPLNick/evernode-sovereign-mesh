#!/usr/bin/env node
/**
 * Zero-curl streaming HTTPS/HTTP file downloader for Evernode Sashimono containers.
 *
 * Usage:
 *   mesh-http-get <url> <destPath> [--sha256 <expectedHex>] [--timeout-ms <ms>] [--verbose]
 *
 * Exits 0 on HTTP 2xx + atomic rename (and SHA-256 match if specified), 1 otherwise.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

export async function downloadStreamToFile({
  url,
  destPath,
  expectedSha256 = "",
  timeoutMs = 3600000,
  onProgress = null,
} = {}) {
  if (!url || !destPath) {
    throw new Error("url and destPath are required");
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.part`;

  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }

  const totalBytes = Number(res.headers.get("content-length") || 0) || 0;
  const hash = crypto.createHash("sha256");
  let writtenBytes = 0;
  let lastProgressAt = 0;

  const reader = Readable.fromWeb(res.body);
  reader.on("data", (chunk) => {
    hash.update(chunk);
    writtenBytes += chunk.length;
    if (typeof onProgress === "function") {
      const now = Date.now();
      if (now - lastProgressAt >= 15000) {
        lastProgressAt = now;
        onProgress({ writtenBytes, totalBytes });
      }
    }
  });

  const out = fs.createWriteStream(tmpPath, { mode: 0o644 });
  try {
    await pipeline(reader, out);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  const sha256 = hash.digest("hex");
  const exp = String(expectedSha256 || "").trim().toLowerCase();
  if (exp && sha256 !== exp) {
    fs.rmSync(tmpPath, { force: true });
    throw new Error(`SHA-256 mismatch downloading ${url}: expected=${exp}, got=${sha256}`);
  }

  fs.renameSync(tmpPath, destPath);
  return { destPath, bytes: writtenBytes, sha256 };
}

async function main() {
  const args = process.argv.slice(2);
  let url = "";
  let destPath = "";
  let expectedSha256 = "";
  let timeoutMs = 3600000;
  let verbose = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--sha256" && args[i + 1]) {
      expectedSha256 = args[++i];
    } else if (a === "--timeout-ms" && args[i + 1]) {
      timeoutMs = Number(args[++i]) || timeoutMs;
    } else if (a === "--verbose" || a === "-v") {
      verbose = true;
    } else if (!url) {
      url = a;
    } else if (!destPath) {
      destPath = a;
    }
  }

  if (!url || !destPath) {
    if (verbose) console.error("Usage: mesh-http-get <url> <destPath> [--sha256 <hex>]");
    process.exit(1);
  }

  try {
    const res = await downloadStreamToFile({ url, destPath, expectedSha256, timeoutMs });
    if (verbose) {
      console.log(`Downloaded ${res.bytes} bytes -> ${res.destPath} (sha256=${res.sha256})`);
    }
  } catch (err) {
    if (verbose) console.error(err.message || String(err));
    process.exit(1);
  }
}

const isDirectMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectMain) {
  main();
}
