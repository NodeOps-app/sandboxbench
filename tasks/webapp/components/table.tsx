"use client";
import { format } from "date-fns";
import { useState } from "react";
import type { Order } from "@/lib/orders";

export function Table({ orders }: { orders: Order[] }) {
  const [query, setQuery] = useState("");
  const shown = orders.filter((o) => o.customer.includes(query.toLowerCase()));
  return (
    <section className="space-y-3">
      <input className="rounded border px-3 py-2" placeholder="Search customers" value={query} onChange={(e) => setQuery(e.target.value)} />
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b">
            <th className="py-2">Customer</th>
            <th>Placed</th>
            <th className="text-right">Total</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((o) => (
            <tr key={o.id} className="border-b">
              <td className="py-2">{o.customer}</td>
              <td>{format(o.placed, "d MMM yyyy")}</td>
              <td className="text-right">${o.total.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
