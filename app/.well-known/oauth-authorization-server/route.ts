import { authServerMetadata, CORS, originOf } from "@/lib/oauth";

// RFC 8414: the sign-in endpoints for MCP clients.
export function GET(request: Request) {
  return Response.json(authServerMetadata(originOf(request)), { headers: { ...CORS, "Cache-Control": "public, max-age=3600" } });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
