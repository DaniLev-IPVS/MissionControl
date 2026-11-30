// Creating the recommended task for a worry, from the browser. Shared by the Worries view and
// GPT Live: the task is added to Noise through the same flow function as a pop-up, so the board
// shows it at once, and the worry is tied to it by the same server call that saves it.

import { createWorryTasks } from "@/app/actions";
import type { MC } from "@/components/ui";
import { addTask, draftTask, type Plan } from "./flow";
import type { Worry, WorryLink } from "./worry-types";

export function planWorryTasks(mc: Pick<MC, "tasks" | "today" | "taskById">, worries: Worry[]) {
  const plan: Plan = { changes: [], creates: [] };
  const links: WorryLink[] = [];
  let current = mc.tasks;
  for (const w of worries) {
    if (w.status !== "worried") continue;
    const s = w.suggestion;
    const parentId = s?.parentId && mc.taskById(s.parentId) ? s.parentId : null;
    const p = addTask(current, mc.today, {
      name: (s?.name || w.text).slice(0, 200),
      lane: "noise",
      level: "task",
      parentId,
      departmentIds: s?.departmentIds ?? [],
      due: s?.due ?? null,
      priority: s?.priority ?? null,
    });
    if (!p.creates[0]) continue;
    plan.creates.push(...p.creates);
    plan.changes.push(...p.changes);
    links.push({ worryId: w.id, tempId: p.creates[0].tempId });
    current = [...current, ...p.creates.map(draftTask)];
  }
  return { plan, links };
}

/** Create the recommended Noise task for each worry and tie them together. False when nothing was saved. */
export async function createTasksForWorries(mc: Pick<MC, "tasks" | "today" | "taskById" | "apply">, worries: Worry[]) {
  const { plan, links } = planWorryTasks(mc, worries);
  if (!links.length) return false;
  return mc.apply(plan, (changes, creates) => createWorryTasks(changes, creates, links));
}
