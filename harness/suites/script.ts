import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { now, ROOT, sleep } from "../lib.ts";
import type { Step } from "../results.ts";
import type { Sandbox } from "../sandbox.ts";

const TASKS = join(ROOT, "tasks");
const LIMIT_MS = 75 * 60_000;
const SILENT_MS = 5 * 60_000;

/** A Windows checkout may add CRs. */
export const taskFile = (name: string) => readFileSync(join(TASKS, name), "utf8").replaceAll("\r\n", "\n");
const filesUnder = (dir: string): string[] =>
  readdirSync(join(TASKS, dir), { withFileTypes: true }).flatMap((e) => (/^(node_modules|\.next)$/.test(e.name) ? [] : e.isDirectory() ? filesUnder(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));

export interface Finished {
  finished: boolean;
  steps: Step[];
  running?: string;
  why?: string;
  home: string;
  read(file: string): Promise<string>;
}

export async function runScript({ p, h, log }: Sandbox, groups: string[]): Promise<Finished> {
  // Some images set HOME to nothing or to a folder we can't write to.
  const home = (await p.exec(h, 'if [ -n "$HOME" ] && mkdir -p "$HOME" 2>/dev/null && [ -w "$HOME" ]; then cd "$HOME" && pwd; else mkdir -p /tmp/sbx-home && echo /tmp/sbx-home; fi', 30)).stdout.trim().replace(/\/$/, "");
  const out = `${home}/sbx-tasks`;
  const files = ["session.txt", ...filesUnder("webapp")];
  const upload = (to: string, name: string, mode?: number) => p.writeFile(h, `${home}/${to}`, new TextEncoder().encode(taskFile(name)), mode);
  await p.exec(h, `mkdir -p ${[...new Set(files.map((f) => `${home}/sbx-files/${f}`.replace(/\/[^/]*$/, "")))].join(" ")}`, 30);
  for (const f of files) await upload(`sbx-files/${f}`, f);
  await upload("suite.sh", "suite.sh", 0o755);
  // suite.sh installs bash if there is only sh.
  await p.spawnDetached(h, `export HOME=${home || "/"}; if command -v bash >/dev/null 2>&1; then s=bash; else s=sh; fi; $s ${home}/suite.sh ${out} ${groups.join(" ")} > ${home}/sbx-suite.out 2>&1`);

  const read = async (f: string) => Buffer.from((await p.readFile(h, `${out}/${f}`)) ?? []).toString();
  const quietRead = (f: string) => read(f).catch((e) => (log(`could not read ${f}: ${e.message}`), ""));
  // Saved as they come in, so a sandbox that dies still leaves its finished steps.
  let tsv = "";
  let running: string | undefined;
  let seen = 0;
  const start = now();
  let heard = now();
  const end = (why?: string): Finished => ({ finished: !why, steps: parseSteps(tsv), running: why && running, why, home, read: quietRead });
  while (now() - start < LIMIT_MS) {
    await sleep(15_000);
    try {
      const progress = await read("progress.txt");
      if (!progress) throw new Error("progress.txt is not there");
      heard = now();
      const lines = progress.split("\n").filter((l) => l.startsWith("["));
      for (const line of lines.slice(seen)) log(`  ${line}`);
      const done = await read("done");
      if (lines.length > seen || done) tsv = (await read("results.tsv")) || tsv;
      seen = lines.length;
      running = lines.at(-1)?.match(/>>> (\S+)/)?.[1];
      if (done) return end();
    } catch (e) {
      log(`could not check on the suite, will try again: ${(e as Error).message}`);
      if (now() - heard > SILENT_MS) return end("the sandbox stopped answering");
    }
  }
  return end(`not done after ${LIMIT_MS / 60_000} min`);
}

/** "-" is no value. */
export function parseSteps(tsv: string): Step[] {
  const num = (x: string | undefined) => (x === undefined || x === "-" ? null : Number(x));
  return tsv.split("\n").filter(Boolean).map((line) => {
    const [name, status, seconds, user, system, iowait, steal, idle, start, reason] = line.split("\t");
    return {
      name,
      status: status as Step["status"],
      ...(num(start) !== null && { started_at: new Date(Number(start) * 1000).toISOString() }),
      seconds: num(seconds),
      cpu_pct: num(user) === null ? null : { user: Number(user), system: Number(system), iowait: Number(iowait), steal: Number(steal), idle: Number(idle) },
      ...(reason?.trim() && { reason: reason.trim() }),
    };
  });
}

export function parseFacts(text: string): Record<string, string | number | null> {
  return Object.fromEntries(
    text.split("\n").filter(Boolean).map((line) => {
      const at = line.indexOf(":");
      const value = line.slice(at + 1).trim();
      return [line.slice(0, at), value === "" ? null : /^\d+(\.\d+)?$/.test(value) ? Number(value) : value];
    }),
  );
}
