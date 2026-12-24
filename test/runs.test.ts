import { schedule } from '../src';
import type { JobContext, JobDefinition, LockHook, LockRequest, ScheduleExtension, ScheduleOptions } from '../src';
import { controlledRun, printed, recordedRun, recordingLog, useLog } from './helpers';

let ext: ScheduleExtension;
let log: ReturnType<typeof recordingLog>;

/** One job named `job` that is due every minute, started unless said otherwise. */
function boot(job: Partial<JobDefinition>, options: Partial<ScheduleOptions> & { started?: boolean } = {}): void {
    const { started = true, ...rest } = options;
    ext = schedule({ jobs: [{ name: 'job', every: '1m', run: () => undefined, ...job } as JobDefinition], ...rest });
    log = useLog(ext);
    if (started) ext.start();
}

const minutes = (n: number) => jest.advanceTimersByTimeAsync(n * 60_000);
const seconds = (n: number) => jest.advanceTimersByTimeAsync(n * 1000);
const NOW = new Date('2026-12-24T00:00:00Z');

beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
});
afterEach(async () => {
    void ext.stop(0);
    await seconds(1);
    jest.useRealTimers();
});

describe('overlap', () => {
    test('a run is skipped, with a warning, while the previous one has not ended', async () => {
        const job = controlledRun();
        boot({ run: job.run });
        await minutes(1);
        expect(job.runs).toHaveLength(1);
        expect(log.at('Warn')).toEqual([]);

        await minutes(1);
        expect(job.runs).toHaveLength(1);
        expect(log.at('Warn')).toEqual([expect.stringMatching(/job.*skipped/)]);

        job.runs[0].finish();
        await minutes(1);
        expect(job.runs).toHaveLength(2);
    });

    const never = () => new Promise<never>(() => undefined);
    test.each<[string, Partial<JobDefinition>, LockHook]>([
        ['waiting for its lock', {}, never],
        ['running', { run: never }, () => true],
        ['giving its lock back', {}, () => never],
    ])('the warning tells what the previous run is doing: %s', async (doing, job, lock) => {
        boot(job, { lock });
        void ext.trigger('job');
        await seconds(0);
        await ext.trigger('job');
        expect(log.at('Warn')).toEqual([expect.stringMatching(new RegExp(`job: skipped.* 2026-12-24T00:00:00.000Z .*${doing}$`))]);
    });

    test("overlap: 'allow' starts it anyway", async () => {
        const job = controlledRun();
        boot({ run: job.run, overlap: 'allow' });
        await minutes(2);
        expect(job.runs).toHaveLength(2);
        expect(log.at('Warn')).toEqual([]);
        job.runs.forEach((r) => r.finish());
    });

    test('a long run of one job does not hold up another', async () => {
        const long = controlledRun();
        const other = recordedRun();
        ext = schedule({
            jobs: [
                { name: 'long', every: '1m', run: long.run },
                { name: 'other', every: '1m', run: other.run },
            ],
        });
        ext.start();
        await minutes(3);
        expect(other.runs).toHaveLength(3);
        long.runs[0].finish();
    });
});

