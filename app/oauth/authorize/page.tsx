import { Suspense } from "react";
import { Zap, ShieldCheck } from "lucide-react";
import { decideOAuth } from "@/app/oauth-actions";
import { getClient } from "@/lib/oauth";

// The consent page: an app (ChatGPT, Claude) asks to use Mission Control through MCP. You're
// already logged in (the proxy sends you to /login first), so one click allows or refuses it.

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default function Authorize({ searchParams }: { searchParams: Search }) {
  return (
    <main className="grid min-h-dvh place-items-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 flex flex-col items-center text-center">
          <span className="grid size-14 place-items-center rounded-2xl bg-primary shadow-[0_10px_40px_-6px_rgb(24_86_255/0.9)]">
            <Zap className="size-7 text-white" />
          </span>
          <h1 className="mt-5 text-2xl font-bold tracking-tight text-ink">Connect to Mission Control</h1>
        </div>
        <div className="space-y-5 rounded-[28px] p-6 glass-strong">
          <Suspense fallback={<p className="text-sm text-ink-3">Checking the app…</p>}>
            <Consent searchParams={searchParams} />
          </Suspense>
        </div>
      </div>
    </main>
  );
}

async function Consent({ searchParams }: { searchParams: Search }) {
  const q = await searchParams;
  const clientId = one(q.client_id);
  const redirectUri = one(q.redirect_uri);
  const client = clientId ? await getClient(clientId) : null;
  let problem: string | null = null;
  if (!client) problem = "This app isn't registered with Mission Control. Remove the connector and add it again.";
  else if (!client.redirectUris.includes(redirectUri)) problem = "The app sent a return address it didn't register.";
  else if (one(q.response_type) !== "code") problem = "The app asked for an unsupported response type.";
  else if (one(q.code_challenge_method) !== "S256" || !one(q.code_challenge)) problem = "The app didn't send a PKCE challenge (S256).";
  const where = (() => {
    try {
      return new URL(redirectUri).host;
    } catch {
      return redirectUri;
    }
  })();

  return problem ? (
    <p className="text-sm text-danger-hi">{problem}</p>
  ) : (
    <>
      <div className="flex items-start gap-3">
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-primary-hi" />
        <p className="text-sm text-ink-2">
          <b className="text-ink">{client!.name || "An MCP app"}</b> wants to use Mission Control for you: read your board, tasks,
          departments, sprints, day log and company goals, and add, change, finish or delete tasks.
        </p>
      </div>
      <p className="text-xs text-ink-3">It returns to <span className="font-mono text-ink-2">{where}</span>. You can disconnect it any time in Profile &amp; integrations.</p>
      <form action={decideOAuth} className="flex gap-2">
        <input type="hidden" name="client_id" value={clientId} />
        <input type="hidden" name="redirect_uri" value={redirectUri} />
        <input type="hidden" name="state" value={one(q.state)} />
        <input type="hidden" name="code_challenge" value={one(q.code_challenge)} />
        <button name="decision" value="deny" className="h-11 flex-1 rounded-2xl bg-white/8 text-sm font-semibold text-ink-2 hover:bg-white/12">Cancel</button>
        <button name="decision" value="allow" className="h-11 flex-1 rounded-2xl bg-primary text-sm font-semibold text-white hover:bg-primary-hi">Allow</button>
      </form>
    </>
  );
}
