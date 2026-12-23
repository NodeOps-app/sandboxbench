import type { BenchData, BoardData, MeasureData, Missing } from "./data.ts";
import { GOLD, PLAIN, type Pile } from "./sand.ts";

export interface Pick {
  bench: BenchData;
  steps: string[];
  by?: string;
}
export interface Lane {
  id: string;
  value: number | null;
  parts: { label: string; color: number; v: number }[];
  missing?: Missing;
}
export interface Plan {
  measure: MeasureData;
  lanes: Lane[];
  order: string[];
  best: string[];
  max: number;
  timed: boolean;
}

const secs = (m: MeasureData) => m.lap || m.unit === "s";
export function fmt(v: number | null | undefined, m: MeasureData): string {
  if (v == null || !Number.isFinite(v)) return "–";
  const digits = v !== 0 && Math.abs(v) < 0.5 * 10 ** -m.digits ? m.digits + 1 : m.digits;
  const n = v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return m.unit === "$" ? `$${n}` : m.unit === "%" ? `${n}%` : n;
}
export const unitOf = (m: MeasureData) => (secs(m) ? "s" : ["$", "%", "p5 ÷ p50"].includes(m.unit) ? "" : m.unit);
export const say = (v: number | null | undefined, m: MeasureData) => (v == null ? "no result" : `${fmt(v, m)}${unitOf(m) && ` ${unitOf(m)}`}`);

export function rankOf(plan: Plan, id: string): number | null {
  const at = (x: string) => plan.lanes.find((l) => l.id === x)!.value;
  const v = at(id);
  if (v === null) return null;
  const same = fmt(v, plan.measure);
  return 1 + plan.order.findIndex((x) => fmt(at(x), plan.measure) === same);
}

export function planFor({ bench, steps, by }: Pick, providers: BoardData["providers"]): Plan {
  const single = by ? bench.more.find((m) => m.key === by) : undefined;
  const all = bench.steps ?? [];
  const parts = single ? [] : all.filter((s) => !steps.length || steps.includes(s.key));
  const measure = single ?? bench.main;
  const lanes = providers.map((p): Lane => {
    const v = bench.values[p.id];
    if (!parts.length) return { id: p.id, value: v[measure.key], parts: [], missing: bench.missing?.[p.id]?.[measure.key] };
    const segs = parts.map((s) => ({ label: s.label, color: all.indexOf(s) + 1, v: v[s.key] }));
    const gap = segs.findIndex((s) => s.v === null);
    if (gap >= 0) return { id: p.id, value: null, parts: [], missing: bench.missing?.[p.id]?.[parts[gap].key] };
    const sum = segs.reduce((a, s) => a + s.v!, 0);
    // A median of whole runs can differ a little from the sum of its parts' medians.
    const total = parts.length === all.length ? v[measure.key] : sum;
    if (total === null) return { id: p.id, value: null, parts: [], missing: bench.missing?.[p.id]?.[measure.key] };
    return { id: p.id, value: total, parts: segs.map((s) => ({ ...s, v: (s.v! * total) / sum })) };
  });
  const sign = measure.better === "high" ? -1 : 1;
  const ranked = [...lanes].sort((a, b) => (a.value === null ? 1 : 0) - (b.value === null ? 1 : 0) || sign * ((a.value ?? 0) - (b.value ?? 0)));
  const top = ranked[0]?.value ?? null;
  return {
    measure,
    lanes,
    order: ranked.map((l) => l.id),
    best: top === null ? [] : ranked.filter((l) => fmt(l.value, measure) === fmt(top, measure)).map((l) => l.id),
    max: Math.max(1e-9, ...lanes.map((l) => l.value ?? 0)),
    timed: secs(measure),
  };
}

const NICE = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
export function grainFor(max: number, cells: number): number {
  const raw = max / cells;
  const p = 10 ** Math.floor(Math.log10(raw));
  return NICE.find((n) => n * p >= raw * 0.9999)! * p;
}
const POUR = 5;
export const replaySpeed = (plan: Plan) => plan.max / POUR;

export interface Watch {
  onStep(id: string, label: string): void;
  onDone(id: string): void;
  onEnd(): void;
  onTime(t: number): void;
  onRest(id: string, row: number): void;
}

export class Race {
  piles = new Map<string, Pile>();
  t = 0;
  private pace = 1;
  /** Cells per second. */
  private fall = 360;
  grain = 1;
  private plan?: Plan;
  private state: "idle" | "pouring" | "sliding" = "idle";
  private from = new Map<string, number>();
  private since = 0;
  private done = new Set<string>();
  private step = new Map<string, number>();
  private raf = 0;
  private last = 0;
  private owed = 0;

  private watch: Watch;

  constructor(watch: Watch) {
    this.watch = watch;
  }

  /** A slow pour gets a thinner, slower stream. */
  set speed(x: number) {
    this.pace = x;
    const rate = x / this.grain;
    this.fall = Math.max(110, Math.min(360, rate * 2.5));
    for (const p of this.piles.values()) {
      p.roll = Math.max(1, Math.min(7, Math.round(rate / 150)));
      p.nozzle = Math.max(1, Math.min(Math.round(p.w / 7) + 1, Math.ceil((rate / this.fall) * 1.5)));
    }
  }
  get speed() {
    return this.pace;
  }

