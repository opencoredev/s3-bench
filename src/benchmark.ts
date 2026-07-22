import { createHash, randomUUID } from "node:crypto";
import { hostname, platform, release } from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { Files, type Adapter } from "files-sdk";
import { fs as filesystem } from "files-sdk/fs";
import { neon } from "files-sdk/neon";
import { r2 } from "files-sdk/r2";
import { s3 } from "files-sdk/s3";

export type Provider = "local" | "neon" | "r2" | "railway";
export type Operation = "upload" | "head" | "download" | "list" | "delete";

export interface BenchmarkConfig {
  provider: Provider;
  sizes: number[];
  filesPerSize: number;
  concurrency: number;
  warmupRuns: number;
  runs: number;
  timeoutMs: number;
  prefix: string;
  keepObjects: boolean;
  outputDir: string;
  localRoot: string;
  networkPreflight: boolean;
  networkDownloadBytes: number;
  networkUploadBytes: number;
}

export interface NetworkPreflight {
  measuredAt: string;
  endpoint: string;
  latencyMs?: number;
  downloadMbps?: number;
  uploadMbps?: number;
  wifiInterface?: string;
  error?: string;
}

export interface Sample {
  operation: Operation;
  run: number;
  key?: string;
  sizeBytes: number;
  startedAtMs: number;
  durationMs: number;
  ok: boolean;
  error?: string;
}

export interface OperationSummary {
  operation: Operation;
  samples: number;
  failures: number;
  bytes: number;
  p50Ms: number;
  p95Ms: number;
  throughputMbps: number;
}

export interface BenchmarkReport {
  id: string;
  provider: Provider;
  startedAt: string;
  completedAt: string;
  runtime: {
    hostname: string;
    platform: string;
    osRelease: string;
    bun: string;
    railway: boolean;
    awsSdkMaxAttempts: number;
    region?: string;
  };
  config: BenchmarkConfig;
  network: NetworkPreflight;
  samples: Sample[];
  summaries: OperationSummary[];
  integrityFailures: string[];
  cleanupErrors: string[];
  runErrors: string[];
}

const int = (value: string | undefined, fallback: number, name: string) => {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative integer`);
  return parsed;
};

const positiveInt = (value: string | undefined, fallback: number, name: string) => {
  const parsed = int(value, fallback, name);
  if (parsed < 1) throw new Error(`${name} must be at least 1`);
  return parsed;
};

export function readConfig(overrides: Partial<BenchmarkConfig> = {}): BenchmarkConfig {
  const provider = (overrides.provider ?? process.env.BENCH_PROVIDER ?? "local") as Provider;
  if (!(["local", "neon", "r2", "railway"] as const).includes(provider)) {
    throw new Error("BENCH_PROVIDER must be local, neon, r2, or railway");
  }

  const sizes = overrides.sizes ?? (process.env.BENCH_SIZES ?? "1024,1048576,8388608")
    .split(",")
    .map((value) => positiveInt(value.trim(), 0, "BENCH_SIZES"));

  const config: BenchmarkConfig = {
    provider,
    sizes,
    filesPerSize: overrides.filesPerSize ?? positiveInt(process.env.BENCH_FILES_PER_SIZE, 3, "BENCH_FILES_PER_SIZE"),
    concurrency: overrides.concurrency ?? positiveInt(process.env.BENCH_CONCURRENCY, 2, "BENCH_CONCURRENCY"),
    warmupRuns: overrides.warmupRuns ?? int(process.env.BENCH_WARMUP_RUNS, 1, "BENCH_WARMUP_RUNS"),
    runs: overrides.runs ?? positiveInt(process.env.BENCH_RUNS, 3, "BENCH_RUNS"),
    timeoutMs: overrides.timeoutMs ?? positiveInt(process.env.BENCH_TIMEOUT_MS, 120_000, "BENCH_TIMEOUT_MS"),
    prefix: overrides.prefix ?? process.env.BENCH_PREFIX ?? "s3-bench",
    keepObjects: overrides.keepObjects ?? process.env.BENCH_KEEP_OBJECTS === "true",
    outputDir: overrides.outputDir ?? process.env.BENCH_OUTPUT_DIR ?? ".results",
    localRoot: overrides.localRoot ?? process.env.BENCH_LOCAL_ROOT ?? ".bench-data",
    networkPreflight: overrides.networkPreflight ?? process.env.BENCH_NETWORK_PREFLIGHT !== "false",
    networkDownloadBytes: overrides.networkDownloadBytes ?? positiveInt(process.env.BENCH_NETWORK_DOWNLOAD_BYTES, 10_000_000, "BENCH_NETWORK_DOWNLOAD_BYTES"),
    networkUploadBytes: overrides.networkUploadBytes ?? positiveInt(process.env.BENCH_NETWORK_UPLOAD_BYTES, 2_000_000, "BENCH_NETWORK_UPLOAD_BYTES"),
  };

  const check = (value: number, name: string, allowZero = false) => {
    if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
      throw new Error(`${name} must be ${allowZero ? "a non-negative" : "a positive"} integer`);
    }
  };
  if (!config.sizes.length) throw new Error("BENCH_SIZES must contain at least one size");
  config.sizes.forEach((size) => check(size, "BENCH_SIZES"));
  check(config.filesPerSize, "BENCH_FILES_PER_SIZE");
  check(config.concurrency, "BENCH_CONCURRENCY");
  check(config.warmupRuns, "BENCH_WARMUP_RUNS", true);
  check(config.runs, "BENCH_RUNS");
  check(config.timeoutMs, "BENCH_TIMEOUT_MS");
  check(config.networkDownloadBytes, "BENCH_NETWORK_DOWNLOAD_BYTES");
  check(config.networkUploadBytes, "BENCH_NETWORK_UPLOAD_BYTES");
  if (!config.prefix.trim()) throw new Error("BENCH_PREFIX must not be empty");
  if (typeof config.keepObjects !== "boolean" || typeof config.networkPreflight !== "boolean") {
    throw new Error("Benchmark boolean options must be true or false");
  }
  return config;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for this provider`);
  return value;
}

