import { loadEnv } from "../lib.ts";
import type { Adapter } from "./types.ts";

const KEYS: Record<string, string[]> = {
  blaxel: ["BL_API_KEY", "BL_WORKSPACE"],
  boat: ["BOAT_API_KEY"],
  createos: ["CREATEOS_API_KEY"],
  daytona: ["DAYTONA_API_KEY"],
  e2b: ["E2B_API_KEY"],
  freestyle: ["FREESTYLE_API_KEY"],
  heaven: ["HEAVEN_API_KEY"],
  instabox: ["INSTABOX_API_KEY"],
  luxor: ["LUXOR_API_KEY"],
  modal: ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"],
  namespace: ["NAMESPACE_TOKEN"],
  sprites: ["FLY_API_TOKEN"],
  vercel: ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"],
};

export const PROVIDERS = Object.keys(KEYS);

export function missingKeys(name: string): string[] {
  loadEnv();
  return KEYS[name].filter((k) => !process.env[k]);
}

export async function loadAdapter(name: string): Promise<Adapter> {
  if (!KEYS[name]) throw new Error(`no provider called ${name}: use ${PROVIDERS.join(", ")}`);
  const missing = missingKeys(name);
  if (missing.length) throw new Error(`${name} needs ${missing.join(" and ")}: add to .env`);
  return (await import(`./${name}.ts`))[name];
}
