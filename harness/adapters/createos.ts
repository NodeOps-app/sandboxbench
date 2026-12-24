// https://createos.sh/docs/Sandbox/REST-API/Sandboxes/
import { http, HttpError, requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://api.sb.createos.sh/v1/sandboxes";
const shape = "s-4vcpu-8gb";
const key = () => ({ "X-Api-Key": requireEnv("CREATEOS_API_KEY") });
const url = (h: Handle) => `${API}/${encodeURIComponent(h.id)}`;
const file = (h: Handle, path: string) => `${url(h)}/files?${new URLSearchParams({ path })}`;

async function post(endpoint: string, json: unknown, timeoutSec = 120) {
  const r = await http(endpoint, {
    method: "POST", headers: key(), json, signal: AbortSignal.timeout(timeoutSec * 1000),
  });
  if (r?.status !== "success") throw new Error(`createos: ${r?.message ?? "unexpected response"}`);
  return r.data;
}

async function transition(h: Handle, action: "pause" | "resume", target: "paused" | "running") {
  let { status } = await post(`${url(h)}/${action}`, {});
  const deadline = Date.now() + 180_000;
  while (status !== target) {
    if (status !== "pausing" && status !== "resuming") throw new Error(`createos ${action}: unexpected state ${status}`);
    if (Date.now() >= deadline) throw new Error(`createos ${action} timed out`);
    await sleep(250);
    status = (await createos.status(h)).state;
  }
}

export const createos: Adapter = {
  name: "createos",
  size: `${shape} (4 vCPU / 8 GiB)`,

  async create(label) {
    const { id } = await post(API, { shape, region: "us", rootfs: "devbox:1", name: uniqueName(label), timeout_minutes: 90 });
    return { id };
  },

  async status(h) {
    const { data } = await http(url(h), { headers: key(), signal: AbortSignal.timeout(30_000) });
    return { state: data.status, region: data.region };
  },

  stop: (h) => transition(h, "pause", "paused"),
  resume: (h) => transition(h, "resume", "running"),

  async exec(h, command, timeoutSec = 120) {
    const { result } = await post(`${url(h)}/exec`, { cmd: "sh", args: ["-c", command] }, timeoutSec);
    if (result.error) throw new Error(`createos exec: ${result.error}`);
    return { exitCode: result.exit_code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  },

  async spawnDetached(h, command) {
    await post(`${url(h)}/processes`, { cmd: "sh", args: ["-c", command] });
  },

  async writeFile(h, path, data, mode) {
    await http(file(h, path), {
      method: "PUT", headers: { ...key(), "content-type": "application/octet-stream" }, body: data as BodyInit,
    });
    if (mode !== undefined) {
      const { result } = await post(`${url(h)}/exec`, { cmd: "chmod", args: [mode.toString(8), "--", path] });
      if (result.error || result.exit_code !== 0) throw new Error(`createos chmod: ${result.error || result.stderr}`);
    }
  },

  async readFile(h, path) {
    const res = await fetch(file(h, path), { headers: key() });
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(res.status, await res.text(), "createos read file");
    return new Uint8Array(await res.arrayBuffer());
  },

  async destroy(h) {
    await http(url(h), { method: "DELETE", headers: key() });
  },
};
