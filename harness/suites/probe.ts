import { readFileSync } from "node:fs";
import { join } from "node:path";
import { now, ROOT, sleep } from "../lib.ts";
import type { Dist, Results } from "../results.ts";
import type { Sandbox } from "../sandbox.ts";

const LIMIT_MS = 20 * 60_000;

export async function hardware(box: Sandbox): Promise<Results["hardware"]> {
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t = now();
    await box.p.exec(box.h, "true", 30);
    times.push(now() - t);
  }
  box.api.round_trip_ms = dist(times);
  return runProbe(box, ["-cpu-seconds", "120"]);
}

export const core = (box: Sandbox): Promise<Results["core"]> => runProbe(box, ["-sections", "one_core", "-rounds", "80"]);

/** Detached: some providers drop long commands. */
async function runProbe({ p, h, log }: Sandbox, args: string[]) {
  const [machine, home] = (await p.exec(h, "uname -m; echo $HOME", 30)).stdout.trim().split("\n");
  const arch = machine === "aarch64" ? "arm64" : "amd64";
  await p.writeFile(h, `${home}/probe`, readFileSync(join(ROOT, "probe", "dist", `probe-linux-${arch}`)), 0o755);
  const out = `${home}/probe.json`;
  await p.spawnDetached(h, `${home}/probe ${args.join(" ")} -out ${out} 2> ${home}/probe.log`);
  const end = now() + LIMIT_MS;
  let seen = 0;
  while (now() < end) {
    await sleep(10_000); // polling takes CPU from the measurement
    try {
      const lines = Buffer.from((await p.readFile(h, `${home}/probe.log`)) ?? []).toString().split("\n").slice(0, -1);
      for (const line of lines.slice(seen)) log(`  ${line}`);
      seen = lines.length;
      const report = await p.readFile(h, out);
      if (report?.length) return JSON.parse(Buffer.from(report).toString());
    } catch (e) {
      log(`could not check on the probe, will try again: ${(e as Error).message}`);
    }
  }
  throw new Error(`the probe did not finish in ${LIMIT_MS / 60_000} min`);
}

function dist(xs: number[]): Dist {
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => {
    const r = q * (s.length - 1);
    const lo = Math.floor(r);
    return Math.round((s[lo] + (s[Math.ceil(r)] - s[lo]) * (r - lo)) * 10) / 10;
  };
  return { n: s.length, min: at(0), p50: at(0.5), p95: at(0.95), max: at(1) };
}
