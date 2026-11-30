"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AudioLines, CalendarClock, Cable, Check, Copy, Database, ExternalLink, LogOut, NotebookTabs, RefreshCw, Sparkles, Unplug, UserRound } from "lucide-react";
import { connectedApps, disconnectApp } from "@/app/oauth-actions";
import type { Client } from "@/lib/oauth";
import { logout } from "@/app/actions";
import { disconnectGoogle } from "@/app/schedule-actions";
import type { IntegrationStatus } from "@/lib/integrations";
import { cx, Modal } from "./ui";

// Profile & integrations: who's signed in, and how each connected service is set up.
// Google Calendar connects here with one click (OAuth); the rest are set by keys in Vercel.

const FLASH_COOKIE = "mc_google_flash";

export function ProfileButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label="Profile and integrations"
      title="Profile and integrations"
      className="grid size-11 place-items-center rounded-full bg-gradient-to-br from-primary to-level-project text-white ring-1 ring-white/20 hover:brightness-110"
    >
      <UserRound className="size-5" />
    </button>
  );
}

export function ProfileSheet({ onClose }: { onClose: () => void }) {
  const [s, setS] = useState<IntegrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await fetch("/api/integrations", { cache: "no-store" }).then((r) => r.json());
      if (d.error) setError(d.error);
      else setS(d);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(load, 0);
    // Back from Google's consent screen: say how it went (once).
    const raw = document.cookie.split("; ").find((c) => c.startsWith(`${FLASH_COOKIE}=`));
    if (raw) {
      document.cookie = `${FLASH_COOKIE}=; path=/; max-age=0`;
      try {
        const f = JSON.parse(decodeURIComponent(raw.slice(FLASH_COOKIE.length + 1))) as { google?: string; reason?: string };
        setTimeout(() => {
          if (f.google === "connected") setNote({ tone: "ok", text: "Google Calendar is connected. Your plan goes into the “Mission Control” calendar." });
          else if (f.google === "error") setNote({ tone: "error", text: `Google wasn't connected: ${f.reason ?? "unknown error"}` });
        }, 0);
      } catch {}
    }
    return () => clearTimeout(t);
  }, [load]);

  return (
    <Modal title="Profile & integrations" onClose={onClose} wide>
      {error && <p className="mb-3 rounded-xl bg-danger/15 px-3 py-2 text-sm text-danger-hi">Couldn&apos;t load the integrations: {error}</p>}
      {note && (
        <p role="status" className={cx("mb-3 rounded-xl px-3 py-2 text-sm", note.tone === "ok" ? "bg-success/15 text-success" : "bg-danger/15 text-danger-hi")}>
          {note.text}
        </p>
      )}
      {!s ? (
        !error && <p className="text-sm text-ink-3">Loading…</p>
      ) : (
        <div className="space-y-5">
          {/* Profile */}
          <section className="flex items-center gap-3 rounded-2xl p-3 glass">
            <span className="grid size-12 shrink-0 place-items-center rounded-full bg-gradient-to-br from-primary to-level-project text-lg font-bold text-white">
              {(s.profile.email?.[0] ?? "D").toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold">{s.profile.email ?? "Local (no login set)"}</p>
              <p className="text-xs text-ink-3">Signed in to Mission Control</p>
            </div>
            <form action={logout}>
              <button className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-danger-hi glass-chip hover:bg-white/10">
                <LogOut className="size-3.5" /> Log out
              </button>
            </form>
          </section>

          {/* AI */}
          <Section title="AI">
            <Card
              icon={<Sparkles className="size-4" />}
              tint="bg-level-project/18 text-level-project"
              name="Claude"
              what="Plans your day, recommends tasks, sorts pop-ups, fills in task lengths."
              status={s.claude.mode ? "on" : "off"}
              statusText={s.claude.mode === "anthropic" ? "Your Anthropic key" : s.claude.mode === "gateway" ? "Vercel AI Gateway" : "Not set up"}
            >
              {s.claude.mode ? (
                <Facts rows={[["Planner", s.claude.model], ["Quick jobs", s.claude.fastModel], ["Billed by", s.claude.mode === "anthropic" ? "Anthropic" : "Vercel"]]} />
              ) : (
                <Setup vars={["ANTHROPIC_API_KEY"]} note="Or connect the Vercel AI Gateway to the project, and leave the key empty." />
              )}
            </Card>
            <Card
              icon={<AudioLines className="size-4" />}
              tint="bg-primary-hi/18 text-primary-hi"
              name="GPT Live"
              what="The Live button: talk to the board to plan, start and end the day."
              status={s.gptLive.configured ? "on" : "off"}
              statusText={s.gptLive.configured ? "Your OpenAI key" : "Not set up"}
            >
              {s.gptLive.configured ? (
                <Facts rows={[["Voice model", s.gptLive.model], ["Board model", s.gptLive.backendModel], ["Voice", s.gptLive.voice], ["Billed by", "OpenAI"]]} />
              ) : (
                <Setup vars={["GPT_LIVE_KEY"]} note="An OpenAI API key." />
              )}
            </Card>
            <McpCard />
          </Section>

          {/* Calendar */}
          <Section title="Calendar">
            <GoogleCard g={s.google} busy={busy} onDisconnect={async () => {
              if (!confirm("Disconnect Google Calendar? Planned blocks stay here; nothing more is sent to Google.")) return;
              setBusy(true);
              const r = await disconnectGoogle();
              setBusy(false);
              setNote(r.ok ? { tone: "ok", text: "Google Calendar disconnected." } : { tone: "error", text: r.error });
              load();
            }} />
          </Section>

          {/* Data */}
          <Section title="Data">
            <Card
              icon={<Database className="size-4" />}
              tint="bg-success/16 text-success"
              name="Neon database"
              what="Mission Control's own database: company master, objectives, scheduler, and the board after the switch."
              status={s.database.configured ? "on" : "off"}
              statusText={s.database.configured ? (s.database.board === "neon" ? "Board runs here" : "Connected") : "Not connected"}
            >
              <Facts rows={[["Board reads from", s.database.board === "neon" ? "Neon" : "Notion"]]} />
            </Card>
            <Card
              icon={<NotebookTabs className="size-4" />}
              tint="bg-white/10 text-ink-2"
              name="Notion"
              what={s.database.board === "neon" ? "Only the shared Influity board now." : "Your Personal board, Sprints, Departments and the Influity board."}
              status={s.notion.configured ? "on" : "off"}
              statusText={s.notion.configured ? "Connected" : "Not set up"}
            >
              {!s.notion.configured && <Setup vars={["NOTION_TOKEN"]} note="The internal integration secret from notion.so/profile/integrations." />}
            </Card>
          </Section>
        </div>
      )}
    </Modal>
  );
}

