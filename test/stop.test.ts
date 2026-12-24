import { schedule } from '../src';
import type { JobDefinition, LockHook, ScheduleExtension } from '../src';
import { controlledRun, recordedRun, recordingLog, useLog } from './helpers';

let ext: ScheduleExtension;
let log: ReturnType<typeof recordingLog>;

function boot(job: Partial<JobDefinition>, lock?: LockHook): void {
    ext = schedule({ lock, jobs: [{ name: 'job', every: '1m', run: () => undefined, ...job } as JobDefinition] });
    log = useLog(ext);
    ext.start();
}

const seconds = (n: number) => jest.advanceTimersByTimeAsync(n * 1000);

/** Follow a promise without waiting for it: `state.value` stays undefined until it resolves. */
function watch<T>(promise: Promise<T>): { value?: T } {
    const state: { value?: T } = {};
    void promise.then((value) => (state.value = value));
    return state;
}

const { SHUTDOWN_DRAIN_MS } = process.env;

beforeEach(() => {
    delete process.env.SHUTDOWN_DRAIN_MS;
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-24T00:00:00Z'));
});
afterEach(async () => {
    void ext.stop(0);
    await seconds(1);
    expect(jest.getTimerCount()).toBe(0); // a leftover timer would keep the process from ending
    jest.useRealTimers();
    if (SHUTDOWN_DRAIN_MS === undefined) delete process.env.SHUTDOWN_DRAIN_MS;
    else process.env.SHUTDOWN_DRAIN_MS = SHUTDOWN_DRAIN_MS;
});

test('with nothing running, stop() is done at once and no run follows', async () => {
    const job = recordedRun();
    boot({ run: job.run });
    await seconds(60);
    await expect(ext.stop()).resolves.toBe(true);
    expect(ext.status()[0].nextRunAt).toBeNull();
    await seconds(300);
    expect(job.runs).toHaveLength(1);
});

test('stop() before start() is fine', async () => {
    ext = schedule({ jobs: [] });
    await expect(ext.stop()).resolves.toBe(true);
});

test('a running job is told, gets to finish, and is not aborted', async () => {
    const job = controlledRun();
    boot({ run: job.run });
    await seconds(60);
    const [{ context, finish }] = job.runs;
    const stopped = watch(ext.stop(10_000));
    expect(context.isStopping()).toBe(true);
    await seconds(9);
    expect(stopped.value).toBeUndefined();
    expect(context.signal.aborted).toBe(false);

    finish();
    await seconds(0);
    expect(stopped.value).toBe(true);
    expect(context.signal.aborted).toBe(false);
    expect(ext.status()[0].lastRun).toMatchObject({ status: 'success' });
});

test('a job that is still running after the grace is aborted, and stop() is done when it has ended', async () => {
    boot({
        run: ({ signal }) =>
            new Promise<void>((resolve) => signal.addEventListener('abort', () => setTimeout(resolve, 200))),
    });
    const result = watch(ext.trigger('job'));
    await seconds(0);
    const stopped = watch(ext.stop(10_000));
    await seconds(10);
    expect(result.value).toMatchObject({ status: 'aborted', durationMs: 10_000, error: { name: 'AbortError' } });
    expect(stopped.value).toBeUndefined();
    await seconds(0.2);
    expect(stopped.value).toBe(false);
    expect(ext.status()[0]).toMatchObject({ running: 0, lastRun: { status: 'aborted' } });
});

test('a job that ignores the abort is given up on after one more second, by name', async () => {
    const job = controlledRun();
    boot({ run: job.run });
    await seconds(60);
    const stopped = watch(ext.stop(10_000));
    await seconds(10.999);
    expect(stopped.value).toBeUndefined();
    await seconds(0.001);
    expect(stopped.value).toBe(false);
    expect(log.at('Warn').pop()).toMatch(/not ended: job \(running\)/);
    job.runs[0].finish();
});

test('a lock that is not given back does not hold up stop() for ever, and is named', async () => {
    boot({}, () => () => new Promise(() => undefined));
    await seconds(60);
    const stopped = watch(ext.stop(10_000));
    await seconds(11);
    expect(stopped.value).toBe(false);
    expect(log.at('Warn')).toEqual([expect.stringMatching(/not ended: job \(giving its lock back\)/)]);
});

test('the timeout of a job that was given up on does not keep the process alive', async () => {
    const job = controlledRun();
    boot({ run: job.run, timeout: '10m' });
    await seconds(60);
    const stopped = ext.stop(0);
    await seconds(2);
    await expect(stopped).resolves.toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    job.runs[0].finish();
});

describe('with several jobs running', () => {
    const a = controlledRun();
    const b = controlledRun();
    beforeEach(async () => {
        ext = schedule({
            jobs: [
                { name: 'a', every: '1m', run: a.run },
                { name: 'b', every: '1m', run: b.run },
            ],
        });
        log = useLog(ext);
        ext.start();
        await seconds(60);
    });

    test('all are waited for, not just the first to finish', async () => {
        const stopped = watch(ext.stop(10_000));
        a.runs.pop()!.finish();
        await seconds(1);
        expect(stopped.value).toBeUndefined();
        b.runs.pop()!.finish();
        await seconds(0);
        expect(stopped.value).toBe(true);
    });

    test('all are aborted after the grace, each with a warning', async () => {
        void ext.stop(10_000);
        await seconds(10);
        expect(log.at('Warn')).toEqual([expect.stringMatching(/ a: aborted/), expect.stringMatching(/ b: aborted/)]);
        for (const job of [a, b]) {
            const { context, finish } = job.runs.pop()!;
            expect(context.signal.aborted).toBe(true);
            finish();
        }
    });
});

