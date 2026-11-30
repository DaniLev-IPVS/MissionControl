"use client";

import { useEffect, useRef } from "react";
import type { MC } from "@/components/ui";
import { getRecommendations, spotlight, stageDraft, type ScreenControl, type ScreenFilters } from "./liveScreen";
import { SCREEN_VIEWS, type ScreenCommand, type ScreenView } from "./screen-types";
import type { Task } from "./types";

// Runs a screen command in the open board: the one place GPT Live (in this browser) and
// Claude Code (through /api/screen) both go through, so they show the same things the same way.
// Nothing here changes a task: it only decides what the screen shows.

export type RunnerEnv = {
  mc: () => MC;
  screen: ScreenControl<ScreenView>;
  closeDetails: () => void;
  /** Extra ways to name a task (GPT Live's aliases). */
  resolve?: (ref: string) => Task | null;
  /** How a task is named back to the caller. */
  label?: (t: Task) => Record<string, string>;
};

/** Views that list tasks, where a spotlight can land. */
const LIST_VIEWS: ScreenView[] = ["focus", "plan", "calendar", "database", "timeline", "knowhow"];
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bare = (id: string) => id.replace(/-/g, "").toLowerCase();

/** A page id (with or without dashes), an exact name, or a name only one open item contains. */
export function findTask(mc: MC, ref: string, extra?: (ref: string) => Task | null): Task | null {
  const r = ref.trim();
  if (!r) return null;
  const viaExtra = extra?.(r);
  if (viaExtra) return viaExtra;
  const tasks = mc.tasks.filter((t) => !t.id.startsWith("tmp-"));
  const byId = tasks.find((t) => bare(t.id) === bare(r));
  if (byId) return byId;
  const low = r.toLowerCase();
  const exact = tasks.filter((t) => t.name.toLowerCase() === low);
  if (exact.length === 1) return exact[0];
  const part = tasks.filter((t) => t.name.toLowerCase().includes(low));
  return part.length === 1 ? part[0] : null;
}

export async function runScreenCommand(cmd: ScreenCommand, env: RunnerEnv): Promise<Record<string, unknown>> {
  const mc = env.mc();
  const label = env.label ?? ((t: Task) => ({ id: t.id, name: t.name }));
  const resolveAll = (refs: unknown) => {
    const found: Task[] = [];
    const unknown: string[] = [];
    for (const ref of Array.isArray(refs) ? refs : refs ? [refs] : []) {
      const t = findTask(env.mc(), String(ref), env.resolve);
      if (t && !found.some((x) => x.id === t.id)) found.push(t);
      else if (!t) unknown.push(String(ref));
    }
    return { found, unknown };
  };

  if (cmd.action === "recommend") {
    env.screen.setView("plan");
    const rec = await getRecommendations(!!cmd.fresh);
    if (rec.status !== "done") return { ok: false, error: rec.status === "error" ? rec.error : "The planner is still thinking." };
    const byId = new Map(env.mc().tasks.map((t) => [t.id, t]));
    const picks = rec.picks.filter((p) => byId.has(p.id)).map((p) => ({ ...label(byId.get(p.id)!), why: p.why }));
    return { ok: true, showing: "plan: Recommended for today", summary: rec.reply, picks, changed_nothing: true };
  }

  if (cmd.action === "stage_plan") {
    const { found, unknown } = resolveAll(cmd.tasks);
    if (!found.length) return { ok: false, error: "None of those are on the board.", unknown };
    env.screen.setView("plan");
    stageDraft(found.map((t) => t.id));
    spotlight(found.map((t) => t.id));
    return {
      ok: true,
      showing: "plan: Today's plan draft (not saved)",
      draft: found.map(label),
      unknown: unknown.length ? unknown : undefined,
      saved: false,
    };
  }

  // show
  const out: Record<string, unknown> = { ok: true, changed_nothing: true };
  if (cmd.clear_filters) env.screen.clearFilters();
  if (cmd.filters) {
    const f = cmd.filters;
    const next: ScreenFilters = {};
    if (f.type) next.type = f.type;
    if (f.level) next.level = f.level;
    if (f.sort) next.sort = f.sort;
    if (typeof f.search === "string") next.search = f.search;
    if (typeof f.show_done === "boolean") next.showDone = f.show_done;
    if (Array.isArray(f.departments)) {
      const byName = new Map(mc.board.departments.map((d) => [d.name.toLowerCase(), d.id]));
      const ids: string[] = [];
      const missing: string[] = [];
      for (const name of f.departments) {
        const low = String(name).trim().toLowerCase();
        const id = byName.get(low) ?? mc.board.departments.find((d) => d.name.toLowerCase().includes(low))?.id;
        if (id) ids.push(id);
        else missing.push(String(name));
      }
      next.departments = ids;
      if (missing.length) out.unknown_departments = { names: missing, known: mc.board.departments.map((d) => d.name) };
    }
    env.screen.setFilters(next);
    out.filters = f;
  }
  if (cmd.view) {
    if (!SCREEN_VIEWS.includes(cmd.view)) return { ok: false, error: `Unknown view. Use one of: ${SCREEN_VIEWS.join(", ")}.` };
    env.screen.setView(cmd.view);
  }
  const { found, unknown } = resolveAll(cmd.highlight);
  if (found.length) {
    if (!cmd.view && !LIST_VIEWS.includes(env.screen.view())) env.screen.setView("focus");
    await tick(60); // let the view render before looking for the cards
    spotlight(found.map((t) => t.id));
    out.highlighted = found.map(label);
  }
  if (cmd.open) {
    const t = findTask(env.mc(), cmd.open, env.resolve);
    if (t) {
      env.mc().openDetails(t.id);
      out.opened = label(t);
    } else unknown.push(cmd.open);
  } else if (cmd.close_details) env.closeDetails();
  if (cmd.profile) {
    env.screen.openProfile();
    out.opened_profile = true;
  }
  if (unknown.length) out.unknown = unknown;
  out.showing = cmd.view ?? env.screen.view(); // the view only updates after the next render
  return out;
}

// ---- Commands from outside the browser (Claude Code) ------------------------------------
const POLL_MS = 2000;
const SEEN_KEY = "mc.screen.seen";

/** Picks up commands sent to /api/screen while the board is open, runs them, posts the result. */
export function useScreenCommands(env: RunnerEnv | null) {
  const envRef = useRef(env);
  useEffect(() => {
    envRef.current = env;
  });
  const ready = !!env;
  useEffect(() => {
    if (!ready) return;
    let seen = Number(sessionStorage.getItem(SEEN_KEY) || 0);
    let busy = false;
    const poll = async () => {
      if (busy || document.visibilityState !== "visible" || !envRef.current) return;
      busy = true;
      try {
        const res = await fetch("/api/screen", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { commands?: { id: number; cmd: ScreenCommand }[] };
        for (const c of data.commands ?? []) {
          if (c.id <= seen) continue;
          seen = c.id;
          sessionStorage.setItem(SEEN_KEY, String(seen));
          let result: unknown;
          try {
            result = await runScreenCommand(c.cmd, envRef.current!);
          } catch (err) {
            result = { ok: false, error: err instanceof Error ? err.message : "The board couldn't run that." };
          }
          void fetch("/api/screen/result", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: c.id, result }),
          }).catch(() => {});
        }
      } catch {
        // offline for a moment: try again on the next tick
      } finally {
        busy = false;
      }
    };
    void poll();
    const id = setInterval(poll, POLL_MS);
    return () => clearInterval(id);
  }, [ready]);
}
