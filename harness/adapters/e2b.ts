// https://docs.e2b.dev/llms.txt
// The stock template is 2 vCPU / 512 MB, so your E2B project needs a bigger copy:
//   POST /v3/templates {"name":"base-4cpu-8gb","cpuCount":4,"memoryMB":8192}
//   POST /v2/templates/<templateID>/builds/<buildID> {"fromTemplate":"base"}
import { http, HttpError, requireEnv, sleep } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://api.e2b.app";
const TEMPLATE = "base-4cpu-8gb";
const HOUR = 3600; // the free plan's maximum

interface E2bHandle extends Handle {
  url: string;
  token: string;
}

function key() {
  return { "x-api-key": requireEnv("E2B_API_KEY") };
}

const envdUrl = (sb: any) => (!sb.domain || sb.domain === "e2b.app" ? "https://sandbox.e2b.app" : `https://49983-${sb.sandboxID}.${sb.domain}`);
const envdHeaders = (h: Handle) => ({ "x-access-token": (h as E2bHandle).token, "e2b-sandbox-id": h.id, "e2b-sandbox-port": "49983" });

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// 503: busy, try again.
async function pause(h: Handle, json: Record<string, unknown>) {
  for (let attempt = 0; ; attempt++) {
    try {
      await http(`${API}/sandboxes/${h.id}/pause`, { method: "POST", headers: key(), json }, "e2b pause");
      break;
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 503 && attempt < 10)) throw e;
      await sleep(1000);
    }
  }
  const want = json.memory ? "full" : "filesystem";
  for (let i = 0; i < 300; i++) {
    const sb = await http(`${API}/sandboxes/${h.id}`, { headers: key() }, "e2b get sandbox");
    // pauseMode is missing until the pause has finished.
    if (sb.state === "paused" && sb.pauseMode) {
      if (sb.pauseMode !== want) throw new Error(`e2b pause: asked for ${want}, got ${sb.pauseMode}`);
      return;
    }
    await sleep(1000);
  }
  throw new Error("e2b: sandbox did not pause within 5 min");
}

export const e2b: Adapter = {
  name: "e2b",
  size: "4 vCPU / 8 GiB (base template)",

  async create(label) {
    const json: Record<string, unknown> = {
      templateID: TEMPLATE,
      metadata: { name: `sbx-${label}` },
      // The next request wakes it after sleepNow.
      autoResume: { enabled: true },
    };
    json.timeout = HOUR;
    json.autoPause = true;
    // Once paused, it would otherwise stay there for good.
    json.pausedRetentionSeconds = HOUR;
    const sb = await http(`${API}/v2/sandboxes`, { method: "POST", headers: key(), json }, "e2b create");
    const h: E2bHandle = {
      id: sb.sandboxID,
      url: envdUrl(sb),
      token: sb.envdAccessToken,
    };
    return h;
  },

  async exec(h, command, timeoutSec = 120) {
    const { url } = h as E2bHandle;
    const msg = Buffer.from(JSON.stringify({ process: { cmd: "/bin/bash", args: ["-l", "-c", command] }, stdin: false }));
    const head = Buffer.alloc(5);
    head.writeUInt32BE(msg.length, 1);
    const res = await fetch(`${url}/process.Process/Start`, {
      method: "POST",
      headers: {
        "content-type": "application/connect+json",
        "connect-protocol-version": "1",
        "connect-timeout-ms": String(Math.max(1, Math.ceil(timeoutSec)) * 1000),
        "keepalive-ping-interval": "50",
        ...envdHeaders(h),
      },
      body: Buffer.concat([head, msg]),
      signal: AbortSignal.timeout((timeoutSec + 15) * 1000), // envd enforces the real one
    });
    if (!res.ok) throw new HttpError(res.status, await res.text(), "e2b exec");
    const buf = Buffer.from(await res.arrayBuffer());
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let end: any;
    for (let at = 0; at + 5 <= buf.length; ) {
      const len = buf.readUInt32BE(at + 1);
      const m = JSON.parse(buf.toString("utf8", at + 5, at + 5 + len));
      if (buf[at] & 2) {
        if (m.error) throw new Error(`e2b exec: ${m.error.code} ${m.error.message ?? ""}`);
      } else {
        const ev = m.event ?? {};
        if (ev.data?.stdout) out.push(Buffer.from(ev.data.stdout, "base64"));
        if (ev.data?.stderr) err.push(Buffer.from(ev.data.stderr, "base64"));
        if (ev.end) end = ev.end;
      }
      at += 5 + len;
    }
    if (!end) throw new Error("e2b exec: stream ended without an exit status");
    return {
      // Zero values are left out of the JSON.
      exitCode: end.exited ? (end.exitCode ?? 0) : null,
      stdout: Buffer.concat(out).toString("utf8"),
      stderr: Buffer.concat(err).toString("utf8"),
    };
  },

  async spawnDetached(h, command) {
    const r = await this.exec(h, `setsid nohup sh -c ${quote(command)} >/dev/null 2>&1 </dev/null &`, 30);
    if (r.exitCode !== 0) throw new Error(`e2b spawn failed: ${r.stderr}`);
  },

  async writeFile(h, path, data, mode) {
    const { url } = h as E2bHandle;
    await http(`${url}/files?${new URLSearchParams({ path })}`, {
      method: "POST",
      headers: { ...envdHeaders(h), "content-type": "application/octet-stream" },
      body: data as BodyInit,
    }, "e2b write file");
    if (mode !== undefined) {
      const r = await this.exec(h, `chmod ${mode.toString(8)} ${quote(path)}`, 30);
      if (r.exitCode !== 0) throw new Error(`e2b chmod failed: ${r.stderr}`);
    }
  },

  async readFile(h, path) {
    const { url } = h as E2bHandle;
    const res = await fetch(`${url}/files?${new URLSearchParams({ path })}`, { headers: envdHeaders(h) });
    // 502 when the sandbox is gone, so 404 is only the file.
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(res.status, await res.text(), "e2b read file");
    return new Uint8Array(await res.arrayBuffer());
  },

  async status(h) {
    const sb = await http(`${API}/sandboxes/${h.id}`, { headers: key() }, "e2b get sandbox");
    return { state: sb.state };
  },

  // Drops memory. sleepNow keeps it.
  async stop(h) {
    await pause(h, { memory: false });
  },

  async resume(h) {
    const eh = h as E2bHandle;
    // The timeout restarts on resume, at 5 min by default.
    const sb = await http(`${API}/v2/sandboxes/${h.id}/connect`, { method: "POST", headers: key(), json: { timeout: HOUR } }, "e2b resume");
    eh.url = envdUrl(sb);
    if (sb.envdAccessToken) eh.token = sb.envdAccessToken;
  },

  async sleepNow(h) {
    await pause(h, { memory: true, requireHealthyGuest: true });
  },

  async destroy(h) {
    await http(`${API}/sandboxes/${h.id}`, { method: "DELETE", headers: key() }, "e2b delete");
  },
};
