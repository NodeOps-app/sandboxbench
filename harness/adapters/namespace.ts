// No public REST API, so this speaks the protocol of its SDK (npm @namespacelabs/sdk 1.7.0):
// gRPC for commands and SFTP for files, each over a WebSocket.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { request } from "node:https";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { http, requireEnv, sleep, uniqueName } from "../lib.ts";
import type { Adapter, Handle } from "./types.ts";

const API = "https://private-api.iad.namespaceapis.com/namespace.private.devbox.v1beta.DevBoxService";
const CONNECT_MS = 90_000; // same as the SDK

const auth = () => ({ authorization: "Bearer " + requireEnv("NAMESPACE_TOKEN") });

function api(method: string, json: unknown, what: string) {
  return http(`${API}/${method}`, { method: "POST", headers: { ...auth(), "connect-protocol-version": "1" }, json }, what);
}

class GatewayError extends Error {
  status: number;
  constructor(status: number) {
    super(`namespace gateway: HTTP ${status}`);
    this.status = status;
  }
}

class Gateway extends Duplex {
  private socket: Socket;
  private pending: Buffer = Buffer.alloc(0);
  private users = 0;

  constructor(socket: Socket, head: Buffer) {
    super();
    this.socket = socket;
    this.on("error", () => {}); // the calls in progress report it
    socket.setNoDelay(true);
    socket.unref();
    socket.on("data", (d: Buffer) => this.receive(d));
    socket.on("error", (e) => this.destroy(e));
    socket.on("close", () => this.destroy());
    if (head.length) this.receive(head);
  }

  async during<T>(work: () => Promise<T>): Promise<T> {
    if (this.users++ === 0) this.socket.ref();
    try {
      return await work();
    } finally {
      if (--this.users === 0) this.socket.unref();
    }
  }

  private receive(data: Buffer) {
    let b = this.pending.length ? Buffer.concat([this.pending, data]) : data;
    while (b.length >= 2) {
      const short = b[1] & 127;
      const start = short === 127 ? 10 : short === 126 ? 4 : 2;
      if (b.length < start) break;
      const size = short === 127 ? Number(b.readBigUInt64BE(2)) : short === 126 ? b.readUInt16BE(2) : short;
      if (b.length < start + size) break;
      const body = b.subarray(start, start + size);
      const op = b[0] & 15;
      if (op <= 2) {
        if (size && !this.push(body)) this.socket.pause();
      } else if (op === 8) return void this.destroy();
      else if (op === 9) this.send(10, body);
      b = b.subarray(start + size);
    }
    this.pending = b;
  }

  private send(op: number, data: Buffer, done?: (e?: Error | null) => void) {
    const n = data.length;
    const start = n < 126 ? 2 : n < 65536 ? 4 : 10;
    const out = Buffer.allocUnsafe(start + 4 + n);
    out[0] = 128 | op;
    out[1] = 128 | (n < 126 ? n : n < 65536 ? 126 : 127);
    if (start === 4) out.writeUInt16BE(n, 2);
    if (start === 10) out.writeBigUInt64BE(BigInt(n), 2);
    const mask = randomBytes(4);
    mask.copy(out, start);
    for (let i = 0; i < n; i++) out[start + 4 + i] = data[i] ^ mask[i & 3];
    this.socket.write(out, done);
  }

  _read() { this.socket.resume(); }
  _write(chunk: Buffer, _: string, done: (e?: Error | null) => void) { this.send(2, chunk, done); }
  _final(done: () => void) { this.send(8, Buffer.from([3, 232]), () => done()); }
  _destroy(e: Error | null, done: (e?: Error | null) => void) {
    this.socket.destroy();
    done(e);
  }
}

function openGateway(domain: string, instance: string, name: "agent" | "ssh", timeoutMs: number): Promise<Gateway> {
  return new Promise((resolve, reject) => {
    const req = request(`https://gate.${domain}/${encodeURIComponent(instance)}/hsvc.unixsocket?name=${name}`, {
      agent: false,
      timeout: timeoutMs,
      headers: {
        ...auth(),
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
      },
    });
    req.on("upgrade", (_res, socket, head) => {
      socket.setTimeout(0);
      resolve(new Gateway(socket as Socket, head));
    });
    req.on("response", (res) => {
      res.resume();
      reject(new GatewayError(res.statusCode ?? 0));
    });
    req.on("timeout", () => req.destroy(new Error("namespace gateway: timed out")));
    req.on("error", reject);
    req.end();
  });
}

