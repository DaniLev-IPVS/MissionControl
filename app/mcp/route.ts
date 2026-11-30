import { connection } from "next/server";
import { SERVER_INSTRUCTIONS, TOOLS } from "@/lib/mcpTools";
import { CORS, originOf, verifyAccess } from "@/lib/oauth";

// Mission Control's MCP server (Streamable HTTP, stateless JSON responses) for ChatGPT and
// Claude. Sign-in is OAuth (see lib/oauth.ts): a request without a valid token gets a 401 that
// points the app at the sign-in endpoints, and you approve it once on the site.

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function unauthorized(origin: string, why = "Sign in to Mission Control first.") {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: why } },
    {
      status: 401,
      headers: {
        ...CORS,
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mission-control"`,
      },
    },
  );
}

async function handle(msg: Rpc, origin: string): Promise<object | null> {
  const id = msg.id ?? null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (!msg.method) return fail(-32600, "Invalid request");
  if (msg.id === undefined) return null; // a notification: nothing to answer
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "mission-control", title: "Mission Control", version: "1.0.0" },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, openWorldHint: false, ...t.annotations } })),
      });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `Unknown tool ${String(msg.params?.name)}`);
      try {
        const out = await tool.run((msg.params?.arguments as Record<string, unknown>) ?? {}, origin);
        const structured = out && typeof out === "object" && !Array.isArray(out) ? (out as Record<string, unknown>) : { result: out };
        return ok({ content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: structured, isError: false });
      } catch (err) {
        return ok({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
      }
    }
    case "resources/list":
      return ok({ resources: [] });
    case "resources/templates/list":
      return ok({ resourceTemplates: [] });
    case "prompts/list":
      return ok({ prompts: [] });
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

export async function POST(request: Request) {
  await connection();
  const origin = originOf(request);
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  let client: string | null = null;
  try {
    client = await verifyAccess(bearer);
  } catch (err) {
    console.error("mcp auth check failed", err);
  }
  if (!client) return unauthorized(origin, bearer ? "The token is invalid or expired." : undefined);

  const body = (await request.json().catch(() => undefined)) as Rpc | Rpc[] | undefined;
  if (!body) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: CORS });
  const list = Array.isArray(body) ? body : [body];
  const answers = (await Promise.all(list.slice(0, 20).map((m) => handle(m, origin)))).filter(Boolean);
  if (!answers.length) return new Response(null, { status: 202, headers: CORS });
  return Response.json(Array.isArray(body) ? answers : answers[0], { headers: { ...CORS, "Cache-Control": "no-store" } });
}

// No server-to-client stream: every answer comes back on the POST.
export function GET() {
  return new Response("Method Not Allowed", { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
}

export function DELETE() {
  return new Response(null, { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
