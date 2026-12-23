import { Chart } from "@/components/chart";
import { Heading } from "@/components/heading";
import { Table } from "@/components/table";
import { orders, perDay } from "@/lib/orders";

export default function Page() {
  return (
    <main className="mx-auto max-w-5xl space-y-8 p-10">
      <Heading />
      <Chart data={perDay(orders)} />
      <Table orders={orders.slice(0, 20)} />
    </main>
  );
}