/** The gateway may not know a new Devbox yet. */
async function withRetry<T>(deadline: number, attempt: (msLeft: number) => Promise<T>): Promise<T> {
  for (let wait = 500; ; wait = Math.min(wait * 2, 5000)) {
    try {
      return await attempt(deadline - Date.now());
    } catch (e) {
      if (e instanceof GatewayError && (e.status === 401 || e.status === 403)) throw e;
      if (Date.now() + wait >= deadline) throw e;
      await sleep(wait);
    }
  }
}

function varint(n: number): Buffer {
  const out: number[] = [];
  for (; n >= 128; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  out.push(n);
  return Buffer.from(out);
}

function pb(...fields: [number, string | Uint8Array][]): Buffer {
  return Buffer.concat(fields.flatMap(([field, v]) => {
    const bytes = typeof v === "string" ? Buffer.from(v) : v;
    return [varint(field * 8 + 2), varint(bytes.length), bytes];
  }));
}

function unpb(b: Buffer): Map<number, bigint | Buffer> {
  const fields = new Map<number, bigint | Buffer>();
  let i = 0;
  const int = () => {
    let n = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = b[i++];
      if (byte === undefined) throw new Error("namespace: truncated protobuf message");
      n |= BigInt(byte & 127) << shift;
      if (byte < 128) return n;
    }
  };
  while (i < b.length) {
    const tag = Number(int());
    const wire = tag & 7;
    if (wire === 0) fields.set(tag >> 3, int());
    else {
      const len = wire === 2 ? Number(int()) : wire === 1 ? 8 : wire === 5 ? 4 : NaN;
      if (Number.isNaN(len)) throw new Error(`namespace: unexpected protobuf wire type ${wire}`);
      fields.set(tag >> 3, b.subarray(i, (i += len)));
    }
  }
  return fields;
}

interface Agent {
  gateway: Gateway;
  session: ClientHttp2Session;
  shell: string;
}

function call(a: Agent, method: string, message: Buffer, timeoutMs: number, onMessage: (m: Map<number, bigint | Buffer>) => void) {
  return a.gateway.during(() => new Promise<void>((resolve, reject) => {
    const what = `namespace ${method}`;
    const req = a.session.request({
      ":method": "POST",
      ":path": `/namespace.private.devbox.wire.v1beta.AgentService/${method}`,
      "content-type": "application/grpc+proto",
      te: "trailers",
      "grpc-timeout": `${Math.ceil(timeoutMs)}m`,
      "grpc-accept-encoding": "gzip,br",
    });
    let status: string | undefined;
    let why = "";
    let encoding = "";
    const onHeaders = (h: Record<string, unknown>) => {
      if (h["grpc-encoding"]) encoding = String(h["grpc-encoding"]);
      if (h["grpc-status"] !== undefined) {
        status = String(h["grpc-status"]);
        why = decodeURIComponent(String(h["grpc-message"] ?? ""));
      } else if (h[":status"] !== undefined && h[":status"] !== 200) why = `HTTP ${h[":status"]}`;
    };
    let parts: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      reject(new Error(`${what}: timed out after ${timeoutMs} ms`));
      req.close(constants.NGHTTP2_CANCEL);
    }, timeoutMs);
    req.on("response", onHeaders).on("trailers", onHeaders);
    req.on("data", (d: Buffer) => {
      parts.push(d);
      size += d.length;
      try {
        while (size >= 5) {
          if (parts[0].length < 5) parts = [Buffer.concat(parts)];
          const len = parts[0].readUInt32BE(1) + 5;
          if (size < len) break;
          const all = parts.length > 1 ? Buffer.concat(parts) : parts[0];
          const body = all.subarray(5, len);
          onMessage(unpb(!(all[0] & 1) ? body : encoding === "br" ? brotliDecompressSync(body) : gunzipSync(body)));
          parts = [all.subarray(len)];
          size -= len;
        }
      } catch (e) {
        reject(e);
        req.close(constants.NGHTTP2_CANCEL);
      }
    });
    req.on("error", (e) => reject(new Error(`${what}: ${e.message}`)));
    req.on("close", () => {
      clearTimeout(timer);
      if (status === "0") resolve();
      else reject(new Error(`${what}: ${status ? `gRPC ${status} ` : ""}${why || "connection closed"}`.slice(0, 400)));
    });
    const head = Buffer.alloc(5);
    head.writeUInt32BE(message.length, 1);
    req.end(Buffer.concat([head, message]));
  }));
}

