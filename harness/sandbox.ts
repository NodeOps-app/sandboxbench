import type { Adapter, Handle } from "./adapters/types.ts";
import { type Log, now, since, sleep } from "./lib.ts";
import type { Run } from "./results.ts";

export interface Sandbox {
  p: Adapter;
  h: Handle;
  log: Log;
  api: Run["api"];
}

const open = new Set<Sandbox>();

export async function withSandbox<T>(p: Adapter, label: string, log: Log, use: (box: Sandbox) => Promise<T>) {
  const t0 = now();
  const h = await p.create(label);
  const box: Sandbox = { p, h, log, api: { create_ms: since(t0), ready_ms: 0, delete_ms: null } };
  open.add(box);
  try {
    box.api.ready_ms = await waitReady(box, t0);
    log(`${label}: sandbox ${h.id} ready in ${box.api.ready_ms} ms`);
    const region = (await p.status(h)).region ?? null;
    const result = await use(box);
    return { region, api: box.api, result };
  } finally {
    box.api.delete_ms = await remove(box);
    open.delete(box);
  }
}

export async function waitReady({ p, h }: Pick<Sandbox, "p" | "h">, t0: number, limitMs = 180_000): Promise<number> {
  const end = now() + limitMs;
  let last: unknown = new Error("the sandbox never answered `echo ok`");
  while (now() < end) {
    try {
      if ((await p.exec(h, "echo ok", 60)).stdout.trim() === "ok") return since(t0);
    } catch (e) {
      last = e;
    }
    await sleep(250);
  }
  throw last;
}

/** Never throws: a failed delete must not cost the results. */
async function remove({ p, h, log }: Sandbox): Promise<number | null> {
  for (let i = 1; ; i++) {
    const t = now();
    try {
      await p.destroy(h);
      return since(t);
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      log(`could not delete ${h.id}: ${(e as Error).message.slice(0, 200)}${i === 10 ? ". Delete it by hand" : ""}`);
      if (i === 10) return null;
      await sleep(i < 3 ? 3000 : 30_000);
    }
  }
}

// Don't leave sandboxes running after Ctrl-C or a cancelled workflow.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await Promise.allSettled([...open].map(({ p, h, log }) => p.destroy(h).then(() => log(`stopped: deleted ${h.id}`), (e) => log(`stopped, but could not delete ${h.id}: ${e.message}`))));
    process.exit(130);
  });
}
