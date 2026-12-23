import { boardData } from "../src/lib/data.ts";
import { planFor, say } from "../src/lib/race.ts";

const { providers, benches, facts } = boardData();
const table = (rows: string[][]) => [rows[0], rows[0].map(() => "---"), ...rows.slice(1)].map((r) => `| ${r.join(" | ")} |`).join("\n");
const name = (id: string) => providers.find((p) => p.id === id)!.name;

if (!benches.length) console.log("No results yet.");
for (const b of benches) {
  const measures = [b.main, ...b.more];
  const { order } = planFor({ bench: b, steps: [] }, providers);
  console.log(`\n## ${b.label}\n\n${b.what}\n`);
  console.log(table([["Provider", ...measures.map((m) => m.label)], ...order.map((id) => [name(id), ...measures.map((m) => b.missing?.[id]?.[m.key]?.label ?? say(b.values[id][m.key], m))])]));
}
if (benches.length) {
  const word = (v: string | boolean | null) => (v === null ? "unknown" : typeof v === "string" ? v : v ? "yes" : "no");
  console.log(`\n## Features\n\n${table([["Provider", ...facts.map((f) => f.label)], ...providers.map((p) => [p.name, ...facts.map((f) => word(f.values[p.id]))])])}`);
}
