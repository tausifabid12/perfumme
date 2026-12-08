/**
 * Runs the abandoned cart / checkout job inside the Next.js server process, so
 * a self-hosted `next start` needs no external cron. Started once from
 * instrumentation.ts. Safe with several server instances: the job's lock lets
 * only one run work at a time.
 *
 * Env:
 *   ABANDONED_JOB_INTERVAL_MINUTES  default 5
 *   ABANDONED_JOB_DISABLED=1        turn the built-in timer off (e.g. when an
 *                                   external cron calls /api/cron/abandoned)
 */

import { runAbandonedJob } from "@/lib/abandoned";

const g = globalThis as typeof globalThis & { __abandonedTimer?: NodeJS.Timeout };

export function startAbandonedScheduler() {
    if (g.__abandonedTimer) return; // already running (hot reload / double register)

    const minutes = Math.max(1, Number(process.env.ABANDONED_JOB_INTERVAL_MINUTES) || 5);
    let running = false;

    const tick = async () => {
        if (running) return;
        running = true;
        try {
            const log = await runAbandonedJob();
            const quiet = /^(cart waiting|checkout waiting|nothing pending|skipped: another run)/;
            const notable = log.filter(l => !quiet.test(l));
            if (notable.length) console.log("[abandoned]", notable.join(" | "));
        } catch (err) {
            console.error("[abandoned] run failed:", err);
        } finally {
            running = false;
        }
    };

    g.__abandonedTimer = setInterval(tick, minutes * 60_000);
    g.__abandonedTimer.unref?.();
    setTimeout(tick, 60_000).unref?.(); // first run a minute after start-up
    console.log(`[abandoned] built-in job every ${minutes} min`);
}
