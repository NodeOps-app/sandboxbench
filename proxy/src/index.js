// Passes the site's PostHog requests on. The real path is base64url in the URL:
// /grain/<path and query>, written by site/src/lib/visits.ts.
const PREFIX = "/grain/";
const API = "https://eu.i.posthog.com";
const ASSETS = "https://eu-assets.i.posthog.com";
const ALLOWED = /^\/(array|e|flags|i|s|static)\//;
const FORWARD = ["accept", "accept-language", "content-encoding", "content-type", "origin", "referer", "user-agent"];

const none = () => new Response(null, { status: 404 });

function target(url) {
  let path;
  try {
    path = atob(url.pathname.slice(PREFIX.length).replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return null;
  }
  if (!ALLOWED.test(path)) return null;
  const to = new URL(path, /^\/(array|static)\//.test(path) ? ASSETS : API);
  // ".." could still leave the allowed paths.
  if (!ALLOWED.test(to.pathname)) return null;
  // The SDK adds these after the path is encoded.
  for (const [k, v] of url.searchParams) to.searchParams.set(k, v);
  return to;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(PREFIX)) return none();
    const to = target(url);
    if (!to) return none();

    const headers = new Headers();
    for (const h of FORWARD) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
    const auth = request.headers.get("authorization");
    if (auth?.startsWith("Bearer phc_")) headers.set("authorization", auth);
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) headers.set("x-forwarded-for", ip);

    const read = request.method === "GET" || request.method === "HEAD";
    const from = await fetch(to, { method: request.method, headers, body: read ? undefined : await request.arrayBuffer() });
    const response = new Response(from.body, from);
    response.headers.delete("set-cookie");
    return response;
  },
};
