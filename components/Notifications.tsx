"use client";

import { useEffect, useRef } from "react";
import { AlarmClock, Bell, Bot, Check, Play, Users, X } from "lucide-react";
import { addDays, expectAt, expectBy, fmtExpect, isDelegated, isIdle, resumeIdle, snooze, undelegate } from "@/lib/flow";
import { formatElapsed, useNow } from "@/lib/hooks";
import type { Task } from "@/lib/types";
import { ExpectByField, cx, useMC } from "./ui";

// Reminders: go back and check an AI session, or follow up on something you delegated once its
// answer is expected. A new one pops up as a toast; after a few minutes (or once newer ones
// arrive) it moves into the bell in the left rail (on a phone: the top bar), which keeps bouncing until you deal with it.
// The panel's lower half lists what is out of your hands: handed to AI, then delegated to people
// (since when, and when you expect an answer). The rail and its panel are part of the page
// layout: opening the panel pushes the board over instead of covering it.

const TOAST_MS = 3.5 * 60_000;
// On a phone the toast drops over the top bar, so it tucks into the bell sooner.
export const PHONE_TOAST_MS = 12_000;
const MAX_TOASTS = 3;

type Props = { due: Task[]; dismiss: (t: Task) => void; dueAt: (t: Task) => number };

/** The toasts still fresh enough to show in the middle of the screen. Newest first. */
export function useToasts({ due, dueAt, ms = TOAST_MS }: Pick<Props, "due" | "dueAt"> & { ms?: number }) {
  const now = useNow();
  return [...due]
    .filter((t) => now - dueAt(t) < ms)
    .sort((a, b) => dueAt(b) - dueAt(a))
    .slice(0, MAX_TOASTS);
}

const shortDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function ReminderToasts({ due, dismiss, dueAt, ms }: Props & { ms?: number }) {
  const toasts = useToasts({ due, dueAt, ms });
  const { tasks, today, apply } = useMC();
  return toasts.map((t) =>
    isDelegated(t) ? (
      <div key={t.id} className="animate-pop flex items-center gap-3 rounded-2xl p-3.5 glass-float ring-1 ring-delegated/45">
        <Users className="size-5 shrink-0 text-delegated" />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-delegated">Follow up: you delegated this {shortDay(t.delegatedAt!)}</p>
          <p className="truncate text-sm text-ink">{t.name}</p>
        </div>
        <button
          onClick={() => {
            dismiss(t);
            apply(undelegate(t));
          }}
          title="You have the answer: it's no longer delegated"
          className="h-9 rounded-full bg-primary px-3.5 text-xs font-semibold text-white"
        >
          Got it
        </button>
        <button
          onClick={() => {
            dismiss(t);
            apply(expectBy(t, addDays(today, 1)));
          }}
          title="Remind me again tomorrow morning"
          className="h-9 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip"
        >
          Tomorrow
        </button>
      </div>
    ) : (
      <div key={t.id} className="animate-pop flex items-center gap-3 rounded-2xl p-3.5 glass-float ring-1 ring-warning/40">
        <AlarmClock className="size-5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-warning">Check the session</p>
          <p className="truncate text-sm text-ink">{t.name}</p>
        </div>
        <button
          onClick={() => {
            dismiss(t);
            apply(resumeIdle(tasks, t, today));
          }}
          className="h-9 rounded-full bg-primary px-3.5 text-xs font-semibold text-white"
        >
          Back to it
        </button>
        <button
          onClick={() => {
            dismiss(t);
            apply(snooze(t, 5));
          }}
          className="h-9 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip"
        >
          +5 min
        </button>
      </div>
    ),
  );
}