const shellCommand = (a: Agent, script: string) => pb([1, pb([2, a.shell], [3, "-lc"], [3, script])]);

// Only what the SDK's SSH library negotiates: curve25519, aes128-gcm, ed25519.

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const str = (v: string | Uint8Array) => {
  const b = typeof v === "string" ? Buffer.from(v) : v;
  return Buffer.concat([u32(b.length), b]);
};
const sha256 = (...b: Uint8Array[]) => createHash("sha256").update(Buffer.concat(b)).digest();

class Reader {
  at: number;
  b: Buffer;
  constructor(b: Buffer, at = 0) {
    this.b = b;
    this.at = at;
  }
  u32() { return this.b.readUInt32BE((this.at += 4) - 4); }
  u64() { return Number(this.b.readBigUInt64BE((this.at += 8) - 8)); }
  str() {
    const n = this.u32();
    return this.b.subarray(this.at, (this.at += n));
  }
  get more() { return this.at < this.b.length; }
}

function readKey(text: string): { key: KeyObject; pub: Buffer } {
  if (!text.includes("OPENSSH PRIVATE KEY")) {
    const key = createPrivateKey(text);
    if (key.asymmetricKeyType !== "ed25519") throw new Error(`namespace ssh: unexpected key type ${key.asymmetricKeyType}`);
    return { key, pub: Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url") };
  }
  const r = new Reader(Buffer.from(text.replace(/-----[^-]+-----|\s/g, ""), "base64"), "openssh-key-v1\0".length);
  if (r.str().toString() !== "none") throw new Error("namespace ssh: the key is encrypted");
  r.str(); // key derivation: none
  r.str();
  r.u32();
  r.str(); // public key
  const secret = new Reader(r.str(), 8);
  const type = secret.str().toString();
  if (type !== "ssh-ed25519") throw new Error(`namespace ssh: unexpected key type ${type}`);
  const pub = secret.str();
  const seed = secret.str().subarray(0, 32);
  const jwk = { kty: "OKP", crv: "Ed25519", d: seed.toString("base64url"), x: pub.toString("base64url") };
  return { key: createPrivateKey({ key: jwk, format: "jwk" }), pub };
}

const WINDOW = 2 << 20;
const chunkFor = (openSsh: boolean) => (openSsh ? 256 * 1024 : 34_000) - 2048;

class SftpError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(`namespace sftp: ${message || `status ${code}`}`);
    this.code = code;
  }
}

class Sftp {
  gateway: Gateway;
  private inbox: Buffer = Buffer.alloc(0);
  private identity = "";
  private packets: Buffer[] = [];
  private waiting?: { resolve: (p: Buffer) => void; reject: (e: Error) => void };
  private failed?: Error;
  private seal?: { key: Buffer; iv: Buffer };
  private open?: { key: Buffer; iv: Buffer };
  private held = false;
  private channel?: { id: number; canSend: number; maxPacket: number; received: number };
  private outbox: Buffer[] = [];
  private stream: Buffer[] = [];
  private streamSize = 0;
  private replies = new Map<number, { resolve: (r: Buffer) => void; reject: (e: Error) => void }>();
  private nextId = 0;
  private maxRead = 0;
  private maxWrite = 0;

  private constructor(gateway: Gateway) {
    this.gateway = gateway;
    gateway.on("data", (d: Buffer) => {
      try {
        this.receive(d);
      } catch (e) {
        this.fail(e as Error);
      }
    });
    gateway.on("close", () => this.fail(new Error("namespace ssh: connection closed")));
  }

  static async connect(gateway: Gateway, user: string, privateKey: string): Promise<Sftp> {
    const s = new Sftp(gateway);
    await s.handshake(user, privateKey);
    const alive = setInterval(() => s.sendPacket(Buffer.concat([Buffer.from([80]), str("keepalive@openssh.com"), Buffer.from([1])])), 15_000);
    alive.unref();
    gateway.once("close", () => clearInterval(alive));
    return s;
  }

