/**
 * Where the browser sends API calls. Empty (the default) means the same
 * origin, as when one server runs both the pages and the API. When the pages
 * are hosted apart from the API (pages on Netlify, API on Railway),
 * NEXT_PUBLIC_API_URL is the API's origin and every /api path is sent there;
 * the API answers that origin's requests through CORS (FRONTEND_ORIGIN).
 */
export function apiUrl(path: string): string {
  const base = (process.env.NEXT_PUBLIC_API_URL ?? "").trim().replace(/\/+$/, "");
  return base && path.startsWith("/api/") ? `${base}${path}` : path;
}
