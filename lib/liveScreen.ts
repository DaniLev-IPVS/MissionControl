"use client";

import { useEffect, useSyncExternalStore } from "react";

// What the screen and GPT Live share, so the voice and the display never drift apart:
//  - the recommendations: one list, fetched once, shown in the Plan view's "Recommended for
//    today" panel and read out by GPT Live. Whoever asks first fills it; the other reuses it.
//  - the plan draft in the Plan view (not saved yet): GPT Live can fill it, the user can edit
//    it, and GPT Live can save exactly what is on screen.
//  - the spotlight: items GPT Live is talking about or just changed, scrolled to and lit up.

export type Rec = { id: string; why: string };
export type RecState =
  | { status: "busy"; at: number }
  | { status: "done"; at: number; picks: Rec[]; reply: string }
  | { status: "error"; at: number; error: string };

type State = {
  rec: RecState | null;
  /** The Plan view's draft as it is on screen right now (null when the Plan view is closed). */
  draft: string[] | null;
  /** A draft GPT Live wants on screen; the Plan view takes it when `seq` changes. */
  staged: { seq: number; at: number; order: string[] } | null;
  spot: { seq: number; ids: string[] } | null;
  /** Bumped after the calendar was re-planned or changed: the Calendar view loads again. */
  calendarSeq: number;
};

let state: State = { rec: null, draft: null, staged: null, spot: null, calendarSeq: 0 };
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const getState = () => state;
const SERVER: State = { rec: null, draft: null, staged: null, spot: null, calendarSeq: 0 };

export function useLiveScreen<T>(pick: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => pick(state), () => pick(SERVER));
}
export const screenState = getState;

/** Recommendations this old are asked for again instead of reused. */
const REC_FRESH_MS = 30 * 60_000;
let inflight: Promise<RecState> | null = null;

/**
 * The one way to get recommendations. Reuses what is already on screen unless `fresh`;
 * a second caller while a request is out waits for the same answer.
 */
export function getRecommendations(fresh = false): Promise<RecState> {
  const cur = state.rec;
  if (!fresh && cur?.status === "done" && Date.now() - cur.at < REC_FRESH_MS) return Promise.resolve(cur);
  if (inflight) return inflight;
  set({ rec: { status: "busy", at: Date.now() } });
  inflight = (async (): Promise<RecState> => {
    let next: RecState;
    try {
      const res = await fetch("/api/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recommend: true }),
      });
      const data = (await res.json().catch(() => ({}))) as { reply?: string; picks?: Rec[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      next = { status: "done", at: Date.now(), picks: data.picks ?? [], reply: data.reply ?? "" };
    } catch (e) {
      next = { status: "error", at: Date.now(), error: e instanceof Error ? e.message : "Couldn't get recommendations." };
    }
    set({ rec: next });
    inflight = null;
    return next;
  })();
  return inflight;
}

export const publishDraft = (draft: string[] | null) => {
  if (draft === state.draft) return;
  set({ draft });
};
let seq = 0;
export const stageDraft = (order: string[]) => set({ staged: { seq: ++seq, at: Date.now(), order } });
export const refreshCalendar = () => set({ calendarSeq: state.calendarSeq + 1 });
export const spotlight = (ids: string[]) => {
  if (ids.length) set({ spot: { seq: ++seq, ids } });
};

/** Lights up the cards named by the spotlight (anything with a matching data-task-id) and scrolls to the first. */
export function useSpotlightEffect() {
  const spot = useLiveScreen((s) => s.spot);
  useEffect(() => {
    if (!spot) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lit: Element[] = [];
    const attempt = () => {
      const els = spot.ids
        .flatMap((id) => [...document.querySelectorAll(`[data-task-id="${CSS.escape(id)}"]`)])
        .filter((el) => el.getClientRects().length > 0);
      // The view may still be rendering (or the recommendations loading): look again shortly.
      if (!els.length && tries++ < 16) {
        timer = setTimeout(attempt, 250);
        return;
      }
      for (const el of els) {
        el.classList.remove("live-spot");
        void (el as HTMLElement).offsetWidth; // restart the glow if it was already lit
        el.classList.add("live-spot");
        lit.push(el);
      }
      els[0]?.scrollIntoView({ behavior: "smooth", block: "center" });
      timer = setTimeout(() => lit.forEach((el) => el.classList.remove("live-spot")), 4800);
    };
    attempt();
    return () => {
      clearTimeout(timer);
      lit.forEach((el) => el.classList.remove("live-spot"));
    };
  }, [spot]);
}

/** What GPT Live can do to the screen besides the store: views and the board's filters. */
export type ScreenFilters = {
  type?: "all" | "signal" | "noise";
  level?: "all" | "project" | "mission" | "task";
  /** Department ids; empty = all departments. */
  departments?: string[];
  search?: string;
  sort?: "flow" | "priority" | "due" | "level";
  showDone?: boolean;
};
export type ScreenControl<V extends string> = {
  view: () => V;
  setView: (view: V) => void;
  setFilters: (f: ScreenFilters) => void;
  clearFilters: () => void;
  openProfile: () => void;
};