function GoogleCard({ g, busy, onDisconnect }: { g: IntegrationStatus["google"]; busy: boolean; onDisconnect: () => void }) {
  const status = g.connected ? "on" : g.configured ? "ready" : "off";
  return (
    <Card
      icon={<CalendarClock className="size-4" />}
      tint="bg-warning/16 text-warning"
      name="Google Calendar"
      what="Reads when you're busy, and writes your planned tasks and focus blocks into a “Mission Control” calendar."
      status={status}
      statusText={g.connected ? "Connected" : g.configured ? "Ready to connect" : "Needs setup"}
    >
      {g.connected ? (
        <div className="space-y-3">
          <Facts rows={[
            ["Connected", g.connectedAt ? new Date(g.connectedAt).toLocaleString() : "Yes"],
            ["Writes to", "“Mission Control” calendar"],
            ["Reads", "Busy times only (no event details)"],
          ]} />
          {g.lastError && <p className="text-xs text-danger-hi">Last problem: {g.lastError}</p>}
          <div className="flex flex-wrap gap-2">
            <a href="/api/google/connect?return=profile" className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold glass-chip hover:bg-white/10">
              <RefreshCw className="size-3.5" /> Reconnect
            </a>
            <button type="button" disabled={busy} onClick={onDisconnect} className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-danger-hi glass-chip hover:bg-white/10 disabled:opacity-50">
              <Unplug className="size-3.5" /> Disconnect
            </button>
          </div>
        </div>
      ) : g.configured ? (
        <div className="space-y-2">
          <p className="text-[13px] text-ink-2">One click: sign in with Google, allow the two permissions, and you&apos;re back here.</p>
          <a href="/api/google/connect?return=profile" className="inline-flex h-10 items-center gap-2 rounded-full bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-hi">
            <GoogleMark /> Connect Google Calendar
          </a>
        </div>
      ) : (
        <GoogleSetup redirect={g.redirectUri} missing={g.missingEnv} />
      )}
    </Card>
  );
}

