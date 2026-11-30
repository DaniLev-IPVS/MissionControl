import { connection, NextResponse, type NextRequest } from "next/server";
import { safeEqual } from "@/lib/auth";
import { ensureCalendar, exchangeCode, FLASH_COOKIE, RETURN_COOKIE, STATE_COOKIE } from "@/lib/google";
import { reflowSoon } from "@/lib/scheduler";

// Step 2: Google sends the browser back here with a code. Check the state, swap the code for
// tokens, make sure the "Mission Control" calendar exists, plan, and go back to the Calendar view.
export async function GET(request: NextRequest) {
  await connection();
  const origin = request.nextUrl.origin;
  const back = (params: Record<string, string>) => {
    const toProfile = request.cookies.get(RETURN_COOKIE)?.value === "profile";
    const res = NextResponse.redirect(
      new URL(toProfile ? "/?profile=google" : `/?${new URLSearchParams({ view: "calendar", ...params })}`, origin),
    );
    res.cookies.delete({ name: STATE_COOKIE, path: "/api/google" });
    res.cookies.delete({ name: RETURN_COOKIE, path: "/api/google" });
    // The board clears the address bar when it opens, so the Calendar view reads the outcome
    // from this short-lived cookie instead (not httpOnly: it holds no secret).
    res.cookies.set(FLASH_COOKIE, encodeURIComponent(JSON.stringify(params)), { path: "/", maxAge: 120, sameSite: "lax" });
    return res;
  };
  const q = request.nextUrl.searchParams;
  const error = q.get("error");
  if (error) return back({ google: "error", reason: error === "access_denied" ? "You cancelled on Google's screen." : error.slice(0, 100) });

  const state = q.get("state") ?? "";
  const expected = request.cookies.get(STATE_COOKIE)?.value ?? "";
  const code = q.get("code") ?? "";
  if (!expected || !state || !(await safeEqual(state, expected)))
    return back({ google: "error", reason: "The sign-in link expired or didn't match. Try connecting again." });
  if (!code || code.length > 2000) return back({ google: "error", reason: "Google didn't send a code." });

  try {
    await exchangeCode(code, origin);
    await ensureCalendar();
  } catch (err) {
    console.error("connecting Google failed", err);
    return back({ google: "error", reason: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
  }
  reflowSoon(); // plan and push everything to the new calendar
  return back({ google: "connected" });
}
