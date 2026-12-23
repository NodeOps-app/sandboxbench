// suite.sh times itself in the sandbox. shell_outside sends the same commands through the API.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { now, ROOT, since } from "../lib.ts";
import type { Results, Step } from "../results.ts";
import type { Sandbox } from "../sandbox.ts";
import { parseFacts, runScript, taskFile } from "./script.ts";

const GROUPS: Record<string, string[]> = {
  rust: ["setup_rust", "rust_clone", "rust_fetch", "rust_build"],
  django: ["setup_uv", "setup_postgres", "django_clone", "django_install", "postgres_start", "postgres_load", "django_test"],
  docker: ["docker_build"],
  web: ["web_install", "web_dev", "web_edit", "setup_browser", "web_screenshot", "web_build"],
  vue: ["setup_node", "vue_clone", "vue_install", "vue_typecheck", "vue_test", "vue_build", "vue_reinstall"],
  shell: ["shell_prepare", "shell_inside"],
};

export async function tasks(box: Sandbox): Promise<Results["tasks"]> {
  const { p, log } = box;
  const { finished, steps, running, why, home, read } = await runScript(box, Object.keys(GROUPS));
  if (!finished) log(`the suite did not finish: ${why}`);

  const commands: Results["tasks"]["commands"] = {
    inside_ms: (await read("session.tsv")).split("\n").filter(Boolean).map((line) => Number(line.split("\t")[2])),
    outside_ms: [],
    retries: 0,
  };
  const add = (name: string, status: Step["status"], reason?: string, seconds: number | null = null) => steps.push({ name, status, seconds, cpu_pct: null, ...(reason && { reason }) });
  if (steps.find((s) => s.name === "shell_inside")?.status === "ok") {
    try {
      add("shell_outside", "ok", undefined, await sendCommands(box, home, commands));
    } catch (e) {
      add("shell_outside", "failed", (e as Error).message.slice(0, 300));
    }
  } else add("shell_outside", "skipped", "shell_inside did not succeed");

  // Every step gets a line, even if the suite broke off.
  if (running) add(running, "failed", `${why} during this step`);
  const base = steps.find((s) => s.name === "setup_base");
  for (const name of Object.values(GROUPS).flat()) {
    if (steps.some((s) => s.name === name)) continue;
    if (base?.status === "unavailable") add(name, "unavailable", base.reason);
    else add(name, "skipped", finished ? "the suite ended before this step" : `${why} before this step`);
  }

  mkdirSync(join(ROOT, "logs"), { recursive: true });
  writeFileSync(join(ROOT, "logs", `${p.name}-tasks-${new Date().toISOString().slice(0, 19).replaceAll(":", "-")}.log`), await read("log.txt"));
  return { finished, steps, commands, machine: parseFacts(await read("machine.txt")) };
}

async function sendCommands({ p, h, log }: Sandbox, home: string, times: Results["tasks"]["commands"]): Promise<number> {
  const all = taskFile("session.txt").split(/^@ /m).slice(1).map((block) => {
    const [head, ...cmd] = block.split("\n");
    const [kind, exit] = head.split(" ");
    return { kind, exit: Number(exit), cmd: cmd.join("\n") };
  });
  log(`shell_outside: ${all.length} commands, one API call each`);
  const reset = await p.exec(h, `sh ${home}/sbx/shell-reset.sh`, 120);
  if (reset.exitCode !== 0) throw new Error(`could not reset the repo: ${reset.stderr.slice(0, 200)}`);
  const t0 = now();
  for (const [i, { kind, exit, cmd }] of all.entries()) {
    const t = now();
    for (let attempt = 1; ; attempt++) {
      let r;
      try {
        // A here-document needs its last newline.
        r = await p.exec(h, `. ${home}/sbx/env.sh && cd ${home}/sbx-work/vue || exit 99\n${cmd}`, 300);
      } catch (e) {
        if (attempt === 3) throw e;
        times.retries++;
        log(`command ${i + 1}: ${(e as Error).message.slice(0, 160)}; sending it again`);
        continue;
      }
      if (r.exitCode !== exit) throw new Error(`command ${i + 1} (${kind}) ended with ${r.exitCode} instead of ${exit}: ${(r.stdout + r.stderr).slice(-300)}`);
      times.outside_ms.push(since(t));
      break;
    }
  }
  const seconds = Math.round((now() - t0) / 10) / 100;
  if ((await p.exec(h, `sh ${home}/sbx/shell-check.sh`, 60)).exitCode !== 0) throw new Error("the commands did not end with the expected fix");
  return seconds;
}
