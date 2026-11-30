"use client";

import { useEffect, useState, type ComponentType } from "react";
import {
  Bell,
  Boxes,
  Building,
  Building2,
  CalendarClock,
  CalendarDays,
  ChartGantt,
  Cloud,
  Coins,
  Crosshair,
  Lightbulb,
  ListChecks,
  ListTodo,
  PanelLeftClose,
  PanelLeftOpen,
  Timer,
  UserRound,
  Zap,
} from "lucide-react";
import { cx } from "./ui";

// Desktop navigation: every view in four groups, in the order a day runs (do today's work,
// manage the work, look back, steer the company). Notifications and the profile sit at the
// bottom. It folds down to icons (remembered per browser), and starts folded on narrow screens.

export type NavView =
  | "focus" | "plan" | "knowhow" | "worries"
  | "tasks" | "departments" | "sprints" | "blocks"
  | "calendar" | "timeline" | "days" | "tokens" | "company";

type Icon = ComponentType<{ className?: string; strokeWidth?: number }>;

export const VIEW_META: Record<NavView, { label: string; hint: string; icon: Icon }> = {
  focus: { label: "Focus", hint: "What you're on now, what's next, and the noise that came up", icon: Crosshair },
  plan: { label: "Plan", hint: "Pick today's tasks from everything open", icon: ListChecks },
  tasks: { label: "Tasks", hint: "Projects, missions and tasks: every task you add, finish or drop", icon: ListTodo },
  departments: { label: "Departments", hint: "Your companies and areas, each with its tasks", icon: Building },
  sprints: { label: "Sprints", hint: "Two-week stretches back to back: the current one runs, the past is closed", icon: Timer },
  blocks: { label: "Blocks", hint: "Time kept for one kind of work, one block after another", icon: Boxes },
  calendar: { label: "Calendar", hint: "Your week, planned around meetings and focus blocks", icon: CalendarClock },
  timeline: { label: "Timeline", hint: "Projects and missions over time", icon: ChartGantt },
  knowhow: { label: "Know-how", hint: "Today's tasks: what you know how to do, and what needs discovery", icon: Lightbulb },
  worries: { label: "Worries", hint: "Get it out of your head; tie it to a task or let it go", icon: Cloud },
  days: { label: "Days", hint: "The day log: signal against noise, day by day", icon: CalendarDays },
  tokens: { label: "Tokens", hint: "One token per finished task", icon: Coins },
  company: { label: "Company", hint: "Entities, goals, roadmaps and the priority order", icon: Building2 },
};

// Collections hold things you add and finish; timelines are periods of time back to back.
const GROUPS: { title: string; views: NavView[] }[] = [
  { title: "Today", views: ["focus", "plan", "knowhow", "worries"] },
  { title: "Databases", views: ["tasks", "departments"] },
  { title: "Timelines", views: ["sprints", "blocks"] },
  { title: "Review", views: ["days", "tokens"] },
  { title: "Company", views: ["company"] },
];

const KEY = "mc.sidebar.collapsed";

