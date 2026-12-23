// One file per run: results/<provider>/<suite>-<start time>.json
// The site imports this too, so it must not depend on its own location.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SUITES = ["hardware", "core", "tasks", "resume"] as const;
export type Suite = (typeof SUITES)[number];

export interface Run<S extends Suite = Suite> {
  provider: string;
  suite: S;
  started_at: string;
  size: string;
  region: string | null;
  api: {
    create_ms: number;
    /** From the create call to the first command's output. */
    ready_ms: number;
    /** An empty command, 10 times. Hardware suite only. */
    round_trip_ms?: Dist;
    /** null if deleting failed. */
    delete_ms: number | null;
  };
  result: Results[S];
  synthetic?: true;
}

export interface Dist {
  n: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
}

export interface Results {
  hardware: Hardware;
  core: Pick<Hardware, "probe_version" | "seconds" | "machine" | "one_core" | "errors">;
  tasks: Tasks;
  resume: Resume;
}

/** The probe's report. Only the fields the site reads are typed. */
export interface Hardware {
  probe_version: string;
  seconds: number;
  machine: {
    cpu: { name: string; brand: string; brand_generic: boolean; line?: string; uarch?: string; measured_ghz: number; [k: string]: unknown };
    docker: boolean;
    kvm: boolean;
    [k: string]: unknown;
  };
  one_core: { round_ms: number; [k: string]: unknown };
  cpu: { lost_pct: number; lost_to_host_pct: number; steadiness: number; stalls: { worst_ms: number; [k: string]: unknown }; [k: string]: unknown };
  spawn_ms: Dist;
  memory: { copy_gb_s_all_threads: number; fill: { limit_bytes: number; target_pct: number; reached_bytes: number; outcome: string; [k: string]: unknown }; [k: string]: unknown };
  disk: { write_mb_s: number; read_mb_s: number; random_read_qd16_iops: number; fsync_us: Dist & { p99: number }; small_files: { files: number; create_ms: number; sync_ms: number; [k: string]: unknown }; [k: string]: unknown };
  network: {
    /** Airport code of the nearest Cloudflare location. */
    location?: string;
    registries: { name: string; first_byte_ms: Dist; [k: string]: unknown }[];
    download: Transfer[];
    upload: Transfer[];
    [k: string]: unknown;
  };
  errors?: string[];
}
export interface Transfer {
  name: string;
  mbps: number;
  error?: string;
  [k: string]: unknown;
}

/** skipped: an earlier step failed. unavailable: the sandbox can't do it, e.g. no Docker. */
export type StepStatus = "ok" | "failed" | "skipped" | "unavailable";
export interface Step {
  name: string;
  status: StepStatus;
  /** By the sandbox's clock. */
  started_at?: string;
  /** null if it didn't run. */
  seconds: number | null;
  /** null where /proc/stat isn't about this sandbox. */
  cpu_pct: { user: number; system: number; iowait: number; steal: number; idle: number } | null;
  /** What the provider billed for this step. Only from providers that charge by use. */
  billed?: Usage;
  reason?: string;
}

export interface Usage {
  cpu_s: number;
  memory_gb_s: number;
}

export interface Tasks {
  /** false if the sandbox died or ran out of time. */
  finished: boolean;
  steps: Step[];
  commands: { inside_ms: number[]; outside_ms: number[]; retries: number };
  machine: Record<string, string | number | null>;
}

export interface Resume {
  /** sleep keeps memory, stop doesn't. null if it can do neither. */
  how: "sleep" | "stop" | null;
  away_minutes: number;
  setup: Step[];
  cycles: Cycle[];
  reason?: string;
}
export interface Cycle {
  away_ms: number;
  sandbox_ms: number | null;
  back_ms: number | null;
  /** Empty if everything was still running. */
  restarted: string[];
  error?: string;
}

/** Short values and lists of numbers stay on one line. */
function format(value: unknown, indent = ""): string {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const list = Array.isArray(value);
  const deeper = `${indent}  `;
  const items = Object.entries(value).filter(([, v]) => v !== undefined);
  const lines = items.map(([k, v]) => (list ? "" : `${JSON.stringify(k)}: `) + format(v, deeper));
  const line = list ? `[${lines.join(", ")}]` : `{ ${lines.join(", ")} }`;
  if (!lines.length) return list ? "[]" : "{}";
  if ((list && typeof value[0] === "number") || (line.length <= 160 && !line.includes("\n"))) return line;
  return `${list ? "[" : "{"}\n${lines.map((l) => deeper + l).join(",\n")}\n${indent}${list ? "]" : "}"}`;
}

export function saveRun(dir: string, run: Run): string {
  const file = join(dir, run.provider, `${run.suite}-${run.started_at.replaceAll(":", "-")}.json`);
  mkdirSync(join(dir, run.provider), { recursive: true });
  writeFileSync(file, `${format(run)}\n`);
  return file;
}

export function loadRuns(dir: string): Run[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => readdirSync(join(dir, d.name)).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, d.name, f), "utf8")) as Run))
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
}
