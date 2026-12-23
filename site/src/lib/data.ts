import { resolve } from "node:path";
import { loadRuns, type Results, type Step, type StepStatus, type Suite } from "../../../harness/results.ts";
import { CHECKED, cost, CPUS, type Load, perHour, PRICES } from "./prices.ts";
import { type Provider, providerInfo } from "./providers.ts";
import { sessionCommands } from "./session.ts";

export interface MeasureData {
  key: string;
  label: string;
  unit: string;
  better: "low" | "high";
  digits: number;
  lap?: boolean;
  verb: string;
}
export interface BenchData {
  id: string;
  label: string;
  what: string;
  note?: string;
  runs?: string[];
  main: MeasureData;
  more: MeasureData[];
  /** The parts of `main`, also in `more`. */
  steps?: { key: string; label: string }[];
  aside?: { key: string; main: string; text: string };
  values: Record<string, Record<string, number | null>>;
  missing?: Record<string, Record<string, Missing>>;
  price?: Record<string, { monthly?: number; stopped: string; source?: string }>;
}
export interface Missing {
  status: Exclude<StepStatus, "ok">;
  label: string;
  text: string;
}
export interface BoardData {
  providers: Provider[];
  benches: BenchData[];
  facts: { label: string; values: Record<string, string | boolean | null> }[];
  problems: Record<string, string[]>;
}

// Vite moves this file when it builds, so paths start from site/.
const runs = loadRuns(process.env.RESULTS_DIR ?? resolve("..", "results"));
export const synthetic = runs.some((r) => r.synthetic);
export const updated = runs.at(-1)?.started_at ?? null;

const all = <S extends Suite>(p: string, suite: S) => runs.filter((r) => r.provider === p && r.suite === suite);
const results = <S extends Suite>(p: string, suite: S) => all(p, suite).map((r) => r.result as Results[S]);

type Value = number | Missing | null;
type Get = (p: string) => Value;

