import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BenchmarkReport, Operation, Provider, Sample } from "./benchmark";

const providers = ["r2", "neon", "railway"] as const satisfies readonly Provider[];
const operations: Operation[] = ["upload", "head", "download", "list", "delete"];
const transferOperations = ["upload", "download"] as const;
type ComparedProvider = (typeof providers)[number];
type TransferOperation = (typeof transferOperations)[number];

interface CampaignEntry {
  round: number;
  position: number;
  provider: ComparedProvider;
  reportId: string;
  json: string;
  markdown: string;
}

interface CampaignManifest {
  id: string;
  createdAt: string;
  completedAt: string;
  runtime: {
    hostname: string;
    platform: string;
    osRelease: string;
    bun: string;
    filesSdk: string;
    awsSdkClientS3: string;
  };
  methodology: {
    orderDesign: string;
    orders: ComparedProvider[][];
    filesSdkRetries: number;
    awsSdkMaxAttempts: number;
    payloads: string;
    sizeOrder: string;
    networkPreflight: string;
  };
  locations: Record<ComparedProvider, string>;
  notes?: string[];
  entries: CampaignEntry[];
}

interface LoadedRun {
  entry: CampaignEntry;
  report: BenchmarkReport;
}

interface MetricSummary {
  samples: number;
  failures: number;
  p50Ms: number;
  p95Ms: number;
  throughputMbps: number;
}

const outputDir = process.env.BENCH_OUTPUT_DIR ?? ".results";

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(values: number[], ratio: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * ratio) - 1] ?? 0;
}

function median(values: number[]): number {
  return round(percentile(values, 0.5));
}

function label(provider: ComparedProvider): string {
  if (provider === "r2") return "Cloudflare R2";
  if (provider === "neon") return "Neon";
  return "Railway Bucket";
}