export function Sidebar({
  view,
  onView,
  badges,
  notifications,
  onProfile,
  compact = false,
}: {
  /** Fold to icons regardless of the saved choice (the calendar panel is open). */
  compact?: boolean;
  view: string;
  onView: (v: NavView) => void;
  badges: Partial<Record<NavView, { count: number; tone?: "signal" | "noise" | "warning" }>>;
  notifications: { count: number; open: boolean; setOpen: (open: boolean) => void };
  onProfile: () => void;
}) {
  const [savedCollapsed, setCollapsed] = useState(false);
  const collapsed = compact || savedCollapsed;

  // Remembered choice, else folded below 1280px wide.
  useEffect(() => {
    const t = setTimeout(() => {
      const saved = localStorage.getItem(KEY);
      setCollapsed(saved === null ? window.innerWidth < 1280 : saved === "1");
    }, 0);
    return () => clearTimeout(t);
  }, []);
  const toggle = () => {
    setCollapsed((c) => {
      localStorage.setItem(KEY, c ? "0" : "1");
      return !c;
    });
  };

  return (
    <nav
      aria-label="Views"
      className={cx(
        "sticky top-0 z-30 flex h-dvh shrink-0 flex-col border-r border-white/8 bg-black/30 backdrop-blur-xl transition-[width] duration-200",
        collapsed ? "w-[68px]" : "w-[232px]",
      )}
    >
      {/* Brand */}
      <div className={cx("flex h-16 items-center gap-2.5 px-4 pt-2", collapsed && "justify-center px-0")}>
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary shadow-[0_6px_24px_-4px_rgb(24_86_255/0.8)]">
          <Zap className="size-[18px] text-white" />
        </span>
        {!collapsed && <span className="truncate text-[15px] font-bold tracking-tight">Mission Control</span>}
      </div>

      {/* Views */}
      <div className="scroll-thin flex-1 space-y-4 overflow-y-auto px-2.5 py-3">
        {GROUPS.map((g) => (
          <div key={g.title} className="space-y-0.5">
            {collapsed ? (
              <div className="mx-auto mb-1.5 h-px w-6 bg-white/10" aria-hidden />
            ) : (
              <p className="px-2.5 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-ink-3">{g.title}</p>
            )}
            {g.views.map((v) => {
              const m = VIEW_META[v];
              const on = view === v;
              const b = badges[v];
              return (
                <button
                  key={v}
                  type="button"
                  onClick={() => onView(v)}
                  aria-current={on ? "page" : undefined}
                  title={collapsed ? `${m.label}: ${m.hint}` : m.hint}
                  className={cx(
                    "group relative flex h-10 w-full items-center gap-3 rounded-xl text-[13.5px] font-medium transition-colors",
                    collapsed ? "justify-center" : "px-2.5",
                    on ? "bg-white/[0.11] text-ink shadow-[inset_0_1px_0_rgb(255_255_255/0.08)]" : "text-ink-2 hover:bg-white/[0.06] hover:text-ink",
                  )}
                >
                  {on && <span className="absolute left-0 top-2 h-6 w-[3px] rounded-r-full bg-primary-hi" aria-hidden />}
                  <m.icon className={cx("size-[18px] shrink-0", on ? "text-primary-hi" : "text-ink-3 group-hover:text-ink-2")} />
                  {!collapsed && <span className="min-w-0 flex-1 truncate text-left">{m.label}</span>}
                  {b && b.count > 0 && (
                    <span
                      className={cx(
                        "grid min-w-5 place-items-center rounded-full px-1.5 font-mono text-[10.5px] font-bold",
                        collapsed && "absolute right-1 top-0.5 min-w-4 px-1 text-[9.5px]",
                        b.tone === "noise" ? "bg-noise/20 text-noise" : b.tone === "warning" ? "bg-warning text-black" : "bg-signal/20 text-signal",
                      )}
                    >
                      {b.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Bottom: notifications, profile, fold */}
      <div className="space-y-0.5 border-t border-white/8 px-2.5 py-3">
        <FooterButton
          collapsed={collapsed}
          label={notifications.count ? `Notifications · ${notifications.count} to check` : "Notifications"}
          short="Notifications"
          active={notifications.open}
          onClick={() => notifications.setOpen(!notifications.open)}
          icon={
            <span className="relative">
              <Bell className={cx("size-[18px]", notifications.count ? "text-warning" : "text-ink-3", notifications.count > 0 && !notifications.open && "animate-bell")} />
              {notifications.count > 0 && (
                <span className="absolute -right-2 -top-2 grid min-w-4 place-items-center rounded-full bg-warning px-1 font-mono text-[9.5px] font-bold text-black">
                  {notifications.count}
                </span>
              )}
            </span>
          }
        />
        <FooterButton
          collapsed={collapsed}
          label="Profile and integrations"
          short="Profile & integrations"
          onClick={onProfile}
          icon={
            <span className="grid size-6 place-items-center rounded-full bg-gradient-to-br from-primary to-level-project text-white">
              <UserRound className="size-3.5" />
            </span>
          }
        />
        <FooterButton
          collapsed={collapsed}
          label={collapsed ? "Expand the sidebar" : "Collapse the sidebar"}
          short="Collapse"
          onClick={toggle}
          icon={collapsed ? <PanelLeftOpen className="size-[18px] text-ink-3" /> : <PanelLeftClose className="size-[18px] text-ink-3" />}
        />
      </div>
    </nav>
  );
}

function FooterButton({
  collapsed, label, short, icon, onClick, active,
}: { collapsed: boolean; label: string; short: string; icon: React.ReactNode; onClick: () => void; active?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-expanded={active}
      className={cx(
        "flex h-10 w-full items-center gap-3 rounded-xl text-[13px] font-medium text-ink-2 transition-colors hover:bg-white/[0.06] hover:text-ink",
        collapsed ? "justify-center" : "px-2.5",
        active && "bg-white/[0.11] text-ink",
      )}
    >
      <span className="grid size-[18px] shrink-0 place-items-center">{icon}</span>
      {!collapsed && <span className="truncate">{short}</span>}
    </button>
  );
}
