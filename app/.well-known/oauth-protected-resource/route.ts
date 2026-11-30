import { CORS, originOf, resourceMetadata } from "@/lib/oauth";

// RFC 9728: tells MCP clients (ChatGPT, Claude) where to sign in for /mcp.
export function GET(request: Request) {
  return Response.json(resourceMetadata(originOf(request)), { headers: { ...CORS, "Cache-Control": "public, max-age=3600" } });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
