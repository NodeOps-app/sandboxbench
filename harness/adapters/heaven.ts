// https://heaven.dev/docs/reference.md. Sends the same requests as its SDK (npm @heavendotdev/sdk 0.13.0).
import { randomUUID } from "node:crypto";
import { http, HttpError, requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://heaven.dev/v2";
const HOLD = 20; // the longest it holds an answer, in seconds
const MB = 1 << 20; // the most a file request carries
const LIFE = 80 * 60; // it has no time limit otherwise
const CHANGING = new Set(["queued", "starting", "pausing", "stopping", "deleting"]);

function headers(): Record<string, string> {
  return { accept: "application/json", "user-agent": "heaven-typescript/0.13.0", authorization: "Bearer " + requireEnv("HEAVEN_API_KEY") };
}

function problem(e: unknown): { code?: string; retry_after_seconds?: number } {
  try {
    const body = JSON.parse((e as HttpError).body);
    return body.error ?? body;
  } catch {
    return {};
  }
}

/** Tries again like the SDK. The key keeps a change from being made twice. */
async function retrying<T>(send: (key: string) => Promise<T>): Promise<T> {
  const key = randomUUID();
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(key);
    } catch (e) {
      const after = problem(e).retry_after_seconds;
      const again = after !== undefined || !(e instanceof HttpError) || (e.status >= 500 && problem(e).code === undefined);
      if (!again || attempt >= 3 || (after ?? 0) > 60) throw e;
      await sleep((after ?? 0) * 1000 + Math.min(500 * 2 ** attempt, 5000) * (0.5 + Math.random()));
    }
  }
}

function get(path: string, wait = 0) {
  return retrying(() => http(`${API}${path}${wait ? `?wait_seconds=${wait}` : ""}`, { headers: headers(), signal: AbortSignal.timeout((60 + wait) * 1000) }, "heaven get"));
}

function change(method: string, path: string, json: unknown, what: string, wait = 0) {
  return retrying((key) => http(`${API}${path}`, { method, headers: { ...headers(), "idempotency-key": key }, json, signal: AbortSignal.timeout((60 + wait) * 1000) }, `heaven ${what}`));
}

/** Reads until `busy` is false, no more often than every 250 ms. */
async function poll(path: string, first: any, busy: (r: any) => boolean, limitMs: number, last = -Infinity) {
  const end = performance.now() + limitMs;
  let r = first;
  while (busy(r)) {
    if (performance.now() > end) throw new Error(`heaven: still ${r.state} after ${Math.round(limitMs / 1000)} s. ${r.reason?.message ?? ""}`);
    const pause = 250 - (performance.now() - last);
    if (pause > 0) await sleep(pause);
    last = performance.now();
    r = await get(path, HOLD);
  }
  return r;
}

async function reach(goal: string, r: any) {
  // A new sandbox has no run until it reaches a machine.
  while (CHANGING.has(r.state) && !r.run) r = await get(`/sandboxes/${r.sandbox}`, HOLD);
  r = await poll(`/runs/${r.run}`, r, (s) => CHANGING.has(s.state), 300_000);
  if (r.state !== goal) throw new Error(`heaven: the sandbox is ${r.state}, not ${goal}. ${r.reason?.message ?? ""}`);
}

const file = (h: Handle, path: string) => `${API}/sandboxes/${h.id}/files?${new URLSearchParams({ path })}`;
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function upload(h: Handle, path: string, data: Uint8Array) {
  const r = await retrying((key) => http(file(h, path), {
    method: "POST",
    headers: { ...headers(), "idempotency-key": key, "content-type": "application/octet-stream" },
    body: data as BodyInit,
    signal: AbortSignal.timeout(90_000),
  }, "heaven upload"));
  if (r.bytes !== data.length) throw new Error(`heaven upload: wrote ${r.bytes} of ${data.length} bytes`);
}

