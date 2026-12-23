// node harness/bench.ts <provider>... | all [--suites hardware,core,tasks,resume] [--runs 3]
import { spawn } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadAdapter, missingKeys, PROVIDERS } from "./adapters/index.ts";
import { type Log, logger, ROOT, sleep } from "./lib.ts";
import type { Adapter, Handle } from "./adapters/types.ts";
import { type Run, saveRun, type Suite, SUITES } from "./results.ts";
import { type Sandbox, withSandbox } from "./sandbox.ts";
import { core, hardware } from "./suites/probe.ts";
import { resume } from "./suites/resume.ts";
import { tasks } from "./suites/tasks.ts";

const RUN: { [S in Suite]: (box: Sandbox) => Promise<Run<S>["result"]> } = { hardware, core, tasks, resume };

const DIR = process.env.RESULTS_DIR ?? join(ROOT, "results");
// Sprites publishes usage after 5 minutes.
const USAGE_AFTER_MS = 6 * 60_000;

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
  const used: { run: Run<"tasks">; h: Handle; ended: number }[] = [];
  for (const suite of plan) {
    const started_at = `${new Date().toISOString().slice(0, 19)}Z`;
    try {
      let h: Handle;
      const measured = await withSandbox(p, suite, log, (box) => {
        h = box.h;
        return (RUN[suite] as (box: Sandbox) => Promise<Run["result"]>)(box);
      });
      const run: Run = { provider: name, suite, started_at, size: p.size, ...measured };
      log(`saved ${saveRun(DIR, run)}`);
      if (suite === "tasks" && p.usage) used.push({ run: run as Run<"tasks">, h: h!, ended: Date.now() });
    } catch (e) {
      ok = false;
      log(`${suite} FAILED: ${(e as Error).stack}`);
    }
  }
  for (const { run, h, ended } of used) {
    await sleep(Math.max(0, ended + USAGE_AFTER_MS - Date.now()));
    try {
      await addUsage(p, h, run);
      log(`added the billed usage to ${saveRun(DIR, run)}`);
    } catch (e) {
      ok = false;
      log(`could not get the billed usage of ${h.id}: ${(e as Error).message}`);
    }
  }
  return ok;
}

async function addUsage(p: Adapter, h: Handle, run: Run<"tasks">) {
  for (const step of run.result.steps) {
    if (!step.started_at || !step.seconds) continue;
    const from = new Date(step.started_at);
    const billed = await p.usage!(h, from, new Date(+from + step.seconds * 1000));
    const round = (n: number) => Math.round(n * 100) / 100;
    if (billed) step.billed = { cpu_s: round(billed.cpu_s), memory_gb_s: round(billed.memory_gb_s) };
  }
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
