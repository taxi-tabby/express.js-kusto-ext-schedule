import { Cron } from 'croner';
import type { JobContext, JobDefinition, LockHook, ScheduleOptions } from './types';

/** Longest delay `setTimeout` can hold (about 24.8 days); anything above fires at once. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const NAME = /^[\w.:-]+$/;
const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A validated job. */
export interface Job {
    name: string;
    run: (context: JobContext) => unknown;
    timing: { cron: Cron; expression: string; timezone: string } | { everyMs: number; label: string };
    timeoutMs: number | undefined;
    allowOverlap: boolean;
    runOnStart: boolean;
    lock: LockHook | false | undefined;
}

/** Values from user code, which may not have been type-checked (`.js`, `transpileOnly`). */
type Raw = Record<string, unknown>;

/** Validate everything and return the usable jobs, or throw one error that lists all problems. */
export function resolveOptions(options: ScheduleOptions): { jobs: Job[]; enabled: boolean } {
    const problems: string[] = [];
    const check = <T>(where: string, read: () => T): T | undefined => {
        try {
            return read();
        } catch (error) {
            problems.push(where + (error as Error).message);
            return undefined;
        }
    };

    const raw: Raw = { ...options };
    const enabled = check('', () => readFlag('enabled', raw.enabled)) ?? true;
    const timezone = check('', () => readTimezone(raw.timezone));
    const lock = check('', () => readLock(raw.lock));
    const names = new Set<string>();
    const jobs = (check('', () => readList(raw.jobs)) ?? []).map((definition, index) => {
        const name = check(`jobs[${index}]: `, () => readName(definition, names));
        if (name === undefined) return undefined; // nothing to report the rest under
        const job = definition as Raw;
        const at = `job "${name}": `;
        return {
            name,
            run: check(at, () => readRun(job)),
            timing: check(at, () => readTiming(job, timezone)),
            timeoutMs: check(at, () => readTimeout(job.timeout)),
            allowOverlap: check(at, () => readOverlap(job.overlap)) === 'allow',
            runOnStart: check(at, () => readFlag('runOnStart', job.runOnStart)) ?? false,
            lock: job.lock === undefined ? lock : check(at, () => readLock(job.lock)),
        };
    });

    if (problems.length > 0) {
        throw new Error(`[schedule] invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    }
    return { jobs: jobs as Job[], enabled };
}

function readList(jobs: unknown): unknown[] {
    if (!Array.isArray(jobs)) throw new Error(`jobs must be an array of defineJob() results, got ${show(jobs)}`);
    return jobs;
}

function readName(definition: unknown, taken: Set<string>): string {
    if (typeof definition !== 'object' || definition === null) {
        const hint = definition === undefined ? ' (a wrong or circular import?)' : '';
        throw new Error(`must be a defineJob() result, got ${show(definition)}${hint}`);
    }
    const { name } = definition as Raw;
    if (typeof name !== 'string' || !NAME.test(name)) {
        throw new Error(`name must consist of a-z, A-Z, 0-9 and _ . : -, got ${show(name)}`);
    }
    if (taken.has(name)) throw new Error(`the name "${name}" is used more than once`);
    taken.add(name);
    return name;
}

function readRun(job: Raw): Job['run'] {
    if (typeof job.run !== 'function') throw new Error(`run must be a function, got ${show(job.run)}`);
    return (context) => (job as unknown as JobDefinition).run(context); // as a method: it may use `this`
}

function readTiming({ cron, every, timezone }: Raw, defaultTimezone: string | undefined): Job['timing'] {
    if (cron !== undefined && every !== undefined) throw new Error('set `cron` or `every`, not both');
    if (cron !== undefined) return readCron(cron, readTimezone(timezone) ?? defaultTimezone);
    if (every === undefined) throw new Error('set `cron` or `every`');
    if (timezone !== undefined) throw new Error('timezone only applies to cron jobs');
    return { everyMs: readInterval(every), label: typeof every === 'number' ? `${every}ms` : String(every) };
}

function readCron(expression: unknown, timezone: string | undefined): Job['timing'] {
    // croner takes any text with a colon for the date of a single run, typos included.
    if (typeof expression !== 'string' || expression.includes(':')) {
        throw new Error(`cron must be a cron expression such as '0 3 * * *', got ${show(expression)}`);
    }
    let cron: Cron;
    try {
        // 'no-wildcard': where clocks change, `30 2,14 * * *` neither loses nor repeats a run.
        cron = new Cron(expression, { mode: '5-or-6-parts', timezone, fixedTimeRule: 'no-wildcard' });
    } catch (error) {
        throw new Error(`cron '${expression}' is invalid: ${(error as Error).message.replace(/^CronPattern: /, '')}`);
    }
    if (!cron.nextRun()) throw new Error(`cron '${expression}' never matches a date`);
    return { cron, expression, timezone: timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function readInterval(every: unknown): number {
    const ms = readDuration('every', every, '10m');
    if (ms < UNIT_MS.s) {
        const hint = typeof every === 'number' && every >= 1 ? ` (numbers are milliseconds; for seconds write '${every}s')` : '';
        throw new Error(`every must be at least 1 second, got ${show(every)}${hint}`);
    }
    if (ms > 365 * UNIT_MS.d) throw new Error(`every can be at most 365 days, got ${show(every)}`);
    return ms;
}

function readTimeout(timeout: unknown): number | undefined {
    if (timeout === undefined) return undefined;
    const ms = readDuration('timeout', timeout, '30s');
    if (typeof timeout === 'number' && ms < UNIT_MS.s) {
        throw new Error(`timeout ${timeout} would be milliseconds; write '${timeout}s' or '${timeout}ms'`);
    }
    if (ms > MAX_TIMEOUT_MS) throw new Error(`timeout can be at most 24 days, got ${show(timeout)}`);
    return ms;
}

function readDuration(key: string, value: unknown, example: string): number {
    const match = typeof value === 'string' ? DURATION.exec(value) : null;
    const ms = match ? Number(match[1]) * UNIT_MS[match[2]] : value;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return ms;
    throw new Error(`${key} must be milliseconds or a duration such as '${example}', got ${show(value)}`);
}

function readOverlap(overlap: unknown): 'skip' | 'allow' {
    if (overlap === undefined || overlap === 'skip') return 'skip';
    if (overlap === 'allow') return 'allow';
    throw new Error(`overlap must be 'skip' or 'allow', got ${show(overlap)}`);
}

function readFlag(key: string, value: unknown): boolean | undefined {
    if (value === undefined || typeof value === 'boolean') return value;
    throw new Error(`${key} must be true or false, got ${show(value)}`);
}

function readLock(lock: unknown): LockHook | false | undefined {
    if (lock === undefined || lock === false || typeof lock === 'function') return lock as LockHook | false | undefined;
    throw new Error(`lock must be a function or false, got ${show(lock)}`);
}

function readTimezone(timezone: unknown): string | undefined {
    if (timezone === undefined) return undefined;
    try {
        if (typeof timezone !== 'string') throw new TypeError();
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
        return timezone;
    } catch {
        throw new Error(`timezone must be an IANA time zone such as 'Asia/Seoul', got ${show(timezone)}`);
    }
}

function show(value: unknown): string {
    return typeof value === 'string' ? `'${value}'` : String(value);
}