function download(h: Handle, path: string): Promise<Uint8Array> {
  return retrying(async () => {
    const res = await fetch(file(h, path), { headers: headers(), signal: AbortSignal.timeout(90_000) });
    if (!res.ok) throw new HttpError(res.status, await res.text(), "heaven download");
    return new Uint8Array(await res.arrayBuffer());
  });
}

async function sh(h: Handle, command: string) {
  const r = await heaven.exec(h, command, 120);
  if (r.exitCode !== 0) throw new Error(`heaven: ${r.stderr.slice(0, 200)}`);
  return r.stdout;
}

export const heaven: Adapter = {
  name: "heaven",
  size: "medium (4 vCPU / 8 GiB, 50 GiB disk)",

  async create(label) {
    const r = await change("POST", "/sandboxes", { name: uniqueName(label), size: "medium", stop_after_seconds: LIFE }, "create");
    const h: Handle = { id: r.sandbox };
    try {
      await reach("running", r);
    } catch (e) {
      await this.destroy(h).catch(() => {});
      throw e;
    }
    return h;
  },

  async exec(h, command, timeoutSec = 120) {
    const sent = performance.now();
    const limit = Math.max(1, Math.ceil(timeoutSec));
    const first = await change("POST", `/sandboxes/${h.id}/exec`, { command, execution_timeout_seconds: limit, wait_seconds: 1 }, "exec", 1);
    const r = await poll(`/sandboxes/${h.id}/jobs/${first.job}`, first, (j) => j.state === "running", (limit + 30) * 1000, sent);
    if (r.state !== "finished") throw new Error(`heaven exec: the command was ${r.state}. ${r.reason?.message ?? ""}`);
    const text = (s = "") => (r.encoding === "base64" ? Buffer.from(s, "base64").toString("utf8") : s);
    return { exitCode: r.exit_code ?? null, stdout: text(r.stdout), stderr: text(r.stderr) };
  },

  async spawnDetached(h, command) {
    await change("POST", `/sandboxes/${h.id}/exec`, { command }, "detached exec");
  },

  async writeFile(h, path, data, mode = 0o644) {
    if (data.length <= MB) await upload(h, path, data);
    else {
      const parts = Array.from({ length: Math.ceil(data.length / MB) }, (_, i) => `${path}.part${i}`);
      await Promise.all(parts.map((p, i) => upload(h, p, data.subarray(i * MB, (i + 1) * MB))));
      const all = parts.map(quote).join(" ");
      await sh(h, `cat ${all} > ${quote(path)} && rm ${all}`);
    }
    await sh(h, `chmod ${mode.toString(8)} ${quote(path)}`);
  },

  async readFile(h, path) {
    try {
      return await download(h, path);
    } catch (e) {
      const { code } = problem(e);
      if (code !== "too_large" && code !== "file_refused" && code !== "path_not_found") throw e;
    }
    // It refuses a missing file and one over 1 MiB in the same way.
    const dir = `/work/.read-${randomUUID()}`;
    const parts = await sh(h, `[ -e ${quote(path)} ] || exit 0; mkdir ${dir} && split -a 4 -b ${MB} ${quote(path)} ${dir}/ && ls ${dir}/*`);
    if (!parts) return null;
    try {
      return new Uint8Array(Buffer.concat(await Promise.all(parts.trim().split("\n").map((p) => download(h, p)))));
    } finally {
      await sh(h, `rm -r ${dir}`);
    }
  },

  async status(h) {
    return { state: (await get(`/sandboxes/${h.id}`)).state };
  },

  // Keeps memory too, but it has to be resumed.
  async stop(h) {
    await reach("paused", await change("POST", `/sandboxes/${h.id}/pause`, {}, "pause"));
  },

  async resume(h) {
    await reach("running", await change("POST", `/sandboxes/${h.id}/resume`, { stop_after_seconds: LIFE }, "resume"));
  },

  async destroy(h) {
    const r = await change("DELETE", `/sandboxes/${h.id}?wait_seconds=${HOLD}`, undefined, "delete", HOLD);
    await poll(`/sandboxes/${h.id}`, r, (s) => CHANGING.has(s.state), 300_000);
  },
};
