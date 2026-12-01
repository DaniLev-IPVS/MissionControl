"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Database, DownloadCloud, Layers, Timer } from "lucide-react";
import {
  createDbDepartment,
  createDbTasks,
  deleteDbTasks,
  importNotionNow,
  linkBlockers,
  updateDbTasks,
} from "@/app/db-actions";
import type { DbData, DbKind, DbNewTask, DbTask, DbTaskPatch, Filter } from "@/lib/db-types";
import { simulate, type RulePatch } from "@/lib/boardRules";
import { isDoneStatus } from "@/lib/config";
import { BlockPrompt } from "../BlockPrompt";
import { cx, useLatest } from "../ui";
import { makeLookup, type Lookup } from "./query";
import { makeCtx, type Ctx as SchemaCtx } from "./schema";
import { Workspace } from "./Workspace";

// A database page: Tasks, Departments, Sprints or Blocks. They're related, so each shows the
// others' information from its own point of view. Data comes from Neon (one load, shared).

type Result<T = unknown> = { ok: boolean; error?: string; value?: T };

/** Open another database with a filter (a department's tasks, a sprint's tasks). */
export type Navigate = (kind: DbKind, filter?: Omit<Filter, "id">) => void;
export type Jump = { kind: DbKind; filter?: Omit<Filter, "id">; at: number };

export type DbCtx = {
  data: DbData;
  ctx: SchemaCtx;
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
  navigate: Navigate;
  /** Back-compat for the sprint cards: open the Tasks database filtered. */
  openTasks: (f: { field: "department" | "sprint"; id: string }) => void;
  flash: (msg: string) => void;
  /** Open the blocked-by / blocking links of a task (the link chip by its status). */
  askBlockers: (id: string, dir: "by" | "blocking") => void;
};

const Ctx = createContext<DbCtx | null>(null);
export function useDb() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useDb outside DatabaseView");
  return c;
}

// Saves in flight: a poll that lands meanwhile would show the old values, so it waits.
// (One database page is open at a time, so a module-level counter is enough.)
const pending = { current: 0 };

const localDay = () => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

const RULE_KEYS = ["name", "status", "priority", "level", "parentId", "estMin", "start", "due"] as const;

export function DatabaseView({
  kind,
  calendarDocked,
  onDockCalendar,
  jump,
  navigate,
}: {
  kind: DbKind;
  calendarDocked: boolean;
  onDockCalendar: () => void;
  jump: Jump | null;
  navigate: Navigate;
}) {
  const [data, setData] = useState<DbData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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

  // Something just became Blocked or BLOCKING: ask what it's linked to (optional).
  const [ask, setAsk] = useState<{ ids: string[]; dir: "by" | "blocking" } | null>(null);
  const latest = useLatest(data);

  const patchTasks = useCallback(
    async (changes: { id: string; patch: DbTaskPatch }[]) => {
      const was = new Map((latest.current?.tasks ?? []).map((t) => [t.id, t.status]));
      const turned = changes.filter((c) => (c.patch.status === "Blocked" || c.patch.status === "BLOCKING") && was.get(c.id) !== c.patch.status);
      if (turned.length) {
        const first = turned[0].patch.status;
        setAsk({ ids: turned.filter((c) => c.patch.status === first).map((c) => c.id), dir: first === "BLOCKING" ? "blocking" : "by" });
      }
      // Optimistic: show the change at once, put it back if the save fails. The database applies
      // the board's rules (status through the tree, promotions); the same rules run here so that
      // shows at once too. When they'd refuse the edit, only the edit shows and the server says why.
      setData((d) => {
        if (!d) return d;
        const patchOf = new Map<string, DbTaskPatch>(changes.map((c) => [c.id, c.patch]));
        const edits = changes
          .map((c) => ({ id: c.id, patch: Object.fromEntries(RULE_KEYS.filter((k) => c.patch[k] !== undefined).map((k) => [k, c.patch[k]])) as RulePatch }))
          .filter((e) => Object.keys(e.patch).length);
        const sim = edits.length ? simulate(d.tasks, edits) : null;
        const ruled = new Map(sim?.ok ? sim.tasks.map((t) => [t.id, t]) : []);
        return {
          ...d,
          tasks: d.tasks.map((t) => {
            const own = patchOf.get(t.id);
            const r = ruled.get(t.id);
            if (!own && !r) return t;
            return { ...t, ...own, ...(r ? { status: r.status, priority: r.priority } : {}) } as DbTask;
          }),
        };
      });
      const r = await act(updateDbTasks(changes));
      if (r && typeof r === "object" && "notes" in r && r.notes.length) flash(r.notes.join(" "));
      return r !== null;
    },
    [act, latest, flash],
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

  const value = useMemo<DbCtx | null>(() => {
    if (!data) return null;
    return {
      data,
      ctx: makeCtx(data, localDay()),
      lookup: makeLookup(data.tasks, data.departments, data.sprints),
      currentSprintId: data.sprints.find((s) => s.status === "Current")?.id ?? null,
      readOnly: !data.enabled,
      patchTasks,
      createTasks,
      deleteTasks,
      createDepartment,
      act,
      reload: load,
      navigate,
      openTasks: (f) => navigate("tasks", { field: f.field, op: "is", values: [f.id] }),
      flash,
      askBlockers: (id, dir) => setAsk({ ids: [id], dir }),
    };
  }, [data, patchTasks, createTasks, deleteTasks, createDepartment, act, load, flash, navigate]);

  if (error && !data) return <div className="rounded-3xl p-5 text-sm text-danger-hi glass">Couldn&apos;t load the database: {error}</div>;
  if (!value) return <div className="rounded-3xl p-5 text-sm text-ink-3 glass">Loading…</div>;

  return (
    <Ctx.Provider value={value}>
      <Workspace kind={kind} calendarDocked={calendarDocked} onDockCalendar={onDockCalendar} jump={jump?.kind === kind ? jump : null} />
      {ask && !value.readOnly && (
        <BlockAsk
          ask={ask}
          tasks={value.data.tasks}
          onClose={() => setAsk(null)}
          onSave={async (others) => {
            const a = ask;
            setAsk(null);
            const r = await act(linkBlockers({ ...a, others, replace: a.ids.length === 1 }));
            if (r && r.linked) flash(`Linked ${r.linked} block${r.linked === 1 ? "" : "s"}${r.statuses ? `, ${r.statuses} status${r.statuses === 1 ? "" : "es"} set` : ""}.`);
            else if (r) flash("Links removed.");
          }}
        />
      )}
      {notice && (
        <div role="status" className="animate-pop fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full px-4 py-2 text-sm glass-strong">
          {notice}
        </div>
      )}
    </Ctx.Provider>
  );
}

/** The blocked-by / blocking prompt over the Database view's own tasks. */
function BlockAsk({ ask, tasks, onSave, onClose }: { ask: { ids: string[]; dir: "by" | "blocking" }; tasks: DbTask[]; onSave: (others: string[]) => void; onClose: () => void }) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const one = ask.ids.length === 1 ? ask.ids[0] : null;
  const initial = !one ? [] : ask.dir === "by" ? byId.get(one)?.blockedByIds ?? [] : tasks.filter((t) => t.blockedByIds.includes(one)).map((t) => t.id);
  const candidates = tasks
    .filter((t) => !ask.ids.includes(t.id) && (!isDoneStatus(t.status) || initial.includes(t.id)))
    .map((t) => ({ id: t.id, name: t.name, hint: (t.parentId && byId.get(t.parentId)?.name) || t.level || undefined }));
  return <BlockPrompt dir={ask.dir} names={ask.ids.map((id) => byId.get(id)?.name ?? "task")} candidates={candidates} initial={initial} onSave={onSave} onClose={onClose} />;
}

