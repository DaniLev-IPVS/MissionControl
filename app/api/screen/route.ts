import { revalidateTag } from "next/cache";
import { connection, type NextRequest } from "next/server";
import { enqueue, FRESH_MS, recentCommands, SCREEN_TAG, waitForResult } from "@/lib/screenCommands";
import { SCREEN_VIEWS, type ScreenCommand } from "@/lib/screen-types";

// The board's screen, driven from outside the browser (Claude Code: "pull it up").
//   POST { cmd, wait? }  queue a command; with wait (seconds, up to 25) also return what the
//                        board showed, e.g. the recommendations list it put on screen
//   GET ?id=N            what the board answered for command N
//   GET                  the open board's check for new commands (cached)
// Login: the site's session cookie, or `Authorization: Bearer $MC_SCREEN_TOKEN` (see proxy.ts).

export async function GET(request: NextRequest) {
  await connection();
  const id = Number(request.nextUrl.searchParams.get("id"));
  if (id) {
    const wait = Math.min(25, Math.max(0, Number(request.nextUrl.searchParams.get("wait")) || 0));
    return Response.json(await waitForResult(id, wait * 1000), { headers: { "Cache-Control": "no-store" } });
  }
  const since = Date.now() - FRESH_MS;
  const commands = (await recentCommands()).filter((c) => Date.parse(c.createdAt) > since);
  return Response.json({ commands, now: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { cmd?: ScreenCommand; wait?: number; source?: string } | null;
  const cmd = body?.cmd;
  const problem = check(cmd);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const id = await enqueue(cmd!, String(body?.source ?? "api").slice(0, 40));
  revalidateTag(SCREEN_TAG, { expire: 0 }); // the board's next check sees it
  const wait = Math.min(25, Math.max(0, Number(body?.wait) || 0));
  if (!wait) return Response.json({ id, queued: true });
  const r = await waitForResult(id, wait * 1000);
  return Response.json({
    id,
    ...r,
    ...(r.done ? {} : { note: "No open board answered in time. Is Mission Control open in a browser tab? It runs as soon as one is." }),
  });
}

function check(cmd: ScreenCommand | undefined): string | null {
  if (!cmd || typeof cmd !== "object") return "Send { cmd: { action, … } }.";
  if (cmd.action === "show") {
    if (cmd.view && !SCREEN_VIEWS.includes(cmd.view)) return `view must be one of: ${SCREEN_VIEWS.join(", ")}.`;
    return null;
  }
  if (cmd.action === "recommend") return null;
  if (cmd.action === "stage_plan") return Array.isArray(cmd.tasks) && cmd.tasks.length ? null : "stage_plan needs tasks.";
  return "action must be show, recommend or stage_plan.";
}
