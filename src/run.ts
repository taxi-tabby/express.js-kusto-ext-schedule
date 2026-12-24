import type { Job } from './definition';
import { briefly, causesOf, toError } from './errors';
import type { JobLog, JobStatus, KustoLog, LockResult, RunResult, RunTrigger } from './types';

/** A job and what is going on with it. */
export interface JobState {
    readonly job: Job;
    /** Runs that have not ended. */
    readonly active: Set<Run>;
    lastRun: JobStatus['lastRun'];
}

/** What a run needs from the scheduler. */
export interface RunHost {
    readonly log: KustoLog;
    isStopping(): boolean;
}

/**
 * One run of a job, from asking for the lock until the work has ended and the lock is given back.
 * Its result can be known earlier: nothing can stop a function from outside, so after `cut()` the
 * work may go on, and until it has ended the run stays active and blocks the next one.
 */
export class Run {
    readonly startedAt = Date.now();
    /** Resolves when the result is known, and unless the run was cut, when it is no longer active. */
    readonly result: Promise<RunResult>;
    /** Resolves when the run is no longer active. */
    readonly ended: Promise<void>;
    /** For the log: what an active run is busy with. */
    doing: 'waiting for its lock' | 'running' | 'giving its lock back' = 'running';

    private readonly startedTick = performance.now();
    private readonly controller = new AbortController();
    private readonly timer: NodeJS.Timeout | undefined;
    private outcome: RunResult | null = null;
    private answer!: (result: RunResult) => void;

    constructor(
        private readonly state: JobState,
        private readonly trigger: RunTrigger,
        private readonly scheduledAt: number,
        private readonly host: RunHost,
    ) {
        const { timeoutMs } = state.job;
        if (timeoutMs !== undefined) this.timer = setTimeout(() => this.cut('timeout', `timed out after ${timeoutMs}ms`), timeoutMs);
        this.result = new Promise((resolve) => (this.answer = resolve));
        state.active.add(this);
        // Not right here: the job's code may call trigger() or stop() and must find this run registered.
        this.ended = Promise.resolve().then(() => this.work());
    }

    /** Settle the result now and abort the job's signal, without waiting for the work to end. */
    cut(status: 'timeout' | 'aborted', message: string): void {
        clearTimeout(this.timer);
        const text = this.doing === 'running' ? message : `${message} while ${this.doing}`;
        if (!this.outcome) {
            const error = new Error(message);
            error.name = status === 'timeout' ? 'TimeoutError' : 'AbortError';
            this.settle({ status, durationMs: this.elapsed(), error });
            this.say(status === 'timeout' ? 'Error' : 'Warn', text);
            this.controller.abort(error);
        } else if (status === 'timeout') {
            this.say('Error', text); // the work is done, but the job stays blocked
        }
        this.answer(this.outcome!);
    }

    private async work(): Promise<void> {
        const { job, active } = this.state;
        const lock = await this.askLock();
        if (lock && !this.controller.signal.aborted) {
            this.say('Debug', `started (${this.trigger}, due ${new Date(this.scheduledAt).toISOString()})`);
            try {
                await job.run({ ...this.request(), isStopping: this.host.isStopping, log: this.host.log as JobLog });
                const durationMs = this.elapsed();
                if (!this.outcome) {
                    this.settle({ status: 'success', durationMs });
                    this.say('Info', `finished in ${durationMs}ms`);
                }
            } catch (error) {
                this.fail('failed', error);
            }
        }
        if (typeof lock === 'function') {
            this.doing = 'giving its lock back';
            try {
                await lock();
            } catch (error) {
                this.say('Error', 'could not release the lock', toError(error));
            }
        }
        clearTimeout(this.timer);
        active.delete(this);
        this.answer(this.outcome!);
    }

    /** `false` also when the hook failed: then nobody knows whether another instance does this run. */
    private async askLock(): Promise<LockResult> {
        const { lock } = this.state.job;
        if (!lock) return true;
        this.doing = 'waiting for its lock';
        try {
            const answer: unknown = await lock(this.request());
            if (answer !== true && answer !== false && typeof answer !== 'function') {
                throw new TypeError(`the lock hook must return true, false or a release function, got ${briefly(answer)}`);
            }
            if (answer === false && !this.outcome) {
                this.settle({ status: 'skipped', reason: 'locked' });
                this.say('Debug', 'skipped, the lock is taken');
            }
            return answer as LockResult;
        } catch (error) {
            this.fail('did not run, the lock hook failed', error);
            return false;
        } finally {
            this.doing = 'running';
        }
    }

    private request() {
        return {
            name: this.state.job.name,
            scheduledAt: new Date(this.scheduledAt),
            trigger: this.trigger,
            signal: this.controller.signal,
        };
    }

    private fail(what: string, thrown: unknown): void {
        const error = toError(thrown);
        const durationMs = this.elapsed();
        if (!this.outcome) {
            this.settle({ status: 'failed', durationMs, error });
            this.say('Error', `${what} after ${durationMs}ms`, error);
        } else if (error !== this.controller.signal.reason && error.name !== 'AbortError') {
            // Reported as timed out or aborted already, but this is not just the abort coming back.
            this.say('Warn', `${what} after it was aborted`, error);
        }
    }

    private settle(outcome: RunResult): void {
        this.outcome = outcome;
        if (outcome.status === 'skipped') return;
        this.state.lastRun = {
            status: outcome.status,
            trigger: this.trigger,
            scheduledAt: new Date(this.scheduledAt),
            startedAt: new Date(this.startedAt),
            durationMs: outcome.durationMs,
            error: 'error' in outcome ? outcome.error.message : null,
        };
    }

    private elapsed(): number {
        return Math.round(performance.now() - this.startedTick);
    }

    private say(level: 'Debug' | 'Info' | 'Warn' | 'Error', text: string, error?: Error): void {
        const message = `[schedule] ${this.state.job.name}: ${text}`;
        if (!error) return this.host.log[level]?.(message);
        const causes = causesOf(error);
        this.host.log[level]?.(message, causes.length > 0 ? { error, causes } : { error });
    }
}
