"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MC } from "@/components/ui";
import { runScreenCommand, type RunnerEnv } from "./screenRunner";
import { createAliases, describeBoard, runLiveTool, type LiveEnv } from "./liveActions";

// The GPT Live voice session, browser side. Microphone and speaker go straight to OpenAI over
// WebRTC; /api/live only opens the session (the key stays on the server). Events ride a data
// channel: transcripts of both sides, and the backend model's tool calls, which are run here
// against the live board and answered.

export type LiveLine = { id: number; role: "user" | "assistant" | "action" | "error"; text: string };
export type LiveState = "off" | "connecting" | "live";
export type LiveActivity = "listening" | "hearing" | "working" | "speaking";
export type LiveMic = { id: string; label: string };

/** The microphone picked in the dock, kept for the next session. Empty = the system default. */
const MIC_KEY = "mc.live.mic";
const readMic = () => {
  try {
    return localStorage.getItem(MIC_KEY) ?? "";
  } catch {
    return "";
  }
};
const micConstraints = (id: string, exact = false): MediaTrackConstraints => ({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  ...(id ? { deviceId: exact ? { exact: id } : id } : {}),
});
/** The browser's own "default"/"communications" entries are covered by our "System default" row. */
async function listMics(): Promise<LiveMic[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all
    .filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications")
    .map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
}

/** A forgotten open microphone keeps the meter running: end the session after this much silence. */
const SILENCE_END_MS = 5 * 60_000;
const MAX_LINES = 80;

type Conn = { pc: RTCPeerConnection; dc: RTCDataChannel; stream: MediaStream; audio: HTMLAudioElement };
type BackendEvent = {
  type: string;
  item?: { type?: string; call_id?: string; name?: string; arguments?: string };
  response?: { error?: { message?: string } | null };
  message?: string;
};
type LiveEvent = {
  type: string;
  delta?: string;
  reason?: string;
  event?: BackendEvent;
  error?: { code?: string; message?: string };
};

const CLOSED: Record<string, string> = {
  expired: "The session reached its time limit. Start a new one to keep going.",
  content: "The session was ended by OpenAI's content filter.",
  remote_hangup: "The session was ended from the other side.",
  connection_lost: "The connection dropped.",
};
// Things the API reports that the user can't act on and that sort themselves out.
const QUIET_ERRORS = new Set(["function_call_outputs_required", "tool_outputs_required"]);

/** How GPT Live reaches the screen: views, filters and the details panel (the rest is shared state). */
export type LiveScreen = Pick<RunnerEnv, "screen" | "closeDetails">;

