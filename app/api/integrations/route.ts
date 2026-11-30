import { connection, type NextRequest } from "next/server";
import { integrationStatus } from "@/lib/integrations";

// Integration status for the Profile sheet (behind the site login like every /api route).
export async function GET(request: NextRequest) {
  await connection();
  try {
    return Response.json(await integrationStatus(request.nextUrl.origin), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("integration status failed", err);
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
