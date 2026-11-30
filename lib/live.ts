// GPT Live (OpenAI's voice model) for Mission Control: what the session is told and the tools
// it can use. Plain data, shared by the server route (which opens the session) and the browser
// (which runs the tools against the live board, the same way the buttons do).
//
//   microphone <-> GPT-Live (voice)  --delegates-->  backend text model  --tools-->  the browser
//
// The voice model only listens and speaks. Anything about the board is handed to the backend
// model, which calls the tools below; each call arrives in the browser and its result goes back.

import { DASHBOARD_SLOTS, PRIORITIES, STATUS_GROUPS, TODAY_TARGET } from "./config";

export const LIVE_VIEWS = ["focus", "plan", "timeline", "days", "tokens", "company", "worries"] as const;
export type LiveView = (typeof LIVE_VIEWS)[number];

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
      "Ask Mission Control's planner which items are worth doing today, best first, each with a short reason. It knows the company goals, the priority order between projects and what was skipped on earlier days. Use it when the user asks what to work on, or wants to start the day without naming tasks.",
    parameters: obj({}),
  },
  {
    type: "function",
    name: "plan_day",
    description: `Set today's plan to exactly this ordered list: the first item becomes Main, the next ${DASHBOARD_SLOTS} the Task switch, the rest Today. Anything planned before that is not in the list goes back to the to-do list. If the day has not started, this also starts it. At most ${MAX_PLAN} items. To add or move a single task on a running day, use task_action instead.`,
    parameters: obj({ order: { type: "array", items: alias("a task, mission or project"), description: "Aliases in working order" } }, ["order"]),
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
    name: "show_view",
    description: "Switch what the screen shows: focus (the board), plan, timeline, days (day log), tokens, company or worries (the worry dump).",
    parameters: obj({ view: { type: "string", enum: LIVE_VIEWS } }, ["view"]),
  },
] as const;

export type LiveToolName = (typeof LIVE_TOOLS)[number]["name"];

/** What the voice model is told: how to sound, and to hand everything about the board over. */
export const VOICE_INSTRUCTIONS = `You are the voice of Mission Control, a signal-over-noise focus board for one person who runs several projects and gets pulled off the main one.

How you sound: calm, direct, quick. One or two short sentences. No filler, no lists read aloud, no pep talk. Say task names the way they are written. Reply in the language the user speaks.

What you do: anything about tasks, the plan, the day, what to work on, or changing the board is handed to your backend, which reads and edits the real board. Never guess what is on the board and never claim a change happened unless the backend says it did. While it works, a few words are enough ("One sec", "On it").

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

How to work:
- Items are referred to by alias (t1, t2, …). Match what the user said to an item by meaning, not exact words: speech is often misheard. If two items fit equally well, ask which one. Never invent an alias.
- The snapshot below is the board when this conversation started. After you change something, trust the tool results; call get_board when you are unsure what the board looks like now.
- "Start my day" or "plan my day" without named tasks: call recommend_day, then say the top picks in one breath and ask whether to start with them; on a yes, call plan_day. If the user names what today is about, build the order yourself: what they said matters most first, then P0, then what is due soonest. Skip blocked, idle-waiting and delegated-waiting items unless asked. Carried-over and left-idle work leads.
- Do what the user asked with as few tool calls as possible. Several tasks, one action: one task_action call.
- Ask before: ending the day, marking a mission or project done when it still has open items, cancelling anything, and replacing a plan the user already has running.
- Only create a task when the user clearly asks for something that is not on the board.
- Worries ("I'm worried that…", "what's bugging me is…", "worry dump", "concern dump"): call log_worries with everything they said. Then say in one breath how many were already covered by a task (name them briefly) and which need one, and ask whether to create those in Noise; on a yes, call create_worry_tasks.

How to answer: one to three short spoken sentences. Say task names, never aliases. Say what changed and what Main is now when that changed. No markdown, no lists, no emoji. If a tool reports an error, say plainly what did not work.

Today is ${new Date().toDateString()}.

Board when the conversation started:
${board || "(not provided: call get_board)"}`;
}
