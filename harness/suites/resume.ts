// Puts a sandbox with a running app away, and times how long until the app works again.
import { Unsupported } from "../adapters/types.ts";
import { now, since, sleep } from "../lib.ts";
import type { Cycle, Results } from "../results.ts";
import { type Sandbox, waitReady } from "../sandbox.ts";
import { runScript } from "./script.ts";

const CYCLES = 3;
const AWAY_MINUTES = 2;

export async function resume(box: Sandbox): Promise<Results["resume"]> {
  const { p, h, log } = box;
  const { finished, steps, why, home } = await runScript(box, ["app"]);
  const how = p.sleepNow ? "sleep" : "stop";
  const result: Results["resume"] = { how, away_minutes: AWAY_MINUTES, setup: steps, cycles: [] };
  const bad = steps.find((s) => s.status !== "ok");
  if (!finished || bad) return { ...result, reason: `the app could not be set up: ${bad ? `${bad.name}: ${bad.reason}` : why}` };

  for (let i = 1; i <= CYCLES; i++) {
    const cycle: Cycle = { away_ms: 0, sandbox_ms: null, back_ms: null, restarted: [] };
    const leaving = now();
    try {
      await (p.sleepNow ? p.sleepNow(h) : p.stop(h));
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      return { ...result, how: null, reason: e.message };
    }
    cycle.away_ms = since(leaving);
    result.cycles.push(cycle);
    await sleep(AWAY_MINUTES * 60_000);

    const t0 = now();
    try {
      if (how === "stop") await p.resume(h);
      cycle.sandbox_ms = await waitReady(box, t0);
      const r = await p.exec(h, `bash ${home}/sbx/up.sh`, 200);
      if (r.exitCode !== 0) throw new Error((r.stdout + r.stderr).slice(-300));
      cycle.back_ms = since(t0);
      cycle.restarted = r.stdout.trim().split("\n").at(-1)!.split(" ").slice(1);
    } catch (e) {
      cycle.error = (e as Error).message.slice(0, 300);
    }
    log(`${how} ${i} of ${CYCLES}: ${cycle.error ?? `back in ${cycle.back_ms} ms, ${cycle.restarted.length ? `had to start the ${cycle.restarted.join(" and ")}` : "still running"}`}`);
    if (cycle.error) break;
  }
  return result;
}
