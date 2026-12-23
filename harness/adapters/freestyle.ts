// https://www.freestyle.sh/docs/vms
import { createHash } from "node:crypto";
import { http, HttpError, requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://api.freestyle.sh/v5";

function headers() {
  return { authorization: "Bearer " + requireEnv("FREESTYLE_API_KEY") };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function waitForState(h: Handle, state: string, limitMs: number) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const vm = await http(`${API}/vms/${h.id}`, { headers: headers() }, "freestyle get");
    if (vm.state === state) return;
    if (Date.now() > deadline) throw new Error(`freestyle: still ${vm.state}, not ${state}, after ${limitMs / 1000} s`);
    await sleep(500);
  }
}

export const freestyle: Adapter = {
  name: "freestyle",
  size: "freestyle/ubuntu (4 vCPU / 8 GiB)",

  async create(label) {
    const slug = uniqueName(label);
    const json: Record<string, unknown> = {
      slug,
      snapshotId: "freestyle/ubuntu",
      // No internet access without a rule.
      firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] },
      // By default a VM boots again after a poweroff, which is the only way to stop one.
      automaticRestart: false,
    };
    json.ttlSeconds = 3600;
    const vm = await http(`${API}/vms`, { method: "POST", headers: headers(), json }, "freestyle create");
    return { id: vm.id };
  },

  async exec(h, command, timeoutSec = 120) {
    // 300 s is the API's limit.
    const r = await http(`${API}/vms/${h.id}/exec-await`, {
      method: "POST",
      headers: headers(),
      json: { command, timeoutMs: Math.min(300, Math.max(1, Math.ceil(timeoutSec))) * 1000 },
    }, "freestyle exec");
    return { exitCode: r.statusCode ?? null, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },

  async spawnDetached(h, command) {
    const r = await this.exec(h, `setsid nohup sh -c ${quote(command)} >/dev/null 2>&1 </dev/null &`, 30);
    if (r.exitCode !== 0) throw new Error(`freestyle spawn failed: ${r.stderr}`);
  },

  async writeFile(h, path, data, mode = 0o644) {
    const q = new URLSearchParams({ path, mode: String(mode), sha256: createHash("sha256").update(data).digest("hex") });
    await http(`${API}/vms/${h.id}/fs/write?${q}`, {
      method: "PUT",
      headers: { ...headers(), "content-type": "application/octet-stream" },
      body: data as BodyInit,
    }, "freestyle write file");
    // Files are written as root.
    const r = await this.exec(h, `sudo -n chown "$(id -u):$(id -g)" ${quote(path)}`, 30);
    if (r.exitCode !== 0) throw new Error(`freestyle chown failed: ${r.stderr}`);
  },

  async readFile(h, path) {
    const res = await fetch(`${API}/vms/${h.id}/fs/read?${new URLSearchParams({ path })}`, { headers: headers() });
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    const text = await res.text();
    if (res.status === 404) {
      // Also the answer for a missing VM.
      const { state } = await this.status(h);
      if (state === "paused") throw new Error(`freestyle read file: ${path} is not on the paused VM's disk (it may be unflushed)`);
      return null;
    }
    throw new HttpError(res.status, text, "freestyle read file");
  },

  async status(h) {
    const vm = await http(`${API}/vms/${h.id}`, { headers: headers() }, "freestyle get");
    return { state: vm.state };
  },

  async stop(h) {
    // There is no stop endpoint, and the shutdown can cut this call off.
    try {
      await this.exec(h, "sudo -n poweroff", 30);
    } catch (e) {
      if (e instanceof HttpError && e.status < 500 && e.status !== 409) throw e;
    }
    await waitForState(h, "stopped", 120_000);
  },

  async resume(h) {
    await http(`${API}/vms/${h.id}/start`, { method: "POST", headers: headers() }, "freestyle start");
  },

  async sleepNow(h) {
    await http(`${API}/vms/${h.id}/pause`, { method: "POST", headers: headers() }, "freestyle pause");
    await waitForState(h, "paused", 120_000);
  },

  async destroy(h) {
    await http(`${API}/vms/${h.id}`, { method: "DELETE", headers: headers() }, "freestyle delete");
  },
};
