// node harness/bench.ts <provider>... | all [--suites hardware,core,tasks,resume] [--runs 3]
import { spawn } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadAdapter, missingKeys, PROVIDERS } from "./adapters/index.ts";
import { logger, ROOT } from "./lib.ts";
import { type Run, saveRun, type Suite, SUITES } from "./results.ts";
import { type Sandbox, withSandbox } from "./sandbox.ts";
import { core, hardware } from "./suites/probe.ts";
import { resume } from "./suites/resume.ts";
import { tasks } from "./suites/tasks.ts";

const RUN: { [S in Suite]: (box: Sandbox) => Promise<Run<S>["result"]> } = { hardware, core, tasks, resume };

const { values, positionals } = parseArgs({ allowPositionals: true, options: { suites: { type: "string", default: SUITES.join() }, runs: { type: "string", default: "3" } } });
const suites = values.suites.split(",") as Suite[];
const runs = Number(values.runs);
const providers = positionals.includes("all") ? PROVIDERS.filter((p) => !missingKeys(p).length) : positionals;
if (!providers.length || !providers.every((p) => PROVIDERS.includes(p)) || !suites.every((s) => SUITES.includes(s)) || !(runs >= 1)) {
  console.error(`usage: node harness/bench.ts <provider>... | all [--suites ${SUITES.join()}] [--runs 3]\nproviders: ${PROVIDERS.join(", ")}`);
  process.exit(2);
}

process.exitCode = (await (providers.length > 1 ? sideBySide() : one(providers[0]))) ? 0 : 1;

async function one(name: string): Promise<boolean> {
  const p = await loadAdapter(name);
  const log = logger(name);
  let ok = true;
  // resume already measures three times.
  const plan: Suite[] = Array.from({ length: runs }, () => suites.filter((s) => s !== "resume")).flat();
  if (suites.includes("resume")) plan.push("resume");
  for (const suite of plan) {
    const started_at = `${new Date().toISOString().slice(0, 19)}Z`;
    try {
      const run = await withSandbox(p, suite, log, RUN[suite] as (box: Sandbox) => Promise<Run["result"]>);
      log(`saved ${saveRun(process.env.RESULTS_DIR ?? join(ROOT, "results"), { provider: name, suite, started_at, size: p.size, ...run })}`);
    } catch (e) {
      ok = false;
      log(`${suite} FAILED: ${(e as Error).stack}`);
    }
  }
  return ok;
}

async function sideBySide(): Promise<boolean> {
  const flags = ["--suites", values.suites, "--runs", values.runs];
  const children = providers.map((name) => spawn(process.execPath, [import.meta.filename, name, ...flags], { stdio: "inherit" }));
  // Each child deletes its own sandbox.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.removeAllListeners(signal);
    process.on(signal, () => children.forEach((c) => c.kill(signal)));
  }
  const codes = await Promise.all(children.map((c) => new Promise<number | null>((done) => c.on("exit", done))));
  codes.forEach((code, i) => code && logger(providers[i])("had runs that failed: see above"));
  return codes.every((code) => code === 0);
}
