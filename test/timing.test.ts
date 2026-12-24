import { schedule } from '../src';
import type { ScheduleExtension } from '../src';
import { recordedRun } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let ext: ScheduleExtension | undefined;
const startAt = (now: string, options: Parameters<typeof schedule>[0]): ScheduleExtension => {
    jest.setSystemTime(new Date(now));
    ext = schedule(options);
    ext.start();
    return ext;
};

/** Time goes by on both clocks, but no timer gets a chance to fire. */
function passTimeWithoutTimers(ms: number): void {
    const now = performance.now.bind(performance);
    jest.spyOn(performance, 'now').mockImplementation(() => now() + ms);
    jest.setSystemTime(Date.now() + ms);
}

beforeEach(() => jest.useFakeTimers());
afterEach(async () => {
    await ext?.stop(0);
    ext = undefined;
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe('cron jobs', () => {
    test('run at their time in the given time zone', async () => {
        const job = recordedRun();
        const { status } = startAt('2026-12-24T17:00:00Z', {
            timezone: 'Asia/Seoul',
            jobs: [{ name: 'a', cron: '0 3 * * *', run: job.run }],
        });
        expect(status()[0].nextRunAt).toEqual(new Date('2026-12-24T18:00:00Z'));

        await jest.advanceTimersByTimeAsync(HOUR - 1);
        expect(job.runs).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(job.runs).toEqual([
            { at: '2026-12-24T18:00:00.000Z', scheduledAt: '2026-12-24T18:00:00.000Z', trigger: 'schedule' },
        ]);
        expect(status()[0].nextRunAt).toEqual(new Date('2026-12-25T18:00:00Z'));

        await jest.advanceTimersByTimeAsync(2 * DAY);
        expect(job.times()).toEqual(['2026-12-24T18:00:00.000Z', '2026-12-25T18:00:00.000Z', '2026-12-26T18:00:00.000Z']);
    });

    test("a job's own time zone wins", async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:00:00Z', {
            timezone: 'Asia/Seoul',
            jobs: [{ name: 'a', cron: '0 3 * * *', timezone: 'America/New_York', run: job.run }],
        });
        await jest.advanceTimersByTimeAsync(DAY);
        expect(job.times()).toEqual(['2026-12-24T08:00:00.000Z']);
    });

    test('with seconds run at those seconds', async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:00:05Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '*/20 * * * * *', run: job.run }] });
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.times()).toEqual(['2026-12-24T00:00:20.000Z', '2026-12-24T00:00:40.000Z', '2026-12-24T00:01:00.000Z']);
    });

    // setTimeout holds at most 24.8 days; longer delays fire at once.
    test('months away wait until then', async () => {
        const job = recordedRun();
        startAt('2026-01-02T00:00:00Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 0 1 4 *', run: job.run }] });
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.runs).toEqual([]);
        passTimeWithoutTimers(89 * DAY - 2 * 60_000);
        await jest.advanceTimersByTimeAsync(60_000 - 1);
        expect(job.runs).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(job.times()).toEqual(['2026-04-01T00:00:00.000Z']);
    });

    test('run once in the night that skips their time, and once in the night that repeats it', async () => {
        const spring = recordedRun();
        startAt('2027-03-14T00:00:00-05:00', {
            timezone: 'America/New_York',
            jobs: [{ name: 'spring', cron: '30 2 * * *', run: spring.run }],
        });
        await jest.advanceTimersByTimeAsync(20 * HOUR);
        expect(spring.times()).toEqual(['2027-03-14T07:00:00.000Z']);
        await ext!.stop(0);

        const autumn = recordedRun();
        startAt('2026-11-01T00:00:00-04:00', {
            timezone: 'America/New_York',
            jobs: [{ name: 'autumn', cron: '30 1 * * *', run: autumn.run }],
        });
        await jest.advanceTimersByTimeAsync(20 * HOUR);
        expect(autumn.times()).toEqual(['2026-11-01T05:30:00.000Z']);
    });

    test('with several times a day neither lose nor repeat one of them on such days', async () => {
        const spring = recordedRun();
        startAt('2027-03-14T00:00:00-05:00', {
            timezone: 'America/New_York',
            jobs: [{ name: 'spring', cron: '30 2,14 * * *', run: spring.run }],
        });
        await jest.advanceTimersByTimeAsync(20 * HOUR);
        expect(spring.times()).toEqual(['2027-03-14T07:00:00.000Z', '2027-03-14T18:30:00.000Z']);
        await ext!.stop(0);

        const autumn = recordedRun();
        startAt('2026-11-01T00:00:00-04:00', {
            timezone: 'America/New_York',
            jobs: [{ name: 'autumn', cron: '30 1,13 * * *', run: autumn.run }],
        });
        await jest.advanceTimersByTimeAsync(20 * HOUR);
        expect(autumn.times()).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-01T18:30:00.000Z']);
    });

    test('that were missed while the machine slept run once, late, and then on time again', async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:30:00Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 * * * *', run: job.run }] });

        jest.setSystemTime(new Date('2026-12-24T05:10:00Z')); // the clock jumps, the timers did not run
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.runs).toHaveLength(1);
        expect(job.runs[0].scheduledAt).toBe('2026-12-24T01:00:00.000Z');

        await jest.advanceTimersByTimeAsync(HOUR);
        expect(job.times()).toEqual(['2026-12-24T01:00:00.000Z', '2026-12-24T06:00:00.000Z']);
    });

    test('do not run twice for one time when the clock is set back', async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:59:59Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 * * * *', run: job.run }] });
        await jest.advanceTimersByTimeAsync(1000);
        expect(job.times()).toEqual(['2026-12-24T01:00:00.000Z']);

        jest.setSystemTime(new Date('2026-12-24T00:59:50Z'));
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.times()).toEqual(['2026-12-24T01:00:00.000Z']);

        await jest.advanceTimersByTimeAsync(HOUR);
        expect(job.times()).toEqual(['2026-12-24T01:00:00.000Z', '2026-12-24T02:00:00.000Z']);
    });

    test('wait for their time when the clock is set back before it', async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:59:00Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 * * * *', run: job.run }] });
        jest.setSystemTime(new Date('2026-12-24T00:49:00Z'));
        await jest.advanceTimersByTimeAsync(5 * 60_000);
        expect(job.runs).toEqual([]);
        await jest.advanceTimersByTimeAsync(6 * 60_000);
        expect(job.runs).toEqual([
            { at: '2026-12-24T01:00:00.000Z', scheduledAt: '2026-12-24T01:00:00.000Z', trigger: 'schedule' },
        ]);
    });

    // A hardware clock that runs on local time is read as UTC until NTP corrects it.
    test.each([
        ['an hour', '2026-12-24T01:07:00Z'],
        ['nine hours', '2026-12-24T09:07:00Z'],
        ['a month', '2027-01-24T00:07:00Z'],
    ])('go on from the new time when a clock that was %s ahead is corrected', async (_label, wrong) => {
        const job = recordedRun();
        startAt(wrong, { timezone: 'UTC', jobs: [{ name: 'a', cron: '*/5 * * * *', run: job.run }] });
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        expect(job.runs).toHaveLength(2);

        jest.setSystemTime(new Date('2026-12-24T00:17:00Z'));
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        expect(job.times().slice(2)).toEqual(['2026-12-24T00:20:00.000Z', '2026-12-24T00:25:00.000Z']);
    });

    test('do not lose a time that the wrong clock had passed before the start', async () => {
        const job = recordedRun();
        startAt('2026-12-24T05:00:00Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 3 * * *', run: job.run }] });
        jest.setSystemTime(new Date('2026-12-23T20:00:00Z'));
        await jest.advanceTimersByTimeAsync(8 * HOUR);
        expect(job.times()).toEqual(['2026-12-24T03:00:00.000Z']);
    });

    test.each([
        ['nine hours', '2026-12-24T11:59:00Z'],
        ['a few seconds', '2026-12-24T03:00:05Z'],
    ])('do not lose a time that comes right after the clock was set back by %s', async (_label, start) => {
        const job = recordedRun();
        startAt(start, { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 3 * * *', run: job.run }] });
        await jest.advanceTimersByTimeAsync(1000);
        jest.setSystemTime(new Date('2026-12-24T02:59:50Z'));
        await jest.advanceTimersByTimeAsync(30_000); // it takes that long to notice, but no longer
        expect(job.times()).toEqual(['2026-12-24T03:00:00.000Z']);
    });

    // It compares two clocks, and those never agree to the millisecond.
    test('do not take a few milliseconds for a correction', async () => {
        const job = recordedRun();
        startAt('2026-12-24T03:00:00.002Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 3 * * *', run: job.run }] });
        jest.setSystemTime(Date.now() - 5);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.times()).toEqual([]);
    });

    test.each([
        ['an hour', '2026-12-24T02:30:00Z'],
        ['nine hours', '2026-12-23T18:30:00Z'],
    ])('do not repeat a daily run when the clock is set back by %s', async (_label, corrected) => {
        const job = recordedRun();
        startAt('2026-12-24T02:59:00Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 3 * * *', run: job.run }] });
        await jest.advanceTimersByTimeAsync(31 * 60_000);
        jest.setSystemTime(new Date(corrected));
        await jest.advanceTimersByTimeAsync(33 * HOUR);
        expect(job.times()).toEqual(['2026-12-24T03:00:00.000Z', '2026-12-25T03:00:00.000Z']);
    });

    // After the last run of a week the next one is far away. That must not count as the pace of the job.
    test('go on from the new time after the last run of a week, too', async () => {
        const job = recordedRun();
        // Friday 17:00 by a clock that is two days ahead
        startAt('2026-12-25T16:59:00Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 9-17 * * MON-FRI', run: job.run }] });
        await jest.advanceTimersByTimeAsync(5 * 60_000);
        expect(job.times()).toEqual(['2026-12-25T17:00:00.000Z']);

        jest.setSystemTime(new Date('2026-12-23T17:04:00Z'));
        await jest.advanceTimersByTimeAsync(17 * HOUR);
        expect(job.times().slice(1)).toEqual(['2026-12-24T09:00:00.000Z', '2026-12-24T10:00:00.000Z']);
    });

    test('do not wait a month because the clock was a month ahead for a minute', async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:00:00Z', { timezone: 'UTC', jobs: [{ name: 'a', cron: '0 3 * * *', run: job.run }] });
        jest.setSystemTime(new Date('2027-01-24T00:00:00Z'));
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.times()).toEqual(['2026-12-24T03:00:00.000Z']); // nobody can tell yet that this is wrong

        jest.setSystemTime(new Date('2026-12-24T00:01:00Z'));
        await jest.advanceTimersByTimeAsync(2 * DAY);
        expect(job.times()).toEqual(['2026-12-24T03:00:00.000Z', '2026-12-25T03:00:00.000Z']);
    });
});