function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${bytes / 1024 / 1024} MiB`;
  if (bytes >= 1024) return `${bytes / 1024} KiB`;
  return `${bytes} B`;
}

function workloadKey(report: BenchmarkReport): string {
  const { sizes, filesPerSize, concurrency, warmupRuns, runs, timeoutMs } = report.config;
  return JSON.stringify({ sizes, filesPerSize, concurrency, warmupRuns, runs, timeoutMs });
}

function failures(report: BenchmarkReport): number {
  return report.samples.filter((sample) => !sample.ok).length +
    report.integrityFailures.length + report.cleanupErrors.length + report.runErrors.length;
}

function selectedSamples(runs: LoadedRun[], operation: Operation, sizeBytes?: number) {
  return runs.flatMap(({ report }) => report.samples
    .filter((sample) => sample.operation === operation && (sizeBytes === undefined || sample.sizeBytes === sizeBytes))
    .map((sample) => ({ reportId: report.id, sample })));
}

function summarize(runs: LoadedRun[], operation: Operation, sizeBytes?: number): MetricSummary {
  const selected = selectedSamples(runs, operation, sizeBytes);
  const successful = selected.filter(({ sample }) => sample.ok);
  const phases = new Map<string, Sample[]>();
  for (const { reportId, sample } of successful) {
    const key = `${reportId}:${sample.run}`;
    const phase = phases.get(key) ?? [];
    phase.push(sample);
    phases.set(key, phase);
  }
  let wallMs = 0;
  for (const phase of phases.values()) {
    const starts = phase.map((sample) => sample.startedAtMs);
    const ends = phase.map((sample) => sample.startedAtMs + sample.durationMs);
    wallMs += Math.max(...ends) - Math.min(...starts);
  }
  const bytes = successful.reduce((total, { sample }) => total + sample.sizeBytes, 0);
  const durations = successful.map(({ sample }) => sample.durationMs);
  return {
    samples: selected.length,
    failures: selected.length - successful.length,
    p50Ms: round(percentile(durations, 0.5)),
    p95Ms: round(percentile(durations, 0.95)),
    throughputMbps: wallMs > 0 ? round((bytes * 8) / wallMs / 1_000) : 0,
  };
}

function networkStats(runs: LoadedRun[], field: "latencyMs" | "downloadMbps" | "uploadMbps") {
  const values = runs.map(({ report }) => report.network[field]).filter((value): value is number => value !== undefined);
  if (values.length !== runs.length) throw new Error(`Missing ${field} in a network preflight`);
  return { min: round(Math.min(...values)), median: median(values), max: round(Math.max(...values)) };
}

function reportSummary(report: BenchmarkReport, operation: Operation) {
  const value = report.summaries.find((item) => item.operation === operation);
  if (!value) throw new Error(`${report.id} is missing ${operation}`);
  return value;
}

async function latestManifest(): Promise<string> {
  const files = (await readdir(outputDir)).filter((file) => /^campaign-\d+\.json$/.test(file)).sort();
  const file = files.at(-1);
  if (!file) throw new Error(`No campaign manifest found in ${outputDir}`);
  return join(outputDir, file);
}

const manifestPath = process.argv[2] ?? await latestManifest();
const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as CampaignManifest;
const loaded = await Promise.all(manifest.entries.map(async (entry) => ({
  entry,
  report: JSON.parse(await readFile(entry.json, "utf8")) as BenchmarkReport,
})));
const byProvider = Object.fromEntries(providers.map((provider) => [
  provider,
  loaded.filter(({ entry }) => entry.provider === provider).sort((a, b) => a.entry.round - b.entry.round),
])) as Record<ComparedProvider, LoadedRun[]>;

if (loaded.length !== 9) throw new Error(`Expected 9 provider reports, found ${loaded.length}`);
const baseline = workloadKey(loaded[0]!.report);
for (const provider of providers) {
  const runs = byProvider[provider];
  if (runs.length !== 3) throw new Error(`Expected 3 ${provider} reports, found ${runs.length}`);
  const positions = runs.map(({ entry }) => entry.position).sort();
  if (positions.join(",") !== "1,2,3") throw new Error(`${provider} did not run once in every sequence position`);
  for (const { entry, report } of runs) {
    if (report.provider !== provider || report.id !== entry.reportId) throw new Error(`Manifest mismatch for ${entry.reportId}`);
    if (workloadKey(report) !== baseline) throw new Error(`${entry.reportId} used a different workload`);
    if (report.runtime.awsSdkMaxAttempts !== 1) throw new Error(`${entry.reportId} did not pin AWS SDK attempts to one`);
    if (failures(report)) throw new Error(`${entry.reportId} contains failures`);
  }
}

const config = loaded[0]!.report.config;
const aggregate = Object.fromEntries(providers.map((provider) => [
  provider,
  Object.fromEntries(operations.map((operation) => [operation, summarize(byProvider[provider], operation)])),
])) as Record<ComparedProvider, Record<Operation, MetricSummary>>;
const perSize = Object.fromEntries(providers.map((provider) => [
  provider,
  Object.fromEntries(transferOperations.map((operation) => [
    operation,
    Object.fromEntries(config.sizes.map((size) => [size, summarize(byProvider[provider], operation, size)])),
  ])),
])) as Record<ComparedProvider, Record<TransferOperation, Record<number, MetricSummary>>>;
const network = Object.fromEntries(providers.map((provider) => [provider, {
  latencyMs: networkStats(byProvider[provider], "latencyMs"),
  downloadMbps: networkStats(byProvider[provider], "downloadMbps"),
  uploadMbps: networkStats(byProvider[provider], "uploadMbps"),
}])) as Record<ComparedProvider, {
  latencyMs: ReturnType<typeof networkStats>;
  downloadMbps: ReturnType<typeof networkStats>;
  uploadMbps: ReturnType<typeof networkStats>;
}>;

function sizeMetric(provider: ComparedProvider, operation: TransferOperation, size: number): MetricSummary {
  const value = perSize[provider][operation][size];
  if (!value) throw new Error(`Missing ${provider} ${operation} ${size}`);
  return value;
}

const leaders = transferOperations.flatMap((operation) => config.sizes.map((size) => {
  const p50 = providers.reduce((best, provider) =>
    sizeMetric(provider, operation, size).p50Ms < sizeMetric(best, operation, size).p50Ms ? provider : best,
  );
  const throughput = providers.reduce((best, provider) =>
    sizeMetric(provider, operation, size).throughputMbps > sizeMetric(best, operation, size).throughputMbps ? provider : best,
  );
  return { operation, size, p50, throughput };
}));

const publication = {
  generatedAt: new Date().toISOString(),
  campaign: manifest,
  validation: {
    balancedOrder: true,
    identicalWorkloads: true,
    zeroFailures: true,
    oneAwsSdkAttempt: true,
    reports: loaded.length,
  },
  aggregate,
  perSize,
  network,
  leaders,
};

interface ScreenshotRow {
  label: string;
  operation: TransferOperation;
  size: number;
  metric: "p50Ms" | "throughputMbps";
  unit: "ms" | "Mbps";
  lowerIsBetter: boolean;
}

const screenshotRows: ScreenshotRow[] = config.sizes.flatMap((size) => transferOperations.map((operation) => {
  const useLatency = size < 1048576;
  return {
    label: `${humanSize(size)} ${operation}`,
    operation,
    size,
    metric: useLatency ? "p50Ms" : "throughputMbps",
    unit: useLatency ? "ms" : "Mbps",
    lowerIsBetter: useLatency,
  };
}));

function screenshotCell(row: ScreenshotRow, provider: ComparedProvider): string {
  const value = sizeMetric(provider, row.operation, row.size)[row.metric];
  const winner = providers.reduce((best, candidate) => {
    const bestValue = sizeMetric(best, row.operation, row.size)[row.metric];
    const candidateValue = sizeMetric(candidate, row.operation, row.size)[row.metric];
    if (row.lowerIsBetter) return candidateValue < bestValue ? candidate : best;
    return candidateValue > bestValue ? candidate : best;
  });
  const formatted = `${value} ${row.unit}`;
  return provider === winner ? `**${formatted}**` : formatted;
}

const lines = [
  "# Files SDK object-storage benchmark",
  "",
  "## Cloudflare R2 vs Neon vs Railway Bucket",
  "",
  `Campaign: \`${manifest.id}\`  `,
  `Measured: ${manifest.createdAt} to ${manifest.completedAt}  `,
  `Client: Files SDK ${manifest.runtime.filesSdk}, AWS SDK S3 client ${manifest.runtime.awsSdkClientS3}, Bun ${manifest.runtime.bun}  `,
  `Host: ${manifest.runtime.platform} ${manifest.runtime.osRelease}, local Wi-Fi`,
  "",
  "## Screenshot summary",
  "",
  `**${loaded.length} balanced runs · ${loaded.reduce((total, { report }) => total + report.samples.length, 0)} measured operations · 0 failures**  `,
  "Local Wi-Fi over the public internet. Bold is best; lower latency and higher throughput win.",
  "",
  "| Test | Cloudflare R2 | Neon | Railway Bucket |",
  "| --- | ---: | ---: | ---: |",
  ...screenshotRows.map((row) => `| ${row.label} | ${screenshotCell(row, "r2")} | ${screenshotCell(row, "neon")} | ${screenshotCell(row, "railway")} |`),
  "",
  ...(manifest.notes?.length ? [
    "## Campaign notes",
    "",
    ...manifest.notes.map((note) => `- ${note}`),
    "",
  ] : []),
  "## Campaign overview for the mixed-size workload",
  "",
  `These are observed results for this campaign, not universal provider rankings. The overview mixes all ${config.sizes.length} size classes, and its throughput is byte-weighted toward the largest objects; use the per-size tables for provider comparisons. Lower latency is better; higher throughput is better.`,
  "",
  "| Provider | Upload p50 | Upload p95 | Upload throughput | Download p50 | Download p95 | Download throughput |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ...providers.map((provider) => `| ${label(provider)} | ${aggregate[provider].upload.p50Ms} ms | ${aggregate[provider].upload.p95Ms} ms | ${aggregate[provider].upload.throughputMbps} Mbps | ${aggregate[provider].download.p50Ms} ms | ${aggregate[provider].download.p95Ms} ms | ${aggregate[provider].download.throughputMbps} Mbps |`),
  "",
  "## Upload by object size",
  "",
  "| Size | Provider | Samples | p50 | p95 | Aggregate throughput |",
  "| ---: | --- | ---: | ---: | ---: | ---: |",
  ...config.sizes.flatMap((size) => providers.map((provider) => {
    const value = sizeMetric(provider, "upload", size);
    return `| ${humanSize(size)} | ${label(provider)} | ${value.samples} | ${value.p50Ms} ms | ${value.p95Ms} ms | ${value.throughputMbps} Mbps |`;
  })),
  "",
  "## Download by object size",
  "",
  "| Size | Provider | Samples | p50 | p95 | Aggregate throughput |",
  "| ---: | --- | ---: | ---: | ---: | ---: |",
  ...config.sizes.flatMap((size) => providers.map((provider) => {
    const value = sizeMetric(provider, "download", size);
    return `| ${humanSize(size)} | ${label(provider)} | ${value.samples} | ${value.p50Ms} ms | ${value.p95Ms} ms | ${value.throughputMbps} Mbps |`;
  })),
  "",
  "## Observed leaders by size",
  "",
  "| Measurement | Lowest p50 | Highest throughput |",
  "| --- | --- | --- |",
  ...leaders.map(({ operation, size, p50, throughput }) => `| ${humanSize(size)} ${operation} | ${label(p50)} (${sizeMetric(p50, operation, size).p50Ms} ms) | ${label(throughput)} (${sizeMetric(throughput, operation, size).throughputMbps} Mbps) |`),
  "",
  "## Round-level consistency",
  "",
  "Each provider ran once in every sequence position, reducing fixed-order bias.",
  "",
  "| Round | Position | Provider | Upload Mbps | Download Mbps | Upload p50 | Download p50 |",
  "| ---: | ---: | --- | ---: | ---: | ---: | ---: |",
  ...loaded.sort((a, b) => a.entry.round - b.entry.round || a.entry.position - b.entry.position).map(({ entry, report }) => {
    const upload = reportSummary(report, "upload");
    const download = reportSummary(report, "download");
    return `| ${entry.round} | ${entry.position} | ${label(entry.provider)} | ${upload.throughputMbps} | ${download.throughputMbps} | ${upload.p50Ms} ms | ${download.p50Ms} ms |`;
  }),
  "",
  "## Network preflight ranges",
  "",
  "The preflight is an HTTP request-time and bandwidth check against Cloudflare, not a direct RTT measurement to each storage provider.",
  "",
  "| Provider run | Request latency min/median/max | Download min/median/max | Upload min/median/max |",
  "| --- | ---: | ---: | ---: |",
  ...providers.map((provider) => `| ${label(provider)} | ${network[provider].latencyMs.min}/${network[provider].latencyMs.median}/${network[provider].latencyMs.max} ms | ${network[provider].downloadMbps.min}/${network[provider].downloadMbps.median}/${network[provider].downloadMbps.max} Mbps | ${network[provider].uploadMbps.min}/${network[provider].uploadMbps.median}/${network[provider].uploadMbps.max} Mbps |`),
  "",
  "## Methodology",
  "",
  `- **Balanced order:** ${manifest.methodology.orderDesign}.`,
  `- **Workload:** ${config.runs} measured cycles plus ${config.warmupRuns} warmup per provider run; ${config.filesPerSize} objects each at ${config.sizes.map(humanSize).join(", ")}; concurrency ${config.concurrency}. Across three rounds, each provider produced ${aggregate.r2.upload.samples} upload, head, download, and delete samples plus ${aggregate.r2.list.samples} list samples.`,
  "- **Client parity:** all three used Files SDK's AWS SDK v3 S3Client path. Files SDK retries were zero and `AWS_MAX_ATTEMPTS=1` limited the AWS SDK to one total attempt.",
  "- **Payloads:** every object used unique deterministic pseudorandom bytes generated before timing, which avoids identical-content deduplication while remaining reproducible.",
  `- **Size isolation:** ${manifest.methodology.sizeOrder}.`,
  "- **Timing:** p50 and p95 use the nearest-rank method over pooled per-object request durations. Throughput is total successful payload bits divided by summed phase wall time, expressed as decimal megabits per second, so concurrency is included without adding overlapping request durations.",
  "- **Correctness:** every download was checked by byte length and SHA-256; HEAD size and LIST presence were checked; cleanup ran in `finally`; every report had zero operation, integrity, cleanup, and run failures.",
  `- **Locations:** Cloudflare R2 location hint ${manifest.locations.r2}; Neon endpoint region ${manifest.locations.neon}; Railway Bucket region ${manifest.locations.railway}. These are eastern North American placements, but they are not the same physical datacenter.`,
  "- **Product naming:** the third product is Railway Bucket. Railway's official docs state that Railway Buckets run on Tigris metal servers, but this benchmark evaluates the Railway product and its supplied S3 endpoint.",
  "",
  "## Limitations",
  "",
  "- This is a local Wi-Fi, public-internet benchmark from one machine and one time window. It does not isolate provider-internal storage latency.",
  "- Reads happened immediately after writes, so download results describe a hot/read-after-write workflow rather than archival cold reads.",
  `- The tested objects were ${config.sizes.map(humanSize).join(", ")} with concurrency ${config.concurrency}. Results should not be extrapolated to multipart uploads, hundreds of concurrent clients, or objects outside these sizes.`,
  "- Provider regions and network paths differ. The balanced order and recorded preflights reduce bias but cannot make public-internet conditions identical.",
  "- No result was normalized by the Cloudflare speed test because that would mix unrelated network paths. The raw preflight ranges are shown instead.",
  "",
  "## Reproducibility and sources",
  "",
  `- Campaign manifest: \`${basename(manifestPath)}\``,
  "- Raw JSON reports are listed in the manifest and contain every timing sample.",
  "- Railway Storage Buckets: https://docs.railway.com/storage-buckets",
  "- Railway documents the Tigris backing in the Storage Buckets FAQ on that page.",
  "- Neon object uploads and multipart guidance: https://neon.com/docs/storage/objects",
  "- Files SDK: https://files-sdk.dev/",
  "",
];

const stamp = publication.generatedAt.replace(/[:.]/g, "-");
const jsonPath = join(outputDir, `publication-${stamp}.json`);
const markdownPath = join(outputDir, `publication-${stamp}.md`);
await Promise.all([
  writeFile(jsonPath, `${JSON.stringify(publication, null, 2)}\n`),
  writeFile(markdownPath, `${lines.join("\n")}\n`),
]);
console.log(lines.join("\n"));
console.log(`JSON: ${jsonPath}`);
console.log(`Markdown: ${markdownPath}`);
