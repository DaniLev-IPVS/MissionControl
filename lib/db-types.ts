// Types for the Database view (tasks, departments, sprints), shared by the server and the browser.
import type { Level } from "./config";

export type DbTask = {
  id: string;
  name: string;
  status: string;
  priority: string | null;
  level: Level | null;
  due: string | null;
  /** When work starts (YYYY-MM-DD). */
  start: string | null;
  estMin: number | null;
  estByAi: boolean;
  parentId: string | null;
  sprintId: string | null;
  departmentIds: string[];
  blockedByIds: string[];
  focus: string | null;
  noise: boolean;
  doneAt: string | null;
  position: number;
  createdAt: string;
  updatedAt: string;
};

export type DbDepartment = {
  id: string;
  name: string;
  color: string;
  status: string;
  position: number;
  archived: boolean;
};

/** Notion's sprint statuses, kept as-is: Current, Next and Future ahead; Last and Past behind. */
export const SPRINT_STATUSES = ["Current", "Next", "Future", "Last", "Past"] as const;
export type SprintStatus = (typeof SPRINT_STATUSES)[number];

export type DbSprint = {
  id: string;
  number: number | null;
  name: string;
  startDate: string | null;
  endDate: string | null;
  status: SprintStatus;
  goal: string;
};

export type SprintLogEntry = { id: number; at: string; sprintId: string | null; summary: string };

export type SprintSettings = {
  /** Days per sprint. */
  lengthDays: number;
  /** Move unfinished tasks into the next sprint when a sprint ends. */
  carryOver: boolean;
  /** Open tasks without a sprint whose due date falls inside a sprint join it. */
  assignByDue: boolean;
};
export const DEFAULT_SPRINT_SETTINGS: SprintSettings = { lengthDays: 14, carryOver: true, assignByDue: true };

// ---- Databases and their views ------------------------------------------------------------
//
// Two kinds of database:
//   collection  Tasks, Departments: items you add, finish and remove.
//   timeline    Sprints, Blocks: periods of time back to back. One runs now, the next waits,
//               the past is closed (nothing new goes into a period that has ended).

export type DbKind = "tasks" | "departments" | "sprints" | "blocks";
export type DbType = "collection" | "timeline";
export const DB_TYPE: Record<DbKind, DbType> = { tasks: "collection", departments: "collection", sprints: "timeline", blocks: "timeline" };

export type Layout = "table" | "list" | "board" | "calendar" | "timeline" | "now";
export const LAYOUTS_FOR: Record<DbType, Layout[]> = {
  collection: ["table", "list", "board", "calendar", "timeline"],
  timeline: ["now", "timeline", "table", "calendar"],
};
export const LAYOUT_LABELS: Record<Layout, string> = {
  table: "Table", list: "To-do list", board: "Board", calendar: "Calendar", timeline: "Timeline", now: "Now",
};

export type FilterOp =
  | "is" // any of the values
  | "is_not" // none of the values
  | "empty"
  | "not_empty"
  | "contains" // text
  | "before" // dates (YYYY-MM-DD) and numbers
  | "after";

/** `field` is a column key of the database the view belongs to. */
export type Filter = { id: string; field: string; op: FilterOp; values: string[] };
export type Sort = { field: string; dir: "asc" | "desc" };

export type ViewConfig = {
  db: DbKind;
  layout: Layout;
  /** Table and list: group rows by this column (null = no grouping). */
  groupBy: string | null;
  /** Board: the column whose values make the board's columns. */
  boardBy: string | null;
  filters: Filter[];
  sorts: Sort[];
  /** Show finished tasks / archived departments / past periods. */
  showDone: boolean;
  /** Tasks table: indent sub-items under their parent when not grouped. */
  nest: boolean;
  hidden: string[];
  /** Table: the columns to show, in order (null = every column but the hidden ones). */
  columns?: string[] | null;
};

export type SavedView = { id: string; name: string; config: ViewConfig; position: number };

export type DbBlock = {
  id: string;
  label: string;
  start: string; // ISO
  end: string; // ISO
  departmentIds: string[];
  taskIds: string[];
  knowHowOnly: boolean;
  kind: "area" | "priority" | "unknown" | "known" | "free";
  /** Made by the block plan (and replaced when it's applied again). */
  fromPlan: boolean;
  /** Tasks the planner put inside the block. */
  slots: { taskId: string; start: string; end: string }[];
};

export type DbData = {
  enabled: boolean; // the board runs on Neon
  configured: boolean; // the database is connected
  tasks: DbTask[];
  departments: DbDepartment[];
  sprints: DbSprint[];
  blocks: DbBlock[];
  views: SavedView[];
  sprintLog: SprintLogEntry[];
  sprintSettings: SprintSettings;
  lastImport: { at: string; counts: Record<string, number> } | null;
};

/** A sprint that has ended takes no new tasks. */
export const isClosedSprint = (s: Pick<DbSprint, "status">) => s.status === "Last" || s.status === "Past";

/** Patch for one task from the Database view. Relations are replaced as a whole. */
export type DbTaskPatch = Partial<{
  name: string;
  status: string;
  priority: string | null;
  level: Level | null;
  due: string | null;
  start: string | null;
  estMin: number | null;
  estByAi: boolean;
  parentId: string | null;
  sprintId: string | null;
  departmentIds: string[];
  blockedByIds: string[];
  position: number;
  /** When it was finished (ISO, or a day). */
  doneAt: string | null;
}>;

export type DbNewTask = {
  tempId: string;
  name: string;
  status?: string;
  priority?: string | null;
  level?: Level | null;
  due?: string | null;
  estMin?: number | null;
  parentId?: string | null;
  sprintId?: string | null;
  departmentIds?: string[];
};

export const DEPARTMENT_COLORS = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