/** Before the switch: three steps from Notion to Neon. */
export function SwitchPanel() {
  const { data, act, flash } = useDb();
  const [busy, setBusy] = useState(false);
  const counts = data.lastImport?.counts;
  const imported = !!counts;
  const runImport = async () => {
    setBusy(true);
    const r = await act(importNotionNow());
    setBusy(false);
    if (r) flash(`Imported ${r.tasks} tasks, ${r.departments} departments, ${r.sprints} sprints and ${r.days} days.`);
  };
  return (
    <section className="space-y-4">
      <div className="flex items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-primary/20 text-primary-hi">
          <Database className="size-5" />
        </span>
        <div>
          <h2 className="text-base font-semibold">Bring your board over from Notion</h2>
          <p className="text-sm text-ink-3">Your tasks, departments and sprints, with every link between them. Notion isn&apos;t changed.</p>
        </div>
      </div>
      {!data.configured && <p className="rounded-2xl px-4 py-2.5 text-sm text-danger-hi glass">The database isn&apos;t connected (DATABASE_URL is missing).</p>}
      <div className="grid gap-3 md:grid-cols-3">
        <StepCard n={1} done={imported} title="Import from Notion" text={imported ? `Last copy ${new Date(data.lastImport!.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}. Import again any time to refresh it.` : "Copies everything into Mission Control's own database."}>
          <button
            type="button"
            disabled={busy || !data.configured}
            onClick={runImport}
            className="mt-3 inline-flex h-9 items-center gap-2 rounded-full bg-primary px-4 text-xs font-semibold text-white hover:bg-primary-hi disabled:opacity-50"
          >
            <DownloadCloud className="size-3.5" />
            {busy ? "Importing…" : imported ? "Import again" : "Import from Notion"}
          </button>
        </StepCard>
        <StepCard n={2} done={false} title="Check the copy" text={imported ? "It's below, read-only. Group, filter and open sprints to see everything landed." : "After the import, a read-only preview appears below."}>
          {counts && (
            <p className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-2">
              <span className="inline-flex items-center gap-1"><Layers className="size-3" />{counts.tasks} tasks</span>
              <span>{counts.departments} departments</span>
              <span className="inline-flex items-center gap-1"><Timer className="size-3" />{counts.sprints} sprints</span>
              <span>{counts.days} days</span>
            </p>
          )}
        </StepCard>
        <StepCard n={3} done={false} title="Switch the board" text="One last import, then the board runs on Neon. Ask Claude to switch it (it's one server setting). The Influity board stays on Notion." />
      </div>
    </section>
  );
}

function StepCard({ n, done, title, text, children }: { n: number; done: boolean; title: string; text: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col rounded-[22px] p-4 glass">
      <div className="flex items-center gap-2.5">
        <span className={cx("grid size-7 shrink-0 place-items-center rounded-full text-xs font-bold", done ? "bg-success/20 text-success" : "bg-white/10 text-ink-2")}>
          {done ? "✓" : n}
        </span>
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      <p className="mt-2 flex-1 text-[13px] text-ink-3">{text}</p>
      {children}
    </div>
  );
}
