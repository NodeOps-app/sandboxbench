import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { BoardData } from "../lib/data.ts";
import { fmt, planFor, Race, rankOf, replaySpeed, say, unitOf, type Plan } from "../lib/race.ts";
import { COLORS, Pile } from "../lib/sand.ts";
import Quote from "./Quote.tsx";
import { Logo, mainLabel, name, Facts, type Sel } from "./shared.tsx";
import Table from "./Table.tsx";

const list = new Intl.ListFormat("en");
const day = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });
const nth = (n: number) => `${n}${n % 100 > 10 && n % 100 < 14 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;
function headline(plan: Plan, picks: string[], called: (id: string) => string): string {
  const m = plan.measure;
  const top = m.verb === "faster" ? "fastest" : m.verb === "cheaper" ? "cheapest" : "best";
  const at = (id: string) => plan.lanes.find((l) => l.id === id)!.value;
  const why = (id: string) => ({ unavailable: "can't run this", failed: "failed this", skipped: "didn't get this far" })[plan.lanes.find((l) => l.id === id)!.missing?.status ?? "skipped"];
  if (picks.length === 2) {
    const [a, b] = [...picks].sort((x, y) => plan.order.indexOf(x) - plan.order.indexOf(y));
    const [x, y] = [at(a), at(b)];
    if (x === null) return why(a) === why(b) ? `${called(a)} and ${called(b)} ${why(a)}` : `${called(a)} ${why(a)}, ${called(b)} ${why(b)}`;
    if (y === null) return `${called(a)} ${say(x, m)}, ${called(b)} ${why(b)}`;
    if (fmt(x, m) === fmt(y, m)) return `${called(a)} and ${called(b)} tie at ${say(x, m)}`;
    if (m.verb === "less" || m.verb === "more") return `${called(a)} ${say(x, m)}, ${called(b)} ${say(y, m)}`;
    const times = Math.max(x, y) / Math.max(1e-9, Math.min(x, y));
    const by = times < 1.05 ? say(Math.abs(x - y), m) : `${times.toFixed(times < 10 ? 1 : 0)}×`;
    return `${called(a)} is ${by} ${m.verb} than ${called(b)}`;
  }
  if (picks.length === 1) {
    const v = at(picks[0]);
    if (v === null) return `${called(picks[0])} ${why(picks[0])}`;
    return `${called(picks[0])} is ${nth(rankOf(plan, picks[0])!)} of ${plan.lanes.filter((l) => l.value !== null).length}, ${say(v, m)}`;
  }
  if (picks.length > 2) {
    const first = plan.order.find((id) => picks.includes(id))!;
    if (at(first) === null) return `None of these ${picks.length} can run this`;
    return `${called(first)} is ${top} of ${picks.length}, ${say(at(first), m)}`;
  }
  if (!plan.best.length) return "No results yet";
  const v = say(at(plan.best[0]), m);
  if (plan.best.length > 1) return `${list.format(plan.best.map(called))} tie at ${v}`;
  return `${called(plan.best[0])} is ${top}, ${v}`;
}

export default function Sandbox({ data }: { data: BoardData }) {
  const { providers, benches } = data;
  const [sel, setSel] = useState<Sel>({ bench: benches[0].id, steps: [] });
  const [picks, setPicks] = useState<string[]>([]);
  const [view, setView] = useState<"sand" | "table">("sand");
  const [versus, setVersus] = useState(false);
  const [pour, setPour] = useState(0);
  const bench = benches.find((b) => b.id === sel.bench) ?? benches[0];
  const plan = useMemo(() => planFor({ bench, steps: sel.steps, by: sel.by }, providers), [sel, data]);

  const [done, setDone] = useState(() => new Set(providers.map((p) => p.id)));
  const [step, setStep] = useState<Record<string, string>>({});
  const [ended, setEnded] = useState(true);
  const [live, setLive] = useState(false);

  const stage = useRef<HTMLOListElement>(null);
  const clock = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLHeadingElement>(null);
  const about = useRef<HTMLDialogElement>(null);
  const quote = useRef<HTMLDialogElement>(null);
  const race = useRef<Race | null>(null);
  const now = useRef(plan);
  const poured = useRef(-1);
  const fitted = useRef<() => void>(() => {});
  const byId = (id: string) => providers.find((p) => p.id === id)!;
  const called = (id: string) => byId(id).name;
  const laneOf = (id: string) => stage.current!.querySelector<HTMLElement>(`[data-id="${id}"]`)!;

  useLayoutEffect(() => {
    const r = new Race({
      onStep: (id, label) => setStep((s) => ({ ...s, [id]: label })),
      onDone: (id) => setDone((d) => new Set(d).add(id)),
      onEnd: () => {
        setDone(new Set(providers.map((p) => p.id)));
        setEnded(true);
      },
      onTime: (t) => {
        const p = now.current;
        if (clock.current && p.timed) {
          const text = t.toFixed(1);
          if (clock.current.dataset.t !== text) {
            clock.current.dataset.t = text;
            clock.current.replaceChildren(...[...text].map((c) => Object.assign(document.createElement("i"), { textContent: c, className: c === "." ? "dot" : "" })));
          }
        }
        for (const l of p.lanes) {
          const el = l.value !== null && !l.parts.length && laneOf(l.id).querySelector(".count");
          if (el) el.textContent = say(Math.min(t, l.value!), p.measure);
        }
      },
      onRest: (id, row) => {
        const el = laneOf(id);
        el.style.setProperty("--top", `${row * Number(stage.current!.dataset.cell)}px`);
        el.dataset.rest = "";
      },
    });
    race.current = r;
    for (const p of providers) r.piles.set(p.id, new Pile(laneOf(p.id).querySelector("canvas")!));

    let was = "";
    const fit = () => {
      const el = stage.current!;
      const { width, height } = el.getBoundingClientRect();
      if (`${width}x${height}` === was || !width) return;
      was = `${width}x${height}`;
      const cell = width < 700 ? 2 : 3;
      const gap = providers.length > 12 || width < 700 ? 4 : 10;
      const cols = Math.max(5, Math.floor(((width + gap) / providers.length - gap) / cell));
      // Narrow boxes turn their names sideways.
      const thin = cols * cell < 80 ? (cols * cell < 30 ? "very" : "yes") : undefined;
      if (thin) el.parentElement!.dataset.thin = thin;
      else delete el.parentElement!.dataset.thin;
      const foot = parseFloat(getComputedStyle(el).getPropertyValue("--foot"));
      el.dataset.cell = String(cell);
      el.style.setProperty("--w", `${cols * cell}px`);
      el.style.setProperty("--pitch", `${(width - cols * cell) / Math.max(1, providers.length - 1)}px`);
      const rows = Math.floor(height / cell);
      const floor = Math.round((height - foot) / cell);
      el.parentElement!.style.setProperty("--label", `${height - floor * cell}px`);
      for (const p of r.piles.values()) p.resize(cols, rows, floor);
      r.refit();
    };
    fit();
    fitted.current = fit;
    const seen = new ResizeObserver(fit);
    seen.observe(stage.current!);

    // ?bench=web&step=web_dev,web_build&vs=boat,e2b
    const q = new URL(location.href).searchParams;
    const b = benches.find((x) => x.id === q.get("bench")) ?? benches.find((x) => x.id === location.hash.slice(1)) ?? benches[0];
    const keys = (q.get("step") ?? "").split(",");
    setSel({ bench: b.id, steps: (b.steps ?? []).map((s) => s.key).filter((k) => keys.includes(k)), by: b.more.find((m) => keys.includes(m.key) && !b.steps?.some((s) => s.key === m.key))?.key });
    setPicks([...new Set((q.get("vs") ?? "").split(","))].filter((id) => providers.some((p) => p.id === id)));
    if (q.get("view") === "table") setView("table");
    setLive(true);
    return () => (seen.disconnect(), r.stop());
  }, []);

  useLayoutEffect(() => {
    if (!live) return;
    now.current = plan;
    const all = new Set(providers.map((p) => p.id));
    const r = race.current!;
    if (view === "table") {
      r.stop();
      setDone(all);
      setEnded(true);
      poured.current = pour;
      return;
    }
    fitted.current();
    // Only page load and Replay pour. Anything else moves the levels.
    const still = pour === 0 && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const replay = poured.current !== pour && !still;
    poured.current = pour;
    setStep({});
    setEnded(!replay);
    if (!replay) {
      setDone(all);
      return r.show(plan, still);
    }
    setDone(new Set(plan.lanes.filter((l) => l.value === null).map((l) => l.id)));
    for (const p of providers) {
      delete laneOf(p.id).dataset.rest;
      laneOf(p.id).querySelector(".count")!.textContent = "";
    }
    clock.current?.replaceChildren();
    r.start(plan, replaySpeed(plan));
  }, [plan, pour, live, view]);

  // Don't name a winner before the sand has.
  const known = picks.length ? picks.every((id) => done.has(id)) : plan.measure.better === "high" ? ended : plan.best.some((id) => done.has(id));
  const title = known ? headline(plan, picks, called) : name(bench);
  useLayoutEffect(() => {
    const el = head.current!;
    const size = () => {
      el.style.setProperty("--fit", "1");
      const text = el.firstElementChild as HTMLElement;
      if (getComputedStyle(el).whiteSpace === "nowrap") return text.scrollWidth && el.style.setProperty("--fit", String(Math.min(1, el.clientWidth / text.scrollWidth)));
      for (let k = 1; k > 0.4 && (text.offsetHeight > el.clientHeight || text.scrollWidth > el.clientWidth); k -= 0.04) el.style.setProperty("--fit", String(k));
    };
    size();
    document.fonts.ready.then(size);
    addEventListener("resize", size);
    return () => removeEventListener("resize", size);
  }, [title, live, view]);

  const address = (from: string) => {
    const url = new URL(from);
    const set = (k: string, v?: string) => (v ? url.searchParams.set(k, v) : url.searchParams.delete(k));
    set("bench", sel.bench === benches[0].id ? "" : sel.bench);
    set("step", sel.by ?? sel.steps.join(","));
    set("vs", picks.join(","));
    set("view", view === "table" ? view : "");
    url.hash = "";
    return url.href.replaceAll("%2C", ",");
  };
  useEffect(() => {
    if (live) history.replaceState(null, "", address(location.href));
  }, [sel, picks, view, live]);

  const go = (id: string) => setSel({ bench: id, steps: [] });
  const turn = (d: number) => go(benches[(benches.indexOf(bench) + d + benches.length) % benches.length].id);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || about.current?.open || quote.current?.open) return;
      const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      turn(d);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  });

  /** Ctrl, Cmd or Shift adds to the picked ones. */
  const visit = (id: string, e: MouseEvent) => (e.ctrlKey || e.metaKey || e.shiftKey ? pick(id) : setPicks((v) => (v.length === 1 && v[0] === id ? [] : [id])));
  const pick = (id: string) => setPicks((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]));
  const toggle = (key: string) =>
    setSel((s) => {
      const steps = s.by || !s.steps.length ? [key] : s.steps.includes(key) ? s.steps.filter((k) => k !== key) : [...s.steps, key];
      return { bench: s.bench, steps: steps.length === bench.steps!.length ? [] : steps };
    });

  const hand = useRef({ x: 0, y: 0, far: 0, down: false });
  const reach = (e: PointerEvent) => {
    const h = hand.current;
    const [dx, dy] = [e.clientX - h.x, e.clientY - h.y];
    h.x = e.clientX;
    h.y = e.clientY;
    if (h.down) h.far += Math.hypot(dx, dy);
    const el = (e.target as Element).closest<HTMLElement>("[data-id]");
    if (!el || Math.hypot(dx, dy) > 300) return;
    const cell = Number(stage.current!.dataset.cell);
    const box = el.getBoundingClientRect();
    const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (cell * 4)));
    const pile = race.current!.piles.get(el.dataset.id!)!;
    for (let i = 1; i <= n; i++)
      pile.stir((e.clientX - box.left - dx * (1 - i / n)) / cell, (e.clientY - box.top - dy * (1 - i / n)) / cell, dx / cell, dy / cell, h.down ? 7 : 3);
    race.current!.wake();
  };

  const m = plan.measure;
  const best = plan.lanes.find((l) => l.id === plan.best[0])?.value ?? 0;
  const pair = picks.length <= 2 ? picks : [];
  const parts = sel.by ? [m.label] : (bench.steps ?? []).filter((s) => sel.steps.includes(s.key)).map((s) => s.label);
  const main = bench === benches[0];
  const tested = !parts.length ? (main ? "Overall" : name(bench)) : main ? parts.join(", ") : `${name(bench)} (${parts.join(", ")})`;
  const extra = bench.more.filter((x) => !bench.steps?.some((s) => s.key === x.key));
  const first = byId(picks[0] ?? providers[0].id);

  // Stays on the page in the Sand view, so search engines can read every result.
  const spare = useMemo(() => {
    const sel = { bench: benches[0].id, steps: [] };
    return <Table key="spare" hidden data={data} sel={sel} setSel={setSel} order={planFor({ bench: benches[0], steps: [] }, providers).order} picks={[]} pick={() => {}} versus={false} />;
  }, [data]);
  const links = (
    <div class="links">
      <button type="button" onClick={() => about.current?.showModal()}>How it's tested</button>
      <a href="/data.json">Raw data</a>
    </div>
  );
  const heads = pair.length > 0 && (
    <div class={`heads n${pair.length}`}>
      {pair.map((id) => <button key={id} type="button" onClick={() => pick(id)} aria-label={`Deselect ${called(id)}`} title={called(id)}><Logo p={byId(id)} /></button>)}
    </div>
  );
  const rail = view === "sand" && (
      <aside class="rail">
        {heads}
        <nav aria-label="Benchmarks" data-picks={pair.length || undefined}>
          {benches.map((b) => {
            const p = planFor({ bench: b, steps: [] }, providers);
            const at = (id: string) => p.lanes.find((l) => l.id === id)!.value;
            const among = picks.length > 2 ? p.order.filter((id) => picks.includes(id) && at(id) !== null) : [];
            const leaders = picks.length > 2 ? among.filter((id) => fmt(at(id), b.main) === fmt(at(among[0]), b.main)) : p.best;
            const lead = pair.length === 2 && at(picks[0]) !== null && at(picks[1]) !== null && fmt(at(picks[0]), b.main) !== fmt(at(picks[1]), b.main) ? [...picks].sort((x, y) => p.order.indexOf(x) - p.order.indexOf(y))[0] : "";
            return (
              <button key={b.id} type="button" aria-current={b === bench ? "true" : undefined} onClick={() => { go(b.id); if (innerWidth < 900) scrollTo({ top: 0, behavior: "smooth" }); }}>
                <span>{name(b)}</span>
                {pair.length ? (
                  <span class={`nums n${pair.length}`}>
                    {pair.map((id) => <span key={id} class={lead === id ? "lead" : ""}>{at(id) === null ? "–" : <>{fmt(at(id), b.main)}<small>{unitOf(b.main)}</small></>}</span>)}
                    {picks.length === 1 && <span class="place">{rankOf(p, picks[0]) ? nth(rankOf(p, picks[0])!) : ""}</span>}
                  </span>
                ) : (
                  <span class="leads" title={`Best: ${list.format(leaders.map(called))}`}>
                    {leaders.slice(0, 3).map((id) => <Logo key={id} p={byId(id)} />)}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
        {picks.length === 1 && <>
          <select class="compare" aria-label={`Compare ${first.name} with`} value="" onChange={(e) => setPicks([first.id, e.currentTarget.value])}>
            <option value="" disabled>Compare with…</option>
            {providers.filter((p) => p !== first).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <Facts p={first} data={data} />
        </>}
        {links}
      </aside>
  );

  return (
    <main class="app" data-ssr={live ? undefined : ""} data-view={view}>
      <div class="left">
        <header class="top">
          <h1><a href="/">sandboxben.ch</a></h1>
          <p>Benchmarks for AI agent sandboxes</p>
          <a class="github" href="https://github.com/amplitudesxd/sandboxbench" aria-label="GitHub" title="GitHub"><svg viewBox="0 0 16 16"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" /></svg></a>
        </header>
        <div class="views">
          <div class="switch" role="group" aria-label="View">
            <button type="button" aria-pressed={view === "sand"} onClick={() => setView("sand")}>Sand</button>
            <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")}>Table</button>
          </div>
          <select class="test" aria-label="Benchmark" value={bench.id} onChange={(e) => go(e.currentTarget.value)}>
            {benches.map((b) => <option key={b.id} value={b.id}>{name(b)}</option>)}
          </select>
          {view === "sand" && heads}
        </div>
        {rail}
      </div>

      <div class="head">
        <h2 ref={head} aria-live="polite"><span>{title}</span></h2>
        <p class="what">{!sel.by && bench.what?.replace(/(\d) (?=GB|vCPU)/g, "$1\u00a0")} {m.better === "high" ? "Higher" : "Lower"} is better.</p>
        {view === "sand" && (
          <div class="chips" role="group" aria-label="What to measure">
            {bench.steps?.map((s, i) => (
              <button key={s.key} type="button" aria-pressed={!sel.by && (!sel.steps.length || sel.steps.includes(s.key))} onClick={() => toggle(s.key)}>
                <i style={{ background: COLORS[i] }} />{s.label}
              </button>
            ))}
            {!bench.steps && extra.length > 0 && <button type="button" aria-pressed={!sel.by} onClick={() => setSel({ bench: bench.id, steps: [] })}>{mainLabel(bench)}</button>}
            {extra.map((x) => (
              <button key={x.key} type="button" aria-pressed={sel.by === x.key} onClick={() => setSel({ bench: bench.id, steps: [], by: sel.by === x.key && bench.steps ? undefined : x.key })}>{x.label}</button>
            ))}
          </div>
        )}
        <div class="controls">
          {view === "table" ? (
            <div class="switch" role="group" aria-label="Show">
              <button type="button" aria-pressed={!versus} onClick={() => setVersus(false)}>Results</button>
              <button type="button" aria-pressed={versus} onClick={() => setVersus(true)}>vs {picks.length ? called(picks[0]) : "best"}</button>
            </div>
          ) : <>
            <div class="turn">
              <button type="button" aria-label="Previous benchmark" onClick={() => turn(-1)}><svg viewBox="0 0 24 24"><path d="M15 4 7 12l8 8" /></svg></button>
              <button type="button" aria-label="Next benchmark" onClick={() => turn(1)}><svg viewBox="0 0 24 24"><path d="m9 4 8 8-8 8" /></svg></button>
            </div>
            <button type="button" class="pour" onClick={() => setPour(pour + 1)}>Replay</button>
          </>}
          <button type="button" class="cite" onClick={() => quote.current?.showModal()}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h7v8q0 5-5 6v-3q2-1 2-3H4ZM13 5h7v8q0 5-5 6v-3q2-1 2-3h-4Z" /></svg>Quote this</button>
        </div>
      </div>

        <div class="arena">
          <div class={`clock ${ended ? "off" : ""}`} ref={clock} aria-hidden="true" />
          <ol
            class="stage" ref={stage} aria-label={`Providers by ${m.label}`} data-picks={picks.length || undefined}
            style={{ "--n": providers.length }}
            onPointerDown={(e) => { hand.current = { x: e.clientX, y: e.clientY, far: 0, down: true }; }}
            onPointerUp={() => { hand.current.down = false; }} onPointerLeave={() => { hand.current.down = false; }} onPointerCancel={() => { hand.current.down = false; }}
            onPointerMove={reach}
          >
            {providers.map((p) => {
              const l = plan.lanes.find((x) => x.id === p.id)!;
              const won = done.has(p.id) && plan.best.includes(p.id) && known;
              const min = bench.id === "price" && bench.price?.[p.id]?.monthly;
              return (
                <li key={p.id} data-id={p.id} class={`${done.has(p.id) ? "done" : ""} ${won ? "won" : ""} ${picks.includes(p.id) ? "picked" : ""}`}
                  style={{ "--slot": plan.order.indexOf(p.id) }}
                  onClick={(e) => { if (hand.current.far < 8) visit(p.id, e); hand.current.far = 0; }}>
                  <div class="glass" />
                  <canvas aria-hidden="true" />
                  {l.value === null
                    ? <p class="none">{l.missing?.text ?? "Not tested yet."}</p>
                    : <span class="tag">{fmt(l.value, m)}<small>{unitOf(m)}</small></span>}
                  <div class="floor" />
                  <button type="button" class="who" aria-pressed={picks.includes(p.id)}>
                    <Logo p={p} />
                    <b>{p.name}</b>
                    <span class="sub">
                      {l.value === null ? (l.missing?.label ?? "not tested") : !done.has(p.id) ? step[p.id] : plan.best.includes(p.id) ? "best" : `${l.value > best ? "+" : "−"}${say(Math.abs(l.value - best), m)}`}
                      <span class="count" />
                      {min ? <em>min ${min} a month</em> : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </div>

      {view === "sand" ? spare : <>
        <Table key="table" data={data} sel={sel} setSel={setSel} order={plan.order} picks={picks} pick={pick} versus={versus} />
        {links}
      </>}

      <dialog ref={about} aria-labelledby="about-title" onClick={(e) => { if (e.target === about.current) about.current!.close(); }}>
        <div>
          <button type="button" class="close" aria-label="Close" onClick={() => about.current?.close()}><svg viewBox="0 0 24 24"><path d="m5 5 14 14M5 19 19 5" /></svg></button>
          <h2 id="about-title">{name(bench)}</h2>
          {bench.what && <p>{bench.what}</p>}
          {bench.note && <p>{bench.note}</p>}
          {bench.runs && <pre tabIndex={0}>{bench.runs.join("\n")}</pre>}
          <h3>Setup</h3>
          <p>Every provider gets 4 vCPU and 8 GB and runs the same versions of everything. Results are the median of all runs.</p>
        </div>
      </dialog>
      <Quote
        box={quote} data={data} bench={bench.id} setBench={go} picks={picks} setPicks={setPicks} link={address("https://sandboxben.ch/")}
        text={`${tested}: ${headline(plan, picks, called)}. SandboxBench${data.updated ? `, ${day.format(new Date(data.updated))}` : ""}`}
      />
    </main>
  );
}
