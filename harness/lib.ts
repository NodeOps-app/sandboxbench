import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dirname, "..");

export function loadEnv(): void {
  let text = "";
  try {
    text = readFileSync(join(ROOT, ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, "$2");
    if (value && !process.env[m[1]]) process.env[m[1]] = value;
  }
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: add it to .env`);
  return v;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const now = () => performance.now();
export const since = (t0: number) => Math.round((now() - t0) * 10) / 10;

export type Log = (message: string) => void;
export const logger = (name: string): Log => (message) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${name}: ${message}`);

export const uniqueName = (label: string) => `sbx-${label}-${Math.random().toString(36).slice(2, 8)}`.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export class HttpError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, what: string) {
    super(`${what}: HTTP ${status} ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

export async function http(url: string, init: RequestInit & { json?: unknown } = {}, what = url): Promise<any> {
  const headers = new Headers(init.headers);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const res = await fetch(url, { ...init, headers, body });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, text, what);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
