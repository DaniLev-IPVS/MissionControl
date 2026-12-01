// The board's rules, in one place. The database enforces them (lib/boardRulesSql.ts: triggers on
// mc_tasks, so every write path obeys, whatever it is: the site, /api/tasks, `npm run board`,
// GPT Live, the MCP tools, scripts). This file runs the same rules in TypeScript, so a batch can be
// checked before any of it is written (one clear error, no half-saved edits), the screen can show
// the outcome at once, and tests can check that both sides agree. No imports: the browser, the
// server and `node --test` all load it.
//
// 1. Hierarchy: Project > Mission > Task.
//    - A project is the top line (no parent): a broad initiative of a week or more.
//    - A mission belongs to a project: an outcome reachable in 1 to 6 days.
//    - A task belongs to a mission and takes 5 to 240 minutes; longer work is split into tasks.
//    - Only tasks carry a priority.
// 2. Priority caps: at most 3 open P0 tasks and 3 open P1 tasks (blocked ones count); P2 is open
//    ended. Done and Cancelled tasks don't count.
// 3. Promotion: when a P0 task is closed (Done or Cancelled), the best eligible P1 moves up to P0
//    and the best eligible P2 moves up to P1. When a P1 task is closed, the best eligible P2 moves
//    up to P1. "Best" is the board's own order (position, then creation time, then id). Blocked
//    tasks are never moved up, and a tier that is full stays full.
//    A closed P0/P1 task that is opened again keeps its tier when there is room, and otherwise
//    drops to the next tier that has room.
// 4. Status through the tree (down and up):
//    - Done / Cancelled -> everything still open under it is Done / Cancelled.
//    - Blocked -> everything still open under it is Blocked; leaving Blocked (for anything open)
//      puts what is Blocked under it back to To Start.
//    - Anything in progress -> every item above it is "Working on it".
//    - An item leaving progress (or closing, moving away, being deleted): a parent at "Working on
//      it" with nothing in progress under it any more goes back to To Start, and so on upwards.
//    - Open work under a Done item (added, moved there, or opened again) opens that item again.

export const PRIORITY_TIERS = ["P0", "P1", "P2"] as const;
export const PRIORITY_CAP: Readonly<Record<string, number>> = { P0: 3, P1: 3 };
const NEXT_TIER: Record<string, string> = { P0: "P1", P1: "P2" };
export const TASK_MIN_MINUTES = 5;
export const TASK_MAX_MINUTES = 240;
/** A mission's start and due date are at most this many days apart (1 to 6 days of work). */
export const MISSION_MAX_SPAN_DAYS = 5;
/** A project's start and due date are at least this many days apart (a week or more). */
export const PROJECT_MIN_SPAN_DAYS = 6;
export const PARENT_LEVEL: Readonly<Record<string, string>> = { mission: "project", task: "mission" };

const CLOSED = ["Done", "Cancelled"];
const DOING = ["Working on it", "Under Review", "Fulfilled"];
const WORKING = "Working on it";
const TODO = "To Start";
const BLOCKED = "Blocked";

export const isOpenStatus = (s: string | null | undefined) => !CLOSED.includes(s ?? TODO);
export const isDoingStatus = (s: string | null | undefined) => DOING.includes(s ?? "");
export const canHavePriority = (level: string | null | undefined) => level === "task";

/** What the AI and the tools are told, so what they suggest already fits. */
export const RULES_TEXT = `Board rules (enforced, so anything else is refused):
- Levels: project > mission > task. A project has no parent and is a broad initiative of a week or more. A mission sits under a project and is an outcome reachable in 1 to 6 days. A task sits under a mission and takes 5 to 240 minutes: split longer work into several tasks.
- Only tasks have a priority (P0, P1, P2); projects and missions never do.
- At most 3 open P0 tasks and 3 open P1 tasks (blocked ones count); P2 has no limit. When a P0 or P1 task is finished, the next unblocked task below moves up on its own.
- Status flows through the tree: finishing or cancelling an item closes everything open under it; blocking it blocks everything open under it; anything in progress puts the items above it in "Working on it", and when nothing under them is in progress any more they go back to "To Start".`;

// ---- Messages (the SQL raises the same words) -----------------------------------------

