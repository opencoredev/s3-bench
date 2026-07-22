import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BenchmarkReport, Operation, OperationSummary, Provider, Sample } from "./benchmark";

const outputDir = process.env.BENCH_OUTPUT_DIR ?? ".results";
const providers = ["r2", "neon", "railway"] as const satisfies readonly Provider[];
const operations: Operation[] = ["upload", "head", "download", "list", "delete"];
const transferOperations = ["upload", "download"] as const;
type ComparedProvider = (typeof providers)[number];

async function latest(provider: ComparedProvider): Promise<string> {
  const files = (await readdir(outputDir))
    .filter((file) => file.startsWith(`${provider}-`) && file.endsWith(".json"))
    .sort();
  const file = files.at(-1);
  if (!file) throw new Error(`No ${provider} JSON report found in ${outputDir}`);
  return join(outputDir, file);
}

async function load(file: string): Promise<BenchmarkReport> {
  return JSON.parse(await readFile(file, "utf8")) as BenchmarkReport;
}

function percentile(values: number[], fraction: number): number {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.ceil(ordered.length * fraction) - 1] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function throughput(samples: Sample[]): number {
  const runs = new Map<number, Sample[]>();
  for (const sample of samples) {
    const runSamples = runs.get(sample.run) ?? [];
    runSamples.push(sample);
    runs.set(sample.run, runSamples);
  }
  let bytes = 0;
  let durationMs = 0;
  for (const runSamples of runs.values()) {
    bytes += runSamples.reduce((total, sample) => total + sample.sizeBytes, 0);
    const start = Math.min(...runSamples.map((sample) => sample.startedAtMs));
    const end = Math.max(...runSamples.map((sample) => sample.startedAtMs + sample.durationMs));
    durationMs += end - start;
  }
  return durationMs > 0 ? round((bytes * 8) / durationMs / 1_000) : 0;
}

function sizeMetrics(report: BenchmarkReport, operation: (typeof transferOperations)[number], sizeBytes: number) {
  const samples = report.samples.filter(
    (sample) => sample.operation === operation && sample.ok && sample.sizeBytes === sizeBytes,
  );
  const durations = samples.map((sample) => sample.durationMs);
  return {
    samples: samples.length,
    p50Ms: round(percentile(durations, 0.5)),
    p95Ms: round(percentile(durations, 0.95)),
    throughputMbps: throughput(samples),
  };
}

function workloadKey(report: BenchmarkReport): string {
  const { sizes, filesPerSize, concurrency, warmupRuns, runs } = report.config;
  return JSON.stringify({ sizes, filesPerSize, concurrency, warmupRuns, runs });
}

function failureCount(report: BenchmarkReport): number {
  return (
    report.samples.filter((sample) => !sample.ok).length +
    report.integrityFailures.length +
    report.cleanupErrors.length +
    report.runErrors.length
  );
}

function summary(report: BenchmarkReport, operation: Operation): OperationSummary {
  const value = report.summaries.find((item) => item.operation === operation);
  if (!value) throw new Error(`${report.provider} report is missing its ${operation} summary`);
  return value;
}

