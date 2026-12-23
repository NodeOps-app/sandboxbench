import { ShoppingCart } from "lucide-react";

export function Heading() {
  return (
    <h1 className="flex items-center gap-3 text-3xl font-semibold">
      <ShoppingCart aria-hidden /> Orders this month
    </h1>
  );
}
