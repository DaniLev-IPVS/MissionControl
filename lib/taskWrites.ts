import "server-only";
import { getCurrentSprintId } from "./board";
import { ALL_STATUSES, FOCUS, LEVELS, PRIORITIES, USE_MOCK } from "./config";
import { NEON_BOARD } from "./db";
import { checkRules, homeFor, newRuleTask } from "./ruleWrites";
import { saveDelegation } from "./delegation";
import { saveFrame } from "./frames";
import { mockCreate, mockUpdate } from "./mock";
import { reflowSoon } from "./scheduler";
import { createTask, updateTask } from "./store";
import type { Change, NewTask, TaskPatch } from "./types";
import { snapLength } from "./length";

// Validation and the write path for board edits, shared by the server actions (the site) and
// /api/tasks (Claude Code and scripts). Everything from outside is checked here.

const ID = /^[\w-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isISO = (s: unknown) => typeof s === "string" && !Number.isNaN(Date.parse(s)) && s.length <= 40;
const MAX_FRAME = 1000;
const oneOf = (list: readonly string[], v: unknown) => typeof v === "string" && list.includes(v);

export function cleanPatch(p: TaskPatch): TaskPatch {
  const c: TaskPatch = {};
  if (p.name !== undefined) {
    if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 500) throw new Error("Bad name");
    c.name = p.name.trim();
  }
  if (p.status !== undefined) {
    if (!oneOf(ALL_STATUSES, p.status)) throw new Error("Bad status");
    c.status = p.status;
  }
  if (p.priority !== undefined) {
    if (p.priority !== null && !oneOf(PRIORITIES, p.priority)) throw new Error("Bad priority");
    c.priority = p.priority;
  }
  if (p.due !== undefined) {
    if (p.due !== null && !DAY.test(p.due)) throw new Error("Bad date");
    c.due = p.due;
  }
  if (p.estMin !== undefined) {
    if (p.estMin !== null && (!Number.isFinite(p.estMin) || p.estMin <= 0 || p.estMin > 240)) throw new Error("Bad length (5 minutes to 4 hours)");
    c.estMin = p.estMin === null ? null : snapLength(p.estMin);
  }
  if (p.focus !== undefined) {
    if (p.focus !== null && !oneOf(FOCUS, p.focus)) throw new Error("Bad focus");
    c.focus = p.focus;
  }
  if (p.focusOrder !== undefined) {
    if (p.focusOrder !== null && !Number.isFinite(p.focusOrder)) throw new Error("Bad order");
    c.focusOrder = p.focusOrder;
  }
  if (p.noise !== undefined) c.noise = Boolean(p.noise);
  for (const k of ["idleSince", "idleReminder"] as const) {
    if (p[k] !== undefined) {
      if (p[k] !== null && !isISO(p[k])) throw new Error(`Bad ${k}`);
      c[k] = p[k];
    }
  }
  if (p.idleMinutes !== undefined) {
    if (!Number.isFinite(p.idleMinutes) || p.idleMinutes < 0) throw new Error("Bad idle minutes");
    c.idleMinutes = Math.round(p.idleMinutes);
  }
  if (p.idleLog !== undefined) {
    if (typeof p.idleLog !== "string") throw new Error("Bad idle log");
    c.idleLog = p.idleLog.slice(-2000);
  }
  if (p.doneAt !== undefined) {
    if (p.doneAt !== null && !isISO(p.doneAt)) throw new Error("Bad done time");
    c.doneAt = p.doneAt;
  }
  if (p.missedOn !== undefined) {
    if (p.missedOn !== null && !DAY.test(p.missedOn)) throw new Error("Bad missed date");
    c.missedOn = p.missedOn;
  }
  if (p.delegatedAt !== undefined) {
    if (p.delegatedAt !== null && !isISO(p.delegatedAt)) throw new Error("Bad delegated time");
    c.delegatedAt = p.delegatedAt;
  }
  if (p.expectBy !== undefined) {
    if (p.expectBy !== null && !DAY.test(p.expectBy) && !isISO(p.expectBy)) throw new Error("Bad expected date");
    c.expectBy = p.expectBy;
  }
  for (const k of ["objective", "winCondition"] as const) {
    if (p[k] !== undefined) {
      if (p[k] !== null && typeof p[k] !== "string") throw new Error(`Bad ${k}`);
      const v = (p[k] ?? "").trim();
      if (v.length > MAX_FRAME) throw new Error(`${k === "objective" ? "Objective" : "Win condition"} is too long`);
      c[k] = v || null;
    }
  }
  if (p.knowHow !== undefined) {
    if (typeof p.knowHow !== "boolean") throw new Error("Bad know-how");
    c.knowHow = p.knowHow;
  }
  if (p.doneAs !== undefined) {
    if (p.doneAs !== null && !oneOf(["Signal", "Noise"], p.doneAs)) throw new Error("Bad done as");
    c.doneAs = p.doneAs;
  }
  return c;
}

