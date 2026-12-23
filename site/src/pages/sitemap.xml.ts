import type { APIRoute } from "astro";
import { updated } from "../lib/data.ts";

export const GET: APIRoute = ({ site }) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${new URL("/", site)}</loc>${updated ? `<lastmod>${new Date(updated).toISOString()}</lastmod>` : ""}</url>
</urlset>
`,
    { headers: { "content-type": "application/xml" } },
  );
