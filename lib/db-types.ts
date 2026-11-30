// Types for the Database view (tasks, departments, sprints), shared by the server and the browser.
import type { Level } from "./config";

export type DbTask = {
  id: string;
  name: string;
  status: string;
  priority: string | null;
  level: Level | null;
  due: string | null;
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

// ---- Views: grouping, filters and sorts --------------------------------------------------

export type DbField =
  | "name"
  | "status"
  | "priority"
  | "level"
  | "department"
  | "sprint"
  | "parent"
  | "due"
  | "estMin"
  | "createdAt"
  | "doneAt";

export const FIELD_LABELS: Record<DbField, string> = {
  name: "Name",
  status: "Status",
  priority: "Priority",
  level: "Level",
  department: "Department",
  sprint: "Sprint",
  parent: "Parent",
  due: "Due",
  estMin: "Length",
  createdAt: "Created",
  doneAt: "Done at",
};

export type GroupField = "none" | "status" | "priority" | "level" | "department" | "sprint" | "parent";

export type FilterOp =
  | "is" // any of the values
  | "is_not" // none of the values
  | "empty"
  | "not_empty"
  | "contains" // text
  | "before" // dates (YYYY-MM-DD) and numbers
  | "after";

export type Filter = { id: string; field: DbField; op: FilterOp; values: string[] };
export type Sort = { field: DbField; dir: "asc" | "desc" };

export type ViewConfig = {
  layout: "table" | "board";
  groupBy: GroupField;
  /** Board layout: which field makes the columns. */
  boardBy: Exclude<GroupField, "none" | "parent">;
  filters: Filter[];
  sorts: Sort[];
  showDone: boolean;
  /** Indent sub-items under their parent when the table isn't grouped. */
  nest: boolean;
  hidden: DbField[];
};

export const DEFAULT_VIEW: ViewConfig = {
  layout: "table",
  groupBy: "department",
  boardBy: "status",
  filters: [],
  sorts: [{ field: "due", dir: "asc" }],
  showDone: false,
  nest: true,
  hidden: ["createdAt", "doneAt"],
};

export type SavedView = { id: string; name: string; config: ViewConfig; position: number };

export type DbData = {
  enabled: boolean; // the board runs on Neon
  configured: boolean; // the database is connected
  tasks: DbTask[];
  departments: DbDepartment[];
  sprints: DbSprint[];
  views: SavedView[];
  sprintLog: SprintLogEntry[];
  sprintSettings: SprintSettings;
  lastImport: { at: string; counts: Record<string, number> } | null;
};

/** Patch for one task from the Database view. Relations are replaced as a whole. */
export type DbTaskPatch = Partial<{
  name: string;
  status: string;
  priority: string | null;
  level: Level | null;
  due: string | null;
  estMin: number | null;
  estByAi: boolean;
  parentId: string | null;
  sprintId: string | null;
  departmentIds: string[];
  blockedByIds: string[];
  position: number;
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