  private fail(e: Error) {
    if (this.failed) return;
    this.failed = e;
    this.waiting?.reject(e);
    for (const r of this.replies.values()) r.reject(e);
    this.replies.clear();
    this.gateway.destroy();
  }

  private static nextIv(k: { iv: Buffer }) {
    const iv = Buffer.from(k.iv);
    k.iv.writeBigUInt64BE(BigInt.asUintN(64, k.iv.readBigUInt64BE(4) + 1n), 4);
    return iv;
  }

  private sendPacket(payload: Buffer) {
    if (this.failed) return;
    const block = this.seal ? 16 : 8;
    let pad = block - (((this.seal ? 1 : 5) + payload.length) % block);
    if (pad < 4) pad += block;
    const len = u32(1 + payload.length + pad);
    const body = Buffer.concat([Buffer.from([pad]), payload, randomBytes(pad)]);
    if (!this.seal) return void this.gateway.write(Buffer.concat([len, body]));
    const c = createCipheriv("aes-128-gcm", this.seal.key, Sftp.nextIv(this.seal)).setAAD(len);
    this.gateway.write(Buffer.concat([len, c.update(body), c.final(), c.getAuthTag()]));
  }

  private receive(d: Buffer) {
    this.inbox = this.inbox.length ? Buffer.concat([this.inbox, d]) : d;
    while (!this.identity) {
      const nl = this.inbox.indexOf(10);
      if (nl < 0) return;
      const line = this.inbox.subarray(0, nl).toString("latin1").trimEnd();
      this.inbox = this.inbox.subarray(nl + 1);
      if (line.startsWith("SSH-")) {
        this.identity = line;
        this.deliver(Buffer.from([0]));
      }
    }
    while (!this.held && this.inbox.length >= 4) {
      const len = this.inbox.readUInt32BE(0);
      const total = 4 + len + (this.open ? 16 : 0);
      if (len > 1 << 20) throw new Error("namespace ssh: malformed packet");
      if (this.inbox.length < total) return;
      let body = this.inbox.subarray(4, 4 + len);
      if (this.open) {
        const c = createDecipheriv("aes-128-gcm", this.open.key, Sftp.nextIv(this.open)).setAAD(this.inbox.subarray(0, 4)).setAuthTag(this.inbox.subarray(4 + len, total));
        body = Buffer.concat([c.update(body), c.final()]);
      }
      this.inbox = this.inbox.subarray(total);
      this.packet(body.subarray(1, len - body[0]));
    }
  }

  private packet(p: Buffer) {
    const r = new Reader(p, 1);
    switch (p[0]) {
      case 1: // disconnect
        r.u32();
        throw new Error(`namespace ssh: disconnected: ${r.str().toString().slice(0, 200)}`);
      case 2: case 4: case 7: case 53: case 81: case 82: // ignore, debug, extensions, banner, keepalive answers
        return;
      case 20:
        if (this.channel) throw new Error("namespace ssh: the server asked for new keys, which is not supported");
        return this.deliver(p);
      case 21: // new keys
        this.held = true;
        return this.deliver(p);
      case 80: // global request
        r.str();
        if (p[r.at]) this.sendPacket(Buffer.from([82]));
        return;
      case 93: // window adjust
        r.u32();
        this.channel!.canSend += r.u32();
        return this.flush();
      case 94: { // data
        r.u32();
        const data = r.str();
        const c = this.channel!;
        if ((c.received += data.length) >= WINDOW / 2) {
          this.sendPacket(Buffer.concat([Buffer.from([93]), u32(c.id), u32(c.received)]));
          c.received = 0;
        }
        return this.reply(data);
      }
      case 95: case 98: // stderr, exit status
        return;
      case 96: case 97: // end of file, close
        throw new Error("namespace ssh: the file channel was closed");
      default:
        this.deliver(p);
    }
  }

  private deliver(p: Buffer) {
    if (!this.waiting) return void this.packets.push(p);
    const w = this.waiting;
    this.waiting = undefined;
    w.resolve(p);
  }

  private async next(...types: number[]): Promise<Buffer> {
    const p = this.packets.shift() ?? await new Promise<Buffer>((resolve, reject) => {
      if (this.failed) reject(this.failed);
      else this.waiting = { resolve, reject };
    });
    if (!types.includes(p[0])) throw new Error(`namespace ssh: got message ${p[0]} instead of ${types}`);
    return p;
  }

