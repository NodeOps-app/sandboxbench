// The API is gRPC, so this sends the same calls as its SDK (npm @luxorai/sandbox 1.14.1).
// Field numbers: tenki/sandbox/v1/sandbox.proto, compiled into that package.
import { call, type CallOptions, connection, GrpcError, Message, pb, retrying, UNAUTHENTICATED, UNAVAILABLE, type Value } from "../grpc.ts";
import { requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://api.luxor.ai";
const VERSION = "1.14.1";
const MISSING = 44; // exit code for a missing file
const RUNNING = 3;
const PAUSED = 4;
const PAUSING = 7;
const STATES: Record<number, string> = { 1: "creating", 3: "running", 4: "paused", 5: "terminating", 6: "terminated", 7: "pausing", 8: "resuming", 9: "user_shutdown" };
const ROUTE_FAILED = 3;

const client = {
  "user-agent": `luxor-sandbox-typescript/${VERSION}`,
  "x-luxor-client-family": "typescript",
  "x-luxor-client-version": VERSION,
  "x-luxor-client-generation": "1",
  "x-luxor-client-runtime": `node/${process.versions.node}`,
};

function control(method: string, request: Uint8Array, opts?: CallOptions) {
  return call(API, `/tenki.sandbox.v1.SandboxService/${method}`, { ...client, authorization: `Bearer ${requireEnv("LUXOR_API_KEY")}` }, request, opts);
}

/** How to reach the host the sandbox is on. Not in the handle, so it can't be logged. */
interface Access {
  endpoint: string;
  credential: string;
  renewAt: number;
}
const access = new WeakMap<Handle, Access>();

/** CreateSession, WaitSession and CreateSessionCredential all return these three, in different fields. */
function learn(h: Handle, endpoint: string, credential: Message, route: number | undefined) {
  if (route === ROUTE_FAILED) return;
  const a = access.get(h) ?? { endpoint: "", credential: "", renewAt: Infinity };
  access.set(h, a);
  if (endpoint) {
    a.endpoint = endpoint;
    // The SDK connects as soon as it knows the host.
    connection(new URL(endpoint).origin).session.unref();
  }
  if (credential.str(1)) {
    a.credential = credential.str(1).trim(); // it ends in a newline
    const expires = (credential.msg(2).num(1) ?? 0) * 1000;
    a.renewAt = expires ? (Date.now() + expires) / 2 : Infinity;
  }
}

async function renew(h: Handle) {
  const r = await control("CreateSessionCredential", pb([1, h.id]));
  learn(h, r.str(2), r.msg(1), r.num(3));
}

const backoff = (attempt: number) => sleep(Math.min(50 * (attempt + 1), 750));

/** Calls the sandbox's host. */
async function host(h: Handle, method: string, request: () => Uint8Array | Iterable<Uint8Array>, opts?: CallOptions): Promise<Message> {
  const deadline = Date.now() + 60_000;
  let renewed = false;
  for (let attempt = 0; ; attempt++) {
    let a = access.get(h);
    if (!a?.endpoint || !a.credential) {
      await renew(h);
      a = access.get(h);
    } else if (Date.now() > a.renewAt) {
      a.renewAt = Infinity;
      renew(h).catch(() => { a!.renewAt = Date.now() + 5000; });
    }
    try {
      if (!a?.endpoint) throw new GrpcError(UNAVAILABLE, "HTTP 404: no address yet", `luxor ${method}`);
      return await call(new URL(a.endpoint).origin, `/tenki.sandbox.v1.SandboxSessionDataPlaneService/${method}`, { ...client, "x-tenki-session-cert": a.credential }, request(), opts);
    } catch (e) {
      if (!(e instanceof GrpcError) || Date.now() > deadline) throw e;
      if (e.code === UNAUTHENTICATED && !renewed) {
        renewed = true;
        await renew(h);
      } else if (/HTTP 404/.test(e.message)) await backoff(attempt); // the route to a new sandbox isn't up yet
      else throw e;
    }
  }
}

async function run(h: Handle, argv: string[], timeoutSec: number) {
  const start = pb([1, h.id], ...argv.map((a): [number, Value] => [2, a]), [6, true], [7, Math.max(1, Math.ceil(timeoutSec * 1000))]);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let exit: Message | undefined;
  await host(h, "Run", () => [pb([1, pb([1, start])]), pb([1, pb([4, true])])], {
    timeoutMs: (timeoutSec + 15) * 1000,
    onMessage: (m) => {
      const frame = m.msg(1);
      if (frame.fields.has(2)) stdout.push(frame.bytes(2));
      if (frame.fields.has(3)) stderr.push(frame.bytes(3));
      if (frame.fields.has(4)) exit = frame.msg(4);
    },
  });
  if (!exit) throw new Error("luxor exec: the stream ended without an exit status");
  if (exit.num(3)) throw new Error(`luxor exec: timed out after ${timeoutSec} s`);
  // Zero values are left out.
  return { exitCode: exit.num(1) ?? 0, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

async function session(h: Handle) {
  return (await retrying(() => control("GetSession", pb([1, h.id])))).msg(1);
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export const luxor: Adapter = {
  name: "luxor",
  size: "4 vCPU / 8 GiB, 20 GiB disk",

  async create(label) {
    const r = await control("CreateSession", pb(
      [1, "self"],
      [2, "SERVICE"],
      [3, true],
      [4, true],
      [5, pb([1, 80 * 60])], // it pauses after 30 min otherwise
      [6, 4],
      [7, 8192],
      [13, uniqueName(label)],
      [21, 20], // the default is 5 GiB; its docs say 20 for coding agents
    ));
    const h: Handle = { id: r.msg(1).str(1) };
    learn(h, r.str(2), r.msg(3), r.num(4));
    try {
      let state = r.msg(1).num(2);
      let error = "";
      if (state !== RUNNING) {
        await control("WaitSession", pb([1, h.id]), {
          timeoutMs: 180_000,
          onMessage: (m) => {
            state = m.msg(1).num(2) ?? state;
            error = m.msg(1).str(34) || error;
            learn(h, m.str(2), m.msg(3), m.num(4));
          },
        });
      }
      if (state !== RUNNING) throw new Error(`luxor create: the sandbox is ${STATES[state ?? 0]} ${error}`);
    } catch (e) {
      await this.destroy(h).catch(() => {});
      throw e;
    }
    return h;
  },

  async exec(h, command, timeoutSec = 120) {
    const r = await run(h, ["/bin/sh", "-c", command], timeoutSec);
    return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
  },

  async spawnDetached(h, command) {
    const r = await this.exec(h, `setsid nohup sh -c ${quote(command)} >/dev/null 2>&1 </dev/null &`, 30);
    if (r.exitCode !== 0) throw new Error(`luxor spawn failed: ${r.stderr}`);
  },

  async writeFile(h, path, data, mode = 0o644) {
    const start = pb([1, h.id], [2, path], [3, mode], [4, true]);
    await host(h, "WriteFileStream", () => ({
      *[Symbol.iterator]() {
        yield pb([1, pb([1, start])]);
        for (let i = 0; i < data.length; i += 1 << 20) yield pb([1, pb([2, data.subarray(i, i + (1 << 20))])]);
      },
    }), { timeoutMs: 300_000 });
  },

  async readFile(h, path) {
    const r = await run(h, ["/bin/sh", "-c", `[ -e "$1" ] || exit ${MISSING}; cat "$1"`, "sh", path], 300);
    if (r.exitCode === MISSING) return null;
    if (r.exitCode !== 0) throw new Error(`luxor read file failed: ${r.stderr.toString("utf8").slice(0, 200)}`);
    return new Uint8Array(r.stdout);
  },

  async status(h) {
    const s = await session(h);
    return { state: STATES[s.num(2) ?? 0] ?? "unknown" };
  },

  // Keeps memory too, but it has to be resumed.
  async stop(h) {
    let s = (await control("PauseSession", pb([1, h.id], [2, true]))).msg(1);
    access.delete(h);
    let pausing = false;
    const t = Date.now();
    for (let attempt = 0; s.num(2) !== PAUSED; attempt++) {
      if (s.num(2) === PAUSING) pausing = true;
      else if (s.num(2) !== RUNNING || pausing || Date.now() - t > 3000) throw new Error(`luxor pause: the sandbox is ${STATES[s.num(2) ?? 0]}`);
      if (Date.now() - t > 300_000) throw new Error("luxor: the sandbox did not pause within 5 min");
      await sleep([100, 250, 500, 1000][attempt] ?? 2000);
      s = await session(h);
    }
  },

  async resume(h) {
    // Unavailable while the pause is still being cleaned up.
    await retrying(() => control("ResumeSession", pb([1, h.id]), { timeoutMs: 180_000 }), 6, 1000);
    access.delete(h);
  },

  async destroy(h) {
    await control("TerminateSession", pb([1, h.id]));
    access.delete(h);
  },
};
