import type { Usage } from "../results.ts";

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface Handle {
  id: string;
  [k: string]: unknown;
}

/** Calls the provider's HTTP API directly: no CLIs, no SDKs. */
export interface Adapter {
  name: string;
  size: string;
  /** May return while it is still booting. Should live at least an hour. */
  create(label: string): Promise<Handle>;
  /** Must not wake the sandbox. */
  status(h: Handle): Promise<{ state: string; region?: string }>;
  /** Keeps the disk. Returns once stopped. */
  stop(h: Handle): Promise<void>;
  resume(h: Handle): Promise<void>;
  /** Keeps memory. The next request wakes it. */
  sleepNow?(h: Handle): Promise<void>;
  exec(h: Handle, command: string, timeoutSec?: number): Promise<ExecResult>;
  spawnDetached(h: Handle, command: string): Promise<void>;
  writeFile(h: Handle, path: string, data: Uint8Array, mode?: number): Promise<void>;
  /** null if the file doesn't exist. */
  readFile(h: Handle, path: string): Promise<Uint8Array | null>;
  destroy(h: Handle): Promise<void>;
  /** For providers that charge by use: what they billed in this time. Works on a deleted sandbox, a few minutes later. */
  usage?(h: Handle, from: Date, to: Date): Promise<Usage | undefined>;
}

export class Unsupported extends Error {}
