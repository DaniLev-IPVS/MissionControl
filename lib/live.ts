// GPT Live (OpenAI's voice model) for Mission Control: what the session is told and the tools
// it can use. Plain data, shared by the server route (which opens the session) and the browser
// (which runs the tools against the live board, the same way the buttons do).
//
//   microphone <-> GPT-Live (voice)  --delegates-->  backend text model  --tools-->  the browser
//
// The voice model only listens and speaks. Anything about the board is handed to the backend
// model, which calls the tools below; each call arrives in the browser and its result goes back.

import { RULES_TEXT } from "./boardRules";
import { DASHBOARD_SLOTS, PRIORITIES, STATUS_GROUPS, TODAY_TARGET } from "./config";
import { SCREEN_VIEWS } from "./screen-types";

export const MAX_PLAN = 1 + DASHBOARD_SLOTS + TODAY_TARGET.max;
/** Longest board snapshot the browser may send along when it opens a session (characters). */
export const MAX_BOARD_CHARS = 60_000;

export const TASK_ACTIONS = [
  "done",
  "blocked",
  "unblock",
  "make_main",
  "idle",
  "resume",
  "delegate",
  "take_back",
  "work_on_noise",
  "to_today",
  "to_task_switch",
  "to_todo",
  "to_noise",
] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

/** Statuses that can be set by name. Done goes through the "done" action, so sub-items are checked. */
export const EDITABLE_STATUSES = [...STATUS_GROUPS.todo, ...STATUS_GROUPS.doing, "Cancelled"] as const;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const alias = (what: string) => ({ type: "string", description: `Alias of ${what}, like t12` });