  private async handshake(user: string, privateKey: string) {
    const me = "SSH-2.0-sbx";
    this.gateway.write(me + "\r\n");
    await this.next(0);
    const lists = ["curve25519-sha256,curve25519-sha256@libssh.org", "ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256",
      "aes128-gcm@openssh.com", "aes128-gcm@openssh.com", "hmac-sha2-256", "hmac-sha2-256", "none", "none", "", ""];
    const ours = Buffer.concat([Buffer.from([20]), randomBytes(16), ...lists.map(str), Buffer.alloc(5)]);
    this.sendPacket(ours);
    const theirs = await this.next(20);

    const { publicKey, privateKey: secret } = generateKeyPairSync("x25519");
    const mine = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
    this.sendPacket(Buffer.concat([Buffer.from([30]), str(mine)]));
    const r = new Reader(await this.next(31), 1);
    // The host key isn't checked, same as the SDK.
    const hostKey = r.str();
    const their = r.str();
    let k = diffieHellman({ privateKey: secret, publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: their.toString("base64url") }, format: "jwk" }) });
    while (k.length > 1 && k[0] === 0) k = k.subarray(1);
    const shared = str(k[0] & 128 ? Buffer.concat([Buffer.alloc(1), k]) : k);
    const id = sha256(str(me), str(this.identity), str(ours), str(theirs), str(hostKey), str(mine), str(their), shared);
    const derive = (letter: string, n: number) => Buffer.from(sha256(shared, id, Buffer.from(letter), id).subarray(0, n));
    this.sendPacket(Buffer.from([21]));
    this.seal = { key: derive("C", 16), iv: derive("A", 12) };
    await this.next(21);
    this.open = { key: derive("D", 16), iv: derive("B", 12) };
    this.held = false;
    this.receive(Buffer.alloc(0));

    this.sendPacket(Buffer.concat([Buffer.from([5]), str("ssh-userauth")]));
    await this.next(6);
    const ask = Buffer.concat([Buffer.from([50]), str(user), str("ssh-connection")]);
    this.sendPacket(Buffer.concat([ask, str("none")]));
    if ((await this.next(51, 52))[0] !== 52) {
      const { key, pub } = readKey(privateKey);
      const blob = Buffer.concat([str("ssh-ed25519"), str(pub)]);
      const offer = (signed: number) => Buffer.concat([ask, str("publickey"), Buffer.from([signed]), str("ssh-ed25519"), str(blob)]);
      this.sendPacket(offer(0));
      if ((await this.next(51, 60))[0] !== 60) throw new Error("namespace ssh: the key was refused");
      const signature = sign(null, Buffer.concat([str(id), offer(1)]), key);
      this.sendPacket(Buffer.concat([offer(1), str(Buffer.concat([str("ssh-ed25519"), str(signature)]))]));
      if ((await this.next(51, 52))[0] !== 52) throw new Error("namespace ssh: the key was refused");
    }

    this.sendPacket(Buffer.concat([Buffer.from([90]), str("session"), u32(0), u32(WINDOW), u32(32 * 1024)]));
    const c = new Reader(await this.next(91), 5);
    this.channel = { id: c.u32(), canSend: c.u32(), maxPacket: c.u32(), received: 0 };
    this.sendPacket(Buffer.concat([Buffer.from([98]), u32(this.channel.id), str("subsystem"), Buffer.from([1]), str("sftp")]));
    await this.next(99);

    const version = new Reader(await this.request(1, u32(3), true), 5);
    const extensions = new Map<string, string>();
    while (version.more) extensions.set(version.str().toString(), version.str().toString());
    this.maxRead = this.maxWrite = chunkFor(/^SSH-2\.0-OpenSSH/.test(this.identity));
    if (extensions.get("limits@openssh.com") === "1") {
      const l = new Reader(await this.request(200, str("limits@openssh.com")), 5);
      l.u64(); // longest packet
      this.maxRead = l.u64() || this.maxRead;
      this.maxWrite = l.u64() || this.maxWrite;
    }
  }

  private flush() {
    const c = this.channel!;
    while (this.outbox.length && c.canSend > 0) {
      const all = this.outbox[0];
      const n = Math.min(all.length, c.canSend, c.maxPacket);
      this.sendPacket(Buffer.concat([Buffer.from([94]), u32(c.id), str(all.subarray(0, n))]));
      c.canSend -= n;
      if (n === all.length) this.outbox.shift();
      else this.outbox[0] = all.subarray(n);
    }
  }

  private request(type: number, body: Buffer, first = false): Promise<Buffer> {
    const id = first ? -1 : this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.failed) return reject(this.failed);
      this.replies.set(id, { resolve, reject });
      const m = Buffer.concat([Buffer.from([type]), first ? Buffer.alloc(0) : u32(id), body]);
      this.outbox.push(str(m));
      this.flush();
    });
  }

  private reply(data: Buffer) {
    this.stream.push(data);
    this.streamSize += data.length;
    while (this.streamSize >= 4) {
      if (this.stream[0].length < 4) this.stream = [Buffer.concat(this.stream)];
      const total = this.stream[0].readUInt32BE(0) + 4;
      if (this.streamSize < total) return;
      const all = this.stream.length > 1 ? Buffer.concat(this.stream) : this.stream[0];
      this.stream = [all.subarray(total)];
      this.streamSize -= total;
      const m = all.subarray(4, total);
      const id = m[0] === 2 ? -1 : m.readUInt32BE(1);
      const r = this.replies.get(id);
      this.replies.delete(id);
      if (m[0] === 101) { // status
        const s = new Reader(m, 5);
        const code = s.u32();
        if (code !== 0) {
          r?.reject(new SftpError(code, s.more ? s.str().toString() : ""));
          continue;
        }
      }
      r?.resolve(m);
    }
  }

  private async openFile(path: string, flags: number, mode?: number) {
    const attributes = mode === undefined ? u32(0) : Buffer.concat([u32(4), u32(mode)]);
    return str(new Reader(await this.request(3, Buffer.concat([str(path), u32(flags), attributes])), 5).str());
  }

  write(path: string, data: Buffer, mode?: number) {
    return this.gateway.during(async () => {
      const file = await this.openFile(path, 2 | 8 | 16, mode); // write, create, truncate
      try {
        for (let at = 0; at < data.length; at += this.maxWrite) {
          await this.request(6, Buffer.concat([file, u64(at), str(data.subarray(at, at + this.maxWrite))]));
        }
      } finally {
        await this.request(4, file);
      }
    });
  }

  read(path: string) {
    return this.gateway.during(async () => {
      let file: Buffer;
      try {
        file = await this.openFile(path, 1);
      } catch (e) {
        if (e instanceof SftpError && e.code === 2) return null;
        throw e;
      }
      try {
        const st = new Reader(await this.request(8, file), 5);
        const size = st.u32() & 1 ? st.u64() : 0;
        const chunks: Buffer[] = [];
        for (let at = 0; size === 0 || at < size; ) { // size 0: /proc and the like
          const n = size === 0 ? 8192 : Math.min(size - at, this.maxRead);
          const answer = await this.request(5, Buffer.concat([file, u64(at), u32(n)])).catch((e) => {
            if (e instanceof SftpError && e.code === 1) return null; // end of file
            throw e;
          });
          if (!answer) break;
          const data = new Reader(answer, 5).str();
          chunks.push(data);
          at += data.length;
        }
        return Buffer.concat(chunks);
      } finally {
        await this.request(4, file);
      }
    });
  }
}