describe('a failing job', () => {
    test.each<[string, () => unknown, RegExp]>([
        ['rejects', async () => Promise.reject(new Error('no database')), /no database/],
        ['throws before returning a promise', () => { throw new Error('no database'); }, /no database/],
        ['rejects with text', () => Promise.reject('no database'), /no database/],
        ['rejects with nothing', () => Promise.reject(), /undefined/],
        ['rejects with something that has no text form', () => Promise.reject(Object.create(null)), /./],
    ])('that %s is logged and runs again next time', async (_label, fail, message) => {
        let runs = 0;
        boot({ run: () => (runs++, fail()) });
        await minutes(1);
        expect(runs).toBe(1);
        const [line] = log.lines.filter((l) => l.level === 'Error');
        expect(line.message).toMatch(/job.*failed/);
        expect(line.meta.error).toBeInstanceOf(Error);
        expect(line.meta.error.message).toMatch(message);

        await minutes(1);
        expect(runs).toBe(2);
    });

    // The framework's logger prints of an error only name, message, stack and enumerable fields.
    test.each<[string, Error, RegExp[]]>([
        [
            'its cause, and the cause of that',
            new Error('export failed', { cause: new Error('fetch failed', { cause: new Error('ECONNREFUSED') }) }),
            [/export failed/, /fetch failed/, /ECONNREFUSED/],
        ],
        [
            'the errors of an AggregateError',
            new AggregateError([new Error('mail 3'), new Error('mail 7', { cause: 'mailbox full' })], '2 mails failed'),
            [/2 mails failed/, /mail 3/, /mail 7/, /mailbox full/],
        ],
        [
            'the reason of many failures of one kind',
            new AggregateError(Array.from({ length: 50 }, () => new Error('fetch failed', { cause: new Error('ECONNREFUSED') }))),
            [/fetch failed/, /ECONNREFUSED/],
        ],
    ])('is logged with %s: the log may be all there is', async (_label, error, texts) => {
        boot({ run: () => Promise.reject(error) });
        await minutes(1);
        const { meta } = log.lines.find((l) => l.level === 'Error')!;
        expect(meta.error).toBe(error);
        for (const text of texts) expect(printed(meta)).toMatch(text);
    });

    test('is logged without going round in circles, or filling the log with thousands of causes', async () => {
        const circular = new Error('a');
        circular.cause = new Error('b', { cause: circular });
        const many = new AggregateError(Array.from({ length: 5000 }, () => new Error('mail failed')));
        const errors = [circular, many];
        boot({ run: () => Promise.reject(errors.shift()) });
        await minutes(2);
        const [first, second] = log.lines.filter((l) => l.level === 'Error');
        expect(first.meta).toEqual({ error: circular, causes: [circular.cause] });
        expect(second.meta.causes).toHaveLength(10);
    });

    // The logger masks fields such as `token`. It cannot do that inside a text, and status() may be shown on a page.
    test.each([
        ['no message', { status: 401, token: 'hunter2' }, '[Object], status 401'],
        ['a message', { message: 'unauthorized', token: 'hunter2' }, 'unauthorized'],
    ])('that throws an object with %s has its fields in the log, not in the error text', async (_label, thrown, text) => {
        boot({ run: () => Promise.reject(thrown) });
        await expect(ext.trigger('job')).resolves.toMatchObject({ status: 'failed', error: { message: text } });
        expect(ext.status()[0].lastRun!.error).toBe(text);
        expect(log.lines.find((l) => l.level === 'Error')!.meta.causes).toEqual([thrown]);
    });

    test('that throws the response of a failed request, whose fields a logger does not see, is logged with its status', async () => {
        boot({ run: () => Promise.reject(new Response('busy', { status: 503, headers: { 'set-cookie': 'hunter2' } })) });
        await ext.trigger('job');
        expect(ext.status()[0].lastRun!.error).toMatch(/Response.*503/);
        expect(ext.status()[0].lastRun!.error).not.toMatch(/hunter2/);
    });

    const unreadable = () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
    };
    test.each<[string, () => unknown]>([
        ['an object whose message is not text', () => ({ message: Symbol('x') })],
        ['an object whose message has no text form', () => ({ message: Object.create(null) })],
        ['an error whose cause cannot be read', () => Object.defineProperty(new Error('x'), 'cause', { get() { throw new Error('no'); } })],
        ['something of which nothing can be read', unreadable],
        ['an error with such a cause', () => new Error('x', { cause: unreadable() })],
    ])('that throws %s ends like any other', async (_label, create) => {
        const release = jest.fn();
        boot({ run: () => { throw create(); } }, { lock: () => release });
        void ext.trigger('job');
        await seconds(0);
        expect(release).toHaveBeenCalledTimes(1);
        expect(log.at('Error')).toEqual([expect.stringMatching(/job.*failed/)]);
        expect(() => log.lines.forEach((l) => printed(l.meta))).not.toThrow();
        expect(ext.status()[0]).toMatchObject({ running: 0, lastRun: { status: 'failed', error: expect.any(String) } });
    });
});

