import { useState } from "preact/hooks";
import type { BoardData, MeasureData } from "../lib/data.ts";
import { fmt, planFor, unitOf, type Plan } from "../lib/race.ts";
import { Logo, mainLabel, name, Fact, type P, type Sel } from "./shared.tsx";

const worse: Record<string, string> = { faster: "slower", cheaper: "more", less: "more", more: "less" };
/** "1.8× slower", "3% less" */
function against(v: number, base: number, m: MeasureData): string {
  if (fmt(v, m) === fmt(base, m)) return "same";
  if (v <= 0 || base <= 0) return fmt(v, m);
  const times = v > base ? v / base : base / v;
  const word = (m.better === "high" ? v > base : v < base) ? m.verb : worse[m.verb];
  if (times < 1.1 || word === "less") {
    const off = (Math.abs(v - base) / base) * 100;
    return `${off < 1 ? off.toFixed(1) : off.toFixed(0)}% ${word}`;
  }
  return `${times.toFixed(times < 10 ? 1 : 0)}× ${word}`;
}

interface Props {
  data: BoardData;
  sel: Sel;
  setSel: (s: Sel) => void;
  order: string[];
  picks: string[];
  pick: (id: string) => void;
  versus: boolean;
  hidden?: boolean;
}
interface Row { key: string; label: string; plan: Plan; sel: Sel; on: boolean; sub: boolean; of?: string }

