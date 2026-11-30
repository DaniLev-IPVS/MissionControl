import "server-only";
import { aiMode, ANTHROPIC_FAST_MODEL, ANTHROPIC_MODEL, GATEWAY_FAST_MODEL, GATEWAY_MODEL } from "./ai";
import { adminCredentials } from "./auth";
import { mcdb, NEON_BOARD } from "./db";
import { googleStatus, redirectUri, type GoogleStatus } from "./google";

// What the Profile sheet shows: who is signed in and how each integration is set up.
// Only names, models and on/off states: never a key, token or secret.

export type IntegrationStatus = {
  profile: { email: string | null };
  claude: { mode: "anthropic" | "gateway" | null; model: string | null; fastModel: string | null };
  gptLive: { configured: boolean; model: string; backendModel: string; voice: string };
  google: GoogleStatus & { redirectUri: string };
  notion: { configured: boolean };
  database: { configured: boolean; board: "neon" | "notion" };
};

export async function integrationStatus(origin: string): Promise<IntegrationStatus> {
  const mode = aiMode();
  const [google, sql] = await Promise.all([googleStatus(), mcdb().catch(() => null)]);
  return {
    profile: { email: adminCredentials()?.email ?? null },
    claude: {
      mode,
      model: mode === "anthropic" ? ANTHROPIC_MODEL : mode === "gateway" ? GATEWAY_MODEL : null,
      fastModel: mode === "anthropic" ? ANTHROPIC_FAST_MODEL : mode === "gateway" ? GATEWAY_FAST_MODEL : null,
    },
    gptLive: {
      configured: !!process.env.GPT_LIVE_KEY,
      model: process.env.GPT_LIVE_MODEL ?? "gpt-live-1.1",
      backendModel: process.env.GPT_LIVE_BACKEND_MODEL ?? "gpt-6-luna",
      voice: process.env.GPT_LIVE_VOICE ?? "marin",
    },
    google: { ...google, redirectUri: redirectUri(origin) },
    notion: { configured: !!process.env.NOTION_TOKEN },
    database: { configured: !!sql, board: NEON_BOARD ? "neon" : "notion" },
  };
}