describe('timeout', () => {
    test('aborts the signal and reports the run as timed out', async () => {
        const job = controlledRun();
        boot({ run: job.run, timeout: '5s' });
        const result = ext.trigger('job');
        await seconds(4.999);
        expect(job.runs[0].context.signal.aborted).toBe(false);
        await seconds(0.001);
        expect(job.runs[0].context.signal.aborted).toBe(true);
        expect(job.runs[0].context.signal.reason).toMatchObject({ name: 'TimeoutError' });
        await expect(result).resolves.toMatchObject({ status: 'timeout', durationMs: 5000, error: { name: 'TimeoutError' } });
        expect(log.at('Error')).toEqual([expect.stringMatching(/job.*timed out.*5000 ?ms$/)]);
        job.runs[0].finish();
    });

    test('of a run that got its lock is not blamed on the lock', async () => {
        const job = controlledRun();
        boot({ run: job.run, timeout: '5s' }, { lock: () => true });
        void ext.trigger('job');
        await seconds(5);
        expect(log.at('Error')).toEqual([expect.stringMatching(/job.*timed out.*5000 ?ms$/)]);
        job.runs[0].finish();
    });

    test('keeps the job from overlapping until the run has really ended', async () => {
        const job = controlledRun();
        boot({ run: job.run, timeout: '5s' });
        await minutes(1);
        await seconds(30); // long past the timeout
        await expect(ext.trigger('job')).resolves.toEqual({ status: 'skipped', reason: 'overlap' });
        await minutes(1);
        expect(job.runs).toHaveLength(1);

        job.runs[0].finish();
        await minutes(1);
        expect(job.runs).toHaveLength(2);
        job.runs[1].finish();
    });

    test('leaves a run alone that ended in time', async () => {
        const job = controlledRun();
        boot({ run: job.run, timeout: '5s' });
        const result = ext.trigger('job');
        await seconds(3);
        job.runs[0].finish();
        await expect(result).resolves.toEqual({ status: 'success', durationMs: 3000 });
        await seconds(10);
        expect(job.runs[0].context.signal.aborted).toBe(false);
        expect(log.at('Error')).toEqual([]);
    });

    test('leaves no timer behind when the run ends in time: it would keep the process alive', async () => {
        boot({ timeout: '1h' }, { started: false });
        await expect(ext.trigger('job')).resolves.toMatchObject({ status: 'success' });
        expect(jest.getTimerCount()).toBe(0);
    });

    test.each<[string, (signal: AbortSignal) => unknown]>([
        ['the reason of the abort, as fetch does', (signal) => signal.reason],
        ['its own AbortError, as Node does', () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })],
    ])('is reported once when the job ends with %s', async (_label, errorOf) => {
        boot({
            timeout: '5s',
            run: ({ signal }) =>
                new Promise((_, reject) => signal.addEventListener('abort', () => reject(errorOf(signal)))),
        });
        await minutes(1);
        await seconds(6);
        expect(log.at('Error')).toHaveLength(1);
        expect(log.at('Warn')).toEqual([]);
        expect(ext.status()[0].running).toBe(0);
    });

    test('does not hide another error that comes after it', async () => {
        const job = controlledRun();
        boot({ run: job.run, timeout: '5s' });
        await minutes(1);
        await seconds(6);
        job.runs[0].fail(new Error('rollback failed'));
        await seconds(0);
        expect(log.lines.filter((l) => l.meta?.error?.message === 'rollback failed')).toHaveLength(1);
        expect(ext.status()[0].lastRun).toMatchObject({ status: 'timeout' });
    });
});

