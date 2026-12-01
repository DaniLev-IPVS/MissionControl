import { connection } from "next/server";
import { z } from "zod";
import { getBoard, getTree, todayInZone } from "@/lib/board";
import { aiMode, generateJSON } from "@/lib/ai";
import { companyForPrompt } from "@/lib/company";
import { LEVEL_LABELS, PRIORITIES } from "@/lib/config";
import { laneOf } from "@/lib/flow";
import type { Task } from "@/lib/types";
import { addWorries, listWorries, worriesAvailable, type NewWorry } from "@/lib/worries";
import type { WorrySuggestion } from "@/lib/worry-types";

// The worry dump. GET lists every worry (synced with its task). POST takes a ramble, typed or
// dictated, and Sonnet turns it into separate worries: each one is either tied to an open item
// that already tackles it (Task allotted) or set aside with a recommended task, deadline and
// priority (Worry in) for the user to create in Noise. The model only picks from real board
// items, by alias; nothing on the board is changed here.

const MAX_TEXT = 6000;
const MAX_WORRIES = 15;
const MAX_CANDIDATES = 400;

const Sorted = z.object({
  worries: z.array(
    z.object({
      worry: z.string().describe("The concern as one short, clean sentence"),
      detail: z.string().describe("What the user said about it, condensed to one or two sentences. Empty when nothing more was said."),
      match: z.string().nullable().describe("Alias (c…) of an open item that already tackles this worry, or null"),
      why: z
        .string()
        .describe("With a match: in a few words, how that item covers the worry. Without: why the recommended deadline."),
      task: z
        .object({
          name: z.string().describe("Short action that tackles the worry, starting with a verb"),
          parent: z.string().nullable().describe("Alias (c…) of the open mission or project it belongs under, or null"),
          department: z.string().nullable().describe("Exact department name from the list, or null"),
          due: z.string().describe("Recommended deadline, YYYY-MM-DD"),
          priority: z.enum(PRIORITIES).nullable(),
        })
        .nullable()
        .describe("Only when match is null: the task to recommend"),
    }),
  ),
});

