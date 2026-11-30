"use client";

import { useMemo, useState, type Dispatch, type MouseEvent, type SetStateAction } from "react";
import type { DbTask, DbTaskPatch } from "@/lib/db-types";

// Picking rows in the task views (table and to-do list), and spreading one edit over the pick.
//   Click: that row only. Shift: every row from the last one clicked. Cmd/Ctrl: the row with
//   everything under it. Cmd+Shift: the range, with everything under each row in it.

/**
 * `flat` is every drawn row in order (Shift ranges run along it); `shownIds` is every row the view
 * has, drawn or inside a closed parent (Cmd takes what's under a row among those).
 */
export function useRowPicker({
  tasks,
  flat,
  shownIds,
  selected,
  setSelected,
}: {
  tasks: DbTask[];
  flat: string[];
  shownIds: string[];
  selected: Set<string>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
}) {
  const under = useMemo(() => {
    const kids = new Map<string, string[]>();
    for (const t of tasks) if (t.parentId) kids.set(t.parentId, [...(kids.get(t.parentId) ?? []), t.id]);
    const shown = new Set(shownIds);
    return (id: string) => {
      const out: string[] = [];
      const seen = new Set([id]);
      const walk = (p: string) => {
        for (const k of kids.get(p) ?? []) {
          if (seen.has(k)) continue;
          seen.add(k);
          if (shown.has(k)) out.push(k);
          walk(k);
        }
      };
      walk(id);
      return out;
    };
  }, [tasks, shownIds]);

  const [anchor, setAnchor] = useState<string | null>(null);
  return (id: string, idx: number, shift: boolean, deep: boolean) => {
    let ids = [id];
    let on = !selected.has(id);
    const from = selected.size ? anchor : null; // after Clear, a Shift-click starts a new range here
    if (shift && from) {
      let a = -1;
      flat.forEach((x, i) => { if (x === from && (a < 0 || Math.abs(i - idx) < Math.abs(a - idx))) a = i; });
      if (a >= 0) {
        ids = flat.slice(Math.min(a, idx), Math.max(a, idx) + 1);
        // A range follows the row it starts from (ticked: tick them all; unticked: untick them all).
        on = selected.has(from) || !selected.has(id);
      }
    }
    if (deep) ids = [...ids, ...ids.flatMap(under)];
    setAnchor(id);
    setSelected((s) => {
      const x = new Set(s);
      for (const i of ids) if (on) x.add(i); else x.delete(i);
      return x;
    });
  };
}

/** A Shift or Cmd/Ctrl click anywhere on a row selects instead of editing (not while typing in a field). */
function isPickClick(e: MouseEvent<HTMLElement>) {
  if (!(e.shiftKey || e.metaKey || e.ctrlKey)) return false;
  const t = e.target as HTMLElement;
  if (!e.currentTarget.contains(t)) return false; // a menu opened from this row (it lives in a portal)
  const typing = t === document.activeElement && (t.tagName === "TEXTAREA" || (t instanceof HTMLInputElement && t.type === "text"));
  return !typing;
}

/** Spread on a row: modifier clicks pick the row instead of reaching what's under the pointer. */
export function pickProps(onPick: (shift: boolean, deep: boolean) => void) {
  return {
    onMouseDownCapture: (e: MouseEvent<HTMLElement>) => { if (isPickClick(e)) e.preventDefault(); },
    onClickCapture: (e: MouseEvent<HTMLElement>) => {
      if (!isPickClick(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onPick(e.shiftKey, e.metaKey || e.ctrlKey);
    },
  };
}

export const PICK_HINT = "Shift-click for a range, ⌘-click to take everything under it too";

/**
 * One edit, spread over several tasks. Departments move by difference (what was added or removed
 * on the edited row, so each task keeps its others); a new parent skips the tasks that can't go
 * under it (the parent itself and everything above it); a length skips projects and missions with
 * work under them (theirs is the sum of that work).
 */
export function spreadPatch(ids: string[], patch: DbTaskPatch, source: DbTask | null, tasks: DbTask[]) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const skip = new Set<string>();
  for (let cur = patch.parentId ?? null; cur && !skip.has(cur); cur = byId.get(cur)?.parentId ?? null) skip.add(cur);
  if ("estMin" in patch) for (const t of tasks) if (t.parentId) skip.add(t.parentId);
  const next = patch.departmentIds;
  const added = source && next ? next.filter((d) => !source.departmentIds.includes(d)) : null;
  const removed = source && next ? source.departmentIds.filter((d) => !next.includes(d)) : null;
  return ids
    .filter((id) => !skip.has(id))
    .map((id) => {
      if (!added || !removed) return { id, patch };
      const had = byId.get(id)?.departmentIds ?? [];
      return { id, patch: { ...patch, departmentIds: [...new Set([...had.filter((d) => !removed.includes(d)), ...added])] } };
    });
}

/** Save an edit made on one row: on every selected row when that row is one of several picked. */
export function saveOnPick(
  db: { readOnly: boolean; data: { tasks: DbTask[] }; patchTasks: (c: { id: string; patch: DbTaskPatch }[]) => unknown; flash: (m: string) => void },
  task: DbTask,
  group: string[] | null,
  patch: DbTaskPatch,
) {
  if (db.readOnly) return;
  if (!group) return void db.patchTasks([{ id: task.id, patch }]);
  const changes = spreadPatch(group, patch, task, db.data.tasks);
  if (!changes.length) return;
  db.patchTasks(changes);
  db.flash(`Changed ${changes.length} of ${group.length} selected${changes.length < group.length ? " (the rest can't take it)" : ""}.`);
}