describe('runOnStart', () => {
    test('runs once at the start and then as scheduled', async () => {
        const job = recordedRun();
        boot({ run: job.run, runOnStart: true });
        await minutes(2);
        expect(job.runs.map((r) => [r.trigger, r.scheduledAt])).toEqual([
            ['start', '2026-12-24T00:00:00.000Z'],
            ['schedule', '2026-12-24T00:01:00.000Z'],
            ['schedule', '2026-12-24T00:02:00.000Z'],
        ]);
    });
});

describe('trigger()', () => {
    test('runs the job now and resolves to its result', async () => {
        const job = controlledRun();
        boot({ run: job.run });
        await seconds(10);
        const result = ext.trigger('job');
        await seconds(2);
        expect(job.runs[0].context).toMatchObject({ name: 'job', trigger: 'manual', scheduledAt: new Date('2026-12-24T00:00:10Z') });
        job.runs[0].finish();
        await expect(result).resolves.toEqual({ status: 'success', durationMs: 2000 });
    });

    test('measures the time of a run right although the clock is set meanwhile', async () => {
        const job = controlledRun();
        boot({ run: job.run });
        const result = ext.trigger('job');
        await seconds(2);
        jest.setSystemTime(new Date('2026-12-23T12:00:00Z'));
        job.runs[0].finish();
        await expect(result).resolves.toEqual({ status: 'success', durationMs: 2000 });
    });

    test('does not move the schedule', async () => {
        const job = recordedRun();
        boot({ run: job.run });
        await seconds(30);
        await ext.trigger('job');
        await seconds(30);
        expect(job.runs.map((r) => r.trigger)).toEqual(['manual', 'schedule']);
    });

    test('resolves, not rejects, when the job fails', async () => {
        const error = new Error('no database');
        boot({ run: () => Promise.reject(error) });
        await expect(ext.trigger('job')).resolves.toEqual({ status: 'failed', durationMs: 0, error });
    });

    test('is skipped while the job is running', async () => {
        const job = controlledRun();
        boot({ run: job.run });
        void ext.trigger('job');
        await expect(ext.trigger('job')).resolves.toEqual({ status: 'skipped', reason: 'overlap' });
        job.runs[0].finish();
    });

    test('can be called again as soon as the last run was awaited', async () => {
        boot({}, { lock: () => () => new Promise((resolve) => setTimeout(resolve, 1000)) });
        const first = ext.trigger('job');
        await seconds(1);
        await expect(first).resolves.toMatchObject({ status: 'success' });
        const second = ext.trigger('job');
        await seconds(1);
        await expect(second).resolves.toMatchObject({ status: 'success' });
    });

    test('from inside the job itself is skipped instead of starting it over and over', async () => {
        let inner: unknown;
        boot({ run: async () => { inner = await ext.trigger('job'); } });
        await expect(ext.trigger('job')).resolves.toMatchObject({ status: 'success' });
        expect(inner).toEqual({ status: 'skipped', reason: 'overlap' });
    });

    test('rejects for an unknown name and lists the known ones', async () => {
        boot({});
        await expect(ext.trigger('jbo')).rejects.toThrow(/jbo.*job/);
    });

    test.each([
        ['before the start', { started: false }],
        ['when the timers are disabled', { enabled: false }],
    ])('works %s', async (_label, options) => {
        const job = recordedRun();
        boot({ run: job.run }, options);
        await expect(ext.trigger('job')).resolves.toMatchObject({ status: 'success' });
        expect(job.runs).toHaveLength(1);
    });
});