export function cleanNew(t: NewTask): NewTask {
  if (!ID.test(t.tempId)) throw new Error("Bad temp id");
  if (!oneOf(LEVELS, t.level)) throw new Error("Bad level");
  if (t.parentId && !ID.test(t.parentId)) throw new Error("Bad parent");
  if ((t.departmentIds ?? []).some((d) => !ID.test(d))) throw new Error("Bad department");
  const p = cleanPatch({
    name: t.name,
    focus: t.focus ?? null,
    focusOrder: t.focusOrder ?? null,
    noise: t.noise ?? false,
    due: t.due ?? null,
    priority: t.priority ?? null,
  });
  return { ...t, ...p, name: p.name! } as NewTask;
}

export type SaveResult = {
  ok: boolean;
  error?: string;
  created: { tempId: string; id: string }[];
  warnings: string[];
};

const MAX_CHANGES = 150; // marking a project done touches everything under it

export async function writeChanges(changes: Change[], creates: NewTask[]) {
  if (changes.length + creates.length > MAX_CHANGES) throw new Error("Too many changes at once");
  const cleanChanges = changes.map((c) => {
    if (!ID.test(c.id)) throw new Error("Bad id");
    return { id: c.id, patch: cleanPatch(c.patch) };
  });
  const cleanCreates = creates.map(cleanNew);
  // The board's rules (lib/boardRules.ts): the whole batch is checked before anything is written.
  // Status through the tree and promotions are done by the database itself as each edit lands.
  const notes: string[] = [];
  if (NEON_BOARD && !USE_MOCK) {
    // Every task needs a mission and every mission a project: a capture with no home goes to the Inbox.
    for (const t of cleanCreates) if (!t.parentId && t.level !== "project") t.parentId = await homeFor(t.level);
    notes.push(...(await checkRules([
      ...cleanCreates.map((t) => ({ create: newRuleTask({ id: t.tempId, name: t.name, level: t.level, parentId: t.parentId ?? null, priority: t.priority, due: t.due }) })),
      ...cleanChanges
        .filter((c) => c.patch.status !== undefined || c.patch.priority !== undefined || c.patch.estMin !== undefined || c.patch.due !== undefined)
        .map((c) => ({
          id: c.id,
          patch: {
            ...(c.patch.status ? { status: c.patch.status } : {}),
            ...(c.patch.priority !== undefined ? { priority: c.patch.priority } : {}),
            ...(c.patch.estMin !== undefined ? { estMin: c.patch.estMin } : {}),
            ...(c.patch.due !== undefined ? { due: c.patch.due } : {}),
          },
        })),
    ])));
  }

  const created: { tempId: string; id: string }[] = [];
  const sprintId = cleanCreates.length ? await getCurrentSprintId() : null;
  // A new item may sit under another one created in the same batch (a pop-up that became a
  // mission with tasks): parents come first, so swap their temp id for the real one.
  const realId = new Map<string, string>();
  for (const draft of cleanCreates) {
    const t = draft.parentId?.startsWith("tmp-") ? { ...draft, parentId: realId.get(draft.parentId) ?? null } : draft;
    const id = USE_MOCK ? mockCreate(t) : await createTask(t, sprintId);
    realId.set(t.tempId, id);
    created.push({ tempId: t.tempId, id });
  }
  // Sequential to stay under Notion's ~3 requests/second. One failure doesn't stop the rest.
  const errors: string[] = [];
  const warnings = new Set<string>();
  for (const c of cleanChanges) {
    if (!Object.keys(c.patch).length) continue;
    try {
      if (USE_MOCK) mockUpdate(c.id, c.patch);
      else {
        // Delegation, Objective, Win Condition and know-how live in the database, everything else in Notion.
        const { delegatedAt, expectBy, objective, winCondition, knowHow, ...rest } = c.patch;
        if (delegatedAt !== undefined || expectBy !== undefined) {
          try {
            await saveDelegation(c.id, { delegatedAt, expectBy });
          } catch (err) {
            console.error("saving a delegation failed", c.id, err);
            errors.push(`Couldn't save the delegated switch: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
        }
        if (objective !== undefined || winCondition !== undefined || knowHow !== undefined) {
          try {
            await saveFrame(c.id, { objective, winCondition, knowHow });
          } catch (err) {
            console.error("saving an objective failed", c.id, err);
            const what = objective === undefined && winCondition === undefined ? "the know-how check" : "the objective";
            errors.push(`Couldn't save ${what}: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
        }
        if (Object.keys(rest).length) {
          const warning = await updateTask(c.id, rest);
          if (warning) warnings.add(warning);
        }
      }
    } catch (err) {
      console.error("save failed", c.id, err);
      errors.push(saveErrorMessage(err));
    }
  }
  // Finished, moved or new work reshuffles the calendar (after the response, so saving stays fast).
  if (NEON_BOARD && (created.length || cleanChanges.some((c) => Object.keys(c.patch).length))) reflowSoon();
  return { created, errors, warnings: [...warnings, ...notes] };
}

function saveErrorMessage(err: unknown) {
  const code = (err as { code?: string }).code;
  if (code === "object_not_found" || code === "restricted_resource")
    return "Notion wouldn't let the site edit that task. Check the board is shared with your integration.";
  if (code === "rate_limited") return "Notion is busy (rate limit). Try again in a few seconds.";
  if (code === "validation_error") return `Notion rejected the change: ${err instanceof Error ? err.message : ""}`;
  return `Couldn't save: ${err instanceof Error ? err.message : String(err)}`;
}
