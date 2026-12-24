import { MAX_TIMEOUT_MS } from './definition';
import type { Job } from './definition';
import { Run } from './run';
import type { JobState, RunHost } from './run';
import { Ticker } from './ticker';
import type { JobStatus, KustoLog, RunResult, RunTrigger } from './types';

/** Used until the framework hands over its logger, e.g. for `trigger()` in a script. */
const CONSOLE_LOG: KustoLog = {
    Debug: (message, ...meta) => console.debug(message, ...meta),
    Info: (message, ...meta) => console.info(message, ...meta),
    Warn: (message, ...meta) => console.warn(message, ...meta),
    Error: (message, ...meta) => console.error(message, ...meta),
};

/** How long aborted jobs get to react. `Core.drain()` allows the same after its grace. */
const ABORT_SETTLE_MS = 1000;

interface Entry extends JobState {
    readonly ticker: Ticker;
}

export class Scheduler implements RunHost {
    log: KustoLog = CONSOLE_LOG;
    private phase: 'idle' | 'started' | 'stopped' = 'idle';
    private stopping: Promise<boolean> | null = null;
    /** Tells a `stop()` that is still waiting whether `start()` was called since. */
    private starts = 0;
    private readonly entries: Entry[];

    constructor(
        jobs: Job[],
        private readonly enabled: boolean,
    ) {
        this.entries = jobs.map((job) => {
            const entry: Entry = {
                job,
                active: new Set(),
                lastRun: null,
                ticker: new Ticker(job.timing, (scheduledAt) => void this.run(entry, 'schedule', scheduledAt)),
            };
            return entry;
        });
    }

    readonly isStopping = (): boolean => this.phase === 'stopped';

    start(): void {
        if (this.phase === 'started') return;
        this.phase = 'started';
        this.stopping = null;
        this.starts++;
        if (!this.enabled) {
            this.log.Info('[schedule] disabled, no timers started');
            return;
        }
        for (const { ticker } of this.entries) ticker.start();
        this.log.Info(`[schedule] started: ${this.entries.map(describeNext).join(', ') || 'no jobs'}`);
        for (const entry of this.entries) {
            if (entry.job.runOnStart) void this.run(entry, 'start', Date.now());
        }
    }

    /** Start no more runs, because the server is closing. */
    halt(): void {
        if (this.phase === 'stopped') return;
        this.stopTimers();
        const running = this.running();
        this.log.Info(`[schedule] the server is closing, no more runs${running && `; not ended: ${running}`}`);
    }

    stop(graceMs?: number): Promise<boolean> {
        this.stopTimers();
        const valid = typeof graceMs === 'number' && graceMs >= 0;
        return (this.stopping ??= this.waitForRuns(valid ? graceMs : defaultGraceMs()));
    }

    async trigger(name: string): Promise<RunResult> {
        const entry = this.entries.find(({ job }) => job.name === name);
        if (!entry) {
            const known = this.entries.map(({ job }) => job.name).join(', ');
            throw new Error(`[schedule] there is no job "${name}"; the jobs are: ${known}`);
        }
        return this.run(entry, 'manual', Date.now());
    }

    status(): JobStatus[] {
        return this.entries.map(({ job, active, lastRun, ticker }) => {
            const [oldest] = active;
            return {
                name: job.name,
                schedule: 'cron' in job.timing ? job.timing.expression : `every ${job.timing.label}`,
                timezone: 'cron' in job.timing ? job.timing.timezone : null,
                nextRunAt: ticker.nextAt === null ? null : new Date(ticker.nextAt),
                running: active.size,
                runningSince: oldest ? new Date(oldest.startedAt) : null,
                lastRun: lastRun && {
                    ...lastRun,
                    scheduledAt: new Date(lastRun.scheduledAt),
                    startedAt: new Date(lastRun.startedAt),
                },
            };
        });
    }

    private stopTimers(): void {
        this.phase = 'stopped';
        for (const { ticker } of this.entries) ticker.stop();
    }

    private async waitForRuns(graceMs: number): Promise<boolean> {
        const { starts } = this;
        const runs = this.entries.flatMap(({ active }) => [...active]);
        const running = this.running();
        this.log.Info(`[schedule] stopping${running && `, waiting up to ${graceMs}ms for: ${running}`}`);
        if (runs.length === 0 || (await haveEnded(runs, graceMs))) return true;
        if (this.starts !== starts) return false;
        for (const run of runs) run.cut('aborted', `aborted, not finished ${graceMs}ms after stop()`);
        if (!(await haveEnded(runs, ABORT_SETTLE_MS))) {
            this.log.Warn(`[schedule] stopped, but these have not ended: ${this.running()}`);
        }
        return false;
    }

    /** The jobs with a run that has not ended, for the log. */
    private running(): string {
        return this.entries
            .filter(({ active }) => active.size > 0)
            .map(({ job, active: [oldest] }) => `${job.name} (${oldest.doing})`)
            .join(', ');
    }

    private async run(entry: Entry, trigger: RunTrigger, scheduledAt: number): Promise<RunResult> {
        if (this.phase === 'stopped') return { status: 'skipped', reason: 'stopped' };
        const [oldest] = entry.active;
        if (oldest && !entry.job.allowOverlap) {
            const since = new Date(oldest.startedAt).toISOString();
            this.log.Warn(`[schedule] ${entry.job.name}: skipped, the run started at ${since} is still ${oldest.doing}`);
            return { status: 'skipped', reason: 'overlap' };
        }
        return new Run(entry, trigger, scheduledAt, this).result;
    }
}

function describeNext({ job, ticker }: Entry): string {
    return `${job.name} (next ${ticker.nextAt === null ? 'never' : new Date(ticker.nextAt).toISOString()})`;
}

/** Whether all runs end within `ms`. */
function haveEnded(runs: Run[], ms: number): Promise<boolean> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), Math.min(ms, MAX_TIMEOUT_MS));
        void Promise.all(runs.map((run) => run.ended)).then(() => {
            clearTimeout(timer);
            resolve(true);
        });
    });
}

/** The grace of `Core.drain()`, read by the same rule: a typo must not mean "no grace at all". */
function defaultGraceMs(): number {
    const raw = process.env.SHUTDOWN_DRAIN_MS?.trim();
    const ms = Number(raw);
    return raw && Number.isInteger(ms) && ms >= 0 ? ms : 25_000;
}