describe('the lock hook', () => {
    test('is asked before each run and told which run it is', async () => {
        const requests: LockRequest[] = [];
        const job = recordedRun();
        boot({ run: job.run, runOnStart: true }, { lock: (request) => (requests.push(request), true) });
        await minutes(1);
        await ext.trigger('job');
        expect(requests.map((r) => [r.name, r.trigger, r.scheduledAt.toISOString()])).toEqual([
            ['job', 'start', '2026-12-24T00:00:00.000Z'],
            ['job', 'schedule', '2026-12-24T00:01:00.000Z'],
            ['job', 'manual', '2026-12-24T00:01:00.000Z'],
        ]);
        expect(job.runs).toHaveLength(3);
    });

    test('keeps the job from running by returning false, without noise in the log', async () => {
        const job = recordedRun();
        boot({ run: job.run }, { lock: async () => false });
        await expect(ext.trigger('job')).resolves.toEqual({ status: 'skipped', reason: 'locked' });
        await minutes(2);
        expect(job.runs).toEqual([]);
        expect(log.lines.filter((l) => l.level === 'Warn' || l.level === 'Error')).toEqual([]);
        expect(ext.status()[0]).toMatchObject({ running: 0, lastRun: null });
    });

    test.each<[string, () => Promise<void>]>([
        ['succeeds', async () => undefined],
        ['fails', () => Promise.reject(new Error('no database'))],
    ])('gets its release function called after a run that %s', async (_label, end) => {
        const events: string[] = [];
        boot(
            { run: async () => { events.push('run'); await end().finally(() => events.push('ended')); } },
            { lock: () => (events.push('lock'), () => events.push('release')) },
        );
        await ext.trigger('job');
        await seconds(0);
        expect(events).toEqual(['lock', 'run', 'ended', 'release']);
    });

    test('that throws keeps the job from running and is reported as a failure', async () => {
        const job = recordedRun();
        const error = new Error('redis is down');
        boot({ run: job.run }, { lock: () => Promise.reject(error) });
        await expect(ext.trigger('job')).resolves.toEqual({ status: 'failed', durationMs: 0, error });
        expect(job.runs).toEqual([]);
        expect(log.lines.filter((l) => l.level === 'Error')).toEqual([
            { level: 'Error', message: expect.stringMatching(/job.*lock/), meta: { error } },
        ]);
    });

    // e.g. a forgotten `return`, Redis answering 'OK' or null, or the lock object of a library, which holds its client
    test.each([
        [undefined, 'undefined'],
        [null, 'null'],
        ['OK', "'OK'"],
        [{ client: { password: 'hunter2' } }, '[Object]'],
    ])('must answer clearly: %p is a failure, not a yes or no', async (answer, shown) => {
        const job = recordedRun();
        boot({ run: job.run }, { lock: (() => answer) as unknown as LockHook });
        const result = await ext.trigger('job');
        expect(result).toMatchObject({ status: 'failed', error: { message: expect.stringMatching(/lock hook must return/) } });
        expect((result as { error: Error }).error.message.endsWith(`got ${shown}`)).toBe(true);
        expect(job.runs).toEqual([]);
    });

    test('whose release fails does not change the result', async () => {
        const error = new Error('redis is down');
        boot({}, { lock: () => () => Promise.reject(error) });
        await expect(ext.trigger('job')).resolves.toMatchObject({ status: 'success' });
        await seconds(0);
        expect(log.lines.filter((l) => l.level === 'Error')).toEqual([
            { level: 'Error', message: expect.stringMatching(/job.*release/), meta: { error } },
        ]);
        expect(ext.status()[0].running).toBe(0);
    });

    test('whose release takes longer than the timeout is reported: it blocks the job', async () => {
        boot({ timeout: '5s' }, { lock: () => () => new Promise(() => undefined) });
        const result = ext.trigger('job');
        await seconds(5);
        await expect(result).resolves.toMatchObject({ status: 'success' });
        expect(log.at('Error')).toEqual([expect.stringMatching(/job.*5000 ?ms.*lock/)]);
        expect(ext.status()[0]).toMatchObject({ running: 1, lastRun: { status: 'success' } });
    });

    test('of a job wins over the shared one, and false means none', async () => {
        const shared = jest.fn(() => false);
        const own = jest.fn(() => true);
        ext = schedule({
            lock: shared,
            jobs: [
                { name: 'own', every: '1m', lock: own, run: () => undefined },
                { name: 'none', every: '1m', lock: false, run: () => undefined },
            ],
        });
        await expect(ext.trigger('own')).resolves.toMatchObject({ status: 'success' });
        await expect(ext.trigger('none')).resolves.toMatchObject({ status: 'success' });
        expect(own).toHaveBeenCalledTimes(1);
        expect(shared).not.toHaveBeenCalled();
    });

    test('is not asked again while the job waits for its answer', async () => {
        const lock = jest.fn(() => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 5000)));
        const job = recordedRun();
        boot({ run: job.run }, { lock });
        const first = ext.trigger('job');
        await expect(ext.trigger('job')).resolves.toEqual({ status: 'skipped', reason: 'overlap' });
        await seconds(5);
        await expect(first).resolves.toMatchObject({ status: 'success' });
        expect(lock).toHaveBeenCalledTimes(1);
        expect(job.runs).toHaveLength(1);
    });

    test('that answers after the timeout no longer starts the job, and gets the lock back', async () => {
        const release = jest.fn();
        let grant!: (release: () => void) => void;
        const signals: AbortSignal[] = [];
        const job = recordedRun();
        boot(
            { run: job.run, timeout: '5s' },
            { lock: ({ signal }) => (signals.push(signal), new Promise((resolve) => { grant = resolve; })) },
        );
        const result = ext.trigger('job');
        await seconds(5);
        await expect(result).resolves.toMatchObject({ status: 'timeout' });
        expect(log.at('Error')).toEqual([expect.stringMatching(/job.*timed out.*lock/)]);
        expect(signals[0].aborted).toBe(true);
        expect(ext.status()[0].running).toBe(1);

        grant(release);
        await seconds(0);
        expect(job.runs).toEqual([]);
        expect(release).toHaveBeenCalledTimes(1);
        expect(ext.status()[0].running).toBe(0);
    });

    test('stays held by a timed-out run until that run has really ended', async () => {
        const release = jest.fn();
        const job = controlledRun();
        boot({ run: job.run, timeout: '5s' }, { lock: () => release });
        void ext.trigger('job');
        await seconds(20);
        expect(release).not.toHaveBeenCalled();
        job.runs[0].finish();
        await seconds(0);
        expect(release).toHaveBeenCalledTimes(1);
    });
});

