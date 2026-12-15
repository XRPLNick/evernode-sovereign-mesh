/**
 * Continuous Size-Based Log Rotator (zero external dependencies).
 *
 * Caps active daemon logs (e.g., bitcoind, helios, hpcore) strictly at
 * `(1 + maxBackups) * maxBytes` during continuous long-running execution.
 */

import fs from "node:fs";
import path from "node:path";

export class RotatingLogWriter {
  constructor(filePath, { maxBytes = 10 * 1024 * 1024, maxBackups = 1 } = {}) {
    this.filePath = filePath;
    this.maxBytes = Math.max(1024, Number(maxBytes || 10 * 1024 * 1024));
    this.maxBackups = Math.max(1, Number(maxBackups || 1));
    this.fd = null;
    this.currentBytes = 0;
    this.closed = false;
    this._open(false);
  }

  _open(truncate = false) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!truncate && fs.existsSync(this.filePath)) {
      try {
        this.currentBytes = fs.statSync(this.filePath).size;
      } catch {
        this.currentBytes = 0;
      }
    } else {
      this.currentBytes = 0;
    }
    this.fd = fs.openSync(this.filePath, truncate ? "w" : "a", 0o644);
  }

  _rotate() {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }

    for (let i = this.maxBackups; i >= 1; i--) {
      const src = i === 1 ? this.filePath : `${this.filePath}.${i - 1}`;
      const dst = `${this.filePath}.${i}`;
      if (fs.existsSync(src)) {
        try {
          fs.renameSync(src, dst);
        } catch {
          // ignore
        }
      }
    }
    this._open(true);
  }

  write(chunk) {
    if (this.closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    if (buf.length === 0) return;

    if (this.fd === null) {
      this._open(false);
    }
    if (this.currentBytes > 0 && this.currentBytes + buf.length > this.maxBytes) {
      this._rotate();
    }
    try {
      fs.writeSync(this.fd, buf);
      this.currentBytes += buf.length;
    } catch {
      // ignore transient write errors
    }
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }
  }
}
