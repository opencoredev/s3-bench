import { markdown, readConfig, runBenchmark, writeReport, type BenchmarkConfig, type Provider } from "./benchmark.ts";

function flags(args: string[]): Partial<BenchmarkConfig> {
  const value = (name: string) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  const number = (name: string) => {
    const found = value(name);
    return found === undefined ? undefined : Number(found);
  };
  const sizes = value("--sizes");
  const provider = value("--provider") as Provider | undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(sizes ? { sizes: sizes.split(",").map(Number) } : {}),
    ...(number("--files") !== undefined ? { filesPerSize: number("--files")! } : {}),
    ...(number("--concurrency") !== undefined ? { concurrency: number("--concurrency")! } : {}),
    ...(number("--warmups") !== undefined ? { warmupRuns: number("--warmups")! } : {}),
    ...(number("--runs") !== undefined ? { runs: number("--runs")! } : {}),
    ...(args.includes("--keep") ? { keepObjects: true } : {}),
    ...(args.includes("--skip-network") ? { networkPreflight: false } : {}),
  };
}

try {
  const report = await runBenchmark(readConfig(flags(Bun.argv.slice(2))));
  const paths = await writeReport(report);
  console.log(markdown(report));
  console.log(`JSON: ${paths.json}\nMarkdown: ${paths.markdown}`);
  if (report.integrityFailures.length || report.cleanupErrors.length || report.runErrors.length || report.samples.some((sample) => !sample.ok)) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