interface Links {
  agent?: Promise<Agent>;
  files?: Promise<Sftp>;
}
const links = new WeakMap<Handle, Links>();

function link<K extends keyof Links>(h: Handle, kind: K, open: () => Promise<{ gateway: Gateway }>): NonNullable<Links[K]> {
  let l = links.get(h);
  if (!l) links.set(h, (l = {}));
  if (!l[kind]) {
    const made = open();
    l[kind] = made as Links[K];
    const forget = () => { if (l[kind] === (made as unknown)) l[kind] = undefined; };
    made.then((c) => (c.gateway.destroyed ? forget() : c.gateway.once("close", forget)), forget);
  }
  return l[kind] as NonNullable<Links[K]>;
}

async function activate(h: Handle, withSshKey: boolean) {
  const r = await http(`${API}/Activate`, {
    method: "POST",
    headers: { ...auth(), "connect-protocol-version": "1" },
    json: { idOrName: h.id, waitForReadiness: true, ...(withSshKey && { includeSshCredentials: true }) },
    signal: AbortSignal.timeout(CONNECT_MS),
  }, "namespace activate");
  const domain = r.instanceMetadataSummary?.ingressDomain;
  if (!r.instanceId || !domain) throw new Error("namespace activate: no address in the answer");
  return { r, instance: r.instanceId as string, domain: domain as string };
}