export async function GET() {
  await connection();
  if (!worriesAvailable()) return Response.json({ error: "The worry list needs the database (DATABASE_URL)." }, { status: 503 });
  try {
    const board = await getBoard();
    const worries = await listWorries(board.tasks, getTree);
    return Response.json({ worries }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("listing worries failed", err);
    return Response.json({ error: "Couldn't load the worry list." }, { status: 502 });
  }
}

export async function POST(request: Request) {
  await connection();
  let text: unknown;
  try {
    ({ text } = await request.json());
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  if (typeof text !== "string" || !text.trim()) return Response.json({ error: "Say what's on your mind first." }, { status: 400 });
  if (!worriesAvailable()) return Response.json({ error: "The worry list needs the database (DATABASE_URL)." }, { status: 503 });
  const said = text.trim().slice(0, MAX_TEXT);
  const dumpId = `d${Date.now().toString(36)}`;

  const board = await getBoard().catch(() => null);
  if (!board) return Response.json({ error: "Couldn't read the board. Try again in a moment." }, { status: 502 });
  const today = todayInZone();

  // Without AI: one worry, as said, to be tied to a task by hand.
  if (!aiMode()) {
    const worries = await addWorries([
      { text: said.replace(/\s+/g, " ").slice(0, 300), detail: "", status: "worried", taskId: null, taskName: null, suggestion: null, why: "", dumpId },
    ]);
    return Response.json({ worries, note: "AI isn't set up here, so it was logged as one worry." });
  }

  const pool = board.tasks.filter((t) => !t.id.startsWith("tmp-")).slice(0, MAX_CANDIDATES);
  const alias = new Map(pool.map((t, i) => [`c${i + 1}`, t]));
  const aliasOf = new Map(pool.map((t, i) => [t.id, `c${i + 1}`]));
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  const deptName = new Map(board.departments.map((d) => [d.id, d.name]));
  const deptByName = new Map(board.departments.map((d) => [d.name.trim().toLowerCase(), d.id]));
  const LANE: Record<string, string> = {
    main: "signal (Main)",
    dashboard: "signal (task switch)",
    today: "signal (today)",
    detour: "noise being worked on",
    noise: "noise",
    backlog: "to-do list",
  };
  const line = (t: Task) =>
    [
      aliasOf.get(t.id),
      t.level ? LEVEL_LABELS[t.level] : "Task",
      t.name,
      t.departmentIds.map((d) => deptName.get(d)).filter(Boolean).join(", ") || "no department",
      t.parentId ? `in ${aliasOf.get(t.parentId) ?? `"${byId.get(t.parentId)?.name ?? board.titles[t.parentId] ?? "?"}"`}` : "",
      LANE[laneOf(t, today)],
      t.status && t.status !== "To Start" ? t.status.toLowerCase() : "",
      t.due ? `due ${t.due}` : "",
      t.priority ?? "",
      t.objective ? `objective: ${t.objective}` : "",
    ]
      .filter(Boolean)
      .join(" | ");

  try {
    const output = await generateJSON({
      fast: true,
      effort: "medium",
      schema: Sorted,
      system: `You sort a worry dump for Mission Control, a signal-over-noise focus board (project > mission > task). The user rambles, typed or spoken, about things that worry them and will need tackling. Turn it into a clean list of worries and tie each one to the board.
Today is ${new Date(`${today}T12:00:00`).toDateString()} (${today}).

Split
- One worry per distinct concern. A ramble often circles back to the same thing: merge those. Don't split one concern into steps.
- Drop chatter that isn't a concern. If the whole thing is one worry, return one.
- worry: one short sentence in the user's own framing ("Cash could run out before the pilot pays"). Fix dictation mistakes, keep the specifics (people, companies, amounts, dates). Write in the user's language.

Match
- For each worry, look for ONE open item below that, once finished, would really take care of it. Prefer the most specific item (a task over its mission). A mission or project counts when the worry is about that whole effort.
- Only match when it truly covers the worry, not when it is merely on the same topic. When in doubt, don't match: an honest "nothing covers this" is more useful than a forced link.
- why (with a match): a few words on how that item covers it.

Recommend (only when nothing matches)
- task.name: a short first action that tackles the worry, starting with a verb. Not "worry about X": the thing to do about it.
- task.parent: the open mission it clearly belongs under, by alias, or null (a task only sits under a mission; with none it goes to the Inbox). task.department: its department, or the parent's.
- task.due: a realistic recommended deadline. Use a date the user mentioned; otherwise judge it by how soon the worry could bite: days for something urgent or blocking, a week or two for important, a month for a slow-burning concern. Never before today.
- task.priority: P0 only for something that could hurt badly and soon, P1 for important, P2 otherwise, or null.
- why (without a match): a few words on why that deadline.
- At most ${MAX_WORRIES} worries.

Departments: ${board.departments.map((d) => d.name).join(", ") || "none"}.

Open items (alias | level | name | department | parent | lane | due | priority | objective):
${pool.map(line).join("\n") || "(none)"}${await companyForPrompt()}`,
      messages: [{ role: "user", content: `Worry dump:\n${said}` }],
    });

    const seen = new Set<string>();
    const fresh: NewWorry[] = [];
    for (const raw of output.worries.slice(0, MAX_WORRIES)) {
      const textClean = clip(raw.worry, 300);
      if (!textClean || seen.has(textClean.toLowerCase())) continue;
      seen.add(textClean.toLowerCase());
      const matched = raw.match ? alias.get(raw.match.trim()) : undefined;
      if (matched) {
        fresh.push({
          text: textClean,
          detail: clip(raw.detail, 600),
          status: "allotted",
          taskId: matched.id,
          taskName: matched.name,
          suggestion: null,
          why: clip(raw.why, 300),
          dumpId,
        });
        continue;
      }
      fresh.push({
        text: textClean,
        detail: clip(raw.detail, 600),
        status: "worried",
        taskId: null,
        taskName: null,
        suggestion: suggestion(raw.task, textClean, today, alias, deptByName, deptName),
        why: clip(raw.why, 300),
        dumpId,
      });
    }
    if (!fresh.length) return Response.json({ worries: [], note: "Nothing in that sounded like a worry." });
    const worries = await addWorries(fresh);
    return Response.json({ worries });
  } catch (err) {
    console.error("sorting a worry dump failed", err);
    // Keep what was said, as one worry, rather than lose it.
    try {
      const worries = await addWorries([
        { text: clip(said, 300), detail: "", status: "worried", taskId: null, taskName: null, suggestion: null, why: "", dumpId },
      ]);
      return Response.json({ worries, note: "Couldn't sort it, so it was logged as one worry." });
    } catch (saveErr) {
      console.error("saving a worry failed", saveErr);
      return Response.json({ error: "Couldn't save your worries. Try again." }, { status: 502 });
    }
  }
}

const clip = (s: string | null | undefined, n: number) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

function suggestion(
  t: z.infer<typeof Sorted>["worries"][number]["task"],
  fallbackName: string,
  today: string,
  alias: Map<string, Task>,
  deptByName: Map<string, string>,
  deptName: Map<string, string>,
): WorrySuggestion {
  const parent = t?.parent ? alias.get(t.parent.trim()) : undefined;
  const parentOk = parent && parent.level === "mission"; // a task only sits under a mission
  const deptId = t?.department ? deptByName.get(t.department.trim().toLowerCase()) : undefined;
  const departmentIds = deptId ? [deptId] : parentOk ? parent!.departmentIds.slice(0, 1) : [];
  const due = t?.due && /^\d{4}-\d{2}-\d{2}$/.test(t.due) ? (t.due < today ? today : t.due) : null;
  return {
    name: clip(t?.name, 200) || fallbackName,
    parentId: parentOk ? parent!.id : null,
    departmentIds,
    due,
    priority: t?.priority ?? null,
    where: [departmentIds[0] ? deptName.get(departmentIds[0]) : null, parentOk ? parent!.name : null].filter(Boolean).join(" › "),
  };
}
