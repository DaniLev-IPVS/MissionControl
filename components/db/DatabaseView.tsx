"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Database, DownloadCloud, Layers, Timer } from "lucide-react";
import {
  createDbDepartment,
  createDbTasks,
  deleteDbTasks,
  importNotionNow,
  updateDbTasks,
} from "@/app/db-actions";
import type { DbData, DbNewTask, DbTask, DbTaskPatch } from "@/lib/db-types";
import { cx, Segmented } from "../ui";
import { DepartmentsPanel } from "./DepartmentsPanel";
import { makeLookup, type Lookup } from "./query";
import { SprintsPanel } from "./SprintsPanel";
import { TasksPanel } from "./TasksPanel";

// The Database view: Notion-style tables over Neon. Tasks, Departments and Sprints are three
// related databases; every relation can be edited, grouped by and filtered on.

type Result<T = unknown> = { ok: boolean; error?: string; value?: T };

export type DbCtx = {
  data: DbData;
  lookup: Lookup;
  currentSprintId: string | null;
  readOnly: boolean;
  patchTasks: (changes: { id: string; patch: DbTaskPatch }[]) => Promise<boolean>;
  createTasks: (tasks: DbNewTask[]) => Promise<{ tempId: string; id: string }[] | null>;
  deleteTasks: (ids: string[]) => Promise<boolean>;
  createDepartment: (name: string) => Promise<string | null>;
  /** Run any server action, report its error, reload. */
  act: <T>(p: Promise<Result<T>>) => Promise<T | null>;
  reload: () => void;
  openTasks: (filter: { field: "department" | "sprint"; id: string }) => void;
  flash: (msg: string) => void;
};

const Ctx = createContext<DbCtx | null>(null);
export function useDb() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useDb outside DatabaseView");
  return c;
}

type Tab = "tasks" | "departments" | "sprints";

// Saves in flight: a poll that lands meanwhile would show the old values, so it waits.
// (One Database view is open at a time, so a module-level counter is enough.)
const pending = { current: 0 };

