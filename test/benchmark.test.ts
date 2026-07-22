import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureNetwork, readConfig, runBenchmark, summarize, type Sample } from "../src/benchmark.ts";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("summarize", () => {
  test("calculates latency percentiles and wall-clock throughput", () => {
    const samples: Sample[] = [
      { operation: "upload", run: 1, key: "a", sizeBytes: 1_000_000, startedAtMs: 0, durationMs: 100, ok: true },
      { operation: "upload", run: 1, key: "b", sizeBytes: 1_000_000, startedAtMs: 0, durationMs: 200, ok: true },
    ];
    const upload = summarize(samples).find((item) => item.operation === "upload")!;
    expect(upload.p50Ms).toBe(100);
    expect(upload.p95Ms).toBe(200);
    expect(upload.throughputMbps).toBe(80);
  });
});

describe("readConfig", () => {
  test("accepts Railway Bucket while preserving the shared workload defaults", () => {
    const config = readConfig({ provider: "railway" });
    expect(config.provider).toBe("railway");
    expect(config.sizes).toEqual([1024, 1048576, 8388608]);
    expect(config.filesPerSize).toBe(3);
    expect(config.concurrency).toBe(2);
    expect(config.warmupRuns).toBe(1);
    expect(config.runs).toBe(3);
  });

  test("rejects unsafe workload overrides before allocation", () => {
    expect(() => readConfig({ sizes: [0] })).toThrow("BENCH_SIZES");
    expect(() => readConfig({ concurrency: -1 })).toThrow("BENCH_CONCURRENCY");
  });
});

describe("measureNetwork", () => {
  test("records a failed preflight without aborting the storage benchmark", async () => {
    const result = await measureNetwork(
      { networkPreflight: true, networkDownloadBytes: 10, networkUploadBytes: 10, timeoutMs: 1_000 },
      async () => new Response("blocked", { status: 403 }),
    );
    expect(result.error).toContain("HTTP 403");
  });
});

describe("local benchmark", () => {
  test("isolates size phases and rotates their order across measured cycles", async () => {
    const root = await mkdtemp(join(tmpdir(), "s3-bench-order-"));
    roots.push(root);
    const report = await runBenchmark(readConfig({
      provider: "local",
      sizes: [64, 128, 256],
      filesPerSize: 2,
      concurrency: 2,
      warmupRuns: 0,
      runs: 3,
      localRoot: root,
      outputDir: join(root, "reports"),
      networkPreflight: false,
    }));

    const orders = [1, 2, 3].map((run) => {
      const uploads = report.samples
        .filter((sample) => sample.operation === "upload" && sample.run === run)
        .sort((a, b) => a.startedAtMs - b.startedAtMs);
      return [...new Set(uploads.map((sample) => sample.sizeBytes))];
    });
    expect(orders).toEqual([
      [64, 128, 256],
      [128, 256, 64],
      [256, 64, 128],
    ]);
  });

  test("runs the same Files SDK workload, verifies bytes, and cleans up", async () => {
    const root = await mkdtemp(join(tmpdir(), "s3-bench-"));
    roots.push(root);
    const report = await runBenchmark(readConfig({
      provider: "local",
      sizes: [64, 1024, 4096],
      filesPerSize: 2,
      concurrency: 2,
      warmupRuns: 1,
      runs: 1,
      localRoot: root,
      outputDir: join(root, "reports"),
      networkPreflight: false,
    }));

    expect(report.integrityFailures).toEqual([]);
    expect(report.cleanupErrors).toEqual([]);
    expect(report.runErrors).toEqual([]);
    expect(report.samples.filter((sample) => sample.operation === "upload")).toHaveLength(6);
    expect(report.samples.filter((sample) => sample.operation === "head")).toHaveLength(6);
    expect(report.samples.filter((sample) => sample.operation === "download")).toHaveLength(6);
    expect(report.samples.filter((sample) => sample.operation === "list")).toHaveLength(1);
    expect(report.samples.filter((sample) => sample.operation === "delete")).toHaveLength(6);
  });
});
