import type { BenchData, BoardData } from "../lib/data.ts";

export type P = BoardData["providers"][number];
export interface Sel { bench: string; steps: string[]; by?: string }

const short: Record<string, string> = { job: "Overall", idle: "Resume", session: "Vue build + tests" };
export const name = (b: BenchData) => short[b.id] ?? b.label;
export const mainLabel = (b: BenchData) => (b.id === "shell" ? "Inside the sandbox" : b.main.label);

const whole = (s: string) => s.replace(/(\d) (?=(ms|s|GB|GiB|vCPU)\b)/g, "$1\u00a0");

export function Fact({ v }: { v: string | boolean | null | undefined }) {
  if (v === true) return <span class="yes"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 13 5 5L20 6" /></svg>yes</span>;
  if (v === false) return <span class="no">no</span>;
  return v ? <span>{whole(v)}</span> : <span class="no">unknown</span>;
}

export function Facts({ p, data }: { p: P; data: BoardData }) {
  const price = data.benches.find((b) => b.price)?.price?.[p.id];
  return (
    <div class="facts">
      <dl>
        {data.facts.map((f) => <div key={f.label}><dt>{f.label}</dt><dd><Fact v={f.values[p.id]} /></dd></div>)}
        {price && <div><dt>Monthly minimum</dt><dd><Fact v={price.monthly ? `$${price.monthly}` : "none"} /></dd></div>}
        {price && <div><dt>Cost while stopped</dt><dd><Fact v={price.stopped} /></dd></div>}
      </dl>
      {data.problems[p.id].map((t) => <p key={t}>{t}</p>)}
      <p class="to"><a href={p.url}>Website</a>{price?.source && <a href={price.source}>Pricing</a>}</p>
    </div>
  );
}

export function Logo({ p }: { p: P }) {
  return <span class="logo" aria-hidden="true">{p.logo ? <img src={p.logo} alt="" /> : p.name[0].toUpperCase()}</span>;
}
