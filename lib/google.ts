import "server-only";
import { getSetting, mcdb, setSetting } from "./db";
import { TIME_ZONE } from "./config";

// Google Calendar over plain fetch (no SDK). OAuth 2.0 web flow with offline access.
//
// Scopes, the narrowest pair that does the job:
//   calendar.app.created  create the "Mission Control" calendar and manage events on it.
//                         Nothing else in your Google Calendar can be read or changed.
//   calendar.freebusy     read only busy/free times of your calendars (no titles, no details).
//   calendar.readonly     read your calendar list and your meetings (titles and times), so the
//                         calendar shows what each meeting is and you can pick which calendars count.
//                         Read only: nothing outside the Mission Control calendar is ever changed.
//
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, optional GOOGLE_REDIRECT_URI
// (default: the site's origin + /api/google/callback).
// Tokens live in mc_settings under "google". Every function no-ops (or reports "not connected")
// when the env vars or the tokens are missing.

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.app.created",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/calendar.readonly",
];
const READ_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
export const CALENDAR_NAME = "Mission Control";
export const STATE_COOKIE = "mc_google_state";
/** Where the browser goes after connecting: "profile" or "calendar". */
export const RETURN_COOKIE = "mc_google_return";
/** How the last connect attempt went, for the Calendar view to show once. */
export const FLASH_COOKIE = "mc_google_flash";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";

type GoogleState = {
  refreshToken: string | null;
  accessToken: string | null;
  expiresAt: number; // ms
  scope: string;
  calendarId: string | null;
  syncToken: string | null;
  connectedAt: string | null;
  /** Why the connection stopped working (revoked, expired), shown in the site. */
  lastError: string | null;
};
const EMPTY: GoogleState = {
  refreshToken: null,
  accessToken: null,
  expiresAt: 0,
  scope: "",
  calendarId: null,
  syncToken: null,
  connectedAt: null,
  lastError: null,
};

export class GoogleNotConnected extends Error {
  constructor(message = "Google Calendar isn't connected.") {
    super(message);
    this.name = "GoogleNotConnected";
  }
}

/** The env vars that are still missing (empty = ready to connect). */
export function googleMissingEnv(): string[] {
  return ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"].filter((k) => !process.env[k]);
}
export const googleConfigured = () => googleMissingEnv().length === 0;

async function load(): Promise<GoogleState> {
  return { ...EMPTY, ...(await getSetting<Partial<GoogleState>>("google", {})) };
}
async function save(patch: Partial<GoogleState>) {
  const next = { ...(await load()), ...patch };
  await setSetting("google", next);
  return next;
}

export type GoogleStatus = {
  configured: boolean;
  missingEnv: string[];
  connected: boolean;
  calendarId: string | null;
  connectedAt: string | null;
  lastError: string | null;
  /** Meetings (with titles) and the calendar list can be read. False on a connection made before that was asked for. */
  canReadEvents: boolean;
};

export async function googleStatus(): Promise<GoogleStatus> {
  const missingEnv = googleMissingEnv();
  const st = (await mcdb()) ? await load().catch(() => EMPTY) : EMPTY;
  return {
    configured: missingEnv.length === 0,
    missingEnv,
    connected: missingEnv.length === 0 && !!st.refreshToken,
    calendarId: st.calendarId,
    connectedAt: st.connectedAt,
    lastError: st.lastError,
    canReadEvents: !!st.refreshToken && st.scope.split(" ").includes(READ_SCOPE),
  };
}

export async function googleConnected() {
  return (await googleStatus()).connected;
}

// ---- OAuth ---------------------------------------------------------------------------------------

export function redirectUri(origin: string) {
  return process.env.GOOGLE_REDIRECT_URI || `${origin.replace(/\/$/, "")}/api/google/callback`;
}

/** The consent screen URL. `state` is also put in a cookie and checked on the way back. */
export function buildAuthUrl(origin: string, state: string) {
  if (!googleConfigured()) throw new GoogleNotConnected(`Google isn't set up: add ${googleMissingEnv().join(" and ")}.`);
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri(origin),
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline", // a refresh token, so planning works while you're away
    prompt: "consent", // always hand back a refresh token, even on a reconnect
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenRequest(body: Record<string, string>) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      ...body,
    }),
    cache: "no-store",
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, json };
}

