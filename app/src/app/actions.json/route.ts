import { ACTIONS_CORS_HEADERS, type ActionsJson } from "@solana/actions";

/** Maps deal pages to their Actions API, so Blink clients unfurl /d/<deal> links. */
export const ACTIONS_JSON: ActionsJson = {
  rules: [{ pathPattern: "/d/*", apiPath: "/api/actions/deal/*" }],
};

export function GET(): Response {
  return Response.json(ACTIONS_JSON, { headers: ACTIONS_CORS_HEADERS });
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: ACTIONS_CORS_HEADERS });
}
