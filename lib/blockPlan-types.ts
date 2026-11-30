// The block plan: how many blocks a day, how long each is, what each is for, and the goals.
// Shared by the browser and the server.
import type { BlockKind } from "./schedule";

export type BlockTemplate = {
  kind: BlockKind;
  /** For "area" (and to narrow discovery / know-how blocks): departments. */
  departmentIds: string[];
  /** For "area": projects (everything under them belongs in the block). */
  projectIds: string[];
  label?: string;
};

export type BlockPlan = {
  /** Make blocks from this plan. Off = no automatic blocks (you can still add your own). */
  enabled: boolean;
  /** Blocks a day and hours each: 3 × 4 is a 12-hour day. */
  perDay: number;
  hours: number;
  /** When the first block starts (HH:MM) and the break between blocks. */
  dayStart: string;
  breakMin: number;
  goals: { daily: number; weekly: number; monthly: number };
  /** 0 = Sunday … 6 = Saturday. An empty day is a day off. */
  days: BlockTemplate[][];
  /** Keep the coming two weeks filled from the plan whenever the calendar is planned. */
  autoFill: boolean;
};

export type BlockProgress = {
  today: { held: number; planned: number };
  week: { held: number; planned: number };
  month: { held: number; planned: number };
};

export const PLAN_PRESETS: { perDay: number; hours: number }[] = [
  { perDay: 3, hours: 4 },
  { perDay: 3, hours: 3 },
  { perDay: 2, hours: 4 },
  { perDay: 4, hours: 2 },
];

const free = (): BlockTemplate => ({ kind: "free", departmentIds: [], projectIds: [] });

export function defaultBlockPlan(): BlockPlan {
  const work = () => [{ ...free(), kind: "priority" as const }, free(), free()];
  return {
    enabled: false,
    perDay: 3,
    hours: 3,
    dayStart: "09:00",
    breakMin: 15,
    goals: { daily: 3, weekly: 15, monthly: 60 },
    days: [[], work(), work(), work(), work(), work(), []],
    autoFill: true,
  };
}

/** Resize every working day to `perDay` blocks, keeping what's already chosen. */
export function resizeDays(days: BlockTemplate[][], perDay: number): BlockTemplate[][] {
  return days.map((d) => (d.length ? Array.from({ length: perDay }, (_, i) => d[i] ?? free()) : d));
}

export const fmtHours = (h: number) => (Number.isInteger(h) ? `${h}h` : `${Math.floor(h)}h ${Math.round((h % 1) * 60)}m`);
