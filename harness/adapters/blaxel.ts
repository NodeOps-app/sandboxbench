// https://docs.blaxel.ai/Sandboxes/Overview.md
import { randomUUID } from "node:crypto";
import { http, HttpError, now, requireEnv, sleep, uniqueName } from "../lib.ts";
import { Unsupported, type Adapter, type Handle } from "./types.ts";

const API = "https://api.blaxel.ai/v0";
const TRUNCATED = "[... truncated, see the process log file";

function headers() {
  return { authorization: "Bearer " + requireEnv("BL_API_KEY"), "x-blaxel-workspace": requireEnv("BL_WORKSPACE") };
}

const fileUrl = (h: Handle, path: string) => `${h.url}/filesystem/${encodeURIComponent(path)}`;

const gaveUp = (e: unknown) => e instanceof HttpError && (e.status === 502 || e.status === 504);

async function getProcess(h: Handle, path: string, deadline: number, what: string): Promise<string> {
  for (;;) {
    try {
      const res = await fetch(`${h.url}/process/${path}`, { headers: headers() });
      const text = await res.text();
      if (!res.ok) throw new HttpError(res.status, text, what);
      return text;
    } catch (e) {
      if (!gaveUp(e) || now() > deadline) throw e;
      await sleep(500);
    }
  }
}

async function output(h: Handle, r: any, name: "stdout" | "stderr", deadline: number): Promise<string> {
  const inline: string = r[name] ?? "";
  if (!inline.startsWith(TRUNCATED)) return inline;
  return getProcess(h, `${r.name}/logs/raw?stream=${name}`, deadline, "blaxel read output");
}

export const blaxel: Adapter = {
  name: "blaxel",
  size: "4 vCPU / 8 GiB",

  async create(label) {
    const name = uniqueName(label);
    const runtime: Record<string, unknown> = { image: "blaxel/base-image:latest", memory: 8192 };
    runtime.ttl = "1h";
    const sb = await http(`${API}/sandboxes`, {
      method: "POST",
      headers: headers(),
      json: { metadata: { name }, spec: { runtime } },
    }, "blaxel create");
    return { id: sb.metadata.name, url: sb.metadata.url };
  },

  async exec(h, command, timeoutSec = 120) {
    // The gateway gives up after 2 min but the command runs on, so name it and keep waiting.
    const name = `x-${randomUUID()}`;
    const limit = Math.max(1, Math.ceil(timeoutSec));
    const deadline = now() + (limit + 60) * 1000;
    let r: any;
    try {
      r = await http(`${h.url}/process`, {
        method: "POST",
        headers: headers(),
        json: { name, command, waitForCompletion: true, timeout: limit },
      }, "blaxel exec");
    } catch (e) {
      const timedOut = e instanceof HttpError && e.status === 422 && e.body.includes("timed out after");
      if (!timedOut && !gaveUp(e)) throw e;
      do {
        // 404: the command never started, so the first error stands.
        r = await getProcess(h, `${name}/wait?timeout=25`, deadline, "blaxel wait").then(JSON.parse, (w) => {
          throw w instanceof HttpError && w.status === 404 ? e : w;
        });
      } while (r.status === "running" && now() < deadline);
      if (r.status === "running") throw new Error("blaxel exec: still running after its timeout");
    }
    return {
      exitCode: r.exitCode < 0 ? null : r.exitCode,
      stdout: await output(h, r, "stdout", deadline),
      stderr: await output(h, r, "stderr", deadline),
    };
  },

  async spawnDetached(h, command) {
    // keepAlive prevents standby while it runs; timeout 0 turns off the 10 min limit.
    const json = { command, keepAlive: true, timeout: 0 };
    await http(`${h.url}/process`, { method: "POST", headers: headers(), json }, "blaxel detached exec");
  },

  async writeFile(h, path, data, mode) {
    // permissions is ignored for existing files.
    const form = new FormData();
    if (mode !== undefined) form.set("permissions", mode.toString(8).padStart(4, "0"));
    form.set("file", new Blob([data as BlobPart]), "file");
    await http(fileUrl(h, path), { method: "PUT", headers: headers(), body: form }, "blaxel write file");
  },

  async readFile(h, path) {
    const res = await fetch(fileUrl(h, path), { headers: { ...headers(), accept: "application/octet-stream" } });
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    const text = await res.text();
    // Also 404 when the sandbox itself is missing.
    if (res.status === 404 && !text.includes('"origin"')) return null;
    throw new HttpError(res.status, text, "blaxel read file");
  },

  async status(h) {
    const sb = await http(`${API}/sandboxes/${h.id}`, { headers: headers() }, "blaxel get");
    // status stays DEPLOYED on standby.
    const state: string = sb.status === "DEPLOYED" ? sb.state ?? sb.status : sb.status;
    return { state: state.toLowerCase(), region: sb.spec?.region };
  },

  async stop() {
    throw new Unsupported("blaxel only has standby (memory kept) or delete; archive is not enabled for this workspace");
  },

  async resume() {
    throw new Unsupported("blaxel has no stopped state to resume from; any request wakes it from standby");
  },

  async sleepNow(h) {
    // state lags a wake by up to 7 s.
    for (let i = 0; (await this.status(h)).state === "standby"; i++) {
      if (i === 60) throw new Error("blaxel: state never left standby");
      if (i % 10 === 0) await http(`${h.url}/resume`, { method: "POST", headers: headers() }, "blaxel resume");
      await sleep(500);
    }
    // Ignored in the first 10 s and within 5 s of the last request, so ask again.
    for (let i = 0; i < 10; i++) {
      await http(`${h.url}/standby?force=true`, { method: "POST", headers: headers() }, "blaxel standby");
      for (let j = 0; j < 12; j++) {
        await sleep(500);
        if ((await this.status(h)).state === "standby") return;
      }
    }
    throw new Error("blaxel: did not go on standby within 1 min");
  },

  async destroy(h) {
    await http(`${API}/sandboxes/${h.id}`, { method: "DELETE", headers: headers() }, "blaxel delete");
  },
};
