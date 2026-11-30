import { connection } from "next/server";
import { CORS, OAuthError, tokenRequest } from "@/lib/oauth";

// The OAuth token endpoint (authorization_code with PKCE, refresh_token).
export async function POST(request: Request) {
  await connection();
  const type = request.headers.get("content-type") ?? "";
  const raw = await request.text();
  let form: URLSearchParams;
  if (type.includes("application/json")) {
    const j = (JSON.parse(raw || "{}") ?? {}) as Record<string, unknown>;
    form = new URLSearchParams(Object.entries(j).map(([k, v]) => [k, String(v)]));
  } else form = new URLSearchParams(raw);
  try {
    const tokens = await tokenRequest(form, request.headers.get("authorization"));
    return Response.json(tokens, { headers: { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" } });
  } catch (err) {
    const e = err instanceof OAuthError ? err : new OAuthError("server_error", err instanceof Error ? err.message : String(err), 500);
    if (e.status >= 500) console.error("oauth token failed", err);
    return Response.json({ error: e.code, error_description: e.message }, { status: e.status, headers: { ...CORS, "Cache-Control": "no-store" } });
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
