import { connection } from "next/server";
import { z } from "zod";
import { getBoard } from "@/lib/board";
import { aiMode, generateJSON } from "@/lib/ai";
import { getCompany } from "@/lib/company";
import { LEVEL_LABELS, LEVELS, type Level } from "@/lib/config";
import type { Task } from "@/lib/types";

// "Draft with AI" for an item's Objective and Win Condition. The model reads the item, the
// items above it (and their Objectives, so the levels line up), what sits under it, and the
// company project it belongs to. Nothing is written here: the Details drawer shows the draft
// in the fields, and it is only saved once the user keeps it.

const MAX_CONTEXT = 25;

const Draft = z.object({
  objective: z.string().describe("What we're trying to achieve, discover, solve or improve, and why it's worth it. 1 to 2 sentences."),
  winCondition: z.string().describe("The observable outcome that counts as success. One sentence, specific and checkable."),
});

const LEVEL_FRAME: Record<Level, { objective: string; win: string }> = {
  project: {
    objective: "the larger outcome we're pursuing, and why",
    win: "the outcome that shows the project succeeded",
  },
  mission: {
    objective: "the meaningful milestone or problem we're tackling",
    win: "the result that shows the mission succeeded",
  },
  task: {
    objective: "the immediate result or discovery we're after",
    win: "what confirms the task is done, and done well",
  },
};

export async function POST(request: Request) {
  await connection();
  let body: { id?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  if (!aiMode()) return Response.json({ error: "AI isn't set up here. Write them yourself." }, { status: 503 });

  const board = await getBoard().catch(() => null);
  const task = typeof body.id === "string" ? board?.tasks.find((t) => t.id === body.id) : undefined;
  if (!board || !task) return Response.json({ error: "That item isn't on the board yet. Try again in a moment." }, { status: 404 });
  const level: Level = task.level && LEVELS.includes(task.level) ? task.level : "task";
  const frame = LEVEL_FRAME[level];

  try {
    const draft = await generateJSON({
      fast: true,
      effort: "low",
      schema: Draft,
      system: `You write two short fields for one item on Mission Control, a focus board (project > mission > task).

Objective: ${frame.objective}. It answers "why do I want to do this?".
Win Condition: ${frame.win}. It answers "how will I know I've won?".

The point is to make the work pull, not push: frame it around what it achieves, discovers, solves or unlocks, rather than as a chore.

Objective
- Pick the motivation that is actually there: curiosity and discovery, achievement, beating a previous result, solving a problem, real impact, or opening a new opportunity.
- When there is a genuine open question in the work, phrase the Objective as that question ("Which of the three hooks keeps people watching past 5 seconds?"). Routine work doesn't need a question: say plainly what it gets done and what that makes possible.
- Tie it to the level above when there is one: say what this item moves forward there, without repeating the parent's wording.
- 1 to 2 sentences, under 40 words.

Win Condition
- One observable finish line: specific, achievable, checkable by looking at something. Use a number only when the item or its context gives one.
- For a task, the finish line is usually a concrete artifact or state ("The pricing page is live with the three tiers and the FAQ").
- Under 30 words.

Rules
- Keep the item's intent and scope exactly. Don't invent requirements, metrics, deadlines, people or outcomes that aren't in the item or its context.
- No hype, no exclamation marks, no motivational filler ("crush it", "game-changer", "unlock your potential", "exciting").
- If the item already has an Objective or Win Condition, treat it as the user's intent: sharpen it, don't replace its meaning.
- Write in the language of the item. Plain sentences, no labels or quotes around them.`,
      messages: [{ role: "user", content: await context(board.tasks, board.titles, board.departments, task, level) }],
    });
    const objective = tidy(draft.objective);
    const winCondition = tidy(draft.winCondition);
    if (!objective || !winCondition) throw new Error("empty draft");
    return Response.json({ objective, winCondition });
  } catch (err) {
    console.error("drafting an objective failed", err);
    return Response.json({ error: "Couldn't draft them. Try again, or write them yourself." }, { status: 502 });
  }
}

/** What the model sees: the item, the chain above it with their framing, what's under it, and its company project. */
async function context(
  tasks: Task[],
  titles: Record<string, string>,
  departments: { id: string; name: string }[],
  task: Task,
  level: Level,
): Promise<string> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const lines = [`${LEVEL_LABELS[level]}: ${task.name}`];
  if (task.objective) lines.push(`Its Objective so far: ${task.objective}`);
  if (task.winCondition) lines.push(`Its Win Condition so far: ${task.winCondition}`);
  const meta = [
    task.status && `status ${task.status}`,
    task.priority && `priority ${task.priority}`,
    task.due && `due ${task.due}`,
    task.noise && "an unplanned pop-up",
  ].filter(Boolean);
  if (meta.length) lines.push(`(${meta.join(", ")})`);

  const above: string[] = [];
  for (let id = task.parentId, hops = 0; id && hops < 4; hops++) {
    const p = byId.get(id);
    const title = p?.name ?? titles[id];
    if (!title) break;
    above.push(
      [
        `- ${p?.level ? LEVEL_LABELS[p.level] : "Parent"}: ${title}`,
        p?.objective ? `  Objective: ${p.objective}` : "",
        p?.winCondition ? `  Win Condition: ${p.winCondition}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    id = p?.parentId ?? null;
  }
  if (above.length) lines.push(`It sits under (nearest first):\n${above.join("\n")}`);

  const under = tasks.filter((t) => t.parentId === task.id).slice(0, MAX_CONTEXT);
  if (under.length) lines.push(`What's under it:\n${under.map((t) => `- ${t.name}`).join("\n")}`);
  if (level === "task" && task.parentId) {
    const next = tasks.filter((t) => t.id !== task.id && t.parentId === task.parentId).slice(0, 10);
    if (next.length) lines.push(`Other tasks next to it (not part of this one):\n${next.map((t) => `- ${t.name}`).join("\n")}`);
  }

  // The company project this item belongs to, matched by department name.
  const names = new Set(
    task.departmentIds.map((id) => departments.find((d) => d.id === id)?.name.trim().toLowerCase()).filter(Boolean),
  );
  if (names.size) {
    const company = await getCompany().catch(() => null);
    const project = company?.projects.find((p) => p.departments.some((d) => names.has(d.trim().toLowerCase())));
    if (project) {
      lines.push(
        [
          `Company project it belongs to: ${project.name}${project.oneLiner ? ` (${project.oneLiner})` : ""}`,
          project.goal ? `  Goal: ${project.goal}` : "",
          project.successMetric ? `  Measured by: ${project.successMetric}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
  }
  return lines.join("\n\n");
}

const tidy = (s: string) => s.replace(/\s+/g, " ").replace(/^["'“]+|["'”]+$/g, "").trim().slice(0, 1000);
