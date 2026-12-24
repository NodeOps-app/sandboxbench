# sandboxbench

Benchmarks for AI agent sandboxes: real builds, startup time, CPU, disk, network
and price. The results are at [sandboxben.ch](https://sandboxben.ch).

Every provider gets the same work on 4 vCPU and 8 GB, with every tool and repo
pinned to a version. The harness calls each provider's HTTP API directly.

| Suite | What it does | Runs |
| --- | --- | --- |
| `hardware` | CPU, memory, disk, network and process starts, measured by [`probe`](probe) | 3 |
| `core` | Only the one-core part of `hardware`, on more machines | 3 |
| `tasks` | Vue, Next.js, Django on Postgres, Rust and Docker builds, and 150 shell commands: [`tasks/suite.sh`](tasks/suite.sh) | 3 |
| `resume` | Puts a sandbox with a running app away for 2 minutes and times its return, three times | 1 |

Each run gets a new sandbox, which is deleted afterwards.

## Run it

You need Node 26 and Go 1.24.5 or newer.

```sh
cp .env.example .env          # fill in the providers you have keys for
sh probe/build.sh
node harness/bench.ts e2b     # or several names, or "all"
```

`--suites tasks,resume` picks suites and `--runs 1` changes the number of runs.
The sandboxes cost money at the provider.

For CreateOS, set `CREATEOS_API_KEY` in `.env` and run
`node harness/check-adapter.ts createos` for a short live check. Run the suites
with `node harness/bench.ts createos`. Each sandbox runs in the US region
using `devbox:1` on `s-4vcpu-8gb` and expires after 90 minutes if cleanup fails.

Then look at the results:

```sh
cd site
pnpm install
pnpm dev
```

`RESULTS_DIR` points both the harness and the site at another folder. To work on
the page without any results, make some up with `node scripts/fixture.ts <folder>`.

## Run it on GitHub

The **Benchmark** workflow does the same from the Actions tab. It takes the keys
from repository secrets with the names in [`.env.example`](.env.example), skips
providers without keys, and commits the results. The new results replace the old
ones of the same provider and suite.

Startup, round trip, delete and resume times include the network between the
runner and the provider. All providers in a run share one runner, so compare
those times within a run, not between runs.

## Results

One file per run, in `results/<provider>/<suite>-<start time>.json`:

```json
{
  "provider": "e2b",
  "suite": "tasks",
  "started_at": "2026-12-23T00:04:42Z",
  "size": "4 vCPU / 8 GiB",
  "region": null,
  "api": { "create_ms": 622.4, "ready_ms": 861.3, "delete_ms": 186.7 },
  "result": {}
}
```

`result` depends on the suite. [`harness/results.ts`](harness/results.ts) has the types.
The site shows medians.

## Add a provider

1. Write `harness/adapters/<name>.ts`. [`types.ts`](harness/adapters/types.ts) has the interface.
2. Add its keys to `harness/adapters/index.ts`, `.env.example` and `.github/workflows/bench.yml`.
3. Run `node harness/check-adapter.ts <name>`. It tests every method in one short-lived sandbox.
4. Add its name and logo to `site/src/lib/providers.ts` and its price to `site/src/lib/prices.ts`.