const lv = (level: string | null | undefined) => level ?? "item with no level";
export const ruleMessage = {
  badPriority: (p: string) => `“${p}” isn't a priority: use P0, P1 or P2.`,
  priorityNotTask: (level: string | null | undefined) => `Only tasks have a priority: a ${lv(level)} can't have one.`,
  cap: (tier: string, name: string) =>
    `${tier} is full: it already holds ${PRIORITY_CAP[tier]} open tasks (blocked ones count). Finish one or move one down before making “${name}” ${tier}.`,
  noLevel: (name: string) => `“${name}” needs a level: project, mission or task.`,
  projectTop: (name: string) => `“${name}” is a project, and a project is the top line: it can't sit under another item.`,
  needsParent: (level: string, name: string) => `Every ${level} belongs to a ${PARENT_LEVEL[level]}: put “${name}” under one.`,
  missingParent: (name: string) => `The item “${name}” is meant to sit under isn't on the board.`,
  wrongParent: (level: string, pname: string, plevel: string | null | undefined) =>
    `A ${level} goes under a ${PARENT_LEVEL[level]}, and “${pname}” is a ${lv(plevel)}.`,
  childrenDontFit: (name: string, childLevel: string, childName: string, level: string) =>
    `“${name}” has a ${childLevel} under it (“${childName}”), so it can't become a ${level}. Move that first.`,
  length: (name: string) =>
    `A task takes ${TASK_MIN_MINUTES} minutes to ${TASK_MAX_MINUTES / 60} hours, so “${name}” can't be that long. Split longer work into more tasks.`,
  missionSpan: (name: string) =>
    `A mission is 1 to 6 days of work, so “${name}” can't start more than ${MISSION_MAX_SPAN_DAYS} days before it's due. Split it or make it a project.`,
  projectSpan: (name: string) => `A project runs a week or more, so “${name}” can't be due within ${PROJECT_MIN_SPAN_DAYS} days of its start. Make it a mission.`,
};

export class RuleError extends Error {}

// ---- The simulator ----------------------------------------------------------------------

export type RuleTask = {
  id: string;
  name: string;
  parentId: string | null;
  level: string | null;
  status: string;
  priority: string | null;
  position: number;
  createdAt: string;
  estMin?: number | null;
  start?: string | null;
  due?: string | null;
};
export type RulePatch = Partial<Pick<RuleTask, "name" | "parentId" | "level" | "status" | "priority" | "estMin" | "start" | "due">>;
/** One write, in order: an edit of an existing item, or a new one. */
export type RuleEdit = { id: string; patch: RulePatch } | { create: RuleTask };
/** A change the rules made on their own (not one you asked for). */
export type RuleEffect = { id: string; name: string; field: "status" | "priority"; from: string | null; to: string | null; why: "tree" | "promotion" | "reopen" | "level" };
export type RuleResult = { ok: true; tasks: RuleTask[]; effects: RuleEffect[] } | { ok: false; error: string; tasks: RuleTask[]; effects: RuleEffect[] };

/** Board order: position, then creation time, then id. The best task comes first. */
export function rankCompare(a: Pick<RuleTask, "position" | "createdAt" | "id">, b: Pick<RuleTask, "position" | "createdAt" | "id">) {
  return (a.position - b.position) || cmp(Date.parse(a.createdAt) || 0, Date.parse(b.createdAt) || 0) || cmp(a.id, b.id);
}
const cmp = <T>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);
const day = (s: string | null | undefined) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s.slice(0, 10) + "T00:00:00Z") : null);

/**
 * Apply `edits` one after another the way the database does, and return the board afterwards
 * plus every change the rules made on their own. Stops at the first rule an edit breaks.
 * `tasks` is every item on the board that isn't deleted (finished ones too: they are parents).
 */