function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${bytes / 1024 / 1024} MiB`;
  if (bytes >= 1024) return `${bytes / 1024} KiB`;
  return `${bytes} B`;
}

function label(provider: ComparedProvider): string {
  if (provider === "r2") return "Cloudflare R2";
  if (provider === "neon") return "Neon";
  return "Railway Bucket";
}

const inputFiles = process.argv.slice(2);
const files = Object.fromEntries(
  await Promise.all(
    providers.map(async (provider) => [
      provider,
      inputFiles.find((file) => basename(file).startsWith(`${provider}-`)) ?? await latest(provider),
    ]),
  ),
) as Record<ComparedProvider, string>;
const reports = Object.fromEntries(
  await Promise.all(providers.map(async (provider) => [provider, await load(files[provider])])),
) as Record<ComparedProvider, BenchmarkReport>;

const baselineWorkload = workloadKey(reports.r2);
for (const provider of providers) {
  if (workloadKey(reports[provider]) !== baselineWorkload) {
    throw new Error(`${label(provider)} used a different workload, so the reports cannot be compared fairly`);
  }
}

const generatedAt = new Date().toISOString();
const perSize = Object.fromEntries(
  providers.map((provider) => [
    provider,
    Object.fromEntries(
      transferOperations.map((operation) => [
        operation,
        Object.fromEntries(
          reports[provider].config.sizes.map((size) => [size, sizeMetrics(reports[provider], operation, size)]),
        ),
      ]),
    ),
  ]),
) as Record<ComparedProvider, Record<(typeof transferOperations)[number], Record<number, ReturnType<typeof sizeMetrics>>>>;

function metric(
  metrics: typeof perSize,
  provider: ComparedProvider,
  operation: (typeof transferOperations)[number],
  size: number,
): ReturnType<typeof sizeMetrics> {
  const value = metrics[provider][operation][size];
  if (!value) throw new Error(`Missing ${provider} ${operation} metrics for ${size} bytes`);
  return value;
}

const comparison = {
  generatedAt,
  reports: files,
  workload: reports.r2.config,
  network: Object.fromEntries(providers.map((provider) => [provider, reports[provider].network])),
  failures: Object.fromEntries(providers.map((provider) => [provider, failureCount(reports[provider])])),
  operations: Object.fromEntries(
    providers.map((provider) => [
      provider,
      Object.fromEntries(operations.map((operation) => [operation, summary(reports[provider], operation)])),
    ]),
  ),
  perSize,
};

const lines = [
  "# S3 Bench: Cloudflare R2 vs Neon vs Railway Bucket",
  "",
  `- Generated: ${generatedAt}`,
  ...providers.map((provider) => `- ${label(provider)} report: \`${reports[provider].id}\``),
  `- Workload: ${reports.r2.config.runs} measured run(s), ${reports.r2.config.filesPerSize} file(s) per size, sizes ${reports.r2.config.sizes.map(humanSize).join(", ")}, concurrency ${reports.r2.config.concurrency}, warmups ${reports.r2.config.warmupRuns}`,
  `- Failures: ${providers.map((provider) => `${label(provider)} ${failureCount(reports[provider])}`).join(", ")}`,
  "",
  "## Network preflight before each run",
  "",
  "| Provider | Latency ms | Download Mbps | Upload Mbps | Interface |",
  "| --- | ---: | ---: | ---: | --- |",
  ...providers.map((provider) => {
    const network = reports[provider].network;
    return `| ${label(provider)} | ${network.latencyMs ?? "n/a"} | ${network.downloadMbps ?? "n/a"} | ${network.uploadMbps ?? "n/a"} | ${network.wifiInterface ?? "unknown"} |`;
  }),
  "",
  "## Aggregate operation results",
  "",
  "Throughput is aggregate wall-clock throughput with concurrency included. Metadata operations do not transfer payload bytes.",
  "",
  "| Provider | Operation | Samples | Failures | p50 ms | p95 ms | Throughput Mbps |",
  "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ...providers.flatMap((provider) =>
    operations.map((operation) => {
      const value = summary(reports[provider], operation);
      return `| ${label(provider)} | ${operation} | ${value.samples} | ${value.failures} | ${value.p50Ms} | ${value.p95Ms} | ${value.throughputMbps || "n/a"} |`;
    }),
  ),
  "",
  "## Upload results by file size",
  "",
  "| Size | Provider | Samples | p50 ms | p95 ms | Throughput Mbps |",
  "| ---: | --- | ---: | ---: | ---: | ---: |",
  ...reports.r2.config.sizes.flatMap((size) =>
    providers.map((provider) => {
      const value = metric(perSize, provider, "upload", size);
      return `| ${humanSize(size)} | ${label(provider)} | ${value.samples} | ${value.p50Ms} | ${value.p95Ms} | ${value.throughputMbps} |`;
    }),
  ),
  "",
  "## Download results by file size",
  "",
  "| Size | Provider | Samples | p50 ms | p95 ms | Throughput Mbps |",
  "| ---: | --- | ---: | ---: | ---: | ---: |",
  ...reports.r2.config.sizes.flatMap((size) =>
    providers.map((provider) => {
      const value = metric(perSize, provider, "download", size);
      return `| ${humanSize(size)} | ${label(provider)} | ${value.samples} | ${value.p50Ms} | ${value.p95Ms} | ${value.throughputMbps} |`;
    }),
  ),
  "",
  "## Fastest results",
  "",
  "| Measurement | Winner | Result |",
  "| --- | --- | ---: |",
  ...transferOperations.flatMap((operation) =>
    reports.r2.config.sizes.flatMap((size) => {
      const latencyWinner = providers.reduce((best, provider) =>
        metric(perSize, provider, operation, size).p50Ms < metric(perSize, best, operation, size).p50Ms ? provider : best,
      );
      const throughputWinner = providers.reduce((best, provider) =>
        metric(perSize, provider, operation, size).throughputMbps > metric(perSize, best, operation, size).throughputMbps ? provider : best,
      );
      return [
        `| ${humanSize(size)} ${operation} p50 | ${label(latencyWinner)} | ${metric(perSize, latencyWinner, operation, size).p50Ms} ms |`,
        `| ${humanSize(size)} ${operation} throughput | ${label(throughputWinner)} | ${metric(perSize, throughputWinner, operation, size).throughputMbps} Mbps |`,
      ];
    }),
  ),
  "",
  "All providers used Files SDK with AWS SDK v3 S3Client, one total AWS SDK attempt, Files SDK retries disabled, unique deterministic payloads, the same concurrency, SHA-256 download verification, and run-scoped cleanup. Railway Bucket is the Railway product name; Railway documents that its buckets run on Tigris metal servers. Network preflights are included because sequential Wi-Fi runs can still see changing available bandwidth.",
  "",
];

await mkdir(outputDir, { recursive: true });
const stamp = generatedAt.replace(/[:.]/g, "-");
const jsonPath = join(outputDir, `comparison-three-${stamp}.json`);
const markdownPath = join(outputDir, `comparison-three-${stamp}.md`);
await Promise.all([
  writeFile(jsonPath, `${JSON.stringify(comparison, null, 2)}\n`),
  writeFile(markdownPath, `${lines.join("\n")}\n`),
]);

console.log(lines.join("\n"));
console.log(`JSON: ${jsonPath}`);
console.log(`Markdown: ${markdownPath}`);
