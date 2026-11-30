import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mcdbOrThrow } from "./db";

// A small OAuth 2.1 server so ChatGPT and Claude can connect to Mission Control's MCP endpoint
// with your site login, no API keys. Clients register themselves (dynamic client registration),
// you approve them once on the site, and they get short-lived access tokens with rotating
// refresh tokens. Only hashes are stored.

export const SCOPE = "mission-control";
const CODE_TTL_S = 300;
const ACCESS_TTL_S = 60 * 60 * 24; // a day
const REFRESH_TTL_S = 60 * 60 * 24 * 90; // 90 days, renewed on every refresh

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

export function originOf(request: Request) {
  const env = process.env.MC_PUBLIC_URL?.replace(/\/$/, "");
  if (env) return env;
  const h = request.headers;
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? new URL(request.url).host;
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return `${proto}://${host}`;
}

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

/** A redirect URI a client may register: https anywhere, http only on this machine. */
function okRedirect(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 2000) return false;
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export type Client = { id: string; name: string; redirectUris: string[]; confidential: boolean; approvedAt: string | null; lastUsedAt: string | null; createdAt: string };

const toClient = (r: Record<string, unknown>): Client => ({
  id: String(r.id),
  name: String(r.name ?? ""),
  redirectUris: (r.redirect_uris as string[]) ?? [],
  confidential: !!r.secret_hash,
  approvedAt: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
  lastUsedAt: r.last_used_at ? new Date(String(r.last_used_at)).toISOString() : null,
  createdAt: new Date(String(r.created_at)).toISOString(),
});

/** RFC 7591. Returns the registration response. */
export async function registerClient(body: Record<string, unknown>) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(okRedirect))
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be https URLs (or http on localhost).");
  const name = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "MCP client";
  const method = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method))
    throw new OAuthError("invalid_client_metadata", "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.");
  const sql = await mcdbOrThrow();
  const count = await sql`SELECT count(*)::int AS n FROM mc_oauth_clients WHERE approved_at IS NULL AND created_at > now() - interval '1 day'`;
  if (Number(count[0].n) > 50) throw new OAuthError("temporarily_unavailable", "Too many registrations today.");
  const id = `mc_${randomBytes(16).toString("hex")}`;
  const secret = method === "none" ? null : token("mcs");
  await sql`INSERT INTO mc_oauth_clients (id, name, redirect_uris, secret_hash)
    VALUES (${id}, ${name}, ${JSON.stringify(uris)}::jsonb, ${secret ? hash(secret) : null})`;
  return {
    client_id: id,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: method,
    scope: SCOPE,
  };
}

export async function getClient(id: string): Promise<Client | null> {
  if (!/^mc_[a-f0-9]{32}$/.test(id)) return null;
  const sql = await mcdbOrThrow();
  const [r] = await sql`SELECT * FROM mc_oauth_clients WHERE id = ${id}`;
  return r ? toClient(r) : null;
}

export async function listClients(): Promise<Client[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql`SELECT * FROM mc_oauth_clients WHERE approved_at IS NOT NULL ORDER BY coalesce(last_used_at, approved_at) DESC`;
  return rows.map(toClient);
}

/** Disconnect an app: its tokens stop working at once. */
export async function revokeClient(id: string) {
  const sql = await mcdbOrThrow();
  await sql`DELETE FROM mc_oauth_tokens WHERE client_id = ${id}`;
  await sql`DELETE FROM mc_oauth_codes WHERE client_id = ${id}`;
  await sql`DELETE FROM mc_oauth_clients WHERE id = ${id}`;
}

/** After you press Allow: a one-time code for the client to swap for tokens. */
export async function createCode(clientId: string, redirectUri: string, challenge: string, scope: string) {
  const sql = await mcdbOrThrow();
  const code = token("mcc");
  await sql`UPDATE mc_oauth_clients SET approved_at = coalesce(approved_at, now()) WHERE id = ${clientId}`;
  await sql`INSERT INTO mc_oauth_codes (code_hash, client_id, redirect_uri, challenge, scope, expires_at)
    VALUES (${hash(code)}, ${clientId}, ${redirectUri}, ${challenge}, ${scope}, now() + make_interval(secs => ${CODE_TTL_S}))`;
  await sql`DELETE FROM mc_oauth_codes WHERE expires_at < now() - interval '1 hour'`;
  return code;
}

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

