// https://docs.boat.dev/api/v1.md
import { randomUUID } from "node:crypto";
import { http, HttpError, requireEnv, sleep } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://boat.dev/api/v1";

function key() {
  return { authorization: "Bearer " + requireEnv("BOAT_API_KEY") };
}

async function get(h: Handle) {
  const r = await http(`${API}/sandboxes/${h.id}`, { headers: key() }, "boat get sandbox");
  return r.sandbox ?? r;
}

export const boat: Adapter = {
  name: "boat",
  size: "default (4 vCPU / 8 GB)",

  async create(label) {
    const json = { type: "default", labels: { bench: "sbx", run: label }, ttlSeconds: 3600 };
    const r = await http(`${API}/sandboxes`, {
      method: "POST",
      headers: { ...key(), "idempotency-key": randomUUID() },
      json,
    }, "boat create");
    return { id: r.sandbox.id };
  },

  async exec(h, command, timeoutSec = 120) {
    // A retryable 409 means it is still booting.
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await http(`${API}/sandboxes/${h.id}/commands`, {
          method: "POST",
          headers: key(),
          json: { command, timeoutSeconds: Math.min(600, Math.max(1, Math.ceil(timeoutSec))) },
        }, "boat exec");
        return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      } catch (e) {
        if (e instanceof HttpError && e.status === 409 && /boat_starting|"retryable"\s*:\s*true/.test(e.body) && attempt < 5) {
          await sleep(1000);
          continue;
        }
        throw e;
      }
    }
  },

  async spawnDetached(h, command) {
    await http(`${API}/sandboxes/${h.id}/commands`, {
      method: "POST",
      headers: key(),
      json: { command, detached: true },
    }, "boat detached exec");
  },

  async writeFile(h, path, data, mode) {
    const u = await http(`${API}/sandboxes/${h.id}/files/upload-url`, {
      method: "POST",
      headers: key(),
      json: { path },
    }, "boat upload-url");
    const res = await fetch(u.url, { method: u.method ?? "PUT", body: data as BodyInit });
    if (!res.ok) throw new HttpError(res.status, await res.text(), "boat upload");
    if (mode !== undefined) {
      const r = await this.exec(h, `chmod ${mode.toString(8)} '${path}'`, 30);
      if (r.exitCode !== 0) throw new Error(`boat chmod failed: ${r.stderr}`);
    }
  },

  async readFile(h, path) {
    const res = await fetch(`${API}/sandboxes/${h.id}/files?${new URLSearchParams({ path, encoding: "base64" })}`, {
      headers: key(),
    });
    if (res.status === 404) return null;
    const text = await res.text();
    if (!res.ok) {
      if (/not.?found|no such file|ENOENT/i.test(text)) return null;
      throw new HttpError(res.status, text, "boat read file");
    }
    return new Uint8Array(Buffer.from(JSON.parse(text).content, "base64"));
  },

  async status(h) {
    return { state: (await get(h)).state };
  },

  async stop(h) {
    await http(`${API}/sandboxes/${h.id}/stop`, { method: "POST", headers: key(), json: {} }, "boat stop");
    for (let i = 0; i < 300; i++) {
      const s = await get(h);
      if (s.stop?.status === "failed") throw new Error("boat stop failed");
      if (s.state === "archived" || s.stop?.status === "completed") return;
      await sleep(1000);
    }
    throw new Error("boat: sandbox did not archive within 5 min");
  },

  async resume(h) {
    await http(`${API}/sandboxes/${h.id}/resume`, { method: "POST", headers: key(), json: {} }, "boat resume");
  },

  async destroy(h) {
    await http(`${API}/sandboxes/${h.id}`, {
      method: "DELETE",
      headers: { ...key(), "x-ascii-confirm-delete": h.id },
    }, "boat delete");
  },
};
