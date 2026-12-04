/**
 * Runs once when the Next.js server starts.
 * Starts the built-in abandoned cart / checkout job (lib/abandoned-scheduler.ts)
 * on long-running Node servers (`next start`). Skipped in `next dev`, on
 * Vercel (serverless — use a Vercel Cron on /api/cron/abandoned instead), and
 * when ABANDONED_JOB_DISABLED=1.
 */

export async function register() {
    if (process.env.NEXT_RUNTIME !== "nodejs") return;
    if (process.env.NODE_ENV !== "production") return;
    if (process.env.VERCEL || process.env.ABANDONED_JOB_DISABLED === "1") return;

    const { startAbandonedScheduler } = await import("@/lib/abandoned-scheduler");
    startAbandonedScheduler();
}
