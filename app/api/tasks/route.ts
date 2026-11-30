import { connection, type NextRequest } from "next/server";
import { listTasks, runTaskRequest, type TaskRequest } from "@/lib/taskApi";

// The task database for Claude Code and scripts (`npm run board`). Same checks as the site.
//   GET  ?q=text&done=1          personal tasks (open; with done=1 also recently finished)
//   POST { do: [{ op, task }] }   board moves with the board's own rules: done, blocked, unblock, main
//        { update: [{ task, patch }] }   edit fields
//        { create: [{ name, level, parent, departments, sprint, status, priority, due, estMin, focus, noise }] }
//        { delete: [task] }
// Login: the site's session cookie, or `Authorization: Bearer $MC_SCREEN_TOKEN` (see proxy.ts).

export async function GET(request: NextRequest) {
  await connection();
  try {
    const p = request.nextUrl.searchParams;
    return Response.json(await listTasks(p.get("q") ?? "", p.get("done") === "1"), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}

export async function POST(request: NextRequest) {
  await connection();
  const body = (await request.json().catch(() => null)) as TaskRequest | null;
  if (!body || typeof body !== "object") return Response.json({ error: "Send JSON: { do | update | create | delete }." }, { status: 400 });
  try {
    const r = await runTaskRequest(body);
    return Response.json(r, { status: r.errors.length && !r.done.length ? 400 : 200 });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}
