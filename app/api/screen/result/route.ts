import { saveResult } from "@/lib/screenCommands";

// The open board says what it did with a screen command (see ../route.ts).
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { id?: number; result?: unknown } | null;
  const id = Number(body?.id);
  if (!id) return Response.json({ error: "id required" }, { status: 400 });
  await saveResult(id, body?.result ?? null);
  return Response.json({ ok: true });
}
