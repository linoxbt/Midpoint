import { ACTIONS_CORS_HEADERS, type ActionsJson } from "@solana/actions";

import { apiUrl } from "@/lib/api-url";

/**
 * Maps deal pages to their Actions API, so Blink clients unfurl /d/<deal>
 * links. When the API runs on its own host (NEXT_PUBLIC_API_URL), the rule
 * points there: the Actions spec allows an absolute apiPath.
 */
export const ACTIONS_JSON: ActionsJson = {
  rules: [{ pathPattern: "/d/*", apiPath: apiUrl("/api/actions/deal/*") }],
};

export function GET(): Response {
  return Response.json(ACTIONS_JSON, { headers: ACTIONS_CORS_HEADERS });
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: ACTIONS_CORS_HEADERS });
}