function sameSecret(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Client authentication at the token endpoint (none, post or basic). */
async function authClient(form: URLSearchParams, authHeader: string | null): Promise<Client> {
  let id = form.get("client_id") ?? "";
  let secret = form.get("client_secret");
  if (authHeader?.startsWith("Basic ")) {
    const [u, p] = Buffer.from(authHeader.slice(6), "base64").toString().split(":");
    id = decodeURIComponent(u ?? "");
    secret = decodeURIComponent(p ?? "");
  }
  const client = await getClient(id);
  if (!client) throw new OAuthError("invalid_client", "Unknown client.", 401);
  if (client.confidential) {
    const sql = await mcdbOrThrow();
    const [r] = await sql`SELECT secret_hash FROM mc_oauth_clients WHERE id = ${id}`;
    if (!secret || !sameSecret(hash(secret), String(r.secret_hash))) throw new OAuthError("invalid_client", "Bad client secret.", 401);
  }
  return client;
}

async function issue(clientId: string, scope: string) {
  const sql = await mcdbOrThrow();
  const access = token("mca");
  const refresh = token("mcr");
  await sql`INSERT INTO mc_oauth_tokens (token_hash, kind, client_id, scope, expires_at) VALUES
    (${hash(access)}, 'access', ${clientId}, ${scope}, now() + make_interval(secs => ${ACCESS_TTL_S})),
    (${hash(refresh)}, 'refresh', ${clientId}, ${scope}, now() + make_interval(secs => ${REFRESH_TTL_S}))`;
  await sql`DELETE FROM mc_oauth_tokens WHERE expires_at < now()`;
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope };
}

/** The token endpoint: authorization_code (with PKCE) and refresh_token. */
export async function tokenRequest(form: URLSearchParams, authHeader: string | null) {
  const grant = form.get("grant_type");
  const client = await authClient(form, authHeader);
  const sql = await mcdbOrThrow();
  if (grant === "authorization_code") {
    const code = form.get("code") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const rows = await sql`UPDATE mc_oauth_codes SET used = true
      WHERE code_hash = ${hash(code)} AND NOT used AND expires_at > now() RETURNING *`;
    const r = rows[0];
    if (!r || r.client_id !== client.id) throw new OAuthError("invalid_grant", "The code is wrong, used or expired.");
    if (form.get("redirect_uri") && form.get("redirect_uri") !== r.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri doesn't match.");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (!verifier || challenge !== r.challenge) throw new OAuthError("invalid_grant", "PKCE check failed.");
    return issue(client.id, String(r.scope || SCOPE));
  }
  if (grant === "refresh_token") {
    const rt = form.get("refresh_token") ?? "";
    const rows = await sql`DELETE FROM mc_oauth_tokens
      WHERE token_hash = ${hash(rt)} AND kind = 'refresh' AND client_id = ${client.id} AND expires_at > now() RETURNING scope`;
    if (!rows.length) throw new OAuthError("invalid_grant", "The refresh token is wrong or expired.");
    return issue(client.id, String(rows[0].scope || SCOPE));
  }
  throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

/** For /mcp: the client a bearer token belongs to, or null. */
export async function verifyAccess(bearer: string | null): Promise<string | null> {
  if (!bearer?.startsWith("mca_")) return null;
  const sql = await mcdbOrThrow();
  const [r] = await sql`SELECT client_id FROM mc_oauth_tokens WHERE token_hash = ${hash(bearer)} AND kind = 'access' AND expires_at > now()`;
  if (!r) return null;
  await sql`UPDATE mc_oauth_clients SET last_used_at = now() WHERE id = ${r.client_id} AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`;
  return String(r.client_id);
}

export function authServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
    service_documentation: `${origin}/`,
  };
}

export function resourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: [SCOPE],
    resource_name: "Mission Control",
  };
}
