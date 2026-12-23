// https://docs.fly.io/sprites/sprites-2/overview.md
// Without the version header the API answers as Sprites 1.
import { http, HttpError, requireEnv, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://api.sprites.dev/v1";
const MISSING = 44; // exit code for a missing file

function headers() {
  return { authorization: "Bearer " + requireEnv("FLY_API_TOKEN"), "sprites-api-version": "2026-12-01" };
}

async function stream(path: string, json: unknown, what: string): Promise<any[]> {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: JSON.stringify(json),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, text, what);
  const events = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const err = events.find((e) => e.type === "error");
  if (err) throw new Error(`${what}: ${err.error?.code} ${err.error?.message}`);
  return events;
}

async function run(h: Handle, command: string, timeoutSec: number) {
  const events = await stream(`/sprites/${h.id}/exec`, {
    argv: ["/bin/sh", "-c", command],
    timeout_ms: Math.min(600, Math.max(1, Math.ceil(timeoutSec))) * 1000,
    output_encoding: "base64",
  }, "sprites exec");
  const last = events.find((e) => e.type === "exec");
  if (!last) throw new Error("sprites exec: stream ended without an exit status");
  // The final event caps output at 1 MiB; these don't.
  const join = (type: string) => Buffer.concat(events.filter((e) => e.type === type).map((e) => Buffer.from(e.data, "base64")));
  return { exitCode: last.exit_status as number, stdout: join("stdout"), stderr: join("stderr") };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export const sprites: Adapter = {
  name: "sprites",
  size: "4 vCPU / 8 GiB",

  async create(label) {
    const name = uniqueName(label);
    // By default it suspends 30 s after the last command, even with a background job.
    const config = { max_cpus: 4, max_ram_gb: 8, idle_timeout_ms: 3_600_000 };
    const sb = await http(`${API}/sprites`, { method: "POST", headers: headers(), json: { name, config } }, "sprites create");
    return { id: sb.name ?? name };
  },

  async exec(h, command, timeoutSec = 120) {
    const r = await run(h, command, timeoutSec);
    return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
  },

  async spawnDetached(h, command) {
    const r = await this.exec(h, `setsid nohup sh -c ${quote(command)} >/dev/null 2>&1 </dev/null &`, 30);
    if (r.exitCode !== 0) throw new Error(`sprites spawn failed: ${r.stderr}`);
  },

  async writeFile(h, path, data, mode) {
    const q = new URLSearchParams({ path });
    if (mode !== undefined) q.set("mode", mode.toString(8).padStart(4, "0"));
    const r = await http(`${API}/sprites/${h.id}/fs/write?${q}`, {
      method: "PUT",
      headers: { ...headers(), "content-type": "application/octet-stream" },
      body: data as BodyInit,
    }, "sprites write file");
    if (r?.size !== data.length) throw new Error(`sprites write file: wrote ${r?.size} of ${data.length} bytes`);
  },

  async readFile(h, path) {
    // There is no read endpoint.
    const p = quote(path);
    const r = await run(h, `[ -e ${p} ] || exit ${MISSING}; cat ${p}`, 60);
    if (r.exitCode === MISSING) return null;
    if (r.exitCode !== 0) throw new Error(`sprites read file failed: ${r.stderr.toString("utf8").slice(0, 200)}`);
    return new Uint8Array(r.stdout);
  },

  async status(h) {
    const sb = await http(`${API}/sprites/${h.id}`, { headers: headers() }, "sprites get");
    return { state: sb.status };
  },

  async stop(h) {
    // Cold: only the disk is kept.
    const ev = await stream(`/sprites/${h.id}/stop`, { cold: true }, "sprites stop");
    if (!ev.some((e) => e.type === "sprite_stopped")) throw new Error("sprites stop: stream ended before it stopped");
  },

  async resume(h) {
    await stream(`/sprites/${h.id}/start`, {}, "sprites start");
  },

  async sleepNow(h) {
    const ev = await stream(`/sprites/${h.id}/suspend`, {}, "sprites suspend");
    const done = ev.find((e) => e.type === "sprite_stopped");
    // Falls back to a warm stop, which loses memory.
    if (!done || done.reason) throw new Error(`sprites: did not suspend (${done?.reason ?? "no result"})`);
  },

  async destroy(h) {
    await http(`${API}/sprites/${h.id}`, { method: "DELETE", headers: headers() }, "sprites delete");
  },

  async usage(h, from, to) {
    const q = new URLSearchParams({ start: from.toISOString(), end: to.toISOString(), interval: `${Math.ceil((+to - +from) / 1e6)}s` });
    const r = await http(`${API}/usage/${h.id}?${q}`, { headers: headers() }, "sprites usage");
    // At most 1,000 buckets. Some are never recorded and come back as 0, so scale up from the rest.
    const seen = r.usage.filter((u: any) => u.reserved_memory_byte_sec);
    const sum = (get: (u: any) => number) => seen.reduce((n: number, u: any) => n + get(u), 0);
    const scale = (+to - +from) / sum((u) => Date.parse(u.end) - Date.parse(u.start));
    return seen.length ? { cpu_s: sum((u) => u.cpu_time_sec) * scale, memory_gb_s: (sum((u) => u.reserved_memory_byte_sec) / 2 ** 30) * scale } : undefined;
  },
};
