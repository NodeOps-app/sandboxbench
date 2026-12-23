// https://www.daytona.io/docs/openapi.json and toolbox-openapi.json
import { http, HttpError, requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://app.daytona.io/api";
const SNAPSHOT = "daytona-large";

function key() {
  return { authorization: "Bearer " + requireEnv("DAYTONA_API_KEY") };
}

const toolbox = (h: Handle, path: string) => `${h.toolbox}/${h.id}${path}`;
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function execute(h: Handle, command: string, timeoutSec: number): Promise<{ exitCode: number; result: string }> {
  return http(toolbox(h, "/process/execute"), {
    method: "POST",
    headers: key(),
    json: { command, timeout: Math.max(1, Math.ceil(timeoutSec)) },
  }, "daytona exec");
}

const get = (h: Handle) => http(`${API}/sandbox/${h.id}`, { headers: key() }, "daytona get sandbox");

export const daytona: Adapter = {
  name: "daytona",
  size: "daytona-large, container class (4 vCPU / 8 GiB)",

  async create(label) {
    const name = uniqueName(label);
    const json: Record<string, unknown> = { name, snapshot: SNAPSHOT };
    // By default it stops after 15 min without traffic and is never deleted.
    Object.assign(json, { autoStopInterval: 0, ttlMinutes: 60 });
    const sb = await http(`${API}/sandbox`, { method: "POST", headers: key(), json }, "daytona create");
    return { id: sb.id, toolbox: sb.toolboxProxyUrl };
  },

  async exec(h, command, timeoutSec = 120) {
    // The API merges both streams, so stderr comes after a marker. The x keeps trailing newlines.
    const mark = `--stderr-${Math.random().toString(36).slice(2)}--`;
    const r = await execute(
      h,
      `{ e=$(sh -c ${quote(command)} 2>&1 >&3 3>&-; c=$?; printf x; exit $c); c=$?; } 3>&1; printf '%s%s' ${quote(mark)} "$e"; exit $c`,
      timeoutSec,
    );
    const at = r.result.lastIndexOf(mark);
    if (at < 0) throw new Error(`daytona exec: output ended early (exit ${r.exitCode}): ${r.result.slice(-200)}`);
    return { exitCode: r.exitCode, stdout: r.result.slice(0, at), stderr: r.result.slice(at + mark.length).replace(/x$/, "") };
  },

  async spawnDetached(h, command) {
    const r = await execute(h, `setsid nohup sh -c ${quote(command)} >/dev/null 2>&1 </dev/null &`, 30);
    if (r.exitCode !== 0) throw new Error(`daytona spawn failed: ${r.result}`);
  },

  async writeFile(h, path, data, mode) {
    await http(toolbox(h, `/files/upload-v2?${new URLSearchParams({ path })}`), {
      method: "POST",
      headers: { ...key(), "content-type": "application/octet-stream" },
      body: data as BodyInit,
    }, "daytona write file");
    if (mode !== undefined) {
      const q = new URLSearchParams({ path, mode: mode.toString(8).padStart(4, "0") });
      await http(toolbox(h, `/files/permissions?${q}`), { method: "POST", headers: key() }, "daytona set file mode");
    }
  },

  async readFile(h, path) {
    const res = await fetch(toolbox(h, `/files/download?${new URLSearchParams({ path })}`), { headers: key() });
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    const text = await res.text();
    // A missing sandbox is a 404 too.
    if (res.status === 404 && text.includes("FILE_NOT_FOUND")) return null;
    throw new HttpError(res.status, text, "daytona read file");
  },

  async status(h) {
    const sb = await get(h);
    return { state: sb.state, region: sb.target };
  },

  async stop(h) {
    await http(`${API}/sandbox/${h.id}/stop`, { method: "POST", headers: key() }, "daytona stop");
    for (let i = 0; i < 600; i++) {
      const s = await get(h);
      if (s.state === "stopped") return;
      if (s.state === "error") throw new Error(`daytona stop failed: ${s.errorReason}`);
      await sleep(500);
    }
    throw new Error("daytona: sandbox did not stop within 5 min");
  },

  async resume(h) {
    await http(`${API}/sandbox/${h.id}/start`, { method: "POST", headers: key() }, "daytona start");
  },

  async destroy(h) {
    // 409 while the sandbox changes state.
    for (let attempt = 0; ; attempt++) {
      try {
        await http(`${API}/sandbox/${h.id}`, { method: "DELETE", headers: key() }, "daytona delete");
        return;
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 409) || attempt >= 60) throw e;
        await sleep(1000);
      }
    }
  },
};
