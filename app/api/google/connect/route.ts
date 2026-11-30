import { connection, NextResponse, type NextRequest } from "next/server";
import { buildAuthUrl, FLASH_COOKIE, googleConfigured, RETURN_COOKIE, STATE_COOKIE } from "@/lib/google";

// Step 1 of connecting Google Calendar: send the browser to Google's consent screen.
// A random `state` goes along and into a short-lived cookie; the callback checks they match.
export async function GET(request: NextRequest) {
  await connection();
  const origin = request.nextUrl.origin;
  // Where to land afterwards: the Profile sheet (?return=profile) or the Calendar view.
  const back = request.nextUrl.searchParams.get("return") === "profile" ? "profile" : "calendar";
  if (!googleConfigured()) {
    const res = NextResponse.redirect(new URL(back === "profile" ? "/?profile=google" : "/?view=calendar&google=missing-env", origin));
    res.cookies.set(FLASH_COOKIE, encodeURIComponent(JSON.stringify({ google: "missing-env" })), { path: "/", maxAge: 120, sameSite: "lax" });
    return res;
  }
  const state = crypto.randomUUID();
  const res = NextResponse.redirect(buildAuthUrl(origin, state));
  res.cookies.set(STATE_COOKIE, state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax", // sent on Google's top-level redirect back
    path: "/api/google",
    maxAge: 600,
  });
  res.cookies.set(RETURN_COOKIE, back, { httpOnly: true, sameSite: "lax", path: "/api/google", maxAge: 600 });
  return res;
}
