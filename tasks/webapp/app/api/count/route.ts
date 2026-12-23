import { Pool } from "pg";

export const dynamic = "force-dynamic";
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
// A database restart drops connections. Unhandled, that ends the server.
pool.on("error", () => {});

export async function GET() {
  const { rows } = await pool.query("select count(*)::int as n from orders");
  return Response.json({ orders: rows[0].n });
}
