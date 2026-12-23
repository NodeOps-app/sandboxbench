// Makes up results: node scripts/fixture.ts <folder> [providers], then RESULTS_DIR=<folder> pnpm dev
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { PROVIDERS } from "../../harness/adapters/index.ts";
import { type Run, saveRun, type Step } from "../../harness/results.ts";

const out = process.argv[2] && resolve(process.argv[2]);
const count = Number(process.argv[3] ?? PROVIDERS.length);
if (!out || existsSync(out)) {
  console.error("usage: node scripts/fixture.ts <new folder> [providers]");
  process.exit(2);
}

let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const SECONDS: Record<string, number> = {
  setup_base: 0.5, setup_rust: 9, rust_clone: 0.6, rust_fetch: 1.2, rust_build: 28, setup_uv: 2, setup_postgres: 0.8, django_clone: 3, django_install: 2, postgres_start: 1, postgres_load: 8, django_test: 45,
  docker_build: 12, setup_node: 3, web_install: 4, web_dev: 3, web_edit: 0.2, setup_browser: 15, web_screenshot: 2, web_build: 12, vue_clone: 1, vue_install: 4, vue_typecheck: 14, vue_test: 20, vue_build: 18, vue_reinstall: 2,
  shell_prepare: 0.4, shell_inside: 30, shell_outside: 45,
};

for (let i = 0; i < count; i++) {
  const provider = PROVIDERS[i] ?? `provider-${i + 1}`;
  const slow = 0.6 + random() * 1.4;
  const near = (x: number) => Math.round(x * slow * (0.95 + random() * 0.1) * 100) / 100;
  const dist = (x: number) => ({ n: 10, min: near(x * 0.8), p50: near(x), p95: near(x * 1.4), p99: near(x * 1.8), max: near(x * 2) });
  const step = (name: string): Step => ({ name, status: "ok", seconds: near(SECONDS[name]), cpu_pct: { user: 40, system: 10, iowait: 2, steal: 0, idle: 48 }, billed: { cpu_s: near(SECONDS[name] * 2.2), memory_gb_s: near(SECONDS[name] * 2.5) } });
  const machine = { cpu: { name: "Made-up CPU", brand: "Made-up CPU", brand_generic: false, measured_ghz: 3.5 }, docker: i % 2 === 0, kvm: i % 3 === 0 };
  const base = { probe_version: "0", seconds: 1, machine, one_core: { round_ms: near(110) } };

  const steps = Object.keys(SECONDS).map(step);
  const spoil = (name: string, status: Step["status"], reason: string) => Object.assign(steps.find((s) => s.name === name)!, { status, reason, seconds: null, cpu_pct: null });
  if (i % 2) spoil("docker_build", "unavailable", "Docker is not in the image");
  if (i === 5) spoil("vue_test", "failed", "ran out of memory");

  const results: { [S in Run["suite"]]: Run<S>["result"] } = {
    core: base,
    hardware: {
      ...base,
      cpu: { lost_pct: near(0.6), lost_to_host_pct: near(0.3), steadiness: 0.98, stalls: { worst_ms: near(12) } },
      spawn_ms: dist(0.8),
      memory: { copy_gb_s_all_threads: near(40), fill: { limit_bytes: 8 * 2 ** 30, target_pct: 85, reached_bytes: 6.8 * 2 ** 30, outcome: "ok" } },
      disk: { write_mb_s: near(900), read_mb_s: near(1500), random_read_qd16_iops: near(50_000), fsync_us: dist(900), small_files: { files: 20_000, create_ms: near(400), sync_ms: near(200) } },
      network: { location: ["IAD", "AMS", "SFO"][i % 3], registries: ["npm", "pypi"].map((name) => ({ name, first_byte_ms: dist(25) })), download: [{ name: "cloudflare", mbps: near(2500) }], upload: [{ name: "cloudflare", mbps: near(900) }] },
    },
    tasks: { finished: true, steps, commands: { inside_ms: [], outside_ms: [], retries: 0 }, machine: {} },
    resume: { how: i % 2 ? "stop" : "sleep", away_minutes: 2, setup: [], cycles: [1, 2, 3].map(() => ({ away_ms: near(2000), sandbox_ms: near(600), back_ms: near(3000), restarted: i % 2 ? ["database", "app"] : [] })) },
  };
  for (const [suite, result] of Object.entries(results) as [Run["suite"], Run["result"]][])
    for (const hour of suite === "resume" ? ["00"] : ["00", "01", "02"])
      saveRun(out, { provider, suite, started_at: `2026-01-01T${hour}:00:00Z`, size: "4 vCPU / 8 GB", region: null, api: { create_ms: near(500), ready_ms: near(900), round_trip_ms: dist(60), delete_ms: near(200) }, result, synthetic: true });
}
console.log(`made up results for ${count} providers in ${join(out, "/")}`);