export default function Table({ data, sel, setSel, order, picks, pick, versus, hidden }: Props) {
  const { providers, benches } = data;
  const several = benches.filter((b) => b.more.length > 0 || b.price);
  const price = benches.find((b) => b.price)?.price;
  const groups = [...several.map((b) => b.id), "features"];
  const [open, setOpen] = useState<string[]>(() => ["features", ...(sel.by || sel.steps.length === 1 ? [sel.bench] : [])]);
  const flip = (id: string) => setOpen(open.includes(id) ? open.filter((x) => x !== id) : [...open, id]);
  const every = groups.every((id) => open.includes(id));
  const columns = [...picks, ...order.filter((id) => !picks.includes(id))];
  const shift = (id: string, i: number) => ({ "--d": columns.indexOf(id) - i });
  const cls = (id: string) => (picks.length ? (picks.includes(id) ? "pinned" : "rest") : "");

  const rows = benches.flatMap((b): (Row | { text: string; of: string; get: (id: string) => string })[] => {
    const here = sel.bench === b.id;
    const mixed = here && !sel.by && sel.steps.length > 1;
    const main: Row = {
      key: b.id, label: mixed ? `${name(b)}, ${sel.steps.length} of ${b.steps!.length}` : name(b), sub: false, on: here && !sel.by && sel.steps.length !== 1,
      plan: planFor({ bench: b, steps: mixed ? sel.steps : [] }, providers), sel: { bench: b.id, steps: mixed ? sel.steps : [] }, of: several.includes(b) ? b.id : undefined,
    };
    if (!open.includes(b.id)) return [main];
    return [
      main,
      ...b.more.map((m): Row => {
        const step = b.steps?.some((s) => s.key === m.key);
        return { key: `${b.id}-${m.key}`, label: m.label, sub: true, on: here && (sel.by === m.key || (sel.steps.length === 1 && sel.steps[0] === m.key)), plan: planFor({ bench: b, steps: [], by: m.key }, providers), sel: step ? { bench: b.id, steps: [m.key] } : { bench: b.id, steps: [], by: m.key } };
      }),
      ...(b.price ? [
        { text: "Monthly minimum", of: b.id, get: (id: string) => (b.price![id].monthly ? `$${b.price![id].monthly}` : "none") },
        { text: "Cost while stopped", of: b.id, get: (id: string) => b.price![id].stopped },
      ] : []),
    ];
  });

  return (
    <div class="sheet" hidden={hidden} style={{ "--n": providers.length }} data-many={providers.length > 12 ? "" : undefined}>
      <table>
        <thead>
          <tr>
            <td>
              <button type="button" class="all" onClick={() => setOpen(every ? [] : groups)}>
                {every ? "Collapse all" : "Expand all"}
              </button>
            </td>
            {providers.map((p, i) => (
              <th key={p.id} scope="col" class={cls(p.id)} style={shift(p.id, i)}>
                <button type="button" aria-pressed={picks.includes(p.id)} onClick={() => pick(p.id)}><Logo p={p} /><b>{p.name}</b></button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            if ("text" in r)
              return (
                <tr key={`${r.of}-${r.text}`} class="sub text">
                  <th scope="row"><div><span>{r.text}</span></div></th>
                  {providers.map((p, i) => <td key={p.id} class={cls(p.id)} style={shift(p.id, i)}><span>{r.get(p.id)}</span></td>)}
                </tr>
              );
            const { measure: m, lanes, best, max } = r.plan;
            const at = (id: string) => lanes.find((l) => l.id === id)!.value;
            // A tie is not a win.
            const won = best.length < lanes.filter((l) => l.value !== null).length ? best : [];
            const base = versus ? at(picks[0] ?? best[0]) : null;
            const bench = benches.find((b) => b.id === r.sel.bench)!;
            return (
              <tr key={r.key} class={`${r.sub ? "sub" : ""} ${r.on ? "on" : ""}`}>
                <th scope="row" aria-sort={r.on ? (m.better === "high" ? "descending" : "ascending") : undefined}><div>
                  <button type="button" title={`Sort by ${r.sub ? r.label : mainLabel(bench)}`} onClick={() => setSel(r.sel)}>{r.label} <small>{[!r.sub && !bench.steps && !bench.aside && bench.main.label, unitOf(m)].filter((x) => x && x !== r.label).join(", ")}</small></button>
                  {r.of && (
                    <button type="button" class="more" aria-expanded={open.includes(r.of)} aria-label={`More ${r.label} results`} onClick={() => flip(r.of!)}>
                      <svg viewBox="0 0 24 24"><path d="m5 9 7 7 7-7" /></svg>
                    </button>
                  )}
                </div></th>
                {providers.map((p, i) => {
                  const v = at(p.id);
                  const lane = lanes.find((l) => l.id === p.id)!;
                  const isBase = versus && p.id === (picks[0] ?? best[0]);
                  return (
                    <td key={p.id} class={`${cls(p.id)} ${won.includes(p.id) ? "best" : ""}`} style={shift(p.id, i)}>
                      {v === null
                        ? <span class="gone" title={lane.missing?.text}>{lane.missing?.label ?? "not tested"}</span>
                        : <span class={versus && !isBase ? "vs" : ""}>{versus && !isBase && base !== null ? against(v, base, m) : fmt(v, m)}</span>}
                      {v !== null && <i style={{ "--v": v / max }} />}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          <tr>
            <th scope="row"><div>
              <button type="button" aria-expanded={open.includes("features")} onClick={() => flip("features")}>Features</button>
              <span class="more" aria-hidden="true" data-open={open.includes("features") ? "" : undefined} onClick={() => flip("features")}><svg viewBox="0 0 24 24"><path d="m5 9 7 7 7-7" /></svg></span>
            </div></th>
            {providers.map((p, i) => <td key={p.id} class={cls(p.id)} style={shift(p.id, i)} />)}
          </tr>
          {open.includes("features") && [
            ...data.facts.map((f) => ({ label: f.label, get: (p: P) => <Fact v={f.values[p.id]} /> })),
            ...(providers.some((p) => data.problems[p.id].length) ? [{ label: "Problems", get: (p: P) => <span>{data.problems[p.id].join(" ") || "none"}</span> }] : []),
            { label: "Links", get: (p: P) => <span class="to"><a href={p.url}>Website</a>{price?.[p.id]?.source && <a href={price[p.id].source}>Pricing</a>}</span> },
          ].map((r) => (
            <tr key={r.label} class="sub text">
              <th scope="row"><div><span>{r.label}</span></div></th>
              {providers.map((p, i) => <td key={p.id} class={cls(p.id)} style={shift(p.id, i)}>{r.get(p)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