/** Swap the code from the consent screen for tokens and save them. */
export async function exchangeCode(code: string, origin: string) {
  if (!googleConfigured()) throw new GoogleNotConnected();
  const { ok, json } = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri(origin) });
  if (!ok) throw new Error(`Google refused the sign-in: ${String(json.error_description ?? json.error ?? "unknown error")}`);
  const granted = String(json.scope ?? "");
  const missing = GOOGLE_SCOPES.filter((s) => !granted.split(" ").includes(s));
  if (missing.length)
    throw new Error("Some permissions were unticked on Google's screen. Connect again and leave every calendar box ticked.");
  const prev = await load();
  await save({
    refreshToken: (json.refresh_token as string | undefined) ?? prev.refreshToken,
    accessToken: String(json.access_token ?? ""),
    expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000,
    scope: granted,
    connectedAt: new Date().toISOString(),
    lastError: null,
  });
  if (!(json.refresh_token ?? prev.refreshToken)) throw new Error("Google didn't send a refresh token. Disconnect the app in your Google account and connect again.");
}

/** A valid access token, refreshed when it's about to run out. */
async function accessToken(): Promise<string> {
  if (!googleConfigured()) throw new GoogleNotConnected();
  const st = await load();
  if (!st.refreshToken) throw new GoogleNotConnected();
  if (st.accessToken && st.expiresAt - 60_000 > Date.now()) return st.accessToken;
  const { ok, json } = await tokenRequest({ grant_type: "refresh_token", refresh_token: st.refreshToken });
  if (!ok) {
    if (json.error === "invalid_grant") {
      // Revoked, or expired (apps left in "Testing" lose refresh tokens after 7 days).
      await save({ refreshToken: null, accessToken: null, expiresAt: 0, lastError: "Google access was revoked or expired. Connect again." });
      throw new GoogleNotConnected("Google access was revoked or expired. Connect again.");
    }
    throw new Error(`Couldn't refresh the Google token: ${String(json.error_description ?? json.error ?? "unknown error")}`);
  }
  const next = await save({ accessToken: String(json.access_token), expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000 });
  return next.accessToken!;
}

/** Revoke the token at Google (best effort) and forget it here. The calendar stays in Google. */
export async function disconnect() {
  const st = await load();
  const token = st.refreshToken ?? st.accessToken;
  if (token) await fetch(`${REVOKE_URL}?token=${encodeURIComponent(token)}`, { method: "POST", cache: "no-store" }).catch(() => null);
  await save({ ...EMPTY, calendarId: st.calendarId }); // keep the id so a reconnect reuses the calendar
}

// ---- API calls ---------------------------------------------------------------------------------------

class GoogleApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function api<T>(path: string, init: { method?: string; body?: unknown; query?: Record<string, string> } = {}): Promise<T> {
  const token = await accessToken();
  const url = `${API}${path}${init.query ? `?${new URLSearchParams(init.query)}` : ""}`;
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (json as { error?: { message?: string } }).error?.message ?? res.statusText;
    throw new GoogleApiError(res.status, `Google Calendar: ${msg}`);
  }
  return json as T;
}

/** The id of the "Mission Control" calendar, created when it's missing (or was deleted in Google). */
let verified: { id: string; at: number } | null = null;

export async function ensureCalendar(): Promise<string> {
  const st = await load();
  if (st.calendarId) {
    if (verified?.id === st.calendarId && Date.now() - verified.at < 10 * 60_000) return st.calendarId;
    try {
      await api(`/calendars/${encodeURIComponent(st.calendarId)}`);
      verified = { id: st.calendarId, at: Date.now() };
      return st.calendarId;
    } catch (err) {
      if (!(err instanceof GoogleApiError) || (err.status !== 404 && err.status !== 410)) throw err;
    }
  }
  const cal = await api<{ id: string }>("/calendars", {
    method: "POST",
    body: { summary: CALENDAR_NAME, description: "Planned by Mission Control. Drag a task here to pin it at the new time.", timeZone: TIME_ZONE },
  });
  // A new calendar: every event has to be pushed again, and the old sync token is meaningless.
  await save({ calendarId: cal.id, syncToken: null });
  verified = { id: cal.id, at: Date.now() };
  const sql = await mcdb();
  if (sql) {
    await sql`UPDATE mc_slots SET google_event_id = NULL, google_dirty = true WHERE google_event_id IS NOT NULL`;
    await sql`UPDATE mc_blocks SET google_event_id = NULL, google_dirty = true WHERE google_event_id IS NOT NULL`;
    await sql`DELETE FROM mc_google_trash`;
  }
  return cal.id;
}