/** What the bell holds: what needs you now, then what is out of your hands. The rail's panel and the phone's drop-down both show it. */
export function NotificationList({ due, dismiss, dueAt }: Props) {
  const { tasks, today, apply, openDetails } = useMC();
  const now = useNow();
  const needsYou = [...due].sort((a, b) => dueAt(b) - dueAt(a));
  const dueIds = new Set(due.map((t) => t.id));
  // Everything still handed to AI, soonest check-in first.
  const handedOff = tasks
    .filter((t) => isIdle(t) && !isDelegated(t) && !dueIds.has(t.id))
    .sort((a, b) => (a.idleReminder ?? "~").localeCompare(b.idleReminder ?? "~"));
  // Everything delegated to someone, whether or not it's in a lane today: soonest answer first,
  // then the ones without a date, oldest first.
  const delegated = tasks
    .filter(isDelegated)
    .sort((a, b) => (expectAt(a.expectBy) ?? Infinity) - (expectAt(b.expectBy) ?? Infinity) || a.delegatedAt!.localeCompare(b.delegatedAt!));
  const count = needsYou.length;

  return (
    <div className="space-y-5">
      <section aria-label="Needs you">
        <h3 className="mb-2 text-[11px] font-bold uppercase tracking-wider text-warning">Needs you · {count}</h3>
        {count === 0 ? (
          <p className="text-sm text-ink-3">Nothing to check right now.</p>
        ) : (
          <ul className="space-y-2">
            {needsYou.map((t) =>
              isDelegated(t) ? (
                <li key={t.id} className="rounded-2xl p-3 glass-chip ring-1 ring-delegated/40">
                  <p className="text-sm font-medium leading-snug text-ink">{t.name}</p>
                  <p className="mt-0.5 text-xs text-ink-3">
                    Follow up · delegated {shortDay(t.delegatedAt!)} · answer was expected {fmtExpect(t.expectBy!)}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      onClick={() => {
                        dismiss(t);
                        apply(undelegate(t));
                      }}
                      title="You have the answer: it's no longer delegated"
                      className="inline-flex h-8 items-center gap-1 rounded-full bg-primary px-3 text-xs font-semibold text-white"
                    >
                      <Check className="size-3.5" /> Got it
                    </button>
                    <button
                      onClick={() => {
                        dismiss(t);
                        apply(expectBy(t, addDays(today, 1)));
                      }}
                      title="Remind me again tomorrow morning"
                      className="h-8 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip hover:text-ink"
                    >
                      Tomorrow
                    </button>
                    <button
                      onClick={() => dismiss(t)}
                      title="Hide this reminder. The task stays delegated."
                      className="h-8 rounded-full px-3 text-xs font-semibold text-ink-3 hover:bg-white/10 hover:text-ink"
                    >
                      Clear
                    </button>
                  </div>
                </li>
              ) : (
              <li key={t.id} className="rounded-2xl p-3 glass-chip ring-1 ring-warning/30">
                <p className="text-sm font-medium leading-snug text-ink">{t.name}</p>
                <p className="mt-0.5 text-xs text-ink-3">
                  Check the session · due {formatElapsed(now - dueAt(t))} ago · idle {formatElapsed(now - Date.parse(t.idleSince!))}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <button
                    onClick={() => {
                      dismiss(t);
                      apply(resumeIdle(tasks, t, today));
                    }}
                    className="inline-flex h-8 items-center gap-1 rounded-full bg-primary px-3 text-xs font-semibold text-white"
                  >
                    <Play className="size-3.5" /> Back to it
                  </button>
                  <button
                    onClick={() => {
                      dismiss(t);
                      apply(snooze(t, 5));
                    }}
                    className="h-8 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip hover:text-ink"
                  >
                    +5 min
                  </button>
                  <button
                    onClick={() => dismiss(t)}
                    title="Hide this reminder. The task stays idle."
                    className="h-8 rounded-full px-3 text-xs font-semibold text-ink-3 hover:bg-white/10 hover:text-ink"
                  >
                    Clear
                  </button>
                </div>
              </li>
              ),
            )}
          </ul>
        )}
      </section>

      <section aria-label="Handed to AI">
        <h3 className="mb-2 text-[11px] font-bold uppercase tracking-wider text-ink-3">Handed to AI · {handedOff.length}</h3>
        {handedOff.length === 0 ? (
          <p className="text-sm text-ink-3">Nothing else is idle.</p>
        ) : (
          <ul className="space-y-1.5">
            {handedOff.map((t) => {
              const left = t.idleReminder ? Date.parse(t.idleReminder) - now : null;
              return (
                <li key={t.id} className="flex items-center gap-2 rounded-xl px-3 py-2 glass-chip">
                  <Bot className="size-3.5 shrink-0 text-primary-hi" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-sm text-ink-2">{t.name}</span>
                  <span className="shrink-0 font-mono text-[11px] text-ink-3">
                    {left !== null && left > 0 ? `check in ${formatElapsed(left)}` : `idle ${formatElapsed(now - Date.parse(t.idleSince!))}`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-label="Delegated">
        <h3 className="mb-2 text-[11px] font-bold uppercase tracking-wider text-delegated">Delegated · {delegated.length}</h3>
        {delegated.length === 0 ? (
          <p className="text-sm text-ink-3">Nothing is with someone else. Switch a task to Delegated when you hand it over.</p>
        ) : (
          <ul className="space-y-1.5">
            {delegated.map((t) => {
              const at = expectAt(t.expectBy);
              const late = at !== null && at <= now;
              return (
                <li key={t.id} className={cx("rounded-xl px-3 py-2.5 glass-chip", late && "ring-1 ring-delegated/40")}>
                  <div className="flex items-start gap-2">
                    <Users className="mt-0.5 size-3.5 shrink-0 text-delegated" aria-hidden />
                    <button onClick={() => openDetails(t.id)} className="min-w-0 flex-1 text-left text-sm leading-snug text-ink-2 hover:text-ink hover:underline">
                      {t.name}
                    </button>
                    <button
                      onClick={() => apply(undelegate(t))}
                      aria-label={`Got the answer on "${t.name}": no longer delegated`}
                      title="Got the answer: no longer delegated"
                      className="-mr-1 -mt-0.5 grid size-7 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-success/15 hover:text-success"
                    >
                      <Check className="size-3.5" />
                    </button>
                  </div>
                  <p className={cx("mt-1 pl-[22px] text-[11px]", late ? "font-semibold text-delegated" : "text-ink-3")}>
                    Delegated {shortDay(t.delegatedAt!)}
                    {t.expectBy ? ` · ${late ? "answer was expected" : "answer by"} ${fmtExpect(t.expectBy)}` : " · no answer date yet"}
                  </p>
                  <ExpectByField task={t} className="mt-1.5 flex-nowrap pl-[22px]" />
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

export function NotificationRail({ due, dismiss, dueAt, open, setOpen }: Props & { open: boolean; setOpen: (open: boolean) => void }) {
  const count = due.length;

  return (
    <>
      <nav aria-label="Side rail" className="sticky top-0 z-30 flex h-dvh w-12 shrink-0 flex-col items-center border-r border-white/8 bg-black/25 pt-5 sm:w-14 lg:pt-8">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls="notifications-panel"
        aria-label={count ? `Notifications: ${count} to check` : "Notifications"}
        title={count ? `${count} to check` : "Notifications"}
        className={cx(
          "relative grid size-10 place-items-center rounded-full transition-colors sm:size-11",
          open ? "bg-white/12 ring-1 ring-white/20" : "glass-chip",
          count ? "text-warning ring-1 ring-warning/50" : "text-ink-2 hover:text-ink",
          count > 0 && !open && "animate-bell",
        )}
      >
        <Bell className="size-5" />
        {count > 0 && (
          <span className="absolute -right-0.5 -top-0.5 grid min-w-5 place-items-center rounded-full bg-warning px-1 font-mono text-[11px] font-bold text-black">
            {count}
          </span>
        )}
      </button>
      </nav>
      <NotificationPanel due={due} dismiss={dismiss} dueAt={dueAt} open={open} setOpen={setOpen} />
    </>
  );
}

/** The notifications list as a side panel next to the navigation (desktop). */
export function NotificationPanel({ due, dismiss, dueAt, open, setOpen }: Props & { open: boolean; setOpen: (open: boolean) => void }) {
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    panel.current?.focus({ preventScroll: true });
    const esc = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key === "Escape" && !el.closest("[role=dialog], [role=menu]")) setOpen(false);
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open, setOpen]);

  return (
    <>
      {open && (
        <aside
          ref={panel}
          id="notifications-panel"
          tabIndex={-1}
          aria-label="Notifications"
          className="sticky top-0 z-20 flex h-dvh w-[calc(100vw-3rem)] shrink-0 flex-col border-r border-white/8 bg-[rgb(14_17_28/0.6)] p-4 pt-5 focus:outline-none sm:w-[calc(100vw-3.5rem)] md:w-[340px] lg:pt-8"
        >
          <header className="mb-3 flex items-center gap-2">
            <Bell className="size-4 text-warning" />
            <h2 className="text-sm font-bold uppercase tracking-[0.12em] text-ink-2">Notifications</h2>
            <button
              onClick={() => setOpen(false)}
              aria-label="Close notifications"
              className="ml-auto grid size-8 place-items-center rounded-full text-ink-3 hover:bg-white/10 hover:text-ink"
            >
              <X className="size-4" />
            </button>
          </header>

          <div className="scroll-thin -mr-1 flex-1 overflow-y-auto pr-1">
            <NotificationList due={due} dismiss={dismiss} dueAt={dueAt} />
          </div>
        </aside>
      )}
    </>
  );
}