export function simulate(tasks: RuleTask[], edits: RuleEdit[]): RuleResult {
  const m = new Map<string, RuleTask>(tasks.map((t) => [t.id, { ...t }]));
  const effects: RuleEffect[] = [];
  const out = () => [...m.values()];
  try {
    for (const e of edits) {
      if ("create" in e) write(null, { ...e.create, status: e.create.status || TODO }, 1, null);
      else {
        const old = m.get(e.id);
        if (!old) continue; // not on this board (a shared Influity task): the rules don't cover it
        write(old, { ...old, ...e.patch }, 1, null, e.patch);
      }
    }
    return { ok: true, tasks: out(), effects };
  } catch (err) {
    if (err instanceof RuleError) return { ok: false, error: err.message, tasks: out(), effects };
    throw err;
  }

  function kids(id: string) {
    return out().filter((t) => t.parentId === id);
  }
  function under(id: string) {
    const all: RuleTask[] = [];
    const seen = new Set([id]);
    const walk = (p: string) => {
      for (const k of kids(p)) if (!seen.has(k.id)) { seen.add(k.id); all.push(k); walk(k.id); }
    };
    walk(id);
    return all;
  }
  function above(id: string) {
    const all: RuleTask[] = [];
    const seen = new Set([id]);
    for (let p = m.get(id)?.parentId ?? null; p && !seen.has(p) && m.has(p); p = m.get(p)!.parentId) { seen.add(p); all.push(m.get(p)!); }
    return all;
  }
  function openIn(tier: string, skip?: string) {
    let n = 0;
    for (const t of m.values()) if (t.id !== skip && t.level === "task" && t.priority === tier && isOpenStatus(t.status)) n++;
    return n;
  }

  /** BEFORE: checks and fixes on the row itself. */
  function before(old: RuleTask | null, next: RuleTask) {
    const explicit = !old || next.priority !== old.priority;
    if (next.priority != null && !(PRIORITY_TIERS as readonly string[]).includes(next.priority)) throw new RuleError(ruleMessage.badPriority(next.priority));
    if (next.priority != null && next.level !== "task") {
      if (explicit) throw new RuleError(ruleMessage.priorityNotTask(next.level));
      if (next.level) next.priority = null; // became a project or mission: its priority goes (old level-less history keeps its own)
    }
    if (next.level === "task" && next.estMin != null && (next.estMin < TASK_MIN_MINUTES || next.estMin > TASK_MAX_MINUTES) &&
      (!old || next.estMin !== old.estMin || next.level !== old.level)) throw new RuleError(ruleMessage.length(next.name));
    const s = day(next.start), d = day(next.due);
    if (s !== null && d !== null && d >= s && (!old || next.start !== old.start || next.due !== old.due || next.level !== old.level)) {
      const span = (d - s) / 86_400_000;
      if (next.level === "mission" && span > MISSION_MAX_SPAN_DAYS) throw new RuleError(ruleMessage.missionSpan(next.name));
      if (next.level === "project" && span < PROJECT_MIN_SPAN_DAYS) throw new RuleError(ruleMessage.projectSpan(next.name));
    }
    // Opened again: keep the tier if it has room, else the next one that does.
    const reopened = !!old && !isOpenStatus(old.status) && isOpenStatus(next.status);
    if (reopened && !explicit && next.level === "task" && next.priority && next.priority in PRIORITY_CAP) {
      let tier = next.priority;
      while (tier in PRIORITY_CAP && openIn(tier, next.id) >= PRIORITY_CAP[tier]) tier = NEXT_TIER[tier];
      next.priority = tier;
    }
  }

  /** One write: BEFORE, the row, then the AFTER rules (the tree only for what you changed yourself). */
  function write(old: RuleTask | null, next: RuleTask, depth: number, why: RuleEffect["why"] | null, asked?: RulePatch) {
    before(old, next);
    m.set(next.id, next);
    note(old, next, depth === 1 ? null : why, asked);
    if (depth === 1) tree(old, next);
    after(old, next.id);
  }

  /** Several rows in one statement: every row is written first, then each one's AFTER rules run. */
  function writeMany(rows: RuleTask[], patch: RulePatch, why: RuleEffect["why"]) {
    const done: [RuleTask, string][] = [];
    for (const r of [...rows].sort(rankCompare)) {
      const old = m.get(r.id)!;
      const next = { ...old, ...patch };
      before(old, next);
      m.set(next.id, next);
      note(old, next, why);
      done.push([old, next.id]);
    }
    for (const [old, id] of done) after(old, id);
  }

  /** Record what the rules changed on their own. For your own edit, only a priority that came out
   *  different from the one you asked for (opened again into a full tier, or no longer a task). */
  function note(old: RuleTask | null, next: RuleTask, why: RuleEffect["why"] | null, asked?: RulePatch) {
    if (!old) return;
    const push = (field: "status" | "priority", from: string | null, to: string | null, w: RuleEffect["why"]) =>
      effects.push({ id: next.id, name: next.name, field, from, to, why: w });
    if (why) {
      if (old.status !== next.status) push("status", old.status, next.status, why);
      if (old.priority !== next.priority) push("priority", old.priority, next.priority, why);
      return;
    }
    const wanted = asked && "priority" in asked ? (asked.priority ?? null) : old.priority;
    if (next.priority !== wanted) push("priority", old.priority, next.priority, next.level !== old.level ? "level" : "reopen");
  }

  /** AFTER: promotion, then the checks on the row as it is now. */
  function after(old: RuleTask | null, id: string) {
    const cur = m.get(id)!;
    if (old && old.level === "task" && (old.priority === "P0" || old.priority === "P1") && isOpenStatus(old.status) && !isOpenStatus(cur.status))
      promote(old.priority);
    check(old, m.get(id)!);
  }

  function promote(freed: string) {
    const best = (tier: string) =>
      out().filter((t) => t.level === "task" && t.priority === tier && isOpenStatus(t.status) && t.status !== BLOCKED).sort(rankCompare)[0];
    if (freed === "P0" && openIn("P0") < PRIORITY_CAP.P0) {
      const p = best("P1");
      if (p) write(p, { ...p, priority: "P0" }, 2, "promotion");
    }
    if (openIn("P1") < PRIORITY_CAP.P1) {
      const p = best("P2");
      if (p) write(p, { ...p, priority: "P1" }, 2, "promotion");
    }
  }

  function check(old: RuleTask | null, cur: RuleTask) {
    if (!old || old.level !== cur.level || old.parentId !== cur.parentId) {
      if (!cur.level) throw new RuleError(ruleMessage.noLevel(cur.name));
      if (cur.level === "project") {
        if (cur.parentId) throw new RuleError(ruleMessage.projectTop(cur.name));
      } else {
        if (!cur.parentId) throw new RuleError(ruleMessage.needsParent(cur.level, cur.name));
        const p = m.get(cur.parentId);
        if (!p) throw new RuleError(ruleMessage.missingParent(cur.name));
        if (p.level !== PARENT_LEVEL[cur.level]) throw new RuleError(ruleMessage.wrongParent(cur.level, p.name, p.level));
      }
      if (old && old.level !== cur.level) {
        const bad = kids(cur.id).find((k) => k.level && PARENT_LEVEL[k.level] !== cur.level);
        if (bad) throw new RuleError(ruleMessage.childrenDontFit(cur.name, bad.level!, bad.name, cur.level));
      }
    }
    if (cur.level === "task" && cur.priority && cur.priority in PRIORITY_CAP && isOpenStatus(cur.status) && openIn(cur.priority) > PRIORITY_CAP[cur.priority])
      throw new RuleError(ruleMessage.cap(cur.priority, cur.name));
  }

  /** The status rules through the tree, for an item you changed yourself. */
  function tree(old: RuleTask | null, next: RuleTask) {
    const was = old?.status ?? null;
    const now = next.status;
    if (old && was !== now) {
      if (!isOpenStatus(now)) writeMany(under(next.id).filter((d) => isOpenStatus(d.status)), { status: now }, "tree");
      else if (now === BLOCKED) writeMany(under(next.id).filter((d) => isOpenStatus(d.status) && d.status !== BLOCKED), { status: BLOCKED }, "tree");
      else if (was === BLOCKED) writeMany(under(next.id).filter((d) => d.status === BLOCKED), { status: TODO }, "tree");
    }
    const moved = !!old && old.parentId !== next.parentId;
    if (isDoingStatus(now) && (!old || !isDoingStatus(was) || moved)) {
      writeMany(above(next.id).filter((a) => !isDoingStatus(a.status) && a.status !== "Cancelled"), { status: WORKING }, "tree");
    } else if (isOpenStatus(now) && (!old || moved || !isOpenStatus(was))) {
      writeMany(above(next.id).filter((a) => a.status === "Done"), { status: TODO }, "tree");
    }
    if (old && was !== now && !isDoingStatus(now) && (isDoingStatus(was) || !isOpenStatus(now))) settle(next.parentId);
    if (moved) settle(old!.parentId);
  }

  /** A parent at "Working on it" with nothing in progress under it goes back to To Start, upwards. */
  function settle(start: string | null) {
    for (let id = start, guard = 0; id && guard < 50; guard++) {
      const p = m.get(id);
      if (!p || p.status !== WORKING) return;
      if (kids(id).some((k) => isDoingStatus(k.status))) return;
      write(p, { ...p, status: TODO }, 2, "tree");
      id = p.parentId;
    }
  }
}

/** Effects as short sentences ("“Send the invoice” moved up to P0."). */
export function describeEffects(effects: RuleEffect[]): string[] {
  const lines: string[] = [];
  const promoted = effects.filter((e) => e.field === "priority" && e.why === "promotion");
  for (const e of promoted) lines.push(`“${e.name}” moved up to ${e.to}.`);
  for (const e of effects.filter((x) => x.field === "priority" && x.why === "reopen")) lines.push(`“${e.name}” came back as ${e.to}: ${e.from} is full.`);
  for (const e of effects.filter((x) => x.field === "priority" && x.why === "level")) lines.push(`“${e.name}” lost its ${e.from}: only tasks have a priority.`);
  return lines;
}
