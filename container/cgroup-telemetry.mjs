/**
 * Unified Linux Cgroup v2 + Cgroup v1 Container Resource Telemetry Reader.
 *
 * Supports:
 *   - Cgroup v2 (`/sys/fs/cgroup/memory.current`, `memory.peak`, `memory.max`, `memory.stat`, `cpu.stat`)
 *   - Cgroup v1 (`/sys/fs/cgroup/memory/memory.usage_in_bytes`, `memory.max_usage_in_bytes`,
 *     `memory.limit_in_bytes`, `memory.stat`, `/sys/fs/cgroup/cpu/cpuacct.usage` or `cpuacct/cpuacct.usage`)
 *     as used on Evernode Sashimono v1.0.0 Ubuntu 20.04 hosts.
 */

import fs from "node:fs";
import path from "node:path";

const UNLIMITED_CGROUP_LIMIT = 2 ** 50; // ~1 PiB sentinel threshold (cgroup v1 unlimited is ~2^63)

function readTrimmed(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

export function readCgroupMetrics({ cgroupRoot = "/sys/fs/cgroup", fallbackRssBytes = process.memoryUsage().rss } = {}) {
  let cgroupVersion = "none";
  let memoryUsedBytes = fallbackRssBytes;
  let memoryPeakBytes = 0;
  let memoryLimitBytes = 0;
  let anonBytes = 0;
  let fileCacheBytes = 0;
  let kernelBytes = 0;
  let cpuUsageSec = 0;

  const v2MemCurrent = readTrimmed(path.join(cgroupRoot, "memory.current"));
  if (v2MemCurrent !== null) {
    cgroupVersion = "v2";
    memoryUsedBytes = Number(v2MemCurrent) || fallbackRssBytes;

    const v2Peak = readTrimmed(path.join(cgroupRoot, "memory.peak"));
    if (v2Peak !== null) memoryPeakBytes = Number(v2Peak) || 0;

    const v2Max = readTrimmed(path.join(cgroupRoot, "memory.max"));
    if (v2Max !== null && v2Max !== "max") {
      const lim = Number(v2Max) || 0;
      if (lim > 0 && lim < UNLIMITED_CGROUP_LIMIT) memoryLimitBytes = lim;
    }

    const v2Stat = readTrimmed(path.join(cgroupRoot, "memory.stat"));
    if (v2Stat) {
      for (const line of v2Stat.split(/\r?\n/)) {
        const [k, v] = line.trim().split(/\s+/);
        if (k === "anon") anonBytes = Number(v) || 0;
        else if (k === "file") fileCacheBytes = Number(v) || 0;
        else if (k === "kernel") kernelBytes = Number(v) || 0;
      }
    }

    const v2Cpu = readTrimmed(path.join(cgroupRoot, "cpu.stat"));
    if (v2Cpu) {
      const m = v2Cpu.match(/^usage_usec\s+(\d+)/m);
      if (m) cpuUsageSec = Number((Number(m[1]) / 1e6).toFixed(2));
    }
  } else {
    const v1MemDir = path.join(cgroupRoot, "memory");
    const v1Usage = readTrimmed(path.join(v1MemDir, "memory.usage_in_bytes"));
    if (v1Usage !== null) {
      cgroupVersion = "v1";
      memoryUsedBytes = Number(v1Usage) || fallbackRssBytes;

      const v1Peak = readTrimmed(path.join(v1MemDir, "memory.max_usage_in_bytes"));
      if (v1Peak !== null) memoryPeakBytes = Number(v1Peak) || 0;

      const v1Lim = readTrimmed(path.join(v1MemDir, "memory.limit_in_bytes"));
      if (v1Lim !== null) {
        const lim = Number(v1Lim) || 0;
        if (lim > 0 && lim < UNLIMITED_CGROUP_LIMIT) memoryLimitBytes = lim;
      }

      const v1Stat = readTrimmed(path.join(v1MemDir, "memory.stat"));
      if (v1Stat) {
        const kv = {};
        for (const line of v1Stat.split(/\r?\n/)) {
          const [k, v] = line.trim().split(/\s+/);
          if (k && v !== undefined) kv[k] = Number(v) || 0;
        }
        anonBytes = kv.total_rss ?? kv.rss ?? 0;
        fileCacheBytes = kv.total_cache ?? kv.cache ?? 0;
        kernelBytes = kv.total_kmem ?? kv.kmem ?? 0;
      }
    }

    const v1CpuRaw =
      readTrimmed(path.join(cgroupRoot, "cpu", "cpuacct.usage")) ??
      readTrimmed(path.join(cgroupRoot, "cpuacct", "cpuacct.usage")) ??
      readTrimmed(path.join(cgroupRoot, "cpu,cpuacct", "cpuacct.usage"));
    if (v1CpuRaw !== null) {
      if (cgroupVersion === "none") cgroupVersion = "v1";
      cpuUsageSec = Number((Number(v1CpuRaw) / 1e9).toFixed(2));
    }
  }

  return {
    cgroupVersion,
    memoryUsedBytes,
    memoryUsedMb: Number((memoryUsedBytes / 1048576).toFixed(1)),
    memoryPeakMb: memoryPeakBytes ? Number((memoryPeakBytes / 1048576).toFixed(1)) : null,
    memoryLimitMb: memoryLimitBytes ? Number((memoryLimitBytes / 1048576).toFixed(1)) : null,
    anonMb: Number((anonBytes / 1048576).toFixed(1)),
    fileCacheMb: Number((fileCacheBytes / 1048576).toFixed(1)),
    kernelMb: Number((kernelBytes / 1048576).toFixed(1)),
    cpuUsageSec,
  };
}