function median(xs: (number | null | undefined)[]): number | null {
  const s = xs.filter((x): x is number => Number.isFinite(x)).sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return !s.length ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const hardware = (get: (r: Results["hardware"]) => number | undefined): Get => (p) => median(results(p, "hardware").map(get));

const STEP_NAMES: Record<string, string> = {
  setup_base: "Installing what the image lacks",
  setup_docker: "Starting the Docker daemon",
  setup_node: "Installing Node",
  setup_rust: "Installing Rust",
  setup_uv: "Installing Python",
  setup_postgres: "Downloading Postgres",
  setup_browser: "Installing Chromium",
  vue_clone: "Cloning",
  vue_install: "Installing packages",
  vue_typecheck: "Typechecking",
  vue_test: "Testing",
  vue_build: "Building",
  vue_reinstall: "Reinstalling packages",
  rust_clone: "Cloning ripgrep",
  rust_fetch: "Downloading Rust dependencies",
  rust_build: "The Rust build",
  web_install: "Installing the web app",
  web_dev: "Starting the web app",
  web_edit: "Editing the web app",
  web_screenshot: "The screenshot",
  web_build: "Building the web app",
  django_clone: "Cloning Django",
  django_install: "Installing Django",
  django_test: "Django's tests",
  postgres_start: "Starting Postgres",
  postgres_load: "Loading the data",
  shell_prepare: "Preparing the bug",
  shell_inside: "The shell commands",
  shell_outside: "The shell commands sent through the API",
  docker_build: "The Docker build",
};
// Host names keep their case.
const sentence = (s = "") => (s ? ` ${/^\S+\.\S/.test(s) ? s : s[0].toUpperCase() + s.slice(1)}${/[.!?]$/.test(s) ? "" : "."}` : "");

const steps = (...names: string[]): Get => (p) => {
  const tried = results(p, "tasks").map((r) => names.map((n) => r.steps.find((s) => s.name === n)).filter((s) => !!s)).filter((s) => s.length);
  const worked = tried.filter((s) => s.length === names.length && s.every((x) => x.status === "ok"));
  if (worked.length) return median(worked.map((s) => s.reduce((sum, x) => sum + x.seconds!, 0)));
  // A failure says more than a sandbox that can't do it.
  const bad = tried.map((s) => s.find((x) => x.status !== "ok")).filter((s) => !!s);
  const why = bad.findLast((s) => s.status !== "unavailable") ?? bad.at(-1);
  return why ? explain(why) : null;
};
function explain({ name, status, reason }: Step): Missing {
  const what = STEP_NAMES[name] ?? name;
  if (status === "unavailable") return { status, label: "not available", text: `Not available.${sentence(reason)}` };
  if (status === "skipped") return { status, label: "not reached", text: `${what} didn't run because an earlier step failed.` };
  return { status: "failed", label: "failed", text: `${what} failed.${sentence(reason)}` };
}

const unavailable = (label: string, text: string): Missing => ({ status: "unavailable", label, text });
const speed = (way: "download" | "upload"): Get => (p) =>
  hardware((r) => Math.max(...r.network[way].filter((t) => !t.error).map((t) => t.mbps)))(p) ??
  (results(p, "hardware").length ? unavailable("blocked", "The sandbox can't reach the server we test speed against.") : null);
const registry = (name: string) => hardware((r) => r.network.registries.find((x) => x.name === name)?.first_byte_ms.p50);

const ready: Get = (p) => median(all(p, "hardware").map((r) => r.api.ready_ms / 1000));
const back: Get = (p) => {
  const mine = results(p, "resume");
  const time = median(mine.flatMap((r) => r.cycles.map((c) => c.back_ms && c.back_ms / 1000)));
  if (time !== null || !mine.length) return time;
  if (mine.some((r) => !r.how)) return unavailable("can't pause", "Sandboxes can't be stopped, only deleted.");
  return { status: "failed", label: "failed", text: `The app did not come back.${sentence(mine.map((r) => r.reason ?? r.cycles.find((c) => c.error)?.error).find(Boolean))}` };
};
/** If it can't pause, coming back means a new sandbox with the app set up again. */
const cannotPause = (p: string) => results(p, "resume").some((r) => !r.how);
const backOrAgain: Get = (p) => {
  if (!cannotPause(p)) return back(p);
  const start = ready(p);
  const setup = median(
    results(p, "resume").map((r) => {
      const times = ["web_install", "setup_postgres", "postgres_start", "postgres_load", "app_start"].map((n) => r.setup.find((s) => s.name === n && s.status === "ok")?.seconds);
      return times.every((t) => typeof t === "number") ? times.reduce((a, t) => a + t, 0) : null;
    }),
  );
  return typeof start === "number" && setup !== null ? start + setup : back(p);
};

interface Measure extends MeasureData {
  get: Get;
}
function measure(key: string, label: string, unit: string, digits: number, get: Get, over: Partial<Measure> = {}): Measure {
  const better = over.better ?? "low";
  const verb = unit === "$" ? "cheaper" : unit === "" || /^(m?s|Mbps|[MG]B\/s|k IOPS)$/.test(unit) ? "faster" : better === "high" ? "more" : "less";
  return { key, label, unit, better, digits, verb, get, ...over };
}
const high = { better: "high" } as const;
const seconds = (key: string, label: string, get: Get = steps(key)) => measure(key, label, "s", 1, get);
const total = (key: string, label: string, get: Get) => measure(key, label, "", 1, get, { lap: true });
const parts = (list: Record<string, string>) => Object.entries(list).map(([key, label]) => seconds(key, label));

const WEB = parts({ web_install: "pnpm install", web_dev: "next dev", web_edit: "Live reload", web_screenshot: "Chromium screenshot", web_build: "next build" });
const DJANGO = parts({ django_install: "uv pip install", postgres_start: "Start Postgres", postgres_load: "Load 1M rows", django_test: "Django tests" });
const VUE = parts({ vue_clone: "Clone", vue_install: "Install", vue_typecheck: "Typecheck", vue_test: "Test", vue_build: "Build" });
const keys = (list: Measure[]) => list.map((m) => m.key);

const web = steps(...keys(WEB));
const django = steps(...keys(DJANGO));
const OVERALL = [
  seconds("job_start", "Sandbox start", ready),
  seconds("job_code", "git clone + pnpm install", steps("vue_clone", "vue_install")),
  seconds("job_shell", "150 shell commands", steps("shell_inside")),
  seconds("job_web", "Next.js dev + build", web),
  seconds("job_django", "Postgres + Django tests", django),
  seconds("job_resume", "Resume", backOrAgain),
];
const WORK = ["vue_clone", "vue_install", "shell_inside", ...keys(WEB), ...keys(DJANGO)];
/** SandboxBench for each run on its own. Start and resume are measured separately, so those are medians. */
const eachRun = (p: string) => {
  const around = (ready(p) as number) + (backOrAgain(p) as number);
  return results(p, "tasks")
    .map((r) => WORK.map((n) => r.steps.find((s) => s.name === n && s.status === "ok")?.seconds))
    .filter((t): t is number[] => t.every((x) => typeof x === "number"))
    .map((t) => t.reduce((a, x) => a + x, around));
};
const overall: Get = (p) => {
  const times = OVERALL.map((m) => m.get(p));
  const i = times.findIndex((t) => typeof t !== "number");
  if (i < 0) return (times as number[]).reduce((a, t) => a + t, 0);
  const why = times[i] as Missing | null;
  return why && { ...why, text: `${OVERALL[i].label}: ${why.text}` };
};

const RUNS = 1000;
/** Averages over the timed steps. Vercel has no usage per step, so there it's the CPU time we measured. */
function load(p: string): Load | undefined {
  const { cpuHour, gbHour } = PRICES[p];
  if (!cpuHour) return { cpus: 0, gb: 0 };
  const ran = results(p, "tasks").flatMap((r) => r.steps).filter((s) => WORK.includes(s.name) && s.status === "ok" && (gbHour ? s.billed : s.cpu_pct));
  const sum = (get: (s: Step) => number) => ran.reduce((a, s) => a + get(s), 0);
  const time = sum((s) => s.seconds!);
  if (!time) return undefined;
  const cpu = (s: Step) => s.billed?.cpu_s ?? (s.seconds! * CPUS * (s.cpu_pct!.user + s.cpu_pct!.system)) / 100;
  return { cpus: sum(cpu) / time, gb: sum((s) => s.billed?.memory_gb_s ?? 0) / time };
}
const noPrice = unavailable("not listed", "No public price for this size.");
const runCost: Get = (p) => {
  const time = overall(p);
  if (!PRICES[p]) return noPrice;
  if (typeof time !== "number") return time;
  // If it can't stop, resume happens in a second sandbox.
  const second = cannotPause(p) ? (backOrAgain(p) as number) : 0;
  const used = load(p);
  if (!used) return null;
  // Billing by the minute rounds every run up on its own, so price them one by one.
  const totals = PRICES[p].minutes ? eachRun(p) : [];
  const costs = (totals.length ? totals : [time]).map((t) => cost(PRICES[p], second ? [t - second, second] : [t], used));
  return (costs.reduce((a, c) => a + c, 0) / costs.length) * RUNS;
};
const hourPrice: Get = (p) => {
  if (!PRICES[p]) return noPrice;
  const used = load(p);
  return used ? perHour(PRICES[p], used) : null;
};
function stoppedPrice(p: string): string {
  const s = PRICES[p]?.stopped ?? "not listed";
  return typeof s === "string" ? s : s ? `$${s.toFixed(2)} per GB a month` : "free";
}

interface Bench {
  id: string;
  label: string;
  what: string;
  note?: string;
  runs?: string[];
  main: Measure;
  parts?: Measure[];
  more?: Measure[];
  aside?: BenchData["aside"];
}
const providers = [...new Set(runs.map((r) => r.provider))].map(providerInfo).sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
const ids = providers.map((p) => p.id);
const checked = new Date(CHECKED).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const restarted = providers.filter((p) => results(p.id, "resume").some((r) => r.cycles.some((c) => c.back_ms !== null && c.restarted.length))).map((p) => p.name);

const BENCHES: Bench[] = [
  {
    id: "overall",
    label: "SandboxBench",
    main: total("job", "SandboxBench", overall),
    parts: OVERALL,
    what: "Total time for six workloads on 4 vCPU and 8 GB.",
    note: `The total adds up the median time of each part, with no weighting. Docker is left out because some providers don't support it.${ids.some(cannotPause) ? " If a sandbox can't sleep or stop, resume is the time to set the app up again in a new one." : ""}`,
  },
  {
    id: "price",
    label: "Price",
    main: measure("cost", "1,000 runs", "$", 2, runCost),
    more: [measure("hour", "Price per hour", "$", 3, hourPrice)],
    what: `Cost of running the whole benchmark 1,000 times with 4 vCPU and 8 GB. Prices are from ${checked}.`,
    note: "Cost is the price per hour multiplied by the SandboxBench time. Modal, Sprites and Vercel Sandbox charge for what you use, so their price per hour is the average while the benchmark ran. It's based on the usage Modal and Sprites billed us for, and on the CPU time we measured on Vercel Sandbox. Namespace bills by the minute, so its cost is the average of its runs. Free credits, discounts and storage while running aren't included. Anything you use counts towards the monthly minimum.",
  },
  {
    id: "shell",
    label: "150 shell commands",
    main: total("shell", "150 shell commands", steps("shell_inside")),
    more: [seconds("shell_outside", "Via API")],
    aside: { key: "shell_outside", main: "Inside", text: "Via API" },
    what: "git, grep, sed, cat and vitest commands on vuejs/core, each in a new shell.",
    note: "Via API runs the same commands, but sends each one as a separate API call.",
    runs: sessionCommands(),
  },
  {
    id: "web",
    label: "Next.js dev + build",
    main: total("web", "Next.js dev + build", web),
    parts: WEB,
    what: "pnpm install, next dev, one live edit, a Chromium screenshot, next build.",
    note: "Doesn't include downloading Chromium.",
    runs: ["pnpm install --frozen-lockfile", "next dev  # until the page shows", "sed -i 's/Orders this month/Orders this quarter/' components/heading.tsx  # until the page changes", "node shot.mjs  # open in Chromium, use the search box, take a screenshot", "next build"],
  },
  {
    id: "django",
    label: "Postgres + Django tests",
    main: total("django", "Postgres + Django tests", django),
    parts: DJANGO,
    what: "Install Django, start Postgres 17, load 1M rows, run 7 of Django's test groups.",
    note: "Doesn't include downloading Postgres or Python.",
    runs: ["uv pip install -e . 'psycopg[binary]' tblib jinja2 pyyaml", "initdb && pg_ctl start", "psql  # a million orders, two indexes, one report", "python runtests.py --parallel=2 queries aggregation expressions model_fields transactions select_for_update admin_views"],
  },
  {
    id: "vue",
    label: "Vue build and tests",
    main: total("vue", "Vue build and tests", steps(...keys(VUE))),
    parts: VUE,
    more: [seconds("vue_reinstall", "Reinstall, warm cache")],
    what: "vuejs/core: git clone, pnpm install, tsc, vitest, build.",
    runs: ["git clone --depth 1 --branch v3.5.48 https://github.com/vuejs/core", "pnpm install --frozen-lockfile", "tsc --incremental --noEmit", "vitest run --project 'unit*'", "node scripts/build.js"],
  },
  {
    id: "rust",
    label: "Rust build",
    main: seconds("rust_build", "Rust build"),
    what: "Release build of ripgrep with cargo.",
    note: "Doesn't include downloading crates.",
    runs: ["cargo build --release --offline"],
  },
  {
    id: "docker",
    label: "Docker build",
    main: seconds("docker_build", "Docker build"),
    what: "Two-stage build of a small Go app, with no cache.",
    note: "Includes pulling the base images. Providers without Docker preinstalled are skipped.",
    runs: ["docker build --no-cache --pull ."],
  },
  {
    id: "cpu",
    label: "CPU",
    main: measure("core", "Work on one core", "ms", 0, (p) => median([...results(p, "hardware"), ...results(p, "core")].map((r) => r.one_core?.round_ms))),
    more: [
      measure("lost", "Lost CPU time", "%", 2, hardware((r) => r.cpu.lost_pct)),
      measure("lost_to_host", "Lost to other tenants", "%", 2, hardware((r) => r.cpu.lost_to_host_pct)),
      measure("stall", "Worst stall", "ms", 1, hardware((r) => r.cpu.stalls.worst_ms), { verb: "less" }),
      measure("steadiness", "Steadiness", "p5 ÷ p50", 3, hardware((r) => r.cpu.steadiness), high),
    ],
    what: "JSON parsing, compression, sorting and text search on one core.",
    note: "Lost CPU time is how much of the time a process was ready to run but didn't get the CPU. It's measured separately, with every core busy for 2 minutes.",
  },
  {
    id: "startup",
    label: "Startup",
    main: measure("ready", "Time to first command", "s", 2, ready),
    more: [
      measure("round_trip", "Command round trip", "ms", 0, (p) => median(all(p, "hardware").map((r) => r.api.round_trip_ms?.p50))),
      measure("spawn", "Process spawn", "ms", 2, hardware((r) => r.spawn_ms.p50)),
      measure("delete", "Delete", "ms", 0, (p) => median(all(p, "hardware").map((r) => r.api.delete_ms))),
    ],
    what: "Time from creating a sandbox to getting output from its first command.",
    note: "Command round trip is how long an empty command takes through the API.",
  },
  {
    id: "resume",
    label: "Sleep and resume",
    main: measure("back", "Time to working app", "s", 1, back),
    what: "Time to get a Next.js app and Postgres running again after 2 minutes asleep or stopped.",
    note: `We use sleep if the provider keeps memory, and stop if it doesn't.${restarted.length ? ` ${new Intl.ListFormat("en").format(restarted)} had to start the app again, which is included in the time.` : ""}`,
  },
  {
    id: "disk",
    label: "Disk",
    main: measure("small_files", "1,000 small files", "ms", 0, hardware(({ disk: { small_files: f } }) => ((f.create_ms + f.sync_ms) / f.files) * 1000)),
    more: [
      measure("fsync", "Slowest safe writes", "ms", 2, hardware((r) => r.disk.fsync_us.p99 / 1000)),
      measure("write", "Write", "MB/s", 0, hardware((r) => r.disk.write_mb_s), high),
      measure("read", "Read", "MB/s", 0, hardware((r) => r.disk.read_mb_s), high),
      measure("random_read", "Random reads", "k IOPS", 1, hardware((r) => r.disk.random_read_qd16_iops / 1000), high),
    ],
    what: "Time to write and fsync 1,000 small files.",
  },
  {
    id: "network",
    label: "Network",
    main: measure("download", "Download", "Mbps", 0, speed("download"), high),
    more: [
      measure("upload", "Upload", "Mbps", 0, speed("upload"), high),
      measure("npm", "npm registry", "ms", 0, registry("npm")),
      measure("pypi", "PyPI", "ms", 0, registry("pypi")),
      ...parts({ setup_node: "Node setup", setup_rust: "Rust setup", setup_uv: "Python setup" }),
    ],
    what: "Download speed from the fastest of several servers.",
    note: "Node, Rust and Python setup is the time to download and install each one.",
  },
  {
    id: "memory",
    label: "Memory",
    main: measure("usable", "Usable memory", "GiB", 2, hardware(({ memory: { fill: f } }) => (f.outcome === "ok" ? f.limit_bytes : f.reached_bytes) / 2 ** 30), high),
    more: [measure("copy", "Copy speed", "GB/s", 0, hardware((r) => r.memory.copy_gb_s_all_threads), high)],
    what: "How much RAM a process can use before it gets killed.",
  },
];

// Cloudflare names its locations after airports.
const CITY: Record<string, string> = {
  AMS: "Amsterdam", ARN: "Stockholm", ATL: "Atlanta", BOM: "Mumbai", CDG: "Paris", CMH: "Columbus", DEN: "Denver", DFW: "Dallas", DUB: "Dublin", EWR: "Newark", FRA: "Frankfurt",
  GRU: "São Paulo", HEL: "Helsinki", HKG: "Hong Kong", IAD: "Washington DC", IAH: "Houston", ICN: "Seoul", LAX: "Los Angeles", LHR: "London", MAD: "Madrid", MIA: "Miami",
  MRS: "Marseille", MUC: "Munich", NRT: "Tokyo", ORD: "Chicago", PDX: "Portland", PHX: "Phoenix", SEA: "Seattle", SIN: "Singapore", SJC: "San Jose", SYD: "Sydney", WAW: "Warsaw", YYZ: "Toronto",
};
const REGION: Record<string, string> = { eu: "Europe", us: "United States" };
function location(p: string): string | null {
  const seen = [...new Set(results(p, "hardware").map((r) => r.network.location).filter((x) => !!x))] as string[];
  const told = runs.findLast((r) => r.provider === p && r.region)?.region;
  return seen.length ? seen.map((x) => CITY[x] ?? x).join(", ") : told ? (REGION[told] ?? told) : null;
}
function docker(p: string): boolean | null {
  const v = steps("docker_build")(p);
  return typeof v === "number" ? true : v?.status === "unavailable" ? false : null;
}
const kvm = (p: string) => (results(p, "hardware").length ? results(p, "hardware").some((r) => r.machine.kvm) : null);
function keepsMemory(p: string): boolean | string | null {
  if (cannotPause(p)) return "can't pause";
  const came = results(p, "resume").flatMap((r) => r.cycles.filter((c) => c.back_ms !== null));
  return came.length ? came.every((c) => !c.restarted.length) : null;
}
function problems(p: string): string[] {
  const out: string[] = [];
  const fills = results(p, "hardware").map((r) => r.memory.fill);
  const killed = fills.filter((f) => f.outcome !== "ok");
  if (killed.length) out.push(`Killed for running out of memory in ${killed.length} of ${fills.length} runs while filling ${fills[0].target_pct}% of RAM.`);
  // Once per reason. Docker has its own row.
  const cannot = new Map<string, string[]>();
  for (const [step, what] of [["vue_build", "the Vue build"], ["rust_build", "Rust builds"], ["shell_inside", "the shell commands"], ["web_dev", "the web app"], ["web_screenshot", "screenshots in Chromium"], ["django_test", "Django's tests"]]) {
    const v = steps(step)(p);
    if (v && typeof v === "object" && v.status === "unavailable") cannot.set(v.text, [...(cannot.get(v.text) ?? []), what]);
  }
  for (const [text, what] of cannot) out.push(`Can't run ${what.join(" or ")}.${text.replace(/^Not available\./, "")}`);
  return out;
}

export function boardData(): BoardData {
  const perProvider = <T>(get: (p: string) => T) => Object.fromEntries(ids.map((p) => [p, get(p)])) as Record<string, T>;
  return {
    providers,
    benches: BENCHES.map(({ parts: of, more = [], main, ...bench }) => {
      const rest = [...(of ?? []), ...more];
      const values = perProvider((p) => Object.fromEntries([main, ...rest].map((m) => [m.key, m.get(p)] as const)));
      const missing = Object.entries(values).map(([p, v]) => [p, Object.fromEntries(Object.entries(v).filter(([, x]) => x && typeof x === "object"))] as const).filter(([, v]) => Object.keys(v).length);
      const numbers = perProvider((p) => Object.fromEntries(Object.entries(values[p]).map(([k, x]) => [k, typeof x === "number" ? x : null])));
      const data = ({ get: _, ...m }: Measure): MeasureData => {
        // One more digit if everyone rounds to the same number.
        const seen = ids.map((p) => numbers[p][m.key]).filter((x) => x !== null);
        const tied = m !== main && seen.length > 1 && Math.max(...seen) < 1 && new Set(seen).size > 1 && new Set(seen.map((x) => x.toFixed(m.digits))).size === 1;
        return tied ? { ...m, digits: m.digits + 1 } : m;
      };
      return {
        ...bench,
        main: data(main),
        more: rest.map(data),
        ...(of && { steps: of.map(({ key, label }) => ({ key, label })) }),
        values: numbers,
        ...(missing.length && { missing: Object.fromEntries(missing) as BenchData["missing"] }),
        ...(bench.id === "price" && { price: perProvider((p) => ({ monthly: PRICES[p]?.monthly, stopped: stoppedPrice(p), source: PRICES[p]?.source })) }),
      };
    }).filter((b) => ids.some((p) => b.values[p][b.main.key] !== null)),
    facts: [
      { label: "Size", values: Object.fromEntries(providers.map((p) => [p.id, p.plan])) },
      { label: "Location", values: perProvider(location) },
      { label: "Docker preinstalled", values: perProvider(docker) },
      { label: "Nested virtualisation", values: perProvider(kvm) },
      { label: "Memory kept when paused", values: perProvider(keepsMemory) },
    ],
    problems: perProvider(problems),
  };
}
