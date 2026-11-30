"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { updateTag } from "next/cache";
import { AUTH_COOKIE, adminCredentials, safeEqual, sessionToken } from "@/lib/auth";
import { getHistory, todayInZone } from "@/lib/board";
import { BOARD_TAG, USE_MOCK } from "@/lib/config";
import { DAY_LOOKBACK, PUSH_MIN, workingDay } from "@/lib/days";
import { updateWorry } from "@/lib/worries";
import type { WorryLink } from "@/lib/worry-types";
import { mockCreateDay, mockUpdateDay } from "@/lib/mock";
import { setWorkingUntil } from "@/lib/overtime";
import { createDay, updateDay } from "@/lib/store";
import { cleanPatch, writeChanges, type SaveResult } from "@/lib/taskWrites";
import type { Change, DayStats, NewTask } from "@/lib/types";

export type { SaveResult };

// Server actions are reachable by POST, so validate everything (the task checks live in lib/taskWrites).
const ID = /^[\w-]{1,64}$/;
const isISO = (s: unknown) => typeof s === "string" && !Number.isNaN(Date.parse(s)) && s.length <= 40;

// Applies a batch of edits and new tasks, in order. Returns real ids for new tasks.
// Errors come back as values: production hides thrown messages from the browser.
export async function applyChanges(changes: Change[], creates: NewTask[] = []): Promise<SaveResult> {
  try {
    const res = await writeChanges(changes, creates);
    return res.errors.length
      ? { ok: false, error: res.errors[0], created: res.created, warnings: res.warnings }
      : { ok: true, created: res.created, warnings: res.warnings };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), created: [], warnings: [] };
  } finally {
    updateTag(BOARD_TAG); // refresh the board whatever happened
  }
}

/** Create the recommended tasks for some worries (in Noise) and tie each worry to its new task.
 *  Runs as the `apply` runner, so the board shows the tasks at once and reverts if Notion fails. */
export async function createWorryTasks(changes: Change[], creates: NewTask[], links: WorryLink[]): Promise<SaveResult> {
  try {
    if (links.length > 20 || links.some((l) => !Number.isInteger(l.worryId) || l.worryId <= 0 || !ID.test(l.tempId)))
      throw new Error("Bad worry link");
    const res = await writeChanges(changes, creates);
    const realId = new Map(res.created.map((c) => [c.tempId, c.id]));
    const nameOf = new Map(creates.map((c) => [c.tempId, c.name]));
    const errors = [...res.errors];
    for (const l of links) {
      const id = realId.get(l.tempId);
      if (!id) continue;
      try {
        await updateWorry(l.worryId, { status: "allotted", taskId: id, taskName: nameOf.get(l.tempId) ?? null, suggestion: null, resolvedAt: null });
      } catch (err) {
        console.error("tying a worry to its task failed", l.worryId, err);
        errors.push("The task was created, but couldn't be tied to its worry.");
      }
    }
    return errors.length
      ? { ok: false, error: errors[0], created: res.created, warnings: res.warnings }
      : { ok: true, created: res.created, warnings: res.warnings };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), created: [], warnings: [] };
  } finally {
    updateTag(BOARD_TAG);
  }
}

// ---- Sign in / sign out (the workday, not the website login) -----------------------------

/** Start the day: apply the plan, then open (or reopen) today's row in Mission Control Days. */
export async function signIn(changes: Change[], creates: NewTask[], order: string[]) {
  if (order.length > 60 || order.some((id) => !ID.test(id))) throw new Error("Bad plan");
  const { created, errors } = await writeChanges(changes, creates);
  if (errors.length) throw new Error(errors[0]);
  const realId = new Map(created.map((c) => [c.tempId, c.id]));
  const plannedIds = order.map((id) => realId.get(id) ?? id).filter((id) => !id.startsWith("tmp-"));

  const today = todayInZone();
  const history = await getHistory(DAY_LOOKBACK);
  const existing = history.find((d) => d.date === today);
  const now = new Date().toISOString();
  // An earlier day that was never ended is over once a new one starts.
  for (const d of history) {
    if (d.date >= today || !d.signedIn || d.signedOut) continue;
    if (USE_MOCK) mockUpdateDay(d.id, { signedOut: now });
    else await updateDay(d.id, { signedOut: now });
  }
  if (existing) {
    const patch = { signedOut: null, plannedIds, ...(existing.signedIn ? {} : { signedIn: now }) };
    if (USE_MOCK) mockUpdateDay(existing.id, patch);
    else await updateDay(existing.id, patch);
  } else if (USE_MOCK) mockCreateDay(today, now, plannedIds);
  else await createDay(today, now, plannedIds);

  updateTag(BOARD_TAG);
  return { ok: true };
}

/** Work landed in a lane without "Start your day" (dragged in, or added after the day was
 *  ended): open the day's row so the day has a start time and the midnight check knows its date. */