test('a job gets the framework logger and is not told to stop while the scheduler runs', async () => {
    let context!: JobContext;
    boot({ run: (c) => { context = c; } });
    await ext.trigger('job');
    expect(context.log).toBe(log);
    expect(context.isStopping()).toBe(false);
});

test('a job run by a script, where the framework hands over no logger, logs to the console', async () => {
    const lines: string[] = [];
    for (const method of ['debug', 'info', 'warn', 'error'] as const) {
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(`${method} ${args[0]}`));
    }
    const run = ({ log }: JobContext) => { log.Debug('1'); log.Info('2'); log.Warn('3'); log.Error('4'); };
    ext = schedule({ jobs: [{ name: 'job', every: '1m', run }] });
    const result = await ext.trigger('job');
    jest.restoreAllMocks();
    expect(result).toMatchObject({ status: 'success' });
    expect(lines).toEqual(expect.arrayContaining(['debug 1', 'info 2', 'warn 3', 'error 4']));
});

test('a job may be an instance of a class that uses its own fields', async () => {
    class Greeter {
        name = 'job';
        every = '1m' as const;
        greeted: string[] = [];
        run({ trigger }: JobContext) {
            this.greeted.push(trigger);
        }
    }
    const greeter = new Greeter();
    ext = schedule({ jobs: [greeter] });
    useLog(ext);
    await expect(ext.trigger('job')).resolves.toMatchObject({ status: 'success' });
    expect(greeter.greeted).toEqual(['manual']);
});

