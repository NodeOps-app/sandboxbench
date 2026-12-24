import { boardData } from "../lib/data.ts";

export const GET = () => new Response(JSON.stringify(boardData(), null, 2), { headers: { "content-type": "application/json" } });
