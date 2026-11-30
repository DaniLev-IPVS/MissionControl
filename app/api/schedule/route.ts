import { connection, type NextRequest } from "next/server";
import { getBoard } from "@/lib/board";
import { dayInZone, shiftDay, weekdayOf } from "@/lib/schedule";
import { getWeek, loadSchedulerSettings } from "@/lib/scheduler";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// The Calendar view's data for 7 days from `start` (YYYY-MM-DD; default: this week's Monday):
// busy times from Google, blocks, planned slots with task names, at-risk and unscheduled lists,
// the Google connection and the scheduler settings.
export async function GET(request: NextRequest) {
  await connection();
  try {
    const param = request.nextUrl.searchParams.get("start");
    let start: string;
    if (param && DAY.test(param) && !Number.isNaN(Date.parse(`${param}T12:00:00Z`))) start = param;
    else {
      const today = dayInZone(Date.now(), (await loadSchedulerSettings()).timeZone);
      start = shiftDay(today, -((weekdayOf(today) + 6) % 7));
    }
    const board = await getBoard();
    const week = await getWeek(start, board.tasks);
    return Response.json(week, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("schedule fetch failed", err);
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
