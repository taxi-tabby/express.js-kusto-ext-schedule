import type { Express, Router, RequestHandler } from 'express';

/**
 * Minimal structural mirror of the Express.js-Kusto core extension contract
 * (`@lib/extensions/extensionTypes`). The core validates extensions *structurally*
 * at load time, so this package depends only on these shapes — not on the core
 * package — which keeps it independently buildable and publishable. These must stay
 * structurally compatible with the core's contract.
 */

/** Stable router context an extension router method receives (mirror of core `RouterContext`). */
export interface KustoRouterContext {
    router: Router;
    basePath: string;
    wrapHandler(handler: (...args: any[]) => any, serialize?: any): RequestHandler;
    wrapMiddleware(handler: (...args: any[]) => any): RequestHandler;
    registerDocumentation(method: string, path: string, config: any): void;
    [key: string]: any;
}

/** Minimal logger surface (mirror of the core `log`). */
export interface KustoLog {
    Info(message: string, meta?: any): void;
    Warn(message: string, meta?: any): void;
    Error(message: string, meta?: any): void;
    Debug?(message: string, meta?: any): void;
    [level: string]: any;
}

/** Context for `onInit` (mirror of core `ExtensionInitContext`). */
export interface KustoExtensionInitContext {
    app: Express;
    config: Record<string, any>;
    registerMiddleware(mw: RequestHandler): void;
    log: KustoLog;
}

/** Context for `onShutdown` (mirror of core `ExtensionShutdownContext`, core 0.7.0 and later). */
export interface KustoExtensionShutdownContext {
    graceMs: number;
    drained: Promise<boolean>;
    log: KustoLog;
}

/** Context for `onBuild` (mirror of core `ExtensionBuildContext`). */
export interface KustoExtensionBuildContext {
    rootDir: string;
    appDir: string;
    isProduction: boolean;
    log: KustoLog;
}

/** A Kusto extension object (mirror of core `KustoExtension`). */
export interface KustoExtension {
    name: string;
    version?: string;
    routerMethods?: Record<string, (ctx: KustoRouterContext, ...args: any[]) => void>;
    onInit?(ctx: KustoExtensionInitContext): void | Promise<void>;
    onShutdown?(ctx: KustoExtensionShutdownContext): void | Promise<void>;
    onBuild?(ctx: KustoExtensionBuildContext): void | Promise<void>;
}

/** Milliseconds (at least 1000), or text with a unit: `'500ms'`, `'30s'`, `'10m'`, `'1h'`, `'1d'`. */
export type Duration = number | `${number}${'ms' | 's' | 'm' | 'h' | 'd'}`;

/** Why a run started: its scheduled time, `runOnStart`, or `trigger(name)`. */
export type RunTrigger = 'schedule' | 'start' | 'manual';

/** The framework logger, as far as jobs need it. */
export interface JobLog {
    Debug(message: string, meta?: any): void;
    Info(message: string, meta?: any): void;
    Warn(message: string, meta?: any): void;
    Error(message: string, meta?: any): void;
}

/** What a job's `run` receives. */
export interface JobContext {
    /** The job's name. */
    readonly name: string;
    /** The time this run was due. For `start` and `manual` runs: the time it was requested. */
    readonly scheduledAt: Date;
    readonly trigger: RunTrigger;
    /**
     * Aborted when the job's `timeout` passes (`reason.name === 'TimeoutError'`) or when `stop()`
     * runs out of time (`'AbortError'`). JavaScript cannot stop a function from outside, so pass
     * this on (`fetch(url, { signal })`) or check it in loops.
     */
    readonly signal: AbortSignal;
    /**
     * `true` once the scheduler is stopping, which is before `signal` is aborted. A long job checks
     * it between batches to leave at a safe point.
     */
    isStopping(): boolean;
    readonly log: JobLog;
}

/** What the lock hook receives. */
export interface LockRequest {
    /** The job's name. */
    readonly name: string;
    /** The time this run was due. The same on every instance for `cron` jobs, but not for `every` jobs. */
    readonly scheduledAt: Date;
    readonly trigger: RunTrigger;
    /** Aborted when the job's `timeout` passes, which also covers waiting for the lock. */
    readonly signal: AbortSignal;
}

/** `true`: run. `false`: skip this run. A function: run, then call it once the run has ended. */
export type LockResult = boolean | (() => unknown);

/**
 * Decides whether this instance may do a run. Called before every run, manual ones included.
 * If it throws, the run does not happen and is reported as failed.
 */
export type LockHook = (request: LockRequest) => LockResult | Promise<LockResult>;

