// gRPC over HTTP/2, for the providers whose SDK speaks only that.
import { once } from "node:events";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { sleep } from "./lib.ts";

export type Value = string | number | boolean | Uint8Array | { float: number };

function varint(n: number): Buffer {
  const out: number[] = [];
  for (; n >= 128; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  out.push(n);
  return Buffer.from(out);
}

export function pb(...fields: [number, Value | undefined][]): Buffer {
  const out: Uint8Array[] = [];
  for (const [field, v] of fields) {
    if (v === undefined) continue;
    if (typeof v === "number" || typeof v === "boolean") {
      out.push(varint(field * 8), varint(Number(v)));
    } else if (typeof v === "string" || v instanceof Uint8Array) {
      const bytes = typeof v === "string" ? Buffer.from(v) : v;
      out.push(varint(field * 8 + 2), varint(bytes.length), bytes);
    } else {
      const b = Buffer.alloc(4);
      b.writeFloatLE(v.float);
      out.push(varint(field * 8 + 5), b);
    }
  }
  return Buffer.concat(out);
}

export class Message {
  fields = new Map<number, number | Buffer>();
  constructor(b: Buffer) {
    let i = 0;
    const int = () => {
      let n = 0n;
      for (let shift = 0n; ; shift += 7n) {
        const byte = b[i++];
        if (byte === undefined) throw new Error("truncated protobuf message");
        n |= BigInt(byte & 127) << shift;
        if (byte < 128) return Number(n);
      }
    };
    while (i < b.length) {
      const tag = int();
      const wire = tag & 7;
      if (wire === 0) this.fields.set(tag >> 3, int());
      else {
        const len = wire === 2 ? int() : wire === 1 ? 8 : wire === 5 ? 4 : NaN;
        if (Number.isNaN(len)) throw new Error(`unexpected protobuf wire type ${wire}`);
        this.fields.set(tag >> 3, b.subarray(i, (i += len)));
      }
    }
  }
  bytes(f: number) { return (this.fields.get(f) as Buffer | undefined) ?? Buffer.alloc(0); }
  str(f: number) { return this.bytes(f).toString("utf8"); }
  num(f: number) { return this.fields.get(f) as number | undefined; }
  double(f: number) { return this.fields.has(f) ? this.bytes(f).readDoubleLE() : 0; }
  msg(f: number) { return new Message(this.bytes(f)); }
}

export const UNAVAILABLE = 14;
export const UNAUTHENTICATED = 16;
export const DEADLINE_EXCEEDED = 4;
export const TRANSIENT = new Set([1, 2, DEADLINE_EXCEEDED, 13, UNAVAILABLE]);

export class GrpcError extends Error {
  code: number;
  status?: number;
  constructor(code: number, message: string, what: string) {
    super(`${what}: gRPC ${code} ${message.slice(0, 300)}`);
    this.code = code;
    if (code === 5) this.status = 404;
  }
}

export const sessions = new Map<string, { session: ClientHttp2Session; active: number }>();

export function connection(origin: string) {
  let c = sessions.get(origin);
  if (!c || c.session.closed || c.session.destroyed) {
    // The default 64 KB windows cap downloads at 64 KB per round trip.
    const session = connect(origin, { settings: { initialWindowSize: 8 << 20 } });
    session.on("connect", () => session.setLocalWindowSize(16 << 20));
    const made = { session, active: 0 };
    const drop = () => { if (sessions.get(origin) === made) sessions.delete(origin); };
    session.on("error", drop).on("goaway", drop).on("close", drop);
    sessions.set(origin, (c = made));
  }
  return c;
}

function frame(message: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(message.length, 1);
  return Buffer.concat([head, message]);
}

export interface CallOptions {
  timeoutMs?: number;
  onMessage?: (m: Message) => void;
}

export async function call(
  origin: string,
  path: string,
  headers: Record<string, string>,
  request: Uint8Array | Iterable<Uint8Array>,
  { timeoutMs = 60_000, onMessage }: CallOptions = {},
): Promise<Message> {
  const what = `${new URL(origin).hostname} ${path.slice(path.lastIndexOf("/") + 1)}`;
  const c = connection(origin);
  if (c.active++ === 0) c.session.ref();
  let timer: NodeJS.Timeout | undefined;
  try {
    const req = c.session.request({
      ":method": "POST",
      ":path": path,
      "content-type": "application/grpc",
      te: "trailers",
      "grpc-timeout": `${Math.ceil(timeoutMs)}m`,
      ...headers,
    });
    let code: number | undefined;
    let message = "";
    let last = new Message(Buffer.alloc(0));
    let pending: Buffer[] = [];
    let size = 0;
    const onHeaders = (h: Record<string, unknown>) => {
      if (h["grpc-status"] !== undefined) {
        code = Number(h["grpc-status"]);
        message = decodeURIComponent(String(h["grpc-message"] ?? ""));
      } else if (h[":status"] !== undefined && h[":status"] !== 200) {
        code = UNAVAILABLE;
        message = `HTTP ${h[":status"]}`;
      }
    };
    const finished = new Promise<void>((resolve, reject) => {
      req.on("response", onHeaders).on("trailers", onHeaders);
      req.on("data", (d: Buffer) => {
        pending.push(d);
        size += d.length;
        while (size >= 5) {
          if (pending[0].length < 5) pending = [Buffer.concat(pending)];
          const len = pending[0].readUInt32BE(1) + 5;
          if (size < len) break;
          const all = pending.length > 1 ? Buffer.concat(pending) : pending[0];
          pending = [all.subarray(len)];
          size -= len;
          last = new Message(all.subarray(5, len));
          onMessage?.(last);
        }
      });
      req.on("error", (e) => reject(new GrpcError(UNAVAILABLE, e.message, what)));
      req.on("close", resolve);
    });
    finished.catch(() => {});
    let timedOut = false;
    timer = setTimeout(() => {
      timedOut = true;
      req.close(constants.NGHTTP2_CANCEL);
    }, timeoutMs + 1000);

    if (request instanceof Uint8Array) req.end(frame(request));
    else {
      for (const m of request) {
        if (req.closed || req.destroyed) break;
        if (!req.write(frame(m))) await Promise.race([once(req, "drain").catch(() => {}), finished.catch(() => {})]);
      }
      req.end();
    }
    await finished;
    if (timedOut) throw new GrpcError(DEADLINE_EXCEEDED, "timed out", what);
    if (code !== 0) throw new GrpcError(code ?? UNAVAILABLE, message || "connection closed without a status", what);
    return last;
  } finally {
    clearTimeout(timer);
    if (--c.active === 0) c.session.unref();
  }
}

export async function retrying<T>(fn: () => Promise<T>, times = 3, firstWaitMs = 100, codes = new Set([UNAVAILABLE])): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof GrpcError) || !codes.has(e.code) || attempt >= times) throw e;
      await sleep(firstWaitMs * 2 ** attempt);
    }
  }
}
