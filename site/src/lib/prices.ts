// Pay-as-you-go list prices for 4 vCPU and 8 GB, in US dollars.
export const CHECKED = "2026-12-22";
export interface Price {
  hour: number;
  /** On top, per hour of CPU billed. */
  cpuHour?: number;
  /** On top, per hour and GB of memory billed. */
  gbHour?: number;
  /** Billed per minute, at least 1. Up to 15 s over is free. */
  minutes?: boolean;
  monthly?: number;
  stopped: number | { hour: number } | "not listed" | "can't stop";
  source: string;
}
const MONTH = 730; // hours
export const CPUS = 4;
const GB = 8;
// CreateOS keeps the full memory allocation and default 10 GB disk while paused.
const createosPaused = GB * 0.01159025 + 10 * 0.0001584;
export const PRICES: Record<string, Price> = {
  boat: { hour: 0.036, monthly: 20, stopped: 0, source: "https://docs.boat.dev/pricing" },
  createos: { hour: CPUS * 0.03616363 + createosPaused, stopped: { hour: createosPaused }, source: "https://createos.sh/pricing/sandbox" },
  e2b: { hour: (CPUS * 0.000014 + GB * 0.0000045) * 3600, stopped: 0, source: "https://e2b.dev/pricing" },
  daytona: { hour: CPUS * 0.0504 + GB * 0.0162, stopped: 0.000108 * MONTH, source: "https://www.daytona.io/pricing" },
  // Bills the CPU and memory we request, or more if more is used. Each busy vCPU counts as a core.
  modal: { hour: 0, cpuHour: 0.00003942 * 3600, gbHour: 0.00000667 * 3600, stopped: "not listed", source: "https://modal.com/pricing" },
  vercel: { hour: GB * 0.0212, cpuHour: 0.128, monthly: 20, stopped: 0.08, source: "https://vercel.com/docs/sandbox/pricing" },
  sprites: { hour: 0, cpuHour: 0.0385, gbHour: 0.021875, stopped: 0.000027 * MONTH, source: "https://fly.io/sprites/" },
  blaxel: { hour: GB * 0.0000115 * 3600, stopped: 0.2, source: "https://blaxel.ai/pricing" },
  freestyle: { hour: CPUS * 0.04032 + GB * 0.0129, monthly: 50, stopped: 0.000086 * MONTH, source: "https://www.freestyle.sh/docs/vms/pricing-and-limits" },
  heaven: { hour: 0.0324, stopped: 0, source: "https://heaven.dev/docs/spending" },
  instabox: { hour: CPUS * 0.004 + GB * 0.00225, monthly: 20, stopped: 0.08, source: "https://instabox.sh/docs/account/pricing" },
  luxor: { hour: (CPUS * 0.000014 + GB * 0.0000045) * 3600, stopped: 0.2, source: "https://luxor.ai/docs/pricing" },
  namespace: { hour: 0.004 * 60, minutes: true, stopped: "not listed", source: "https://namespace.so/pricing" },
};

/** What it bills for on average while it works. */
export interface Load {
  cpus: number;
  gb: number;
}
export const perHour = (p: Price, { cpus, gb }: Load) => Number((p.hour + cpus * (p.cpuHour ?? 0) + gb * (p.gbHour ?? 0)).toFixed(6));
export function cost(p: Price, seconds: number, load: Load): number {
  const billed = p.minutes ? 60 * Math.max(1, Math.floor(seconds / 60) + (seconds % 60 > 15 ? 1 : 0)) : seconds;
  return (billed / 3600) * perHour(p, load);
}