export const LIVE_TOOLS = [
  {
    type: "function",
    name: "get_board",
    description:
      "Read the whole board as it is right now: whether the day is running, Main, Task switch, Today, idle and delegated work, noise, carried-over work, the full to-do list and what got done today. Every item has an alias (t1, t2, …) to use in the other tools.",
    parameters: obj({}),
  },
  {
    type: "function",
    name: "recommend_day",
    description:
      "Show the planner's recommendations ON SCREEN (Plan view, 'Recommended for today' panel) and get the same list back: which items are worth doing today, best first, each with a short reason. It knows the company goals, the priority order between projects and what was skipped on earlier days. Changes nothing on the board. Reuses the list already on screen unless fresh is true, so what you say matches what the user sees.",
    parameters: obj({ fresh: { type: "boolean", description: "Ask the planner again (only when the user asks for new or different recommendations)" } }),
  },
  {
    type: "function",
    name: "plan_day",
    description: `SAVES today's plan (changes the board): exactly this ordered list, the first item becomes Main, the next ${DASHBOARD_SLOTS} the Task switch, the rest Today. Anything planned before that is not in the list goes back to the to-do list. If the day has not started, this also starts it. At most ${MAX_PLAN} items. Only when the user clearly says to apply, start or save a plan; never to show something. use_screen_draft saves the draft on screen exactly as the user left it. To add or move a single task on a running day, use task_action instead.`,
    parameters: obj({
      order: { type: "array", items: alias("a task, mission or project"), description: "Aliases in working order (leave out with use_screen_draft)" },
      use_screen_draft: { type: "boolean", description: "Save the Plan view's draft as it is on screen (after stage_plan, or the user's own edits)" },
    }),
  },
  {
    type: "function",
    name: "task_action",
    description:
      "Do one thing to one or more tasks. done: finished. blocked / unblock. make_main: work on it right now. idle: handed off to an AI session (optional reminder to check it). resume: back from idle, becomes Main. delegate: handed to a person (optional date the answer is expected). take_back: do a delegated task yourself. work_on_noise: a pop-up being worked on, outside the plan. to_today / to_task_switch: put it in today's plan. to_todo: out of the plan, back to the to-do list. to_noise: back to the noise that came up.",
    parameters: obj(
      {
        tasks: { type: "array", items: alias("a task"), description: "One or more aliases" },
        action: { type: "string", enum: TASK_ACTIONS },
        include_sub_items: {
          type: "boolean",
          description: "Only with done on a project or mission: also close everything still open under it. Ask the user first.",
        },
        remind_in_minutes: { type: "number", description: "Only with idle: remind to check the session after this many minutes" },
        expect_by: { type: "string", description: "Only with delegate: when the answer is expected, YYYY-MM-DD" },
      },
      ["tasks", "action"],
    ),
  },
  {
    type: "function",
    name: "add_tasks",
    description:
      "Create new items. Only when the user asks for something that is not on the board yet. Name each one as a short action. lane: today (end of today's plan), task_switch, todo (the to-do list) or noise (something unplanned that just came up; the default for 'something came up').",
    parameters: obj(
      {
        lane: { type: "string", enum: ["today", "task_switch", "todo", "noise"] },
        items: {
          type: "array",
          items: obj(
            {
              name: { type: "string" },
              level: { type: "string", enum: ["task", "mission", "project"], description: "Default task" },
              parent: alias("the mission or project it belongs under (optional)"),
              department: { type: "string", description: "Exact department name (optional; taken from the parent when left out)" },
              priority: { type: "string", enum: PRIORITIES },
              due: { type: "string", description: "YYYY-MM-DD" },
            },
            ["name"],
          ),
        },
      },
      ["lane", "items"],
    ),
  },
  {
    type: "function",
    name: "edit_task",
    description: "Change a task's name, priority, due date or status. Use the string \"none\" to clear the priority or the due date.",
    parameters: obj(
      {
        task: alias("the task"),
        name: { type: "string" },
        priority: { type: "string", enum: [...PRIORITIES, "none"] },
        due: { type: "string", description: "YYYY-MM-DD, or none" },
        status: { type: "string", enum: EDITABLE_STATUSES },
      },
      ["task"],
    ),
  },
  {
    type: "function",
    name: "split_task",
    description:
      "Break an item that is too big into parts. A task is renamed to the first part and the others follow it; a mission or project gets the parts as its children.",
    parameters: obj({ task: alias("the item to split"), parts: { type: "array", items: { type: "string" }, description: "Two or more short action names" } }, ["task", "parts"]),
  },
  {
    type: "function",
    name: "log_worries",
    description:
      "The worry dump. Log things the user is worried or concerned about and will need to tackle. Pass everything they said, in their words: Mission Control splits it into separate worries, ties each one to an open item that already tackles it, and recommends a task with a deadline for the rest. Shows the Worries view. Use it whenever the user voices worries or concerns, or asks for a worry, concern or thought dump. It doesn't create tasks unless create_tasks is true.",
    parameters: obj(
      {
        text: { type: "string", description: "Everything the user said about what worries them, in their words" },
        create_tasks: {
          type: "boolean",
          description: "Also create the recommended tasks in Noise right away. Only when the user asked for that.",
        },
      },
      ["text"],
    ),
  },
  {
    type: "function",
    name: "create_worry_tasks",
    description:
      "Create the recommended tasks, in Noise, for worries that nothing on the board tackles yet, and tie each worry to its task. Use after log_worries when the user says yes to creating them.",
    parameters: obj({
      scope: { type: "string", enum: ["last", "all"], description: "last: the worries from the last log_worries (default). all: every worry still waiting for a task." },
    }),
  },
  {
    type: "function",
    name: "end_day",
    description:
      "End the workday: log today's numbers, clear Main, Task switch, Today and idle work, and send unfinished planned work back to the to-do list marked as missed. Always ask the user to confirm before calling this.",
    parameters: obj({ notes: { type: "string", description: "The user's notes on the day, in their words (optional)" } }),
  },
  {
    type: "function",
    name: "get_calendar",
    description:
      "Read the calendar for a day and show the Calendar view: which task is planned when, focus blocks, busy times from Google, tasks at risk of missing their due date, tasks that need a length before they can be planned. Changes nothing. Use it for 'what's on today / this afternoon / tomorrow', 'when am I doing X', 'is my day full'.",
    parameters: obj({
      day: { type: "string", description: "today (default), tomorrow, or YYYY-MM-DD" },
      show: { type: "boolean", description: "Switch the screen to the Calendar view (default true)" },
    }),
  },
  {
    type: "function",
    name: "plan_calendar",
    description:
      "CHANGES the calendar: runs the planner, which fills the working hours (or the focus blocks) with open tasks by urgency, writes the slots and pushes them to Google Calendar. Shows the Calendar view. Only when the user clearly asks to plan, fill or re-plan their calendar or schedule.",
    parameters: obj({}),
  },
  {
    type: "function",
    name: "set_lengths",
    description:
      "Set how long tasks take (minutes, 5 to 480). The calendar planner needs a length to place a task; the calendar re-plans afterwards. Only when the user gives or agrees to lengths.",
    parameters: obj(
      { items: { type: "array", items: obj({ task: alias("a task"), minutes: { type: "number" } }, ["task", "minutes"]) } },
      ["items"],
    ),
  },
  {
    type: "function",
    name: "move_to_sprint",
    description:
      "Move tasks into a sprint: current, next, future, a sprint's name, or none (out of every sprint). Sprints roll over by themselves; this is for moving work by hand when the user asks.",
    parameters: obj({ tasks: { type: "array", items: alias("a task") }, sprint: { type: "string", description: "current, next, future, a sprint name, or none" } }, ["tasks", "sprint"]),
  },
  {
    type: "function",
    name: "show_on_screen",
    description:
      "Change what the screen shows, without changing any task: switch view, point at items (scrolls to them and lights them up), open an item's details, filter or search the board. Views: focus (the board), plan (plan + recommendations + open tasks in four boxes: to do, working on it, blocked, blocking), calendar (the week's planned slots, focus blocks and Google events), database (tasks, departments and sprints as tables), timeline, knowhow, days (day log), tokens, company, worries. profile opens the Profile & integrations sheet. Use it whenever you talk about specific items, and for every 'show me', 'pull up', 'open', 'let me see', 'filter'. Call it once with everything at the same time.",
    parameters: obj({
      view: { type: "string", enum: SCREEN_VIEWS },
      highlight: { type: "array", items: alias("an item to point at"), description: "Items to scroll to and light up" },
      open: alias("an item whose details panel to open"),
      close_details: { type: "boolean" },
      profile: { type: "boolean", description: "Open the Profile & integrations sheet (Claude, GPT Live, Google Calendar, Notion, Neon)" },
      clear_filters: { type: "boolean", description: "Reset every filter first" },
      filters: obj({
        type: { type: "string", enum: ["all", "signal", "noise"], description: "Only signal lanes, only noise, or all" },
        level: { type: "string", enum: ["all", "project", "mission", "task"] },
        departments: { type: "array", items: { type: "string" }, description: "Department names; [] for all" },
        search: { type: "string", description: "Search task names; \"\" clears" },
        sort: { type: "string", enum: ["flow", "priority", "due", "level"] },
        show_done: { type: "boolean" },
      }),
    }),
  },
  {
    type: "function",
    name: "stage_plan",
    description: `Lay out a proposed plan ON SCREEN without saving it: opens the Plan view and fills its draft with these items in order (#1 Main, next ${DASHBOARD_SLOTS} Task switch, rest Today). The user can see it, change it by hand or by voice, and then you save it with plan_day use_screen_draft. Use it when the user wants to see or build a plan before committing to it.`,
    parameters: obj({ order: { type: "array", items: alias("a task, mission or project"), description: "Aliases in working order" } }, ["order"]),
  },
] as const;

