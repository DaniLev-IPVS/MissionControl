"use client";

import { useEffect, useRef } from "react";
import { AudioLines, Check, LoaderCircle, Mic, MicOff, PhoneOff, X } from "lucide-react";
import { formatElapsed, useNow } from "@/lib/hooks";
import type { Live, LiveActivity } from "@/lib/useLive";
import { cx } from "./ui";

// GPT Live: talk to the board. The header button starts and ends a session; while one is open
// the dock shows what it hears, what it says and every change it makes.

const STATUS: Record<LiveActivity, string> = {
  listening: "Listening",
  hearing: "Hearing you",
  working: "Working on it",
  speaking: "Speaking",
};

const TRY = ["Start my day", "What should I work on?", "Mark the proposal done", "Something came up: call the bank", "End my day"];

/** Header button: start a live session, or end the one that is running. */
export function LiveButton({ live }: { live: Live }) {
  const on = live.state !== "off";
  return (
    <button
      onClick={() => (on ? live.stop() : void live.start())}
      aria-pressed={on}
      aria-label={on ? "End the live voice session (L)" : "Talk to Mission Control with GPT Live (L)"}
      title={on ? "End the live session (L)" : "Talk to Mission Control: plan, start and end your day, change tasks (L)"}
      className={cx(
        "inline-flex h-11 items-center gap-2 rounded-full px-4 text-sm font-semibold transition-colors",
        on
          ? "bg-level-project/25 text-level-project ring-1 ring-level-project/50 hover:bg-level-project/35"
          : "text-ink glass-chip hover:bg-white/12",
      )}
    >
      {live.state === "connecting" ? (
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
      ) : (
        <AudioLines className={cx("size-4", !on && "text-level-project")} aria-hidden />
      )}
      {live.state === "off" ? "Live" : live.state === "connecting" ? "Connecting…" : "End Live"}
    </button>
  );
}

/** The live session itself: status, transcript and controls. Sits with the toasts. */
export function LiveDock({ live }: { live: Live }) {
  const now = useNow();
  const scroller = useRef<HTMLDivElement>(null);
  const lastText = live.lines[live.lines.length - 1]?.text;
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [live.lines.length, lastText]);

  if (live.state === "off") {
    if (!live.error) return null;
    return (
      <div role="alert" className="animate-pop flex items-center gap-3 rounded-2xl p-3.5 glass-float ring-1 ring-danger/40">
        <AudioLines className="size-4 shrink-0 text-level-project" aria-hidden />
        <p className="flex-1 text-sm text-ink">{live.error}</p>
        <button onClick={live.dismiss} className="text-xs font-semibold text-ink-2 hover:text-ink">
          Dismiss
        </button>
      </div>
    );
  }

  const connecting = live.state === "connecting";
  const activity: LiveActivity = live.muted && live.activity !== "working" && live.activity !== "speaking" ? "listening" : live.activity;
  const elapsed = live.startedAt && now ? formatElapsed(now - live.startedAt) : null;
  return (
    <section aria-label="GPT Live session" aria-live="off" className="animate-pop rounded-3xl p-3.5 glass-float ring-1 ring-level-project/35">
      <div className="flex items-center gap-3">
        <Orb activity={connecting ? "working" : activity} muted={live.muted} />
        <div className="min-w-0 flex-1 leading-tight">
          <p className="text-sm font-semibold text-ink" role="status" aria-live="polite">
            {connecting ? "Connecting…" : live.muted ? "Muted" : STATUS[activity]}
          </p>
          <p className="truncate text-[11px] text-ink-3">
            GPT Live{elapsed ? <span className="font-mono tabular-nums"> · {elapsed}</span> : null}
            {live.muted ? " · your microphone is off" : ""}
          </p>
        </div>
        <button
          onClick={live.toggleMute}
          disabled={connecting}
          aria-pressed={live.muted}
          aria-label={live.muted ? "Unmute the microphone" : "Mute the microphone"}
          title={live.muted ? "Unmute" : "Mute"}
          className={cx(
            "grid size-10 shrink-0 place-items-center rounded-full disabled:opacity-40",
            live.muted ? "bg-warning/20 text-warning ring-1 ring-warning/40" : "text-ink-2 glass-chip hover:text-ink",
          )}
        >
          {live.muted ? <MicOff className="size-4" /> : <Mic className="size-4" />}
        </button>
        <button
          onClick={live.stop}
          aria-label="End the live session"
          title="End (L)"
          className="grid size-10 shrink-0 place-items-center rounded-full bg-danger text-white hover:bg-danger-hi"
        >
          <PhoneOff className="size-4" />
        </button>
      </div>

      {live.lines.length === 0 ? (
        !connecting && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            <span className="w-full text-[11px] text-ink-3">Just talk. For example:</span>
            {TRY.map((t) => (
              <span key={t} className="rounded-full px-2.5 py-1 text-xs text-ink-2 glass-chip">
                &ldquo;{t}&rdquo;
              </span>
            ))}
          </div>
        )
      ) : (
        <div ref={scroller} className="scroll-thin mt-3 max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
          {live.lines.map((l) =>
            l.role === "action" ? (
              <p key={l.id} className="flex items-start gap-1.5 rounded-xl bg-success/10 px-2.5 py-1.5 text-xs font-medium text-success">
                <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{l.text}</span>
              </p>
            ) : l.role === "error" ? (
              <p key={l.id} className="flex items-start gap-1.5 rounded-xl bg-danger/12 px-2.5 py-1.5 text-xs text-danger-hi">
                <X className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{l.text}</span>
              </p>
            ) : (
              <p
                key={l.id}
                className={cx(
                  "w-fit max-w-[88%] break-words rounded-2xl px-3 py-1.5 text-[13px] leading-snug",
                  l.role === "user" ? "ml-auto bg-primary/25 text-ink" : "bg-white/6 text-ink-2",
                )}
              >
                {l.text.trim()}
              </p>
            ),
          )}
        </div>
      )}
    </section>
  );
}

function Orb({ activity, muted }: { activity: LiveActivity; muted: boolean }) {
  const tone = muted && activity === "listening" ? "text-warning" : activity === "hearing" ? "text-success" : activity === "listening" ? "text-primary-hi" : "text-level-project";
  return (
    <span className={cx("relative grid size-10 shrink-0 place-items-center rounded-full bg-white/6 ring-1 ring-white/12", tone)} aria-hidden>
      {activity === "working" ? (
        <LoaderCircle className="size-5 animate-spin" />
      ) : (
        <span className="flex h-4 items-center gap-[3px]">
          {[0, 1, 2, 3].map((i) => (
            <span
              key={i}
              className={cx("live-bar w-[3px] rounded-full bg-current", (activity === "hearing" || activity === "speaking") && "live-bar-on")}
              style={{ animationDelay: `${i * 110}ms` }}
            />
          ))}
        </span>
      )}
    </span>
  );
}