  show(plan: Plan, instant = false) {
    this.setPlan(plan);
    this.t = plan.max;
    for (const l of plan.lanes) this.done.add(l.id);
    for (const [id, p] of this.piles) this.from.set(id, p.size);
    this.since = instant ? -Infinity : performance.now();
    this.state = "sliding";
    this.run();
  }

  start(plan: Plan, speed: number) {
    for (const p of this.piles.values()) p.empty();
    this.setPlan(plan);
    this.speed = speed;
    this.t = 0;
    this.done.clear();
    this.step.clear();
    this.state = "pouring";
    this.run();
  }

  refit() {
    if (!this.plan) return;
    this.setPlan(this.plan);
    if (this.state !== "pouring") return this.show(this.plan, true);
    for (const l of this.plan.lanes) this.lay(l, this.grains(l, this.t));
    this.run();
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  wake() {
    this.run();
  }

  private setPlan(plan: Plan) {
    this.plan = plan;
    const cells = Math.min(...[...this.piles.values()].map((p) => p.w * Math.floor(p.floor * 0.86)));
    this.grain = grainFor(plan.max, Math.max(1, cells));
    this.speed = this.pace;
    for (const l of plan.lanes) {
      const p = this.piles.get(l.id);
      if (!p) continue;
      const ends: [number, number][] = [];
      let at = 0;
      for (const s of l.parts) ends.push([(at += s.v) / this.grain, s.color]);
      p.colorAt = ends.length ? (n) => (ends.find(([end]) => n < end) ?? ends.at(-1)!)[1] : () => PLAIN;
    }
  }

  private lay(l: Lane, n: number) {
    const p = this.piles.get(l.id);
    if (!p) return;
    if (this.done.has(l.id) && this.plan!.best.includes(l.id) && !l.parts.length) p.colorAt = () => GOLD;
    p.fill(n);
    p.draw();
    this.watch.onRest(l.id, p.top());
  }

  private grains(l: Lane, t: number) {
    return l.value === null ? 0 : Math.max(t > 0 ? 1 : 0, Math.round(Math.min(t, l.value) / this.grain));
  }

  private gild(id: string, p: Pile) {
    const l = this.plan!.lanes.find((x) => x.id === id)!;
    if (this.plan!.best.includes(id) && !l.parts.length) p.gild(GOLD);
  }

  private run() {
    if (this.raf) return;
    this.last = performance.now();
    this.owed = 0;
    if (this.state === "idle") this.fall = 360;
    const frame = (now: number) => {
      this.raf = requestAnimationFrame(frame);
      // Firefox can stamp the first frame before the click.
      const dt = Math.max(0, Math.min(60, now - this.last));
      this.last = now;
      if (this.state === "sliding") {
        const k = Math.max(0, Math.min(1, (now - this.since) / 260));
        const ease = 1 - (1 - k) ** 3;
        for (const l of this.plan!.lanes) {
          const [a, b] = [this.from.get(l.id) ?? 0, this.grains(l, this.t)];
          this.lay(l, Math.round(a + (b - a) * ease));
        }
        if (k === 1) this.state = "idle";
      }
      if (this.state === "pouring") this.advance(dt / 1000);
      let busy = this.state !== "idle";
      this.owed += (dt / 1000) * this.fall;
      const steps = Math.floor(this.owed);
      this.owed -= steps;
      for (const [id, p] of this.piles) {
        if (!p.awake) continue;
        let moved = p.glide((dt * 60) / 1000);
        for (let i = 0; i < steps; i++) moved += p.step(steps - i);
        p.draw();
        // A frame too short for a step can't tell if it's at rest.
        if (steps > 0) p.awake = moved > 0 || p.queue > 0;
        if (!p.awake) this.watch.onRest(id, p.top());
        busy ||= p.awake;
      }
      if (!busy) this.stop();
    };
    this.raf = requestAnimationFrame(frame);
  }

  private advance(dt: number) {
    const plan = this.plan!;
    this.t = Math.min(plan.max, this.t + dt * this.speed);
    this.watch.onTime(this.t);
    for (const l of plan.lanes) {
      if (l.value === null || this.done.has(l.id)) continue;
      const p = this.piles.get(l.id)!;
      p.queue = Math.max(0, this.grains(l, this.t) - p.poured);
      if (p.queue) p.awake = true;
      if (l.parts.length) {
        let at = 0;
        const i = l.parts.findIndex((s) => this.t < (at += s.v));
        if (i >= 0 && this.step.get(l.id) !== i) {
          this.step.set(l.id, i);
          this.watch.onStep(l.id, l.parts[i].label);
        }
      }
      if (this.t >= l.value) {
        this.done.add(l.id);
        this.gild(l.id, p);
        if (plan.best.includes(l.id)) p.burst(p.w * 3);
        this.watch.onDone(l.id);
      }
    }
    if (this.t >= plan.max) {
      this.state = "idle";
      this.watch.onEnd();
    }
  }
}