const agent = (h: Handle) => link(h, "agent", async () => {
  const deadline = Date.now() + CONNECT_MS;
  const { r, instance, domain } = await activate(h, false);
  const gateway = await withRetry(deadline, (left) => openGateway(domain, instance, "agent", left));
  const session = connect("http://devbox-agent", { createConnection: () => gateway });
  session.on("error", () => gateway.destroy()).on("close", () => gateway.destroy());
  return { gateway, session, shell: r.devbox?.spec?.shell || "/bin/sh" } satisfies Agent;
});

const files = (h: Handle) => link(h, "files", async () => {
  const deadline = Date.now() + CONNECT_MS;
  const { r, instance, domain } = await activate(h, true);
  const user = r.devbox?.mainUser || r.devbox?.spec?.remoteUser || "root";
  const key = Buffer.from(r.privateSshKey ?? "", "base64").toString("utf8");
  return withRetry(deadline, async (left) => {
    const gateway = await openGateway(domain, instance, "ssh", left);
    return gateway.during(() => Sftp.connect(gateway, user, key)).catch((e) => {
      gateway.destroy();
      throw e;
    });
  });
});

function disconnect(h: Handle) {
  const l = links.get(h);
  links.delete(h);
  for (const c of [l?.agent, l?.files]) c?.then((x) => x.gateway.destroy(), () => {});
}

export const namespace: Adapter = {
  name: "namespace",
  size: "4 vCPU / 8 GB",

  async create(label) {
    const name = uniqueName(label);
    const r = await api("Create", {
      name,
      imageName: "builtin:default",
      instanceShape: { virtualCpu: 4, memoryMegabytes: 8192, machineArch: "amd64", os: "linux" }, // size S
      site: "iad",
      activate: true,
      // The default is 15 min without use.
      busyEnsureMinimumDuration: "3600s",
    }, "namespace create");
    return { id: r.devbox.id, name: r.devbox.name };
  },

  async exec(h, command, timeoutSec = 120) {
    const a = await agent(h);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let result: Map<number, bigint | Buffer> | undefined;
    await call(a, "RunExec", shellCommand(a, command), timeoutSec * 1000, (m) => {
      if (m.has(2)) out.push(m.get(2) as Buffer);
      if (m.has(3)) err.push(m.get(3) as Buffer);
      if (m.has(4)) result = unpb(m.get(4) as Buffer);
    });
    if (!result) throw new Error("namespace exec: ended without an exit code");
    return {
      exitCode: Number(BigInt.asIntN(32, (result.get(3) as bigint | undefined) ?? 0n)),
      stdout: Buffer.concat(out).toString("utf8"),
      stderr: Buffer.concat(err).toString("utf8"),
    };
  },

  async spawnDetached(h, command) {
    const a = await agent(h);
    let id = "";
    await call(a, "StartExec", shellCommand(a, command), 30_000, (m) => { id = String(m.get(1) ?? ""); });
    if (!id) throw new Error("namespace spawn: no execution was started");
  },

  async writeFile(h, path, data, mode) {
    await (await files(h)).write(path, Buffer.from(data.buffer, data.byteOffset, data.byteLength), mode);
  },

  async readFile(h, path) {
    const data = await (await files(h)).read(path);
    return data && new Uint8Array(data);
  },

  async status(h) {
    const r = await api("Fetch", { id: h.id, returnActivatedInstance: true }, "namespace fetch");
    return { state: r.instanceId ? "running" : "stopped", region: r.devbox.site };
  },

  async stop(h) {
    await api("Stop", { name: h.name }, "namespace stop");
    disconnect(h);
  },

  // Using a stopped Devbox starts it.
  async resume(h) {
    await agent(h);
  },

  async destroy(h) {
    await api("Expire", { name: h.name }, "namespace delete");
    disconnect(h);
  },
};