interface JobBase {
    /** Unique name, used in logs, by `trigger(name)` and by the lock hook. Of `a-z A-Z 0-9 _ . : -`. */
    name: string;
    /** The work. Its return value is ignored; a throw or rejection is logged and never stops the process. */
    run: (context: JobContext) => unknown;
    /**
     * Time limit of one run, including waiting for the lock. Afterwards `signal` is aborted and the
     * run counts as timed out. Until `run` has really ended, the job still counts as running.
     * Default: no limit.
     */
    timeout?: Duration;
    /** What to do when the previous run has not ended yet. Default: `'skip'`. */
    overlap?: 'skip' | 'allow';
    /** Also run once each time the scheduler starts. Default: `false`. */
    runOnStart?: boolean;
    /** Lock hook of this job, or `false` for none. Default: the `lock` given to `schedule()`. */
    lock?: LockHook | false;
}

/** A job that runs at the times of a cron expression. */
export interface CronJobDefinition extends JobBase {
    /** 5 fields, or 6 with seconds first: `'0 3 * * *'`, `'*\/10 * * * * *'`, `'@daily'`. */
    cron: string;
    /** IANA time zone of `cron`, e.g. `'Asia/Seoul'`. Default: the `timezone` given to `schedule()`. */
    timezone?: string;
    every?: never;
}

/** A job that runs at a fixed interval, counted from the start of the scheduler. */
export interface IntervalJobDefinition extends JobBase {
    /** Time between the starts of two runs, at least one second. The first run is one interval after the start. */
    every: Duration;
    cron?: never;
    timezone?: never;
}

export type JobDefinition = CronJobDefinition | IntervalJobDefinition;

/** Options for `schedule(options)`. */
export interface ScheduleOptions {
    /** The jobs, made with `defineJob()` and imported statically so that the production bundle contains them. */
    jobs: readonly JobDefinition[];
    /** IANA time zone for cron jobs without their own. Default: the time zone of the process (often UTC in containers). */
    timezone?: string;
    /** `false` starts no timers; `trigger()` still works. For running jobs on one instance only, or not in tests. Default: `true`. */
    enabled?: boolean;
    /** Lock hook for jobs without their own. There is no built-in distributed lock. */
    lock?: LockHook;
}

/** How a run ended. */
export type RunResult =
    | { status: 'success'; durationMs: number }
    /** `failed`: threw. `timeout`: went over its `timeout`. `aborted`: `stop()` ran out of time. */
    | { status: 'failed' | 'timeout' | 'aborted'; durationMs: number; error: Error }
    /** Did not run: the previous run has not ended, the lock hook said no, or the scheduler has stopped. */
    | { status: 'skipped'; reason: 'overlap' | 'locked' | 'stopped' };

/**
 * One entry of `status()`. Can be sent as JSON, but only to people who run the server: `error` is the
 * message as it was thrown, and may name hosts, users or addresses.
 */
export interface JobStatus {
    name: string;
    /** The cron expression, or e.g. `every 10m`. */
    schedule: string;
    /** Time zone of the cron expression; `null` for interval jobs. */
    timezone: string | null;
    /** `null` while the scheduler is not running. */
    nextRunAt: Date | null;
    /** Runs that have not ended, including timed-out ones that ignore `signal`. */
    running: number;
    /** Start of the oldest run that has not ended. */
    runningSince: Date | null;
    /** The last run with a known result. Skipped runs do not count. */
    lastRun: {
        status: 'success' | 'failed' | 'timeout' | 'aborted';
        trigger: RunTrigger;
        scheduledAt: Date;
        startedAt: Date;
        durationMs: number;
        error: string | null;
    } | null;
}

/** The extension object returned by `schedule()`, which also controls the scheduler. */
export interface ScheduleExtension extends KustoExtension {
    /**
     * Start the timers. Called for you when a server made by `app.listen` is listening. Call it
     * yourself to go on after `stop()`, or when you serve the app in another way.
     */
    start(): void;
    /**
     * Start no more runs and wait for the running ones, at most `graceMs` (default:
     * `SHUTDOWN_DRAIN_MS`, or 25 seconds). Then abort the `signal` of what is left and wait one more
     * second. Resolves to `true` if every run ended by itself, `false` if any had to be aborted.
     * `start()` in the meantime calls the abort off; the result is `false` then, too.
     * Call it before `Application.stop()` and `restart()`: they disconnect the database first.
     */
    stop(graceMs?: number): Promise<boolean>;
    /**
     * Run a job now and resolve to its result; a failing job does not reject. Rejects only for an
     * unknown name. Overlap protection and the lock hook apply.
     */
    trigger(name: string): Promise<RunResult>;
    /** The state of every job, in the order given to `schedule()`. */
    status(): JobStatus[];
}