test('the lock is given back before stop() is done, because that may need the database', async () => {
    let released = false;
    boot({}, () => () => new Promise<void>((resolve) => setTimeout(() => { released = true; resolve(); }, 3000)));
    void ext.trigger('job');
    await seconds(0);
    const stopped = watch(ext.stop(10_000));
    await seconds(2.999);
    expect(stopped.value).toBeUndefined();
    await seconds(0.001);
    expect(released).toBe(true);
    expect(stopped.value).toBe(true);
});

test('a run that was asked for in time still happens: its lock may be a claim nobody else can make', async () => {
    const job = recordedRun();
    boot({ run: job.run }, () => new Promise((resolve) => setTimeout(() => resolve(true), 1000)));
    void ext.trigger('job');
    await seconds(0);
    const stopped = watch(ext.stop(10_000));
    await seconds(1);
    expect(job.runs).toHaveLength(1);
    expect(stopped.value).toBe(true);
});

test('trigger() is skipped from the moment stop() is called', async () => {
    const job = recordedRun();
    boot({ run: job.run });
    void ext.stop();
    await expect(ext.trigger('job')).resolves.toEqual({ status: 'skipped', reason: 'stopped' });
    expect(job.runs).toEqual([]);
});

test('calling stop() twice, as SIGINT after SIGTERM does, waits once', async () => {
    const job = controlledRun();
    boot({ run: job.run });
    await seconds(60);
    const first = ext.stop(10_000);
    expect(ext.stop(0)).toBe(first);
    await seconds(1);
    expect(job.runs[0].context.signal.aborted).toBe(false);
    job.runs[0].finish();
    await expect(first).resolves.toBe(true);
});

test.each<[string, (stop: () => void) => Parameters<typeof boot>]>([
    ['a job', (stop) => [{ run: () => (stop(), new Promise((resolve) => setTimeout(resolve, 1000))) }]],
    // e.g. when it finds out that Redis is gone; it is called without any await in between
    ['a lock hook', (stop) => [{}, () => (stop(), new Promise((resolve) => setTimeout(() => resolve(false), 1000)))]],
])('%s may call stop() itself, which waits for that run too', async (_label, jobAndLock) => {
    let stopped!: { value?: boolean };
    boot(...jobAndLock(() => { stopped = watch(ext.stop(10_000)); }));
    void ext.trigger('job');
    await seconds(0.999);
    expect(stopped.value).toBeUndefined();
    await seconds(0.001);
    expect(stopped.value).toBe(true);
});

test('start() after stop() schedules again and stop() works again', async () => {
    const job = controlledRun();
    boot({ run: job.run });
    await ext.stop();
    ext.start();
    await seconds(60);
    expect(job.runs).toHaveLength(1);
    expect(job.runs[0].context.isStopping()).toBe(false);
    const stopped = watch(ext.stop(5000));
    await seconds(4);
    expect(stopped.value).toBeUndefined();
    job.runs[0].finish();
    await seconds(0);
    expect(stopped.value).toBe(true);
});

test('start() while stop() is still waiting calls the abort off', async () => {
    const job = controlledRun();
    boot({ run: job.run });
    await seconds(60);
    const stopped = watch(ext.stop(10_000));
    await seconds(5);
    ext.start();
    await seconds(20);
    expect(job.runs[0].context.isStopping()).toBe(false);
    expect(job.runs[0].context.signal.aborted).toBe(false);
    expect(stopped.value).toBe(false);
    job.runs[0].finish();
});

test('and a stop() after that start() gives the whole grace again', async () => {
    const job = controlledRun();
    boot({ run: job.run });
    await seconds(60);
    void ext.stop(10_000);
    await seconds(5);
    ext.start();
    void ext.stop(30_000);
    await seconds(29);
    expect(job.runs[0].context.signal.aborted).toBe(false);
    await seconds(1);
    expect(job.runs[0].context.signal.aborted).toBe(true);
    job.runs[0].finish();
});

describe('the grace', () => {
    /** Seconds until a job that never ends is aborted. */
    async function graceOf(stop: () => unknown): Promise<number> {
        const job = controlledRun();
        boot({ run: job.run });
        await seconds(60);
        void stop();
        for (let waited = 0; waited <= 60; waited++) {
            if (job.runs[0].context.signal.aborted) {
                job.runs[0].finish();
                return waited;
            }
            await seconds(1);
        }
        job.runs[0].finish();
        return Infinity;
    }

    test.each([
        [undefined, 25],
        ['3000', 3],
        [' 4000 ', 4],
        ['', 25],
        ['5s', 25],
        ['-1', 25],
        ['1500.5', 25],
    ])('defaults to that of Core.drain(): SHUTDOWN_DRAIN_MS=%p gives %p s', async (value, expected) => {
        if (value !== undefined) process.env.SHUTDOWN_DRAIN_MS = value;
        await expect(graceOf(() => ext.stop())).resolves.toBe(expected);
    });

    test.each([
        ['a number wins over the variable', 7000, 7],
        ['not a number, e.g. from an unset variable', NaN, 3],
        ['a signal name, from process.on("SIGTERM", ext.stop)', 'SIGTERM', 3],
        ['a negative number', -1, 3],
        ['no limit', Infinity, Infinity],
    ])('given as %s', async (_label, value, expected) => {
        process.env.SHUTDOWN_DRAIN_MS = '3000';
        await expect(graceOf(() => ext.stop(value as number))).resolves.toBe(expected);
    });
});
