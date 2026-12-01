import { revalidateTag } from "next/cache";
import { connection, type NextRequest } from "next/server";
import { getBoard } from "@/lib/board";
import { applyBlockPlan, blockProgress, loadBlockPlan, recommendBlocks, saveBlockPlan } from "@/lib/blockPlan";
import { resizeDays, type BlockPlan } from "@/lib/blockPlan-types";
import { BOARD_TAG } from "@/lib/config";
import { runSchedule } from "@/lib/scheduler";

// The block plan for Claude Code and scripts (`npm run board -- blocks`). Same checks as the site.
//   GET                                      the plan and how many blocks were held
//   POST { plan: {...} }                     change the plan (merged into the saved one) and save it
//        { recommend: true }                 the AI fills each block's kind (with `plan`, for that pattern); saved with save: true
//        { apply: { days: 7, replace: true } }   make blocks from the plan for the next N days, then re-plan the calendar
// Login: the site's session cookie, or `Authorization: Bearer $MC_SCREEN_TOKEN` (see proxy.ts).

export async function GET() {
  await connection();
  try {
    return Response.json({ plan: await loadBlockPlan(), progress: await blockProgress() }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}

type Body = { plan?: Partial<BlockPlan>; recommend?: boolean; save?: boolean; apply?: { days?: number; replace?: boolean } };

export async function POST(request: NextRequest) {
  await connection();
  const body = (await request.json().catch(() => null)) as Body | null;
  if (!body || typeof body !== "object") return Response.json({ error: "Send JSON: { plan | recommend | apply }." }, { status: 400 });
  try {
    const current = await loadBlockPlan();
    let plan: BlockPlan = { ...current, ...body.plan, goals: { ...current.goals, ...body.plan?.goals } };
    if (body.plan?.perDay && !body.plan.days) plan.days = resizeDays(plan.days, plan.perDay);
    let summary: string | undefined;
    if (body.recommend) {
      const board = await getBoard();
      const r = await recommendBlocks(plan, board.tasks, board.departments);
      plan = { ...plan, days: r.days };
      summary = r.summary;
    }
    const changing = !!body.plan || (body.recommend && body.save);
    if (changing) plan = await saveBlockPlan(plan);
    let made: number | undefined;
    let schedule: unknown;
    if (body.apply) {
      const days = Number(body.apply.days);
      made = await applyBlockPlan({ days: Number.isFinite(days) && days > 0 ? days : undefined, replace: body.apply.replace !== false });
      const s = await runSchedule({ push: "after" });
      schedule = { message: s.message, warnings: s.warnings };
    }
    if (changing || body.apply) revalidateTag(BOARD_TAG, { expire: 0 });
    return Response.json({ plan, saved: !!changing, summary, made, schedule });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}
