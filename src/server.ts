import { readConfig, runBenchmark, writeReport, type BenchmarkConfig } from "./benchmark.ts";

const token = process.env.BENCH_API_TOKEN;
let running = false;

const json = (body: unknown, status = 200) => Response.json(body, { status });

Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, running, service: "s3-bench" });
    }
    if (request.method !== "POST" || url.pathname !== "/benchmark") return json({ error: "Not found" }, 404);
    if (!token) return json({ error: "BENCH_API_TOKEN is not configured" }, 503);
    if (request.headers.get("authorization") !== `Bearer ${token}`) return json({ error: "Unauthorized" }, 401);
    if (running) return json({ error: "A benchmark is already running" }, 409);

    running = true;
    try {
      const body = await request.json().catch(() => ({})) as Partial<BenchmarkConfig>;
      const overrides: Partial<BenchmarkConfig> = {
        ...(body.provider ? { provider: body.provider } : {}),
        ...(body.sizes ? { sizes: body.sizes } : {}),
        ...(body.filesPerSize !== undefined ? { filesPerSize: body.filesPerSize } : {}),
        ...(body.concurrency !== undefined ? { concurrency: body.concurrency } : {}),
        ...(body.warmupRuns !== undefined ? { warmupRuns: body.warmupRuns } : {}),
        ...(body.runs !== undefined ? { runs: body.runs } : {}),
        ...(body.keepObjects !== undefined ? { keepObjects: body.keepObjects } : {}),
      };
      const report = await runBenchmark(readConfig(overrides));
      const paths = await writeReport(report);
      return json({ report, paths });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    } finally {
      running = false;
    }
  },
});

console.log(`s3-bench listening on ${process.env.PORT ?? 3000}`);