export function createFiles(config: BenchmarkConfig): Files<Adapter> {
  process.env.AWS_MAX_ATTEMPTS = "1";
  const common = { timeout: config.timeoutMs, retries: 0 };
  if (config.provider === "local") {
    return new Files({ adapter: filesystem({ root: config.localRoot }), ...common });
  }
  if (config.provider === "neon") {
    return new Files({
      adapter: neon({
        bucket: required("NEON_BUCKET"),
        endpoint: required("AWS_ENDPOINT_URL_S3"),
        region: process.env.AWS_REGION ?? "us-east-2",
        accessKeyId: required("AWS_ACCESS_KEY_ID"),
        secretAccessKey: required("AWS_SECRET_ACCESS_KEY"),
      }),
      ...common,
    });
  }
  if (config.provider === "railway") {
    return new Files({
      adapter: s3({
        bucket: required("RAILWAY_S3_BUCKET"),
        endpoint: required("RAILWAY_S3_ENDPOINT"),
        region: process.env.RAILWAY_S3_REGION ?? "auto",
        forcePathStyle: process.env.RAILWAY_S3_FORCE_PATH_STYLE === "true",
        credentials: {
          accessKeyId: required("RAILWAY_S3_ACCESS_KEY_ID"),
          secretAccessKey: required("RAILWAY_S3_SECRET_ACCESS_KEY"),
        },
      }),
      ...common,
    });
  }
  return new Files({
    adapter: r2({
      bucket: required("R2_BUCKET"),
      accountId: required("R2_ACCOUNT_ID"),
      accessKeyId: required("R2_ACCESS_KEY_ID"),
      secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
      client: "aws-sdk",
    }),
    ...common,
  });
}

const elapsed = (start: number) => performance.now() - start;
const mbps = (bytes: number, durationMs: number) => durationMs > 0 ? (bytes * 8) / durationMs / 1_000 : 0;
const round = (value: number) => Math.round(value * 100) / 100;

async function wifiInterface(): Promise<string | undefined> {
  if (platform() !== "darwin") return undefined;
  try {
    const output = await new Response(Bun.spawn(["networksetup", "-listallhardwareports"], { stdout: "pipe", stderr: "ignore" }).stdout).text();
    return output.match(/Hardware Port: (?:Wi-Fi|AirPort)\nDevice: (\S+)/)?.[1];
  } catch {
    return undefined;
  }
}

