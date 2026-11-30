// Shared helpers for the Database view: lookups, nesting, colors, lengths.
import { STATUS_GROUPS } from "@/lib/config";
import type { DbDepartment, DbSprint, DbTask } from "@/lib/db-types";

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

const EMPTY = "__none";

export const isEmptyGroup = (key: string) => key === EMPTY;

const SPRINT_RANK: Record<DbSprint["status"], number> = { Current: 0, Next: 1, Future: 2, Last: 3, Past: 4 };
export const sprintRank = (s: DbSprint) => SPRINT_RANK[s.status];

export type TreeRow = {
  task: DbTask;
  depth: number;
  /** Sub-items of this row that are in the list (open or closed). */
  childCount: number;
  /** Ring color, shared by siblings: it comes from the parent (a root uses its own id). */
  hue: number;
  /** Shown only to keep the levels whole: a finished or filtered-out parent of rows in view. */
  context?: boolean;
};

const TREE_HUES = [210, 265, 150, 25, 330, 185, 45, 290, 100, 0, 235, 160];
export function treeHue(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TREE_HUES[h % TREE_HUES.length];
}

/** A heading in the tree that holds items missing a level above them. */
export type BucketRow = { bucket: "no-project" | "no-mission"; key: string; label: string; count: number };
export type TreeItem = TreeRow | BucketRow;
export const isBucket = (x: TreeItem): x is BucketRow => "bucket" in x;

/**
 * Project > mission > task as a tree: sub-items sit right under their parent when the parent is
 * in the list, and only show while it's open. A row whose parent is filtered out becomes a root.
 *
 * Levels are kept honest: projects are the top line. A mission that has no project, or a task
 * with no mission, never sits beside the projects; it goes under a heading that says what's
 * missing ("Missions without a project", "Tasks without a mission"), at the end.
 */
export function buildTree(list: DbTask[], isOpen: (id: string) => boolean, scope = "", all?: Map<string, DbTask>): TreeItem[] {
  // A row whose parent isn't in view (finished, or filtered out) brings that parent, and its
  // parent, along as faded context rows, so a task never floats up beside the projects.
  const context = new Set<string>();
  if (all) {
    const have = new Set(list.map((t) => t.id));
    const extra: DbTask[] = [];
    for (const t of list) {
      let p = t.parentId ? all.get(t.parentId) : undefined;
      for (let guard = 0; p && guard < 6 && !have.has(p.id); guard++) {
        have.add(p.id);
        context.add(p.id);
        extra.push(p);
        p = p.parentId ? all.get(p.parentId) : undefined;
      }
    }
    list = [...list, ...extra];
  }
  const inList = new Set(list.map((t) => t.id));
  const children = new Map<string, DbTask[]>();
  const roots: DbTask[] = [];
  const noProject: DbTask[] = [];
  const noMission: DbTask[] = [];
  for (const t of list) {
    if (t.parentId && t.parentId !== t.id && inList.has(t.parentId)) {
      if (!children.has(t.parentId)) children.set(t.parentId, []);
      children.get(t.parentId)!.push(t);
    } else if (t.parentId || t.level === "project") roots.push(t); // its parent is just filtered out
    else if (t.level === "mission") noProject.push(t);
    else noMission.push(t);
  }
  const out: TreeItem[] = [];
  const seen = new Set<string>();
  const walk = (t: DbTask, depth: number, hue: number) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    const kids = children.get(t.id) ?? [];
    out.push({ task: t, depth, childCount: kids.length, hue, ...(context.has(t.id) ? { context: true } : {}) });
    if (kids.length && isOpen(t.id)) {
      const childHue = treeHue(t.id);
      for (const c of kids) walk(c, depth + 1, childHue);
    }
  };
  for (const r of roots) walk(r, 0, treeHue(r.parentId ?? r.id));
  const bucket = (kind: BucketRow["bucket"], label: string, items: DbTask[]) => {
    if (!items.length) return;
    const key = `__${kind}${scope ? `:${scope}` : ""}`;
    out.push({ bucket: kind, key, label, count: items.length });
    if (isOpen(key)) for (const t of items) walk(t, 1, treeHue(key));
  };
  bucket("no-project", "Missions without a project", noProject);
  bucket("no-mission", "Tasks without a mission", noMission);
  return out;
}

/** Order rows so sub-items sit right under their parent (every level open). */
export function nestTasks(list: DbTask[]): { task: DbTask; depth: number }[] {
  return buildTree(list, () => true).filter((x): x is TreeRow => !isBucket(x));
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
export function groupDefaults(by: string | null, key: string): Partial<DbTask> {
  if (!by || key === EMPTY || key === "all") return {};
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
