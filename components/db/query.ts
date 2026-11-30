// Filtering, sorting and grouping for the Database view. Pure functions over loaded rows.
import { ALL_STATUSES, LEVELS, LEVEL_LABELS, PRIORITIES, STATUS_GROUPS, isDoneStatus } from "@/lib/config";
import type { DbDepartment, DbField, DbSprint, DbTask, Filter, GroupField, Sort, ViewConfig } from "@/lib/db-types";

export type Lookup = {
  departments: Map<string, DbDepartment>;
  sprints: Map<string, DbSprint>;
  tasks: Map<string, DbTask>;
};

export function makeLookup(tasks: DbTask[], departments: DbDepartment[], sprints: DbSprint[]): Lookup {
  return {
    departments: new Map(departments.map((d) => [d.id, d])),
    sprints: new Map(sprints.map((s) => [s.id, s])),
    tasks: new Map(tasks.map((t) => [t.id, t])),
  };
}

/** The ids a relation field holds on a task ("" = empty). */
function relIds(t: DbTask, field: DbField): string[] {
  switch (field) {
    case "department": return t.departmentIds;
    case "sprint": return t.sprintId ? [t.sprintId] : [];
    case "parent": return t.parentId ? [t.parentId] : [];
    case "status": return [t.status];
    case "priority": return t.priority ? [t.priority] : [];
    case "level": return t.level ? [t.level] : [];
    default: return [];
  }
}

function scalar(t: DbTask, field: DbField, lk: Lookup): string | number | null {
  switch (field) {
    case "name": return t.name.toLowerCase();
    case "status": return ALL_STATUSES.indexOf(t.status as (typeof ALL_STATUSES)[number]);
    case "priority": return t.priority ? PRIORITIES.indexOf(t.priority as (typeof PRIORITIES)[number]) : null;
    case "level": return t.level ? LEVELS.indexOf(t.level) : null;
    case "department": return t.departmentIds.map((id) => lk.departments.get(id)?.name ?? "").sort()[0]?.toLowerCase() ?? null;
    case "sprint": return t.sprintId ? (lk.sprints.get(t.sprintId)?.startDate ?? lk.sprints.get(t.sprintId)?.name ?? null) : null;
    case "parent": return t.parentId ? (lk.tasks.get(t.parentId)?.name.toLowerCase() ?? null) : null;
    case "due": return t.due ? t.due.slice(0, 10) : null;
    case "estMin": return t.estMin;
    case "createdAt": return t.createdAt;
    case "doneAt": return t.doneAt;
  }
}

function matches(t: DbTask, f: Filter, lk: Lookup, currentSprintId: string | null): boolean {
  if (f.field === "name") {
    const v = (f.values[0] ?? "").toLowerCase();
    if (f.op === "empty") return !t.name.trim();
    if (f.op === "not_empty") return !!t.name.trim();
    return f.op === "is_not" ? !t.name.toLowerCase().includes(v) : t.name.toLowerCase().includes(v);
  }
  if (f.field === "due" || f.field === "createdAt" || f.field === "doneAt" || f.field === "estMin") {
    const raw = scalar(t, f.field, lk);
    if (f.op === "empty") return raw === null;
    if (f.op === "not_empty") return raw !== null;
    if (raw === null) return false;
    const v = f.values[0] ?? "";
    if (!v) return true;
    const a = typeof raw === "number" ? raw : String(raw).slice(0, 10);
    const b = typeof raw === "number" ? Number(v) : v;
    if (f.op === "before") return a < b;
    if (f.op === "after") return a > b;
    return a === b;
  }
  const have = relIds(t, f.field);
  if (f.op === "empty") return have.length === 0;
  if (f.op === "not_empty") return have.length > 0;
  // "current" stands for whichever sprint is Current right now.
  const wanted = f.values.map((v) => (v === "current" ? (currentSprintId ?? "") : v));
  if (!wanted.length) return true;
  const any = have.some((h) => wanted.includes(h));
  return f.op === "is_not" ? !any : any;
}

export function applyView(tasks: DbTask[], view: ViewConfig, lk: Lookup, currentSprintId: string | null, search: string) {
  const q = search.trim().toLowerCase();
  const list = tasks.filter(
    (t) =>
      (view.showDone || !isDoneStatus(t.status)) &&
      (!q || t.name.toLowerCase().includes(q)) &&
      view.filters.every((f) => matches(t, f, lk, currentSprintId)),
  );
  return sortTasks(list, view.sorts, lk);
}

export function sortTasks(list: DbTask[], sorts: Sort[], lk: Lookup) {
  const keys = sorts.length ? sorts : [{ field: "createdAt" as DbField, dir: "asc" as const }];
  return [...list].sort((a, b) => {
    for (const s of keys) {
      const x = scalar(a, s.field, lk);
      const y = scalar(b, s.field, lk);
      if (x === y) continue;
      // Empty values always sink to the bottom, like Notion.
      if (x === null) return 1;
      if (y === null) return -1;
      const c = x < y ? -1 : 1;
      return s.dir === "asc" ? c : -c;
    }
    return a.position - b.position;
  });
}

export type Group = { key: string; label: string; color?: string; tasks: DbTask[] };

const EMPTY = "__none";

