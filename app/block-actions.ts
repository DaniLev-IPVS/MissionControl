"use server";

import { updateTag } from "next/cache";
import { cookies } from "next/headers";
import { AUTH_COOKIE, authRequired, isValidSession } from "@/lib/auth";
import { getBoard } from "@/lib/board";
import { applyBlockPlan, blockProgress, loadBlockPlan, recommendBlocks, saveBlockPlan } from "@/lib/blockPlan";
import type { BlockPlan, BlockProgress, BlockTemplate } from "@/lib/blockPlan-types";
import { BOARD_TAG } from "@/lib/config";
import { runSchedule } from "@/lib/scheduler";

// The block plan editor: read, save (and apply), and ask the AI. Errors come back as values.

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

async function guard<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    if (authRequired() && !(await isValidSession((await cookies()).get(AUTH_COOKIE)?.value))) throw new Error("Log in first.");
    return { ok: true, value: await fn() };
  } catch (err) {
    console.error("block plan action failed", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function getBlockPlan(): Promise<Result<{ plan: BlockPlan; progress: BlockProgress }>> {
  return guard(async () => ({ plan: await loadBlockPlan(), progress: await blockProgress() }));
}

/** Save the plan. With `apply`, the coming two weeks get fresh blocks from it and the calendar is re-planned. */
export async function saveBlockPlanAction(plan: BlockPlan, apply: boolean): Promise<Result<{ plan: BlockPlan; made: number }>> {
  return guard(async () => {
    const saved = await saveBlockPlan(plan);
    let made = 0;
    if (apply && saved.enabled) {
      made = await applyBlockPlan({ replace: true });
      await runSchedule({ push: "after" });
    }
    updateTag(BOARD_TAG);
    return { plan: saved, made };
  });
}

export async function recommendBlocksAction(plan: BlockPlan): Promise<Result<{ days: BlockTemplate[][]; summary: string }>> {
  return guard(async () => {
    const board = await getBoard();
    return recommendBlocks(plan, board.tasks, board.departments);
  });
}
