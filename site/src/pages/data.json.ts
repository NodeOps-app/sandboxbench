import { boardData, updated } from "../lib/data.ts";

export const GET = () => new Response(JSON.stringify({ updated, ...boardData() }, null, 2), { headers: { "content-type": "application/json" } });
