import { NextResponse, type NextRequest } from "next/server";
import { AUTH_COOKIE, authRequired, isValidSession, safeEqual } from "@/lib/auth";

// Paths a script may reach with the token: the screen, and the task database.
const SCRIPT_PATHS = ["/api/screen", "/api/tasks", "/api/blocks"];

export async function proxy(request: NextRequest) {
  if (!authRequired()) return NextResponse.next();
  if (await isValidSession(request.cookies.get(AUTH_COOKIE)?.value)) return NextResponse.next();
  // Claude Code and scripts drive the screen and edit tasks with a token instead of the browser login.
  // No token set in the environment = this door stays shut.
  const token = process.env.MC_SCREEN_TOKEN;
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (token && token.length >= 24 && bearer && SCRIPT_PATHS.includes(request.nextUrl.pathname) && (await safeEqual(bearer, token)))
    return NextResponse.next();

  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // Back to where you were going after logging in (the MCP consent page needs this).
  const login = new URL("/login", request.url);
  if (request.nextUrl.pathname !== "/") login.searchParams.set("next", request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.redirect(login);
}

export const config = {
  // Everything except the login page, the Notion webhook, static assets, and the MCP server with
  // its OAuth endpoints (those check their own tokens; the consent page stays behind the login).
  matcher: ["/((?!login|api/notion/webhook|mcp|\\.well-known|oauth/register|oauth/token|_next/static|_next/image|favicon.ico).*)"],
};
