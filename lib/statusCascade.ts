import { STATUS_GROUPS, isDoneStatus } from "./config";

// How a status change moves through the tree (project > mission > task). Pure, so the server
// (authoritative, every write path) and the Database view (instant on screen) run the same rules.
//
// Down, closing and blocking:
//   Done      -> everything still open under it is Done (Cancelled items stay Cancelled).
//   Cancelled -> everything still open under it is Cancelled (Done items stay Done).
//   Blocked   -> everything still open under it is Blocked.
//   Unblocked -> leaving Blocked (for anything but Done or Cancelled) puts everything Blocked
//                under it back to To Start.
// Up, working:
//   An item going into progress puts every item above it into "Working on it".
//   An item leaving progress: a parent at "Working on it" with no child in progress any more goes
//   back to "To Start", as long as it still has open work (with nothing open left, closing it is
//   your call). That parent leaving progress is checked against its own parent the same way.

export type StatusNode = { id: string; parentId: string | null; status: string };

const WORKING = "Working on it";
const TODO = "To Start";
const isDoing = (s: string | undefined) => (STATUS_GROUPS.doing as readonly string[]).includes(s ?? "");

/** The extra status changes that `changed` sets off. Items in `changed` keep the status given. */
export function cascadeStatus(tasks: StatusNode[], changed: { id: string; status: string }[]): { id: string; status: string }[] {
  const status = new Map(tasks.map((t) => [t.id, t.status]));
  const parent = new Map(tasks.map((t) => [t.id, t.parentId]));
  const kids = new Map<string, string[]>();
  for (const t of tasks) if (t.parentId) kids.set(t.parentId, [...(kids.get(t.parentId) ?? []), t.id]);

  const fixed = new Set(changed.map((c) => c.id));
  const before = new Map(changed.map((c) => [c.id, status.get(c.id)]));
  for (const c of changed) status.set(c.id, c.status);

  const out = new Map<string, string>();
  const set = (id: string, s: string) => {
    if (fixed.has(id) || status.get(id) === s) return false;
    status.set(id, s);
    out.set(id, s);
    return true;
  };
  const under = (id: string) => {
    const all: string[] = [];
    const seen = new Set([id]);
    const walk = (p: string) => {
      for (const k of kids.get(p) ?? []) if (!seen.has(k)) { seen.add(k); all.push(k); walk(k); }
    };
    walk(id);
    return all;
  };
  const above = (id: string) => {
    const all: string[] = [];
    const seen = new Set([id]);
    for (let p = parent.get(id) ?? null; p && !seen.has(p) && status.has(p); p = parent.get(p) ?? null) { seen.add(p); all.push(p); }
    return all;
  };
  // A parent left at "Working on it" with nothing in progress under it goes back to To Start.
  const settle = (child: string) => {
    for (let p = parent.get(child) ?? null, seen = new Set<string>(); p && !seen.has(p) && status.has(p); p = parent.get(p) ?? null) {
      seen.add(p);
      if (status.get(p) !== WORKING || fixed.has(p)) return;
      const ks = kids.get(p) ?? [];
      if (ks.some((k) => isDoing(status.get(k)))) return;
      if (!ks.some((k) => !isDoneStatus(status.get(k) ?? null))) return; // nothing open: leave closing it to you
      set(p, TODO);
    }
  };

  for (const c of changed) {
    const was = before.get(c.id);
    const now = c.status;
    if (was === now) continue;
    if (now === "Done" || now === "Cancelled") {
      for (const d of under(c.id)) if (!isDoneStatus(status.get(d) ?? null)) set(d, now);
    } else if (now === "Blocked") {
      for (const d of under(c.id)) if (!isDoneStatus(status.get(d) ?? null)) set(d, "Blocked");
    } else if (was === "Blocked") {
      for (const d of under(c.id)) if (status.get(d) === "Blocked") set(d, TODO);
    }
    if (isDoing(now)) {
      for (const a of above(c.id)) if (!isDoing(status.get(a)) && status.get(a) !== "Cancelled") set(a, WORKING);
    } else if (isDoing(was) || now === "Done" || now === "Cancelled") {
      settle(c.id);
    }
  }
  return [...out].map(([id, s]) => ({ id, status: s }));
}
