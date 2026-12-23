"use client";
import { Bar, BarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";

export function Chart({ data }: { data: { day: string; total: number }[] }) {
  return (
    <BarChart width={900} height={280} data={data}>
      <CartesianGrid vertical={false} />
      <XAxis dataKey="day" />
      <YAxis />
      <Tooltip />
      <Bar dataKey="total" fill="#2563eb" isAnimationActive={false} />
    </BarChart>
  );
}
