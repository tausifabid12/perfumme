/**
 * GET /api/cron/abandoned
 * Posts idle carts / checkouts to the Pinggo webhooks (see lib/abandoned.ts).
 * Call every 15 minutes from any scheduler, authenticated with CRON_SECRET:
 *   Authorization: Bearer <CRON_SECRET>   (Vercel Cron sends this itself)
 *   or  /api/cron/abandoned?key=<CRON_SECRET>
 */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { runAbandonedJob } from "@/lib/abandoned";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: NextRequest) {
    const secret = process.env.CRON_SECRET;
    if (!secret) return false;
    const given =
        req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
        req.nextUrl.searchParams.get("key") ?? "";
    const a = Buffer.from(given), b = Buffer.from(secret);
    return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(req: NextRequest) {
    if (!authorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const log = await runAbandonedJob();
    if (log.some(l => /error|failed/.test(l))) console.error("abandoned job:", log);
    return NextResponse.json({ ok: true, log });
}