/** One-time setup in Google Cloud: an OAuth client, then two values into Vercel. */
function GoogleSetup({ redirect, missing }: { redirect: string; missing: string[] }) {
  const live = "https://missioncontrol.ipventures.io/api/google/callback";
  const uris = [...new Set([live, redirect])];
  return (
    <ol className="list-decimal space-y-2.5 pl-5 text-[13px] text-ink-2 marker:text-ink-3">
      <li>
        In Google Cloud, pick or create a project and{" "}
        <A href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com">turn on the Google Calendar API</A>.
      </li>
      <li>
        Open the <A href="https://console.cloud.google.com/auth/overview">Google Auth Platform</A>: app name “Mission Control”, audience{" "}
        <b className="text-ink">External</b>, your email as contact. Under Data Access add the scopes{" "}
        <code className="text-ink">calendar.app.created</code> and <code className="text-ink">calendar.freebusy</code>. Then set it to{" "}
        <b className="text-ink">In production</b> (in Testing, Google signs you out every 7 days).
      </li>
      <li>
        <A href="https://console.cloud.google.com/auth/clients/create">Create an OAuth client</A>, type <b className="text-ink">Web application</b>, with these
        redirect URIs:
        <div className="mt-1.5 space-y-1">
          {uris.map((u) => <CopyRow key={u} value={u} />)}
        </div>
      </li>
      <li>
        In Vercel (Project → Settings → Environment Variables, Production), add the two values Google shows you, then redeploy:
        <div className="mt-1.5 space-y-1">
          {["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"].map((v) => (
            <CopyRow key={v} value={v} hint={missing.includes(v) ? "missing" : "set"} />
          ))}
        </div>
      </li>
      <li>Come back here and press Connect Google Calendar.</li>
    </ol>
  );
}

// ---- Small pieces ---------------------------------------------------------------------------