export async function openDay() {
  const today = todayInZone();
  const day = workingDay(await getHistory(DAY_LOOKBACK), today);
  const now = new Date().toISOString();
  if (!day) {
    if (USE_MOCK) mockCreateDay(today, now, []);
    else await createDay(today, now, []);
  } else if (day.signedOut || !day.signedIn) {
    const patch = { signedOut: null, ...(day.signedIn ? {} : { signedIn: now }) };
    if (USE_MOCK) mockUpdateDay(day.id, patch);
    else await updateDay(day.id, patch);
  } else return { ok: true };
  updateTag(BOARD_TAG);
  return { ok: true };
}

/** End the day: save the stats and notes, and flush today's lanes. Unfinished work goes back to
 *  the to-do list marked with the day it was missed. `dropIds` (noise that was being worked on)
 *  leave their lane too, but were never planned, so they aren't marked as missed.
 *  `idleLogs` closes the idle periods that were still open (minutes and log line only).
 *  `dayId` is null when the day has no row yet; `endedAt` is set when the midnight check ended
 *  the day (the moment the 15 minutes ran out, which can be well before this call). */
export async function signOut(
  dayId: string | null,
  stats: DayStats,
  notes: string,
  returnIds: string[],
  dropIds: string[] = [],
  endedAt?: string,
  idleLogs: Change[] = [],
) {
  if ((dayId !== null && !ID.test(dayId)) || [...returnIds, ...dropIds].some((id) => !ID.test(id))) throw new Error("Bad id");
  const nums = ["planned", "done", "signalDone", "noiseDone", "plannedDone", "carriedOver", "idleMinutes"] as const;
  for (const k of nums) if (!Number.isFinite(stats[k]) || stats[k] < 0) throw new Error(`Bad ${k}`);
  if (stats.doneIds.some((id) => !ID.test(id))) throw new Error("Bad done id");
  if (typeof notes !== "string" || notes.length > 2000) throw new Error("Bad notes");
  if (endedAt !== undefined && !isISO(endedAt)) throw new Error("Bad end time");
  // Only tasks being flushed, and only their idle minutes and log.
  const leaving = new Set([...returnIds, ...dropIds]);
  const logOf = new Map(
    idleLogs
      .filter((c) => leaving.has(c.id))
      .map((c) => [c.id, cleanPatch({ idleMinutes: c.patch.idleMinutes, idleLog: c.patch.idleLog })] as const),
  );

  const today = todayInZone();
  const history = await getHistory(DAY_LOOKBACK).catch(() => []);
  const row = dayId ? history.find((d) => d.id === dayId) : workingDay(history, today);

  if (returnIds.length || dropIds.length) {
    const missedOn = row?.date ?? today;
    const { errors } = await writeChanges(
      [
        ...returnIds.map((id) => ({ id, patch: { ...FLUSH, ...logOf.get(id), missedOn } })),
        ...dropIds.map((id) => ({ id, patch: { ...FLUSH, ...logOf.get(id) } })),
      ],
      [],
    );
    if (errors.length) throw new Error(errors[0]);
  }
  const now = new Date().toISOString();
  let id = dayId ?? row?.id ?? null;
  if (!id) id = USE_MOCK ? mockCreateDay(today, now, []) : await createDay(today, now, []);
  const signedOut = endedAt && Date.parse(endedAt) <= Date.now() ? new Date(endedAt).toISOString() : now;
  const patch = { ...stats, notes, signedOut };
  if (USE_MOCK) mockUpdateDay(id, patch);
  else await updateDay(id, patch);
  updateTag(BOARD_TAG);
  return { ok: true };
}

/** "I'm still working", past midnight: don't ask again (or end the day) before `until`. */
export async function stillWorking(dayId: string, until: string) {
  if (!ID.test(dayId) || !isISO(until)) throw new Error("Bad request");
  const at = Date.parse(until);
  if (at < Date.now() - 60_000 || at > Date.now() + (PUSH_MIN + 5) * 60_000) throw new Error("Bad time");
  const day = (await getHistory(DAY_LOOKBACK)).find((d) => d.id === dayId);
  if (!day) throw new Error("Day not found");
  const saved = await setWorkingUntil(day.date, new Date(at).toISOString());
  updateTag(BOARD_TAG);
  return { ok: saved };
}

const FLUSH = { focus: null, focusOrder: null, idleSince: null, idleReminder: null } as const;

export async function login(_: unknown, form: FormData) {
  const creds = adminCredentials();
  if (!creds) return { error: "Login isn't set up yet: add ADMIN_EMAIL and ADMIN_PASSWORD in Vercel." };
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const ok = (await safeEqual(email, creds.email)) && (await safeEqual(password, creds.password));
  if (!ok) {
    await new Promise((r) => setTimeout(r, 900)); // slow down guessing
    return { error: "That email and password don't match.", email };
  }
  (await cookies()).set(AUTH_COOKIE, await sessionToken(creds.email, creds.password), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  // Only paths on this site (the MCP consent page sends you here and back).
  const next = String(form.get("next") ?? "");
  redirect(next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/");
}

export async function logout() {
  (await cookies()).delete(AUTH_COOKIE);
  redirect("/login");
}
