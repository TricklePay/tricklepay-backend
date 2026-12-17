# Test coverage

Unit test coverage is measured with Vitest's V8 provider and enforced with
global thresholds for lines and branches. If a change drops either figure below
its threshold, `npm run test:coverage` fails with a readable error naming the
metric, the measured percentage and the required minimum, and the CI `coverage`
job fails with it.

## Running it

```sh
npm run test:coverage
```

This runs the `unit` project with `--coverage` and writes the report to
`coverage/` (ignored by git). Open `coverage/index.html` for the line-by-line
view. Only `src/**/*.ts` is measured; the generated Prisma client is excluded.
The integration project is not part of the figure.

## Thresholds

The thresholds live in [`vitest.config.ts`](../vitest.config.ts) under
`test.coverage.thresholds`:

| Metric | Threshold |
| --- | ---: |
| Lines | 82% |
| Branches | 73% |

They are set slightly below the latest measured coverage (83.13% lines and
74.57% branches on 2026-12-17) so they catch tests being deleted or skipped
without failing on small unrelated changes.

## In CI

The `coverage` job in [`ci.yml`](../.github/workflows/ci.yml) runs the same
command on Node 22, then:

- fails the job when lines or branches are below the thresholds,
- appends a per-file table to the job summary (rendered by
  [`scripts/coverage-summary.mjs`](../scripts/coverage-summary.mjs) from
  `coverage/coverage-summary.json`), and
- uploads the whole `coverage/` directory as the `coverage-report` artifact,
  kept for 14 days.

## Raising the thresholds

Raise the thresholds when coverage has improved enough to leave headroom, so
the guarantee ratchets upward instead of staying at the value it started with:

1. Run `npm run test:coverage` on Node 22.
2. Read the new totals from the report:

   ```sh
   node -e "const s = require('./coverage/coverage-summary.json').total; console.log(s.lines.pct, s.branches.pct)"
   ```

3. Raise `thresholds.lines` and `thresholds.branches` in `vitest.config.ts` to
   values a little below the new totals — round down to the nearest whole
   percent or leave roughly one point of headroom.
4. Re-run `npm run test:coverage` to confirm the new thresholds pass, update
   the figures in this document, and include the change in the same pull
   request that added the tests.

## Baseline

Recorded on 2026-11-20, with Vitest 4.1.10, from the unit project.

| Scope | Statements | Branches | Functions | Lines |
| --- | ---: | ---: | ---: | ---: |
| **All of `src/`** | 79.93% | 73.49% | 83.69% | 79.70% |
| `src/indexer/poller.ts` | 95.65% | 85.71% | 82.35% | 95.41% |
| `src/indexer/replay.ts` | 34.92% | 28.42% | 37.50% | 33.87% |
| `src/routes/streams.ts` | 84.39% | 73.57% | 100.00% | 85.22% |
| `src/routes/status.ts` | 100.00% | 96.29% | 100.00% | 100.00% |
| `src/repositories/streams.ts` | 61.11% | 60.56% | 54.54% | 59.49% |

`replay.ts` is the clearest gap: most of its CLI paths are untested.