/** Connect ChatGPT or Claude to Mission Control over MCP, and the apps already connected. */
function McpCard() {
  const [apps, setApps] = useState<Client[] | null>(null);
  const [url, setUrl] = useState("");
  const load = useCallback(() => connectedApps().then(setApps).catch(() => setApps([])), []);
  useEffect(() => {
    const t = setTimeout(() => {
      setUrl(`${window.location.origin}/mcp`);
      load();
    }, 0);
    return () => clearTimeout(t);
  }, [load]);
  return (
    <Card
      icon={<Cable className="size-4" />}
      tint="bg-success/15 text-success"
      name="ChatGPT & Claude apps (MCP)"
      what="Use Mission Control from your ChatGPT or Claude subscription: read the board, add, change and finish tasks. No API keys or extra tokens."
      status={apps?.length ? "on" : "ready"}
      statusText={apps?.length ? `${apps.length} connected` : "Ready to connect"}
    >
      <div className="space-y-2 text-[13px] text-ink-2">
        <p>Add this as a custom connector, then sign in here when it asks:</p>
        <CopyRow value={url} />
        <ul className="list-disc space-y-0.5 pl-4 text-xs text-ink-3">
          <li><b className="text-ink-2">ChatGPT:</b> Settings → Apps &amp; Connectors → Advanced → Developer mode on, then Create. Paste the URL, authentication OAuth.</li>
          <li><b className="text-ink-2">Claude:</b> Settings → Connectors → Add custom connector. Paste the URL.</li>
        </ul>
        {!!apps?.length && (
          <ul className="space-y-1 pt-1">
            {apps.map((a) => (
              <li key={a.id} className="flex items-center gap-2 rounded-lg bg-black/25 px-2.5 py-1.5 ring-1 ring-white/8">
                <span className="min-w-0 flex-1 truncate">
                  {a.name || "MCP app"}
                  <span className="ml-2 text-[11px] text-ink-3">{a.lastUsedAt ? `used ${a.lastUsedAt.slice(0, 10)}` : `connected ${a.approvedAt?.slice(0, 10) ?? ""}`}</span>
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    if (!confirm(`Disconnect ${a.name || "this app"}? It loses access at once.`)) return;
                    await disconnectApp(a.id);
                    load();
                  }}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold text-ink-3 hover:bg-white/10 hover:text-danger-hi"
                >
                  <Unplug className="size-3" /> Disconnect
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">{title}</h3>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function Card({
  icon, tint, name, what, status, statusText, children,
}: { icon: ReactNode; tint: string; name: string; what: string; status: "on" | "off" | "ready"; statusText: string; children?: ReactNode }) {
  return (
    <article className="rounded-2xl p-3.5 glass">
      <div className="flex items-start gap-3">
        <span className={cx("grid size-9 shrink-0 place-items-center rounded-xl", tint)}>{icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <b className="text-sm">{name}</b>
            <span
              className={cx(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold",
                status === "on" ? "bg-success/15 text-success" : status === "ready" ? "bg-primary/18 text-primary-hi" : "bg-white/8 text-ink-3",
              )}
            >
              <span className={cx("size-1.5 rounded-full", status === "on" ? "bg-success" : status === "ready" ? "bg-primary-hi" : "bg-ink-3")} />
              {statusText}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-ink-3">{what}</p>
          {children && <div className="mt-3">{children}</div>}
        </div>
      </div>
    </article>
  );
}

function Facts({ rows }: { rows: [string, string | null][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-ink-3">{k}</dt>
          <dd className="truncate font-mono text-[12px] text-ink">{v ?? "–"}</dd>
        </div>
      ))}
    </dl>
  );
}

function Setup({ vars, note }: { vars: string[]; note: string }) {
  return (
    <div className="space-y-1.5 text-[13px] text-ink-2">
      <p>Add in Vercel (Project → Settings → Environment Variables), then redeploy:</p>
      {vars.map((v) => <CopyRow key={v} value={v} />)}
      <p className="text-xs text-ink-3">{note}</p>
    </div>
  );
}

function CopyRow({ value, hint }: { value: string; hint?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-lg bg-black/30 px-2.5 py-1.5 ring-1 ring-white/8">
      <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{value}</code>
      {hint && <span className={cx("text-[11px]", hint === "missing" ? "text-warning" : "text-success")}>{hint}</span>}
      <button
        type="button"
        aria-label={`Copy ${value}`}
        onClick={() => {
          navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
        className="rounded p-1 text-ink-3 hover:bg-white/10 hover:text-ink"
      >
        {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  );
}

function A({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-primary-hi underline-offset-2 hover:underline">
      {children}
      <ExternalLink className="size-3" />
    </a>
  );
}

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
      <path fill="#fff" d="M21.35 11.1H12v2.98h5.35c-.23 1.4-1.66 4.1-5.35 4.1-3.22 0-5.85-2.67-5.85-5.96S8.78 6.26 12 6.26c1.83 0 3.06.78 3.76 1.45l2.56-2.47C16.68 3.7 14.55 2.8 12 2.8 6.92 2.8 2.8 6.92 2.8 12s4.12 9.2 9.2 9.2c5.31 0 8.83-3.73 8.83-8.98 0-.6-.07-1.06-.15-1.52Z" />
    </svg>
  );
}
