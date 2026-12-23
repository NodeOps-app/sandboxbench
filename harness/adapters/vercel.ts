// https://vercel.com/docs/sandbox and https://openapi.vercel.sh
import { posix } from "node:path";
import { gzipSync } from "node:zlib";
import { http, HttpError, requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://api.vercel.com";
// The Hobby plan's maximum.
const SESSION_MS = 45 * 60_000;

function headers() {
  return { authorization: "Bearer " + requireEnv("VERCEL_TOKEN") };
}

function url(path: string, query: Record<string, string> = {}) {
  return `${API}${path}?${new URLSearchParams({ teamId: requireEnv("VERCEL_TEAM_ID"), ...query })}`;
}

const project = () => requireEnv("VERCEL_PROJECT_ID");
const session = (h: Handle, path: string) => url(`/v2/sandboxes/sessions/${h.session}/${path}`);

/** Only `resume: "true"` starts a stopped one. */
function get(h: Handle, query: Record<string, string> = {}) {
  return http(url(`/v2/sandboxes/${h.id}`, { projectId: project(), ...query }), { headers: headers() }, "vercel get sandbox");
}

/** The write endpoint only takes a tar. */
function tar(name: string, data: Uint8Array, mode: number): Buffer {
  // A path over 100 bytes is split into prefix and name.
  const cut = Buffer.byteLength(name) > 100 ? name.indexOf("/", name.length - 101) : -1;
  if (Buffer.byteLength(name.slice(cut + 1)) > 100 || cut > 155) throw new Error(`vercel write file: path too long: ${name}`);
  const head = Buffer.alloc(512);
  const octal = (n: number, at: number, len: number) => head.write(n.toString(8).padStart(len - 1, "0"), at);
  head.write(name.slice(cut + 1), 0);
  if (cut > 0) head.write(name.slice(0, cut), 345);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(data.length, 124, 12);
  octal(Math.floor(Date.now() / 1000), 136, 12);
  head.write("        ", 148); // the checksum counts its own field as spaces
  head.write("0", 156);
  head.write("ustar\0" + "00", 257);
  head.write(head.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  return Buffer.concat([head, data, Buffer.alloc(((512 - (data.length % 512)) % 512) + 1024)]);
}

export const vercel: Adapter = {
  name: "vercel",
  size: "4 vCPU / 8 GB",

  async create(label) {
    const name = uniqueName(label);
    const json = { projectId: project(), name, resources: { vcpus: 4, memory: 8192 }, timeout: SESSION_MS };
    const r = await http(url("/v4/sandboxes"), { method: "POST", headers: headers(), json }, "vercel create");
    return { id: r.sandbox.name, session: r.session.id };
  },

  async exec(h, command, timeoutSec = 120) {
    const res = await fetch(session(h, "cmd"), {
      method: "POST",
      headers: { ...headers(), "content-type": "application/json" },
      body: JSON.stringify({ command: "/bin/sh", args: ["-c", command], wait: true, logs: true, timeout: Math.max(1, Math.ceil(timeoutSec)) * 1000 }),
    });
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, text, "vercel exec");
    const events = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const err = events.find((e) => e.stream === "error");
    if (err) throw new Error(`vercel exec: ${err.data?.code} ${err.data?.message}`);
    const end = events.findLast((e) => e.command)?.command;
    if (typeof end?.exitCode !== "number") throw new Error("vercel exec: stream ended without an exit code");
    const join = (stream: string) => events.filter((e) => e.stream === stream).map((e) => e.data).join("");
    return { exitCode: end.exitCode, stdout: join("stdout"), stderr: join("stderr") };
  },

  async spawnDetached(h, command) {
    await http(session(h, "cmd"), {
      method: "POST",
      headers: headers(),
      json: { command: "/bin/sh", args: ["-c", command] },
    }, "vercel detached exec");
  },

  async writeFile(h, path, data, mode = 0o644) {
    await http(session(h, "fs/write"), {
      method: "POST",
      headers: { ...headers(), "content-type": "application/gzip", "x-cwd": "/" },
      // Unpacked from the root, so missing folders are created.
      body: gzipSync(tar(posix.relative("/", path), data, mode), { level: 1 }) as BodyInit,
    }, "vercel write file");
  },

  async readFile(h, path) {
    const res = await fetch(session(h, "fs/read"), {
      method: "POST",
      headers: { ...headers(), "content-type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    const text = await res.text();
    // A missing session is a 404 too.
    if (res.status === 404 && text.includes("File not found")) return null;
    throw new HttpError(res.status, text, "vercel read file");
  },

  async status(h) {
    const { sandbox } = await get(h);
    return { state: sandbox.status };
  },

  async stop(h) {
    // Without a JSON body it answers 415.
    await http(session(h, "stop"), { method: "POST", headers: headers(), json: {} }, "vercel stop");
    for (let i = 0; i < 600; i++) {
      const { state } = await this.status(h);
      if (state === "stopped") return;
      if (state === "failed" || state === "aborted") throw new Error(`vercel stop: session ${state}`);
      await sleep(500);
    }
    throw new Error("vercel: sandbox did not stop within 5 min");
  },

  async resume(h) {
    h.session = (await get(h, { resume: "true" })).session.id;
  },

  async destroy(h) {
    // Snapshots outlive their sandbox by default.
    await http(url(`/v2/sandboxes/${h.id}`, { projectId: project(), deleteOrphanSnapshots: "true" }), { method: "DELETE", headers: headers() }, "vercel delete");
  },
};
