import { diagnose } from "@/lib/store";
import { connection, type NextRequest } from "next/server";
import { revalidateTag } from "next/cache";
import { getBoard } from "@/lib/board";
import { BOARD_TAG } from "@/lib/config";
import { NEON_BOARD } from "@/lib/db";
import { maybeRollover } from "@/lib/sprints";

export async function GET(request: NextRequest) {
  await connection();
  try {
    // Sprints roll over on their own: checked here at most every 10 minutes.
    if (NEON_BOARD && (await maybeRollover())?.length) {
      revalidateTag("sprint", "max");
      revalidateTag(BOARD_TAG, "max");
    }
    const board = await getBoard();
    // ETag ignores fetchedAt so unchanged boards answer 304 with no body.
    const { fetchedAt, ...content } = board;
    void fetchedAt;
    const etag = `"${await hash(JSON.stringify(content))}"`;
    const headers = { ETag: etag, "Cache-Control": "no-store" };
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return Response.json(board, { headers });
  } catch (err) {
    console.error("board fetch failed", err);
    return Response.json({ error: await diagnose() }, { status: 502 });
  }
}

async function hash(s: string) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
