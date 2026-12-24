import type { Cron } from 'croner';
import type { Job } from './definition';

/**
 * Look at the clock at least this often while waiting. A timer does not notice when the clock is
 * set or the machine sleeps, and cannot hold more than 24.8 days.
 */
const MAX_WAIT_MS = 30_000;

/**
 * Calls `onTick` at the times of a cron expression or interval. Times that pass while no timer can
 * fire (a blocked process, a sleeping machine) lead to one late tick, not to one for each.
 */
export class Ticker {
    /** Epoch ms of the next tick; `null` while stopped. */
    nextAt: number | null = null;
    private timer: NodeJS.Timeout | undefined;

    constructor(
        private readonly timing: Job['timing'],
        private readonly onTick: (scheduledAt: number) => void,
    ) {}

    start(): void {
        this.stop();
        if ('cron' in this.timing) this.waitForCron(this.timing.cron, Date.now(), null);
        else this.waitForInterval(this.timing.everyMs, performance.now() + this.timing.everyMs);
    }

    stop(): void {
        clearTimeout(this.timer);
        this.nextAt = null;
    }

    /**
     * Cron times are wall-clock times, so this goes by the wall clock: it waits for the first time after
     * `from`. `last` is the time of the last tick.
     */
    private waitForCron(cron: Cron, from: number, last: number | null): void {
        const due = nextTime(cron, from, last);
        this.nextAt = due;
        if (due === null) return;
        const before = Date.now();
        const beforeTick = performance.now();
        this.wakeIn(due - before, () => {
            const now = Date.now();
            if (now >= due) {
                this.waitForCron(cron, now, due);
                return this.onTick(due);
            }
            // If the clock was set back meanwhile, it may have passed a time since. So look for the next one
            // from before the wait. Less than a second does not count: no two times are closer than that.
            const waited = performance.now() - beforeTick;
            const wasSetBack = before + waited - now > 1000;
            this.waitForCron(cron, wasSetBack ? now - waited : now, last);
        });
    }

    /** Intervals are elapsed time, so this goes by the clock that is never set. */
    private waitForInterval(everyMs: number, due: number): void {
        const left = due - performance.now();
        this.nextAt = Math.round(Date.now() + left);
        this.wakeIn(left, () => {
            const late = performance.now() - due;
            if (late < 0) return this.waitForInterval(everyMs, due);
            const scheduledAt = Math.round(Date.now() - late);
            this.waitForInterval(everyMs, due + (Math.floor(late / everyMs) + 1) * everyMs);
            this.onTick(scheduledAt);
        });
    }

    /**
     * Timers can fire a little early and this one often does so on purpose: `wake` has to check the time.
     * After the clock was set back, `ms` can be negative, which Node warns about.
     */
    private wakeIn(ms: number, wake: () => void): void {
        this.timer = setTimeout(wake, Math.min(Math.max(Math.ceil(ms), 0), MAX_WAIT_MS));
    }
}

/**
 * The first time after `from`, but not `last` again: that would run a job twice when the clock was set
 * back a little. If it was set back over several times, these come again, as the clock shows them again.
 */
function nextTime(cron: Cron, from: number, last: number | null): number | null {
    const after = (time: number): number | null => cron.nextRun(new Date(time))?.getTime() ?? null;
    const next = after(from);
    return next !== null && next === last ? after(last) : next;
}