export function DatabaseView() {
  const [data, setData] = useState<DbData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("tasks");
  const [notice, setNotice] = useState<string | null>(null);
  const [jump, setJump] = useState<{ field: "department" | "sprint"; id: string; at: number } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/db", { cache: "no-store" });
      const d = await res.json();
      if (d.error) setError(d.error);
      else if (pending.current === 0) {
        setError(null);
        setData(d);
      }
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    // Initial load, then a gentle poll so edits made elsewhere (the board, GPT Live) show up.
    const first = setTimeout(load, 0);
    const id = setInterval(load, 15000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [load]);

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((n) => (n === msg ? null : n)), 5000);
  }, []);

  const act = useCallback(
    async <T,>(p: Promise<Result<T>>): Promise<T | null> => {
      pending.current++;
      try {
        const r = await p;
        if (!r.ok) {
          flash(r.error ?? "Something went wrong.");
          return null;
        }
        return (r.value ?? (true as unknown)) as T;
      } finally {
        pending.current--;
        load();
      }
    },
    [flash, load],
  );

  const patchTasks = useCallback(
    async (changes: { id: string; patch: DbTaskPatch }[]) => {
      // Optimistic: show the change at once, put it back if the save fails.
      setData((d) =>
        d && {
          ...d,
          tasks: d.tasks.map((t) => {
            const c = changes.find((x) => x.id === t.id);
            return c ? ({ ...t, ...c.patch } as DbTask) : t;
          }),
        },
      );
      return (await act(updateDbTasks(changes))) !== null;
    },
    [act],
  );

  const createTasks = useCallback(async (tasks: DbNewTask[]) => act(createDbTasks(tasks)), [act]);
  const deleteTasks = useCallback(
    async (ids: string[]) => {
      setData((d) => d && { ...d, tasks: d.tasks.filter((t) => !ids.includes(t.id)) });
      return (await act(deleteDbTasks(ids))) !== null;
    },
    [act],
  );
  const createDepartment = useCallback(async (name: string) => act(createDbDepartment(name, "gray")), [act]);

  const ctx = useMemo<DbCtx | null>(() => {
    if (!data) return null;
    return {
      data,
      lookup: makeLookup(data.tasks, data.departments, data.sprints),
      currentSprintId: data.sprints.find((s) => s.status === "Current")?.id ?? null,
      readOnly: !data.enabled,
      patchTasks,
      createTasks,
      deleteTasks,
      createDepartment,
      act,
      reload: load,
      openTasks: (f) => {
        setJump({ ...f, at: Date.now() });
        setTab("tasks");
      },
      flash,
    };
  }, [data, patchTasks, createTasks, deleteTasks, createDepartment, act, load, flash]);

  if (error && !data) return <div className="rounded-3xl p-5 text-sm text-danger-hi glass">Couldn&apos;t load the database: {error}</div>;
  if (!ctx) return <div className="rounded-3xl p-5 text-sm text-ink-3 glass">Loading the database…</div>;

  return (
    <Ctx.Provider value={ctx}>
      <div className="space-y-4">
        {!ctx.data.enabled && <SwitchPanel />}
        {(ctx.data.enabled || ctx.data.tasks.length > 0) && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Segmented<Tab>
                label="Database"
                value={tab}
                onChange={setTab}
                options={[
                  { value: "tasks", label: `Tasks · ${ctx.data.tasks.length}` },
                  { value: "departments", label: `Departments · ${ctx.data.departments.filter((d) => !d.archived).length}` },
                  { value: "sprints", label: `Sprints · ${ctx.data.sprints.length}` },
                ]}
              />
              {ctx.readOnly && <span className="text-xs text-ink-3">Preview of the import: read-only until the switch.</span>}
            </div>
            {tab === "tasks" && <TasksPanel jump={jump} />}
            {tab === "departments" && <DepartmentsPanel />}
            {tab === "sprints" && <SprintsPanel />}
          </>
        )}
        {notice && (
          <div role="status" className="animate-pop fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full px-4 py-2 text-sm glass-strong">
            {notice}
          </div>
        )}
      </div>
    </Ctx.Provider>
  );
}

/** Before the switch: import from Notion and explain how the switch happens. */
function SwitchPanel() {
  const { data, act, flash } = useDb();
  const [busy, setBusy] = useState(false);
  const counts = data.lastImport?.counts;
  return (
    <section className="rounded-3xl p-5 glass">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-primary/20 text-primary-hi">
          <Database className="size-5" />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <h2 className="text-base font-semibold">Move the board from Notion to Neon</h2>
          <p className="text-sm text-ink-2">
            The board still reads and writes Notion. Importing copies your Personal board, Departments, Sprints and the day log
            into Mission Control&apos;s own database, keeping every relation. Notion isn&apos;t changed. You can import as many
            times as you like until the switch; each import replaces the copy with what Notion has now.
          </p>
          {!data.configured && <p className="text-sm text-danger-hi">The database isn&apos;t connected (DATABASE_URL is missing).</p>}
          {counts && (
            <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-3">
              <span>Last import {new Date(data.lastImport!.at).toLocaleString()}</span>
              <span className="inline-flex items-center gap-1"><Layers className="size-3" />{counts.tasks} tasks</span>
              <span>{counts.departments} departments</span>
              <span className="inline-flex items-center gap-1"><Timer className="size-3" />{counts.sprints} sprints</span>
              <span>{counts.days} days</span>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busy || !data.configured}
              onClick={async () => {
                setBusy(true);
                const r = await act(importNotionNow());
                setBusy(false);
                if (r) flash(`Imported ${r.tasks} tasks, ${r.departments} departments, ${r.sprints} sprints and ${r.days} days.`);
              }}
              className={cx(
                "inline-flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary-hi disabled:opacity-50",
              )}
            >
              <DownloadCloud className="size-4" />
              {busy ? "Importing…" : counts ? "Import again" : "Import from Notion"}
            </button>
            <span className="text-xs text-ink-3">
              The switch itself is one setting on the server (DATA_BACKEND=neon), done right after a final import.
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
