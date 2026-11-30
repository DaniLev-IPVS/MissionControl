import { connection } from "next/server";
import { CORS, OAuthError, registerClient } from "@/lib/oauth";

// RFC 7591 dynamic client registration. Registering grants nothing: you still approve the app
// on the site before it gets a token.
export async function POST(request: Request) {
  await connection();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    if (!body) throw new OAuthError("invalid_client_metadata", "Send JSON.");
    return Response.json(await registerClient(body), { status: 201, headers: { ...CORS, "Cache-Control": "no-store" } });
  } catch (err) {
    const e = err instanceof OAuthError ? err : new OAuthError("server_error", String(err), 500);
    return Response.json({ error: e.code, error_description: e.message }, { status: e.status, headers: CORS });
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
