// The worry dump: things on your mind that will need tackling, kept as their own list and tied
// to the board. Shared by the server (storage, AI sorting) and the browser (the Worries view).

export const WORRY_STATUSES = ["worried", "allotted", "done", "cancelled"] as const;
export type WorryStatus = (typeof WORRY_STATUSES)[number];
export const WORRY_STATUS_LABEL: Record<WorryStatus, string> = {
  worried: "Worry in",
  allotted: "Task allotted",
  done: "Complete",
  cancelled: "Cancelled",
};

/** The task the AI recommends for a worry nothing on the board covers yet. Created in Noise. */
export type WorrySuggestion = {
  name: string;
  parentId: string | null; // an open mission or project
  departmentIds: string[];
  due: string | null; // recommended deadline, YYYY-MM-DD
  priority: "P0" | "P1" | "P2" | null;
  where: string; // "Finance › Open the business bank account", for display
};

export type Worry = {
  id: number;
  text: string; // the concern, as one clean sentence
  detail: string; // what was said about it, condensed
  status: WorryStatus;
  taskId: string | null; // the task that tackles it (allotted, and kept once complete)
  taskName: string | null; // its name when it was attached, for past worries
  suggestion: WorrySuggestion | null; // only while no task is attached
  why: string; // why that task covers it, or why the suggested date
  dumpId: string; // worries said in one go share this
  createdAt: string;
  resolvedAt: string | null;
};

export type WorryLink = { worryId: number; tempId: string };
