// What can be put on the board's screen, by GPT Live in the browser or by Claude Code through
// /api/screen. One shape for both, run by the same code in the browser (lib/screenRunner.ts).
// Tasks are named by Notion page id, by exact name, or (in GPT Live) by alias like t12.

export const SCREEN_VIEWS = ["focus", "plan", "calendar", "database", "tasks", "departments", "sprints", "blocks", "timeline", "knowhow", "days", "tokens", "company", "worries"] as const;
export type ScreenView = (typeof SCREEN_VIEWS)[number];

export type ScreenFilterArgs = {
  /** signal, noise or all lanes. */
  type?: "all" | "signal" | "noise";
  level?: "all" | "project" | "mission" | "task";
  /** Department names; an empty list shows every department. */
  departments?: string[];
  /** Text search over task names; "" clears it. */
  search?: string;
  sort?: "flow" | "priority" | "due" | "level";
  show_done?: boolean;
};

export type ScreenCommand =
  | {
      /** Display only: never changes the board. */
      action: "show";
      view?: ScreenView;
      /** Scroll to these items and light them up for a few seconds. */
      highlight?: string[];
      /** Open one item's details panel. */
      open?: string;
      close_details?: boolean;
      /** Open the Profile & integrations sheet. */
      profile?: boolean;
      filters?: ScreenFilterArgs;
      /** Reset every filter first (then apply `filters`, if any). */
      clear_filters?: boolean;
    }
  | {
      /** Open the Plan view's "Recommended for today" panel and fill it. Changes nothing. */
      action: "recommend";
      /** Ask the planner again instead of reusing the list already on screen. */
      fresh?: boolean;
    }
  | {
      /** Put these items, in order, into the Plan view's draft. Not saved until someone saves it. */
      action: "stage_plan";
      tasks: string[];
    };