/** Group rows by a field. A task under two departments shows in both, like Notion. */
export function groupTasks(list: DbTask[], by: GroupField, lk: Lookup, departments: DbDepartment[], sprints: DbSprint[], showEmpty = false): Group[] {
  if (by === "none") return [{ key: "all", label: "All", tasks: list }];
  const buckets = new Map<string, DbTask[]>();
  for (const t of list) {
    const keys = relIds(t, by);
    for (const k of keys.length ? keys : [EMPTY]) {
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k)!.push(t);
    }
  }
  let order: { key: string; label: string; color?: string }[];
  switch (by) {
    case "status":
      order = ALL_STATUSES.map((s) => ({ key: s, label: s, color: statusColor(s) }));
      break;
    case "priority":
      order = PRIORITIES.map((p) => ({ key: p, label: p }));
      break;
    case "level":
      order = LEVELS.map((l) => ({ key: l, label: LEVEL_LABELS[l] }));
      break;
    case "department":
      order = departments.filter((d) => !d.archived || buckets.has(d.id)).map((d) => ({ key: d.id, label: d.name, color: d.color }));
      break;
    case "sprint":
      order = [...sprints]
        .sort((a, b) => SPRINT_RANK[a.status] - SPRINT_RANK[b.status] || (b.startDate ?? "").localeCompare(a.startDate ?? ""))
        .map((s) => ({ key: s.id, label: `${s.name}${s.status === "Current" ? " · current" : ""}` }));
      break;
    case "parent":
      order = [...buckets.keys()].filter((k) => k !== EMPTY).map((k) => ({ key: k, label: lk.tasks.get(k)?.name ?? "(not loaded)" }))
        .sort((a, b) => a.label.localeCompare(b.label));
      break;
  }
  const groups: Group[] = order
    .filter((o) => showEmpty || buckets.has(o.key))
    .map((o) => ({ ...o, tasks: buckets.get(o.key) ?? [] }));
  if (buckets.has(EMPTY) || showEmpty) groups.push({ key: EMPTY, label: `No ${by}`, tasks: buckets.get(EMPTY) ?? [] });
  return groups;
}

export const isEmptyGroup = (key: string) => key === EMPTY;

const SPRINT_RANK: Record<DbSprint["status"], number> = { Current: 0, Next: 1, Future: 2, Last: 3, Past: 4 };
export const sprintRank = (s: DbSprint) => SPRINT_RANK[s.status];

/** Order rows so sub-items sit right under their parent (when the parent is in the list). */
export function nestTasks(list: DbTask[]): { task: DbTask; depth: number }[] {
  const inList = new Set(list.map((t) => t.id));
  const children = new Map<string, DbTask[]>();
  const roots: DbTask[] = [];
  for (const t of list) {
    if (t.parentId && inList.has(t.parentId)) {
      if (!children.has(t.parentId)) children.set(t.parentId, []);
      children.get(t.parentId)!.push(t);
    } else roots.push(t);
  }
  const out: { task: DbTask; depth: number }[] = [];
  const walk = (t: DbTask, depth: number, seen: Set<string>) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    out.push({ task: t, depth });
    for (const c of children.get(t.id) ?? []) walk(c, depth + 1, seen);
  };
  const seen = new Set<string>();
  for (const r of roots) walk(r, 0, seen);
  return out;
}

// ---- Colors (Notion's palette, tuned for the dark glass) ---------------------------------
export const COLOR_HEX: Record<string, string> = {
  gray: "#9aa3b5", brown: "#c09a7a", orange: "#e89558", yellow: "#f2d45c", green: "#3fdc8f",
  blue: "#5b9dff", purple: "#b18cff", pink: "#f29bd4", red: "#ff5a74",
};

const STATUS_COLOR: Record<string, string> = {
  Backlog: "gray", Groom: "purple", "To Start": "yellow", Unblocked: "orange", Blocked: "red", BLOCKING: "pink",
  "Working on it": "blue", "Under Review": "orange", Fulfilled: "green", Done: "green", Cancelled: "pink",
};
export const statusColor = (s: string) => STATUS_COLOR[s] ?? "gray";
export const statusGroupOf = (s: string) =>
  (Object.entries(STATUS_GROUPS).find(([, list]) => (list as readonly string[]).includes(s))?.[0] ?? "todo") as keyof typeof STATUS_GROUPS;

/** Default values a new row gets when added inside a group (so it lands in that group). */
export function groupDefaults(by: GroupField, key: string): Partial<DbTask> {
  if (key === EMPTY || key === "all") return {};
  switch (by) {
    case "status": return { status: key };
    case "priority": return { priority: key };
    case "level": return { level: key as DbTask["level"] };
    case "department": return { departmentIds: [key] };
    case "sprint": return { sprintId: key };
    case "parent": return { parentId: key };
    default: return {};
  }
}

export const fmtLength = (min: number | null) =>
  min === null ? "" : min < 60 ? `${min}m` : `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ""}`;

/** "1h 30m", "90", "1.5h", "45m" -> minutes. */
export function parseLength(s: string): number | null {
  const v = s.trim().toLowerCase();
  if (!v) return null;
  const hm = v.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d+)\s*m?)?$/);
  if (hm) return Math.round(Number(hm[1]) * 60 + (hm[2] ? Number(hm[2]) : 0));
  const m = v.match(/^(\d+)\s*m?$/);
  return m ? Number(m[1]) : NaN;
}
