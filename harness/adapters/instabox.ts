// https://instabox.sh/docs/api.md. Sends the same requests as its SDK (npm @insforge/instabox-sdk 0.11.0).
import { createHash, randomUUID } from "node:crypto";
import { http, HttpError, requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://api.instabox.sh/v1";

const headers = () => ({ accept: "application/json", "x-api-key": requireEnv("INSTABOX_API_KEY") });
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Tries again like the SDK: when there is no answer, or a 502 to 504. */
async function retrying<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (e) {
      if (attempt >= 3 || (e instanceof HttpError && (e.status < 502 || e.status > 504))) throw e;
      await sleep(250 * 2 ** attempt);
    }
  }
}

function get(path: string) {
  return retrying(() => http(API + path, { headers: headers(), signal: AbortSignal.timeout(60_000) }, "instabox get"));
}

/** Starts an operation and waits for it, at the SDK's intervals. */
async function operate(method: string, path: string, what: string, init: { json?: unknown; headers?: Record<string, string> } = {}, started?: (op: any) => void) {
  // The key keeps a change from being made twice.
  const all = { ...headers(), "idempotency-key": randomUUID(), ...init.headers };
  let op = await retrying(() => http(API + path, { method, json: init.json, headers: all, signal: AbortSignal.timeout(60_000) }, `instabox ${what}`));
  started?.(op);
  const end = performance.now() + 600_000;
  for (let pause = 250; op.state !== "succeeded"; pause = Math.min(Math.round(pause * 1.5), 1000)) {
    if (op.state === "failed") throw new Error(`instabox ${what}: ${op.error?.code} ${op.error?.message}`);
    if (performance.now() > end) throw new Error(`instabox ${what}: still ${op.state} after 10 min`);
    await sleep(pause);
    op = await get(`/operations/${op.id}`);
  }
}

export const instabox: Adapter = {
  name: "instabox",
  size: "agent-browser (4 vCPU / 8 GiB, 20 GiB disk)",

  async create(label) {
    const h: Handle = { id: "" };
    try {
      await operate("POST", "/machines", "create", { json: { name: uniqueName(label), templateId: "agent-browser", vcpus: 4, memMiB: 8192 } }, (op) => (h.id = op.machineId));
    } catch (e) {
      if (h.id) await this.destroy(h).catch(() => {});
      throw e;
    }
    return h;
  },

  async exec(h, command, timeoutSec = 120) {
    // 600 s is the API's limit.
    const timeoutSeconds = Math.min(600, Math.max(1, Math.ceil(timeoutSec)));
    const r = await http(`${API}/machines/${h.id}/exec`, {
      method: "POST",
      headers: headers(),
      json: { cmd: command, timeoutSeconds },
      signal: AbortSignal.timeout((timeoutSeconds + 30) * 1000),
    }, "instabox exec");
    if (r.timedOut) throw new Error(`instabox exec: the command took over ${timeoutSeconds} s`);
    return { exitCode: r.exitCode ?? null, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },

  async spawnDetached(h, command) {
    const r = await this.exec(h, `setsid nohup sh -c ${quote(command)} >/dev/null 2>&1 </dev/null &`, 30);
    if (r.exitCode !== 0) throw new Error(`instabox spawn failed: ${r.stderr}`);
  },

  async writeFile(h, path, data, mode = 0o644) {
    const q = new URLSearchParams({ path, mode: mode.toString(8).padStart(4, "0") });
    const r = await retrying(() => http(`${API}/machines/${h.id}/files?${q}`, {
      method: "PUT",
      headers: { ...headers(), "content-type": "application/octet-stream" },
      body: data as BodyInit,
      signal: AbortSignal.timeout(300_000),
    }, "instabox write file"));
    if (r.sha256 !== createHash("sha256").update(data).digest("hex")) throw new Error(`instabox write file: ${path} arrived damaged`);
  },

  async readFile(h, path) {
    return retrying(async () => {
      const res = await fetch(`${API}/machines/${h.id}/files/content?${new URLSearchParams({ path })}`, { headers: headers(), signal: AbortSignal.timeout(300_000) });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      const text = await res.text();
      // Also the answer for a missing machine.
      if (res.status === 404 && (await this.status(h))) return null;
      throw new HttpError(res.status, text, "instabox read file");
    });
  },

  async status(h) {
    return { state: (await get(`/machines/${h.id}`)).state };
  },

  // Keeps memory too, but it has to be resumed.
  async stop(h) {
    await operate("POST", `/machines/${h.id}/suspend`, "pause");
  },

  async resume(h) {
    await operate("POST", `/machines/${h.id}/resume`, "resume");
  },

  async destroy(h) {
    await operate("DELETE", `/machines/${h.id}`, "delete", { headers: { "x-confirm-delete": h.id } });
  },
};
