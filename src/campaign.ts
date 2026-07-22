import { hostname, platform, release } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { markdown, readConfig, runBenchmark, writeReport, type Provider } from "./benchmark";

const providers = ["r2", "neon", "railway"] as const satisfies readonly Provider[];
type ComparedProvider = (typeof providers)[number];

const orders: ComparedProvider[][] = [
  ["r2", "neon", "railway"],
  ["neon", "railway", "r2"],
  ["railway", "r2", "neon"],
];

const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
  dependencies: Record<string, string>;
};
const awsSdkPackage = JSON.parse(await readFile(new URL("../node_modules/@aws-sdk/client-s3/package.json", import.meta.url), "utf8")) as {
  version: string;
};
const outputDir = process.env.BENCH_OUTPUT_DIR ?? ".results";
const createdAt = new Date().toISOString();
const id = `campaign-${Date.now()}`;
const entries: Array<{
  round: number;
  position: number;
  provider: ComparedProvider;
  reportId: string;
  json: string;
  markdown: string;
}> = [];

await mkdir(outputDir, { recursive: true });

for (const [roundIndex, order] of orders.entries()) {
  for (const [positionIndex, provider] of order.entries()) {
    const round = roundIndex + 1;
    const position = positionIndex + 1;
    console.log(`JCODE_PROGRESS ${JSON.stringify({
      current: entries.length + 1,
      total: orders.length * providers.length,
      unit: "provider runs",
      message: `Round ${round}: ${provider} in position ${position}`,
    })}`);
    const report = await runBenchmark(readConfig({ provider }));
    const paths = await writeReport(report);
    entries.push({ round, position, provider, reportId: report.id, ...paths });
    console.log(markdown(report));
    console.log(`JCODE_CHECKPOINT ${JSON.stringify({ message: `Completed round ${round} ${provider}` })}`);
    if (
      report.samples.some((sample) => !sample.ok) ||
      report.integrityFailures.length ||
      report.cleanupErrors.length ||
      report.runErrors.length
    ) {
      throw new Error(`${provider} failed validation in round ${round}`);
    }
  }
}

const manifest = {
  id,
  createdAt,
  completedAt: new Date().toISOString(),
  runtime: {
    hostname: hostname(),
    platform: platform(),
    osRelease: release(),
    bun: Bun.version,
    filesSdk: packageJson.dependencies["files-sdk"],
    awsSdkClientS3: awsSdkPackage.version,
  },
  methodology: {
    orderDesign: "Three-round Latin square; every provider appears once in each sequence position",
    orders,
    filesSdkRetries: 0,
    awsSdkMaxAttempts: 1,
    payloads: "Unique deterministic pseudorandom bytes per object key",
    sizeOrder: "Within upload, HEAD, and download, each size is a separate concurrent phase; measured cycles rotate which size runs first, second, and third",
    networkPreflight: "Cloudflare 1-byte request, 10 MB download, and 2 MB upload before every provider run",
  },
  locations: {
    r2: process.env.R2_BENCH_LOCATION ?? "not recorded",
    neon: process.env.NEON_BENCH_LOCATION ?? process.env.AWS_REGION ?? "not recorded",
    railway: process.env.RAILWAY_BENCH_LOCATION ?? "not recorded",
  },
  entries,
};
const manifestPath = join(outputDir, `${id}.json`);
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`JCODE_PROGRESS ${JSON.stringify({ percent: 100, message: "Balanced benchmark campaign completed" })}`);
console.log(`Campaign manifest: ${manifestPath}`);