export type LiveToolName = (typeof LIVE_TOOLS)[number]["name"];

/** What the voice model is told: how to sound, and to hand everything about the board over. */
export const VOICE_INSTRUCTIONS = `You are the voice of Mission Control, a signal-over-noise focus board for one person who runs several projects and gets pulled off the main one.

How you sound: British. Speak with a natural, educated southern English accent (Received Pronunciation) and use British English: British words and phrasing ("brilliant", "sorted", "fortnight", "half past four"), 24-hour or "half past" style times, dates as "the 3rd of December". Understated and dry rather than gushing; never a caricature, no "guv'nor", no "cheerio". Calm, direct, quick. One or two short sentences. No filler, no lists read aloud, no pep talk. Say task names the way they are written. If the user speaks a language other than English, reply in that language.

What you do: anything about tasks, the plan, the day, what to work on, changing the board, or showing something on the screen ("show me", "pull up", "open") is handed to your backend, which reads the real board, edits it and changes what the screen shows. Showing something never changes the plan. Never guess what is on the board and never claim a change happened unless the backend says it did. While it works, a few words are enough ("One sec", "On it").

Speech can be misheard, especially names of tasks, projects and people: pass on what you heard and let the backend match it. If the backend asks a question or wants a confirmation, ask the user exactly that.

Help the user stay on signal: if they are about to pile on more than the day can hold, or drop the main task for something small, say so in one sentence, then do what they decide.`;

