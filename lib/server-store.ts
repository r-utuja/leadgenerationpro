import { env } from "cloudflare:workers";
export function database() {
  if (!env.DB) throw new Error("Database is unavailable.");
  return env.DB;
}
export function sameOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  // Vercel exposes the public host in the Host header; Cloudflare Workers in the request URL
  // (their Host header can name the internal address). Either one matching is the same origin.
  try {
    const host = new URL(origin).host;
    return host === req.headers.get("host") || host === new URL(req.url).host;
  } catch {
    return false;
  }
}