describe('interval jobs', () => {
    test('run one interval after the start and at every interval after that', async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:00:07Z', { jobs: [{ name: 'a', every: '10m', run: job.run }] });
        await jest.advanceTimersByTimeAsync(10 * 60_000 - 1);
        expect(job.runs).toEqual([]);
        await jest.advanceTimersByTimeAsync(20 * 60_000 + 1);
        expect(job.runs).toEqual([
            { at: '2026-12-24T00:10:07.000Z', scheduledAt: '2026-12-24T00:10:07.000Z', trigger: 'schedule' },
            { at: '2026-12-24T00:20:07.000Z', scheduledAt: '2026-12-24T00:20:07.000Z', trigger: 'schedule' },
            { at: '2026-12-24T00:30:07.000Z', scheduledAt: '2026-12-24T00:30:07.000Z', trigger: 'schedule' },
        ]);
    });

    test('longer than setTimeout can hold wait the whole interval', async () => {
        const job = recordedRun();
        startAt('2026-01-01T00:00:00Z', { jobs: [{ name: 'a', every: '30d', run: job.run }] });
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.runs).toEqual([]);
        passTimeWithoutTimers(30 * DAY - 2 * 60_000);
        await jest.advanceTimersByTimeAsync(60_000 - 1);
        expect(job.runs).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(job.times()).toEqual(['2026-01-31T00:00:00.000Z']);
    });

    test('keep going when the clock is set back, and tell the time by the new clock', async () => {
        const job = recordedRun();
        const { status } = startAt('2026-12-24T12:00:00Z', { jobs: [{ name: 'a', every: '1m', run: job.run }] });
        jest.setSystemTime(new Date('2026-12-24T06:00:00Z'));
        await jest.advanceTimersByTimeAsync(30_000);
        expect(status()[0].nextRunAt).toEqual(new Date('2026-12-24T06:01:00Z'));
        await jest.advanceTimersByTimeAsync(90_000);
        expect(job.times()).toEqual(['2026-12-24T06:01:00.000Z', '2026-12-24T06:02:00.000Z']);
    });

    test('that fell behind run once and stay on their grid', async () => {
        const job = recordedRun();
        startAt('2026-12-24T00:00:00Z', { jobs: [{ name: 'a', every: '10s', run: job.run }] });
        passTimeWithoutTimers(34_000); // something blocks the process
        await jest.advanceTimersByTimeAsync(10_000);
        expect(job.runs).toEqual([
            { at: '2026-12-24T00:00:44.000Z', scheduledAt: '2026-12-24T00:00:10.000Z', trigger: 'schedule' },
        ]);
        await jest.advanceTimersByTimeAsync(5_999);
        expect(job.runs).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(10_001);
        expect(job.times().slice(1)).toEqual(['2026-12-24T00:00:50.000Z', '2026-12-24T00:01:00.000Z']);
    });
});

test('nothing runs before start()', async () => {
    const job = recordedRun();
    jest.setSystemTime(new Date('2026-12-24T00:00:00Z'));
    ext = schedule({ jobs: [{ name: 'a', every: '1s', runOnStart: true, run: job.run }] });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(job.runs).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
});

test('start() twice does not double the runs', async () => {
    const job = recordedRun();
    startAt('2026-12-24T00:00:00Z', { jobs: [{ name: 'a', every: '1s', runOnStart: true, run: job.run }] }).start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(job.runs.map((r) => r.trigger)).toEqual(['start', 'schedule']);
});

test('enabled: false starts no timers and skips runOnStart', async () => {
    const job = recordedRun();
    startAt('2026-12-24T00:00:00Z', { enabled: false, jobs: [{ name: 'a', every: '1s', runOnStart: true, run: job.run }] });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(job.runs).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
});
