# Contributing

Thanks for helping improve S3 Bench.

## Development

1. Install [Bun](https://bun.sh/) 1.2 or newer.
2. Run `bun install`.
3. Copy `.env.example` to `.env` only if you need a remote provider.
4. Make the smallest change that solves the problem.
5. Run `bun run typecheck` and `bun test` before opening a pull request.

Use the local filesystem adapter for routine development and tests:

```bash
bun run benchmark:local
```

## Benchmark changes

Changes to timing, concurrency, retries, payload generation, integrity checks, aggregation, or provider ordering can invalidate comparisons. Include a test or a reproducible report showing the behavior, and explain any methodology change in the pull request.

Never commit credentials, signed URLs, bucket identifiers, raw `.env` files, or generated `.results/` reports. Remote benchmarks may incur storage, request, and egress charges, so use isolated test buckets and keep cleanup enabled.

## Pull requests

Keep pull requests focused. Describe what changed, why it is fair across providers, and which validation commands you ran.
