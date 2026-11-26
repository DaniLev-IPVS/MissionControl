import { connection } from "next/server";
import { LIVE_TOOLS, MAX_BOARD_CHARS, VOICE_INSTRUCTIONS, backendInstructions } from "@/lib/live";

// Opens a GPT Live voice session (OpenAI). The browser makes a WebRTC offer and posts it here;
// this route adds the session settings and the API key, and hands back OpenAI's answer. Audio
// then flows straight between the browser and OpenAI. The key never leaves the server.
//
// Billed to the OpenAI account behind GPT_LIVE_KEY: the voice layer by the minute, plus the
// backend text model that does the thinking and calls the board tools.

const LIVE_URL = "https://api.openai.com/v1/live/sessions";
const MODEL = process.env.GPT_LIVE_MODEL ?? "gpt-live-1.1";
const BACKEND_MODEL = process.env.GPT_LIVE_BACKEND_MODEL ?? "gpt-6-luna";
const VOICE = process.env.GPT_LIVE_VOICE ?? "marin";

export async function GET() {
  await connection();
  return Response.json({ available: !!process.env.GPT_LIVE_KEY }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  await connection();
  const key = process.env.GPT_LIVE_KEY;
  if (!key) {
    return Response.json(
      { error: "GPT Live isn't set up here. Add GPT_LIVE_KEY (your OpenAI key) to this environment." },
      { status: 503 },
    );
  }
  let body: { sdp?: unknown; board?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const sdp = typeof body.sdp === "string" ? body.sdp : "";
  if (!sdp.startsWith("v=") || sdp.length > 20_000) return Response.json({ error: "Bad WebRTC offer." }, { status: 400 });
  const board = typeof body.board === "string" ? body.board.slice(0, MAX_BOARD_CHARS) : "";

  try {
    const res = await fetch(LIVE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        session: {
          model: MODEL,
          instructions: VOICE_INSTRUCTIONS,
          audio: { output: { voice: VOICE } },
          delegation: {
            type: "responses",
            responses: {
              model: BACKEND_MODEL,
              instructions: backendInstructions(board),
              tools: LIVE_TOOLS,
              tool_choice: "auto",
              // One change at a time: each tool reads the board the previous one left behind.
              parallel_tool_calls: false,
            },
          },
        },
        transport: { type: "webrtc", sdp },
      }),
    });
    const data = (await res.json().catch(() => null)) as {
      session?: { id?: string; expires_at?: number };
      transport?: { sdp?: string };
      error?: { message?: string; code?: string };
    } | null;
    if (!res.ok || !data?.transport?.sdp) {
      console.error("live session failed", res.status, data?.error);
      const why =
        res.status === 401
          ? "OpenAI rejected the key in GPT_LIVE_KEY."
          : res.status === 429
            ? "OpenAI says the account is out of quota or over its rate limit."
            : (data?.error?.message ?? `OpenAI answered ${res.status}.`);
      return Response.json({ error: `Couldn't start GPT Live: ${why}` }, { status: 502 });
    }
    return Response.json(
      { sdp: data.transport.sdp, sessionId: data.session?.id ?? null, expiresAt: data.session?.expires_at ?? null },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("live session failed", err);
    return Response.json({ error: "Couldn't reach OpenAI to start GPT Live." }, { status: 502 });
  }
}
