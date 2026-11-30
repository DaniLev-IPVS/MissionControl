"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AUTH_COOKIE, authRequired, isValidSession } from "@/lib/auth";
import { createCode, getClient, listClients, revokeClient, SCOPE, type Client } from "@/lib/oauth";

// Approving or refusing an MCP app (ChatGPT, Claude) on the consent page, and the list of
// connected apps in the profile sheet. Only the logged-in admin can do any of this.

async function mustBeAdmin() {
  if (!authRequired()) return;
  if (!(await isValidSession((await cookies()).get(AUTH_COOKIE)?.value))) throw new Error("Log in first.");
}

export async function decideOAuth(form: FormData) {
  await mustBeAdmin();
  const clientId = String(form.get("client_id") ?? "");
  const redirectUri = String(form.get("redirect_uri") ?? "");
  const state = String(form.get("state") ?? "");
  const challenge = String(form.get("code_challenge") ?? "");
  const client = await getClient(clientId);
  // Never redirect anywhere the client didn't register.
  if (!client || !client.redirectUris.includes(redirectUri)) throw new Error("Unknown app or redirect.");
  const back = new URL(redirectUri);
  if (state) back.searchParams.set("state", state);
  if (form.get("decision") !== "allow") {
    back.searchParams.set("error", "access_denied");
    redirect(back.toString());
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) throw new Error("Bad PKCE challenge.");
  back.searchParams.set("code", await createCode(client.id, redirectUri, challenge, SCOPE));
  back.searchParams.set("iss", await origin());
  redirect(back.toString());
}

async function origin() {
  const env = process.env.MC_PUBLIC_URL?.replace(/\/$/, "");
  if (env) return env;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "";
  return `${h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https")}://${host}`;
}

export async function connectedApps(): Promise<Client[]> {
  await mustBeAdmin();
  return listClients();
}

export async function disconnectApp(id: string) {
  await mustBeAdmin();
  if (typeof id !== "string" || !/^mc_[a-f0-9]{32}$/.test(id)) throw new Error("Bad id");
  await revokeClient(id);
}
