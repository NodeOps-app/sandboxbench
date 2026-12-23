import { addDays, format } from "date-fns";
import { z } from "zod";

const Order = z.object({ id: z.number(), customer: z.string(), placed: z.date(), total: z.number() });
export type Order = z.infer<typeof Order>;

const NAMES = ["ada", "grace", "linus", "margaret", "dennis", "barbara", "ken", "radia"];

export const orders: Order[] = Array.from({ length: 200 }, (_, id) =>
  Order.parse({ id, customer: NAMES[(id * 7) % NAMES.length], placed: addDays(new Date(2026, 0, 1), id % 30), total: ((id * 7919) % 20000) / 100 }),
);

export function perDay(all: Order[]) {
  const days = new Map<string, number>();
  for (const o of all) {
    const day = format(o.placed, "d MMM");
    days.set(day, Math.round(((days.get(day) ?? 0) + o.total) * 100) / 100);
  }
  return [...days].map(([day, total]) => ({ day, total }));
}