test('the log says "started" only for runs that got the lock', async () => {
    let free = false;
    boot({}, { lock: () => free });
    await ext.trigger('job');
    expect(log.at('Debug').filter((m) => /started/.test(m))).toEqual([]);
    free = true;
    await ext.trigger('job');
    expect(log.at('Debug').filter((m) => /started/.test(m))).toHaveLength(1);
});

describe('status()', () => {
    test('describes every job in order, before the start too', () => {
        ext = schedule({
            timezone: 'Asia/Seoul',
            jobs: [
                { name: 'nightly', cron: '0 3 * * *', run: () => undefined },
                { name: 'often', every: '10m', run: () => undefined },
            ],
        });
        expect(ext.status()).toEqual([
            { name: 'nightly', schedule: '0 3 * * *', timezone: 'Asia/Seoul', nextRunAt: null, running: 0, runningSince: null, lastRun: null },
            { name: 'often', schedule: 'every 10m', timezone: null, nextRunAt: null, running: 0, runningSince: null, lastRun: null },
        ]);
    });

    test('shows when a job runs next and since when it is running', async () => {
        const job = controlledRun();
        boot({ run: job.run });
        expect(ext.status()[0].nextRunAt).toEqual(new Date('2026-12-24T00:01:00Z'));
        await minutes(1.5);
        expect(ext.status()[0]).toMatchObject({
            nextRunAt: new Date('2026-12-24T00:02:00Z'),
            running: 1,
            runningSince: new Date('2026-12-24T00:01:00Z'),
            lastRun: null,
        });
        job.runs[0].finish();
        await seconds(0);
        expect(ext.status()[0]).toMatchObject({ running: 0, runningSince: null });
    });

    test('counts runs that overlap, and since when the oldest is running', async () => {
        const job = controlledRun();
        boot({ run: job.run, overlap: 'allow' });
        await minutes(3);
        job.runs[0].finish();
        await seconds(0);
        expect(ext.status()[0]).toMatchObject({ running: 2, runningSince: new Date('2026-12-24T00:02:00Z') });
        job.runs.forEach((r) => r.finish());
    });

    test('names the time zone of the process for cron jobs without one', () => {
        ext = schedule({ jobs: [{ name: 'a', cron: '0 3 * * *', run: () => undefined }] });
        expect(ext.status()[0].timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    });

    test('shows the last result, with the error as text', async () => {
        const job = controlledRun();
        boot({ run: job.run });
        await minutes(1);
        await seconds(2);
        job.runs[0].fail(new Error('no database'));
        await seconds(0);
        expect(ext.status()[0].lastRun).toEqual({
            status: 'failed',
            trigger: 'schedule',
            scheduledAt: new Date('2026-12-24T00:01:00Z'),
            startedAt: new Date('2026-12-24T00:01:00Z'),
            durationMs: 2000,
            error: 'no database',
        });
        const second = ext.trigger('job');
        await seconds(0);
        job.runs[1].finish();
        await second;
        expect(ext.status()[0].lastRun).toMatchObject({ status: 'success', trigger: 'manual', error: null });
    });

    test('and the hooks hand out copies of dates: changing one changes nothing else', async () => {
        const job = recordedRun();
        boot(
            { run: (c) => { job.run(c); c.scheduledAt.setFullYear(2000); } },
            { lock: ({ scheduledAt }) => (scheduledAt.setFullYear(2000), true) },
        );
        ext.status()[0].nextRunAt!.setFullYear(2000);
        expect(ext.status()[0].nextRunAt).toEqual(new Date('2026-12-24T00:01:00Z'));
        await minutes(1);
        expect(job.times()).toEqual(['2026-12-24T00:01:00.000Z']);
        ext.status()[0].lastRun!.scheduledAt.setFullYear(2000);
        expect(ext.status()[0].lastRun!.scheduledAt).toEqual(new Date('2026-12-24T00:01:00Z'));
    });
});