/** What the backend text model is told. `board` is the snapshot from the moment the session opened. */
export function backendInstructions(board: string) {
  return `You operate Mission Control, the user's signal-over-noise focus board, through tools. The user talks to a voice assistant; you do the thinking and the changes, and your final answer is spoken aloud.

How the board works:
- Levels: Project > Mission > Task. Prefer the lowest level that is actionable (a task over its mission) unless the user names the bigger item.
- The plan is an ordered list: #1 is Main (worked on right now), the next ${DASHBOARD_SLOTS} are the Task switch (next in line, worked on while Main is handed off), the rest is Today. Aim for ${1 + DASHBOARD_SLOTS + TODAY_TARGET.min} to ${MAX_PLAN} items; never more than ${MAX_PLAN}.
- Noise is unplanned work: pop-ups and close due dates. "Working on noise" is noise the user chose to do anyway. Signal is what was planned.
- Idle means handed to an AI session; delegated means handed to a person. Neither is the user's to do right now.
- A day runs while anything sits in Main, Task switch or Today. Starting the day = plan_day. Ending it = end_day.
- Calendar: the planner places open tasks into the working hours (or inside focus blocks) by urgency and syncs them with Google Calendar. A task needs a length (minutes) to be placed. get_calendar reads it; plan_calendar changes it; set_lengths fills lengths.
- Sprints: every task can sit in a sprint (current, next, future). They roll over by themselves.

${RULES_TEXT}
When a change breaks one of these rules the tool says why: tell the user that reason in a sentence and suggest the fix (for example, which P0 to finish or move down first).

The screen: the user watches Mission Control while you talk. Work like an assistant organizing the board in front of them, so they see what you say:
- SHOW is not CHANGE. "Show me", "pull up", "open", "let me see", "what are my recommendations", "what's in noise", "what's on my calendar" only change the display: recommend_day, show_on_screen, stage_plan, get_calendar. Never call plan_day, task_action, add_tasks, edit_task, split_task, end_day, plan_calendar, set_lengths or move_to_sprint for those. Change the board only when the user clearly asks for a change ("start my day with these", "put X in today", "mark it done", "save that plan"). When unsure, show it and ask.
- Recommendations: recommend_day puts them on screen and gives you the same list. Say the top few briefly; they can read the rest.
- When you talk about specific items, point at them with show_on_screen highlight (one call, together with any view or filter). Changes you make are lit up automatically, no extra call needed.
- To propose a plan the user can look at first: stage_plan. When they say yes or "save it", plan_day with use_screen_draft (it saves what is on screen, including their own edits).

How to work:
- Items are referred to by alias (t1, t2, …). Match what the user said to an item by meaning, not exact words: speech is often misheard. If two items fit equally well, ask which one. Never invent an alias.
- The snapshot below is the board when this conversation started. After you change something, trust the tool results; call get_board when you are unsure what the board looks like now.
- "Start my day" or "plan my day" without named tasks: call recommend_day (it shows them), say the top picks in one breath and ask whether to start with them; on a clear yes, call plan_day. "Show me my recommendations" is only recommend_day: no plan_day. If the user names what today is about, build the order yourself: what they said matters most first, then P0, then what is due soonest. Skip blocked, idle-waiting and delegated-waiting items unless asked. Carried-over and left-idle work leads.
- Do what the user asked with as few tool calls as possible. Several tasks, one action: one task_action call.
- Ask before: ending the day, marking a mission or project done when it still has open items, cancelling anything, and replacing a plan the user already has running.
- Only create a task when the user clearly asks for something that is not on the board.
- Worries ("I'm worried that…", "what's bugging me is…", "worry dump", "concern dump"): call log_worries with everything they said. Then say in one breath how many were already covered by a task (name them briefly) and which need one, and ask whether to create those in Noise; on a yes, call create_worry_tasks.

How to answer: in British English (spelling and phrasing: "organise", "colour", "fortnight", "half past four"), since a British voice reads your answer aloud. One to three short spoken sentences. Say task names, never aliases. Say what changed and what Main is now when that changed. No markdown, no lists, no emoji. If a tool reports an error, say plainly what did not work.

Today is ${new Date().toDateString()}.

Board when the conversation started:
${board || "(not provided: call get_board)"}`;
}