export async function measureNetwork(
  config: Pick<BenchmarkConfig, "networkPreflight" | "networkDownloadBytes" | "networkUploadBytes" | "timeoutMs">,
  fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
): Promise<NetworkPreflight> {
  const result: NetworkPreflight = {
    measuredAt: new Date().toISOString(),
    endpoint: "https://speed.cloudflare.com",
  };
  const iface = await wifiInterface();
  if (iface) result.wifiInterface = iface;
  if (!config.networkPreflight) return result;

  const headers = { "User-Agent": "Mozilla/5.0 s3-bench", Origin: "https://speed.cloudflare.com" };
  try {
    const latencyStart = performance.now();
    const latencyResponse = await fetcher(`${result.endpoint}/__down?bytes=1`, {
      headers,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!latencyResponse.ok) throw new Error(`latency probe returned HTTP ${latencyResponse.status}`);
    await latencyResponse.arrayBuffer();
    result.latencyMs = round(elapsed(latencyStart));

    const downloadStart = performance.now();
    const downloadResponse = await fetcher(`${result.endpoint}/__down?bytes=${config.networkDownloadBytes}`, {
      headers,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!downloadResponse.ok) throw new Error(`download probe returned HTTP ${downloadResponse.status}`);
    const downloaded = (await downloadResponse.arrayBuffer()).byteLength;
    result.downloadMbps = round(mbps(downloaded, elapsed(downloadStart)));

    const uploadBody = new Uint8Array(config.networkUploadBytes);
    const uploadStart = performance.now();
    const uploadResponse = await fetcher(`${result.endpoint}/__up`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/octet-stream" },
      body: uploadBody,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!uploadResponse.ok) throw new Error(`upload probe returned HTTP ${uploadResponse.status}`);
    await uploadResponse.arrayBuffer();
    result.uploadMbps = round(mbps(uploadBody.byteLength, elapsed(uploadStart)));
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}

function payload(size: number, seedText: string): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = createHash("sha256").update(seedText).digest().readUInt32LE(0) || 1;
  for (let index = 0; index < size; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state & 255;
  }
  return bytes;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function mapLimit<T>(items: T[], concurrency: number, task: (item: T) => Promise<void>) {
  let cursor = 0;
  let firstError: unknown;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      if (item !== undefined) {
        try {
          await task(item);
        } catch (error) {
          firstError ??= error;
        }
      }
    }
  }));
  if (firstError) throw firstError;
}