export function useLive(mc: MC | null, screen: LiveScreen) {
  const [state, setState] = useState<LiveState>("off");
  const [activity, setActivity] = useState<LiveActivity>("listening");
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [mics, setMics] = useState<LiveMic[]>([]);
  const [micId, setMicId] = useState(""); // what the user picked ("" = system default)
  const [activeMic, setActiveMic] = useState(""); // the device actually in use right now

  const conn = useRef<Conn | null>(null);
  const mcRef = useRef(mc);
  const screenRef = useRef(screen);
  useEffect(() => {
    mcRef.current = mc;
    screenRef.current = screen;
  });
  const lineId = useRef(0);
  const eventId = useRef(0);
  const lastSound = useRef(0); // last time anyone said or did anything
  const quiet = useRef<ReturnType<typeof setTimeout> | null>(null);
  const calls = useRef(0); // tool calls in the backend response being read
  const queue = useRef<Promise<void>>(Promise.resolve()); // tool calls run one after another

  const addLine = useCallback((role: LiveLine["role"], text: string) => {
    setLines((prev) => [...prev, { id: ++lineId.current, role, text }].slice(-MAX_LINES));
  }, []);
  /** Speech arrives in pieces: keep adding to the speaker's line until the other side talks. */
  const addSpeech = useCallback((role: "user" | "assistant", delta: string) => {
    setLines((prev) => {
      const last = prev[prev.length - 1];
      if (last?.role === role) return [...prev.slice(0, -1), { ...last, text: last.text + delta }];
      // A sentence cut in two by a change note: don't open the new bubble with its full stop.
      const text = delta.replace(/^[\s.,;:!?]+/, "");
      return text ? [...prev, { id: ++lineId.current, role, text }].slice(-MAX_LINES) : prev;
    });
  }, []);
  /** Show what is happening, and fall back to "listening" once it goes quiet. */
  const show = useCallback((what: LiveActivity, holdMs = 1600) => {
    lastSound.current = Date.now();
    setActivity(what);
    if (quiet.current) clearTimeout(quiet.current);
    quiet.current = setTimeout(() => setActivity((a) => (a === what ? "listening" : a)), holdMs);
  }, []);

  const end = useCallback((reason?: string) => {
    const c = conn.current;
    conn.current = null;
    if (quiet.current) clearTimeout(quiet.current);
    if (c) {
      try {
        if (c.dc.readyState === "open") c.dc.send(JSON.stringify({ type: "session.close" }));
      } catch {}
      c.stream.getTracks().forEach((t) => t.stop());
      c.audio.srcObject = null;
      // Give the goodbye a moment to leave before the line is cut.
      setTimeout(() => c.pc.close(), 200);
    }
    setState("off");
    setActivity("listening");
    setMuted(false);
    setStartedAt(null);
    if (reason) setError(reason);
  }, []);

  const start = useCallback(async () => {
    if (conn.current) return;
    const board = mcRef.current;
    if (!board) return;
    setError(null);
    setLines([]);
    setState("connecting");
    let pc: RTCPeerConnection | null = null;
    let stream: MediaStream | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined")
        throw new Error("This browser can't do live voice.");
      // The picked mic is asked for, not demanded: if it's unplugged the default is used instead.
      const saved = readMic();
      setMicId(saved);
      stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(saved) });
      setActiveMic(stream.getAudioTracks()[0]?.getSettings().deviceId ?? "");
      // Device names only show once the microphone is allowed, so list them now.
      void listMics().then(setMics).catch(() => {});
      pc = new RTCPeerConnection();
      const audio = new Audio();
      audio.autoplay = true;
      pc.ontrack = (e) => {
        audio.srcObject = e.streams[0];
        void audio.play().catch(() => {});
      };
      for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
      const dc = pc.createDataChannel("oai-events");
      const mine: Conn = { pc, dc, stream, audio };
      conn.current = mine;
      const live = () => conn.current === mine;
      const send = (event: Record<string, unknown>) => {
        if (live() && dc.readyState === "open") dc.send(JSON.stringify({ event_id: `mc_${++eventId.current}`, ...event }));
      };

      const aliases = createAliases();
      const runner = (): RunnerEnv => ({
        mc: () => mcRef.current!,
        ...screenRef.current,
        resolve: (ref) => {
          const id = aliases.id(ref);
          return id ? (mcRef.current?.tasks.find((t) => t.id === id) ?? null) : null;
        },
        label: (t) => ({ task: aliases.of(t.id), name: t.name }),
      });
      const env: LiveEnv = {
        mc: () => mcRef.current!,
        aliases,
        // The screen, through the same runner Claude Code's commands use.
        run: (cmd) => runScreenCommand(cmd, runner()),
        reveal: (ids) => {
          if (ids.length) void runScreenCommand({ action: "show", highlight: ids }, runner());
        },
        note: (text) => addLine("action", text),
      };
      calls.current = 0;
      queue.current = Promise.resolve();

      const onBackend = (ev: BackendEvent) => {
        if (ev.type === "response.created") calls.current = 0;
        else if (ev.type === "response.output_item.done" && ev.item?.type === "function_call") {
          const { call_id, name = "", arguments: raw } = ev.item;
          calls.current++;
          show("working", 60_000);
          queue.current = queue.current.then(async () => {
            if (!live()) return;
            let output: unknown;
            try {
              output = await runLiveTool(name, JSON.parse(raw || "{}"), env);
            } catch (err) {
              console.error("live tool failed", name, err);
              output = { ok: false, error: err instanceof Error ? err.message : "The tool failed." };
            }
            send({ type: "response.item.create", item: { type: "function_call_output", call_id, output: JSON.stringify(output) } });
          });
        } else if (ev.type === "response.completed" && calls.current > 0) {
          // The backend is waiting on the tool results: hand them over, then let it continue.
          calls.current = 0;
          queue.current = queue.current.then(() => send({ type: "response.create" }));
        } else if (ev.type === "response.failed" || ev.type === "response.incomplete" || ev.type === "error") {
          addLine("error", ev.response?.error?.message ?? ev.message ?? "The backend didn't finish that one. Try saying it again.");
          show("listening", 0);
        }
      };

      dc.onmessage = (e) => {
        if (!live()) return;
        let ev: LiveEvent;
        try {
          ev = JSON.parse(e.data);
        } catch {
          return;
        }
        if (ev.type === "session.input_transcript.delta" && ev.delta) {
          addSpeech("user", ev.delta);
          show("hearing");
        } else if (ev.type === "session.output_transcript.delta" && ev.delta) {
          addSpeech("assistant", ev.delta);
          show("speaking");
        } else if (ev.type === "session.delegation.created") show("working", 60_000);
        else if (ev.type === "response.event" && ev.event) onBackend(ev.event);
        else if (ev.type === "session.closed") end(CLOSED[ev.reason ?? ""]);
        else if (ev.type === "error") {
          console.warn("live error", ev.error);
          if (!QUIET_ERRORS.has(ev.error?.code ?? "")) addLine("error", ev.error?.message ?? "Something went wrong in the live session.");
        }
      };
      dc.onopen = () => {
        if (!live()) return;
        lastSound.current = Date.now();
        setStartedAt(Date.now());
        setState("live");
      };
      pc.onconnectionstatechange = () => {
        // "disconnected" can heal by itself (a network blip); "failed" doesn't.
        if (live() && pc?.connectionState === "failed") end(CLOSED.connection_lost);
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const res = await fetch("/api/live", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sdp: offer.sdp, board: describeBoard(board, aliases) }),
      });
      const data = (await res.json().catch(() => ({}))) as { sdp?: string; error?: string };
      if (!res.ok || !data.sdp) throw new Error(data.error ?? `Couldn't start GPT Live (HTTP ${res.status}).`);
      if (!live()) return; // stopped while connecting
      await pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
    } catch (err) {
      const blocked = err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError");
      const noMic = err instanceof DOMException && err.name === "NotFoundError";
      const why = blocked
        ? "Microphone access was blocked. Allow it for this site and try again."
        : noMic
          ? "No microphone was found."
          : err instanceof Error
            ? err.message
            : "Couldn't start GPT Live.";
      if (conn.current && conn.current.pc === pc) end(why);
      else {
        // Failed before the connection existed (or after it was replaced): clean up our own pieces.
        stream?.getTracks().forEach((t) => t.stop());
        pc?.close();
        if (!conn.current) {
          setState("off");
          setError(why);
        }
      }
    }
  }, [addLine, addSpeech, end, show]);

  const toggleMute = useCallback(() => {
    const c = conn.current;
    if (!c) return;
    const track = c.stream.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled; // off = nothing leaves the microphone
    setMuted(!track.enabled);
  }, []);

  /** Switch microphones, mid-session too: the new track replaces the old one on the open call. */
  const chooseMic = useCallback(async (id: string) => {
    setMicId(id);
    try {
      if (id) localStorage.setItem(MIC_KEY, id);
      else localStorage.removeItem(MIC_KEY);
    } catch {}
    const c = conn.current;
    if (!c) return;
    const old = c.stream.getAudioTracks()[0];
    try {
      const next = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(id, true) });
      const track = next.getAudioTracks()[0];
      if (conn.current !== c || !track) {
        next.getTracks().forEach((t) => t.stop());
        return;
      }
      track.enabled = old ? old.enabled : true; // stay muted if it was
      const senders = c.pc.getSenders(); // the call sends one thing: the microphone
      const sender = senders.find((s) => s.track?.kind === "audio") ?? senders[0];
      await sender?.replaceTrack(track);
      c.stream.getTracks().forEach((t) => t.stop());
      c.stream = next;
      setActiveMic(track.getSettings().deviceId ?? id);
    } catch (err) {
      console.warn("mic switch failed", err);
      addLine("error", "Couldn't switch to that microphone. Still using the previous one.");
    }
  }, [addLine]);

  // Plugging a headset in or out updates the list while a session is open.
  useEffect(() => {
    if (state === "off" || !navigator.mediaDevices) return;
    const refresh = () => void listMics().then(setMics).catch(() => {});
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, [state]);

  // Stop the meter when nobody has said anything for a while.
  useEffect(() => {
    if (state !== "live") return;
    const id = setInterval(() => {
      if (conn.current && Date.now() - lastSound.current > SILENCE_END_MS)
        end("Ended after 5 minutes of silence, so the meter isn't left running. Press Live to talk again.");
    }, 10_000);
    return () => clearInterval(id);
  }, [state, end]);

  // L starts and ends a session (same rule as N and V: not while typing).
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== "l" || e.metaKey || e.ctrlKey || e.altKey || el?.closest?.("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      if (stateRef.current === "off") void start();
      else end();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [start, end]);

  // Leaving the page hangs up.
  useEffect(() => () => end(), [end]);

  return {
    state,
    activity,
    lines,
    error,
    muted,
    startedAt,
    start,
    stop: () => end(),
    toggleMute,
    mics,
    micId,
    activeMic,
    chooseMic,
    dismiss: () => {
      setError(null);
      setLines([]);
    },
  };
}

export type Live = ReturnType<typeof useLive>;