export type Busy = {
  start: string;
  end: string;
  /** The meeting's title, when it can be read (empty with free/busy only). */
  title?: string;
  calendarId?: string;
  /** The calendar's color in Google (#rrggbb). */
  color?: string;
};

export type GoogleCalendar = { id: string; name: string; primary: boolean; color: string | null; canRead: boolean };

/** Your calendars in Google (not the Mission Control one). Needs calendar.readonly. */
export async function listCalendars(): Promise<GoogleCalendar[]> {
  const st = await load();
  const res = await api<{ items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean; backgroundColor?: string; accessRole?: string; hidden?: boolean }[] }>(
    "/users/me/calendarList",
    { query: { maxResults: "250" } },
  );
  return (res.items ?? [])
    .filter((c) => c.id !== st.calendarId)
    .map((c) => ({
      id: c.id,
      name: c.summaryOverride || c.summary || c.id,
      primary: !!c.primary,
      color: c.backgroundColor ?? null,
      canRead: c.accessRole !== "freeBusyReader",
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
}

type GEvent = {
  status?: string;
  summary?: string;
  transparency?: string;
  eventType?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { self?: boolean; responseStatus?: string }[];
};

/** Meetings on one calendar between two instants: timed, not cancelled, declined or marked free. */
async function calendarEvents(calendarId: string, timeMin: string, timeMax: string, color: string | undefined): Promise<Busy[]> {
  const out: Busy[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await api<{ items?: GEvent[]; nextPageToken?: string }>(`/calendars/${encodeURIComponent(calendarId)}/events`, {
      query: { timeMin, timeMax, singleEvents: "true", orderBy: "startTime", maxResults: "250", ...(pageToken ? { pageToken } : {}) },
    });
    for (const e of res.items ?? []) {
      if (e.status === "cancelled" || e.transparency === "transparent" || !e.start?.dateTime || !e.end?.dateTime) continue;
      if (e.eventType === "workingLocation" || e.eventType === "birthday") continue;
      if (e.attendees?.some((a) => a.self && a.responseStatus === "declined")) continue;
      out.push({ start: new Date(e.start.dateTime).toISOString(), end: new Date(e.end.dateTime).toISOString(), title: e.summary || "Busy", calendarId, color });
    }
    pageToken = res.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

/**
 * Your meetings on these calendars, with titles when they can be read; free/busy times otherwise
 * (an older connection, or a calendar shared with you as free/busy only).
 */
export async function busyTimes(timeMin: string, timeMax: string, calendarIds: string[]): Promise<Busy[]> {
  const st = await load();
  const ids = calendarIds.filter((id) => id && id !== st.calendarId);
  if (!ids.length) return [];
  if (!st.scope.split(" ").includes(READ_SCOPE)) return freeBusy(timeMin, timeMax, ids);
  const cals = await listCalendars().catch(() => [] as GoogleCalendar[]);
  const byId = new Map(cals.map((c) => [c.id, c]));
  const primary = cals.find((c) => c.primary);
  const fallback: string[] = [];
  const lists = await Promise.all(
    ids.map(async (id) => {
      const cal = id === "primary" ? primary : byId.get(id);
      if (cal && !cal.canRead) {
        fallback.push(id);
        return [];
      }
      try {
        return await calendarEvents(id, timeMin, timeMax, cal?.color ?? undefined);
      } catch (err) {
        if (err instanceof GoogleApiError && (err.status === 403 || err.status === 404)) {
          fallback.push(id);
          return [];
        }
        throw err;
      }
    }),
  );
  const out = lists.flat();
  if (fallback.length) out.push(...(await freeBusy(timeMin, timeMax, fallback)));
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

/** Busy times of these calendars between two instants. The Mission Control calendar is never counted. */
export async function freeBusy(timeMin: string, timeMax: string, calendarIds: string[]): Promise<Busy[]> {
  const st = await load();
  const ids = calendarIds.filter((id) => id && id !== st.calendarId);
  if (!ids.length) return [];
  const res = await api<{ calendars: Record<string, { busy?: Busy[]; errors?: { reason: string }[] }> }>("/freeBusy", {
    method: "POST",
    body: { timeMin, timeMax, items: ids.map((id) => ({ id })) },
  });
  const out: Busy[] = [];
  for (const cal of Object.values(res.calendars ?? {})) for (const b of cal.busy ?? []) out.push({ start: b.start, end: b.end });
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

export type McEvent = {
  kind: "slot" | "block";
  id: string; // the slot or block id in Mission Control
  summary: string;
  description?: string;
  start: string;
  end: string;
  /** Google's 1-11 event colors. */
  colorId?: string;
  /** Blocks don't make you look busy to others; tasks do. */
  transparent?: boolean;
};

function eventBody(e: McEvent) {
  return {
    summary: e.summary,
    description: e.description ?? "",
    start: { dateTime: e.start, timeZone: TIME_ZONE },
    end: { dateTime: e.end, timeZone: TIME_ZONE },
    transparency: e.transparent ? "transparent" : "opaque",
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: { private: { mcKind: e.kind, mcId: e.id } },
    ...(e.colorId ? { colorId: e.colorId } : {}),
  };
}

/** Create or update the event for a slot or block. Returns the Google event id. */
export async function upsertEvent(e: McEvent, eventId: string | null): Promise<string> {
  const cal = encodeURIComponent(await ensureCalendar());
  if (eventId) {
    try {
      const ev = await api<{ id: string; status?: string }>(`/calendars/${cal}/events/${encodeURIComponent(eventId)}`, {
        method: "PATCH",
        body: { ...eventBody(e), status: "confirmed" },
      });
      return ev.id;
    } catch (err) {
      if (!(err instanceof GoogleApiError) || (err.status !== 404 && err.status !== 410)) throw err;
    }
  }
  const ev = await api<{ id: string }>(`/calendars/${cal}/events`, { method: "POST", body: eventBody(e) });
  return ev.id;
}

/** Delete an event from the Mission Control calendar. Already gone counts as done. */
export async function deleteEvent(eventId: string) {
  const st = await load();
  if (!st.calendarId) return;
  try {
    await api(`/calendars/${encodeURIComponent(st.calendarId)}/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
  } catch (err) {
    if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) return;
    throw err;
  }
}

export type ChangedEvent = {
  eventId: string;
  cancelled: boolean;
  kind: "slot" | "block" | null;
  mcId: string | null;
  start: string | null; // null for all-day or cancelled events
  end: string | null;
};

type RawEvent = {
  id: string;
  status?: string;
  start?: { dateTime?: string };
  end?: { dateTime?: string };
  extendedProperties?: { private?: Record<string, string> };
};

/**
 * Events on the Mission Control calendar changed since the last sync (the first call reads
 * them all). Returns the changes and the token to save once they've been applied.
 */
export async function listChanges(): Promise<{ events: ChangedEvent[]; syncToken: string | null }> {
  const cal = encodeURIComponent(await ensureCalendar());
  let { syncToken } = await load();
  const events: ChangedEvent[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 50; page++) {
    const query: Record<string, string> = { maxResults: "250", showDeleted: "true", singleEvents: "true" };
    if (syncToken) query.syncToken = syncToken;
    if (pageToken) query.pageToken = pageToken;
    let res: { items?: RawEvent[]; nextPageToken?: string; nextSyncToken?: string };
    try {
      res = await api(`/calendars/${cal}/events`, { query });
    } catch (err) {
      if (err instanceof GoogleApiError && err.status === 410 && syncToken) {
        // The token expired: start over with a full read.
        syncToken = null;
        pageToken = undefined;
        events.length = 0;
        await save({ syncToken: null });
        continue;
      }
      throw err;
    }
    for (const ev of res.items ?? []) {
      const p = ev.extendedProperties?.private ?? {};
      const kind = p.mcKind === "slot" || p.mcKind === "block" ? p.mcKind : null;
      events.push({
        eventId: ev.id,
        cancelled: ev.status === "cancelled",
        kind,
        mcId: p.mcId ?? null,
        start: ev.start?.dateTime ? new Date(ev.start.dateTime).toISOString() : null,
        end: ev.end?.dateTime ? new Date(ev.end.dateTime).toISOString() : null,
      });
    }
    if (res.nextPageToken) {
      pageToken = res.nextPageToken;
      continue;
    }
    return { events, syncToken: res.nextSyncToken ?? syncToken };
  }
  throw new Error("Google sent too many pages of changes.");
}

export async function saveSyncToken(syncToken: string | null) {
  await save({ syncToken });
}

export { GoogleApiError };