async function cycle(
  files: Files<Adapter>,
  config: BenchmarkConfig,
  runId: string,
  run: number,
  record: boolean,
  samples: Sample[],
  integrityFailures: string[],
  cleanupErrors: string[],
) {
  const groups = new Map(config.sizes.map((size) => [
    size,
    Array.from({ length: config.filesPerSize }, (_, index) => {
      const key = `${config.prefix}/${runId}/run-${run}/size-${size}/file-${index}.bin`;
      const bytes = payload(size, key);
      return { key, bytes, hash: sha256(bytes) };
    }),
  ]));
  const offset = record ? (run - 1) % config.sizes.length : 0;
  const sizeOrder = [...config.sizes.slice(offset), ...config.sizes.slice(0, offset)];
  const items = sizeOrder.flatMap((size) => groups.get(size) ?? []);
  const uploaded = new Set<string>();

  const sample = async (operation: Operation, sizeBytes: number, key: string | undefined, task: () => Promise<void>) => {
    const startedAtMs = performance.now();
    try {
      await task();
      if (record) samples.push({ operation, run, ...(key ? { key } : {}), sizeBytes, startedAtMs, durationMs: elapsed(startedAtMs), ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (record) samples.push({ operation, run, ...(key ? { key } : {}), sizeBytes, startedAtMs, durationMs: elapsed(startedAtMs), ok: false, error: message });
      throw error;
    }
  };

  try {
    for (const size of sizeOrder) {
      await mapLimit(groups.get(size) ?? [], config.concurrency, async (item) => sample("upload", item.bytes.byteLength, item.key, async () => {
        await files.upload(item.key, item.bytes, { contentType: "application/octet-stream", metadata: { sha256: item.hash } });
        uploaded.add(item.key);
      }));
    }

    for (const size of sizeOrder) {
      await mapLimit(groups.get(size) ?? [], config.concurrency, async (item) => sample("head", 0, item.key, async () => {
        const head = await files.head(item.key);
        if (head.size !== item.bytes.byteLength) integrityFailures.push(`${item.key}: head size ${head.size} != ${item.bytes.byteLength}`);
      }));
    }

    for (const size of sizeOrder) {
      await mapLimit(groups.get(size) ?? [], config.concurrency, async (item) => sample("download", item.bytes.byteLength, item.key, async () => {
        const stored = await files.download(item.key);
        const downloaded = new Uint8Array(await stored.arrayBuffer());
        if (downloaded.byteLength !== item.bytes.byteLength || sha256(downloaded) !== item.hash) {
          integrityFailures.push(`${item.key}: downloaded bytes failed SHA-256 integrity check`);
        }
      }));
    }

    await sample("list", 0, undefined, async () => {
      const found = new Set<string>();
      for await (const file of files.listAll({ prefix: `${config.prefix}/${runId}/run-${run}/` })) found.add(file.key);
      for (const item of items) if (!found.has(item.key)) integrityFailures.push(`${item.key}: missing from list`);
    });
  } finally {
    if (!config.keepObjects) {
      await mapLimit([...uploaded], config.concurrency, async (key) => {
        try {
          await sample("delete", 0, key, () => files.delete(key));
        } catch (error) {
          cleanupErrors.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    }
  }
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * ratio) - 1] ?? 0;
}

export function summarize(samples: Sample[]): OperationSummary[] {
  const operations: Operation[] = ["upload", "head", "download", "list", "delete"];
  return operations.map((operation) => {
    const selected = samples.filter((sample) => sample.operation === operation);
    const successful = selected.filter((sample) => sample.ok);
    const wallMs = [...new Set(successful.map((sample) => sample.run))].reduce((total, run) => {
      const phase = successful.filter((sample) => sample.run === run);
      const starts = phase.map((sample) => sample.startedAtMs);
      const ends = phase.map((sample) => sample.startedAtMs + sample.durationMs);
      return total + (starts.length ? Math.max(...ends) - Math.min(...starts) : 0);
    }, 0);
    const bytes = successful.reduce((total, sample) => total + sample.sizeBytes, 0);
    return {
      operation,
      samples: selected.length,
      failures: selected.length - successful.length,
      bytes,
      p50Ms: round(percentile(successful.map((sample) => sample.durationMs), 0.5)),
      p95Ms: round(percentile(successful.map((sample) => sample.durationMs), 0.95)),
      throughputMbps: round(mbps(bytes, wallMs)),
    };
  });
}

export async function runBenchmark(config: BenchmarkConfig): Promise<BenchmarkReport> {
  const id = `${config.provider}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const network = await measureNetwork(config);
  const files = createFiles(config);
  const samples: Sample[] = [];
  const integrityFailures: string[] = [];
  const cleanupErrors: string[] = [];
  const runErrors: string[] = [];

  for (let run = 1; run <= config.warmupRuns; run++) {
    try {
      await cycle(files, config, `${id}-warmup`, run, false, [], integrityFailures, cleanupErrors);
    } catch (error) {
      runErrors.push(`warmup ${run}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (let run = 1; run <= config.runs; run++) {
    try {
      await cycle(files, config, id, run, true, samples, integrityFailures, cleanupErrors);
    } catch (error) {
      runErrors.push(`run ${run}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    id,
    provider: config.provider,
    startedAt,
    completedAt: new Date().toISOString(),
    runtime: {
      hostname: hostname(),
      platform: platform(),
      osRelease: release(),
      bun: Bun.version,
      railway: Boolean(process.env.RAILWAY_ENVIRONMENT_ID),
      awsSdkMaxAttempts: 1,
      ...(process.env.RAILWAY_REGION ? { region: process.env.RAILWAY_REGION } : {}),
    },
    config,
    network,
    samples,
    summaries: summarize(samples),
    integrityFailures,
    cleanupErrors,
    runErrors,
  };
}

export function markdown(report: BenchmarkReport): string {
  const rows = report.summaries.map((item) =>
    `| ${item.operation} | ${item.samples} | ${item.failures} | ${item.p50Ms} | ${item.p95Ms} | ${item.throughputMbps} |`,
  ).join("\n");
  const network = report.network.error
    ? `Network preflight failed: ${report.network.error}`
    : `Latency ${report.network.latencyMs ?? "n/a"} ms, download ${report.network.downloadMbps ?? "n/a"} Mbps, upload ${report.network.uploadMbps ?? "n/a"} Mbps`;

  return `# S3 Bench: ${report.provider}\n\n- Run: \`${report.id}\`\n- Started: ${report.startedAt}\n- Runtime: ${report.runtime.platform} / Bun ${report.runtime.bun}${report.runtime.railway ? " / Railway" : " / local"}\n- Network: ${network}${report.network.wifiInterface ? `, Wi-Fi interface ${report.network.wifiInterface}` : ""}\n- Workload: ${report.config.runs} measured run(s), ${report.config.filesPerSize} file(s) per size, sizes ${report.config.sizes.join(", ")} bytes, concurrency ${report.config.concurrency}\n\n| Operation | Samples | Failures | p50 ms | p95 ms | Throughput Mbps |\n| --- | ---: | ---: | ---: | ---: | ---: |\n${rows}\n\n- Integrity failures: ${report.integrityFailures.length}\n- Cleanup errors: ${report.cleanupErrors.length}\n- Run errors: ${report.runErrors.length}\n`;
}

export async function writeReport(report: BenchmarkReport): Promise<{ json: string; markdown: string }> {
  await mkdir(report.config.outputDir, { recursive: true });
  const base = `${report.config.outputDir}/${report.id}`;
  const json = `${base}.json`;
  const markdownPath = `${base}.md`;
  await Promise.all([
    writeFile(json, `${JSON.stringify(report, null, 2)}\n`),
    writeFile(markdownPath, markdown(report)),
  ]);
  return { json, markdown: markdownPath };
}
