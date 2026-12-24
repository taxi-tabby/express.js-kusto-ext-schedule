import { schedule, defineJob } from '../src';

const run = () => undefined;
const define = (jobs: unknown, options: Record<string, unknown> = {}) => () => schedule({ jobs, ...options } as any);

describe('valid definitions', () => {
    test.each([
        ['5 fields', { cron: '0 3 * * *' }],
        ['6 fields with seconds', { cron: '*/10 * * * * *' }],
        ['a nickname', { cron: '@daily' }],
        ['names of months and days', { cron: '0 9 * JAN MON-FRI' }],
        ['29 February', { cron: '0 0 29 2 *' }],
        ['its own time zone', { cron: '0 3 * * *', timezone: 'America/New_York' }],
        ['an interval in ms', { every: 1000 }],
        ['an interval with a unit', { every: '1.5h' }],
        ['the longest interval', { every: '365d' }],
        ['the longest timeout', { every: '1h', timeout: '24d' }],
        ['a timeout below a second, with its unit', { every: '1h', timeout: '500ms' }],
        ['a timeout in ms', { every: '1h', timeout: 1000 }],
        ['every option', { every: '1d', timeout: '30s', overlap: 'allow', runOnStart: true, lock: false }],
    ])('accepts %s', (_label, job) => {
        expect(define([{ name: 'a', run, ...job }])).not.toThrow();
    });

    test('accepts no jobs at all', () => {
        expect(define([])).not.toThrow();
    });

    test('defineJob returns the job it was given', () => {
        const job = { name: 'a', every: '1m', run } as const;
        expect(defineJob(job)).toBe(job);
    });
});

test('mistakes that TypeScript finds: a line without one fails `npm run typecheck`', () => {
    // @ts-expect-error no schedule
    defineJob({ name: 'a', run });
    // @ts-expect-error two schedules
    defineJob({ name: 'a', run, cron: '0 3 * * *', every: '1m' });
    // @ts-expect-error an unknown unit
    defineJob({ name: 'a', run, every: '10 minutes' });
    // @ts-expect-error an unknown option
    defineJob({ name: 'a', run, cron: '0 3 * * *', timeZone: 'UTC' });
    // @ts-expect-error a time zone on an interval
    defineJob({ name: 'a', run, every: '1m', timezone: 'UTC' });
    // @ts-expect-error a method that the framework's logger does not have
    defineJob({ name: 'a', every: '1m', run: ({ log }) => log.info('done') });
    defineJob({ name: 'a', every: '1m', run: ({ log }) => (log.Debug('a'), log.Info('b'), log.Warn('c', {}), log.Error('d', {})) });
});

describe('invalid definitions refuse to boot', () => {
    const ok = { name: 'a', every: '1m', run };

    test.each<[string, unknown, RegExp]>([
        ['a missing name', { every: '1m', run }, /jobs\[0\].*name/],
        ['an empty name', { ...ok, name: '' }, /jobs\[0\].*name/],
        ['a name with a space', { ...ok, name: 'clean up' }, /jobs\[0\].*name.*clean up/],
        ['a name in other letters', { ...ok, name: '세션정리' }, /jobs\[0\].*name.*a-z.*세션정리/],
        ['a name that is not a string', { ...ok, name: 7 }, /jobs\[0\].*name/],
        ['no schedule', { name: 'a', run }, /"a".*`cron` or `every`/],
        ['two schedules', { ...ok, cron: '0 3 * * *' }, /"a".*`cron` or `every`.*not both/],
        ['a value out of range', { name: 'a', run, cron: '61 * * * *' }, /"a".*61 \* \* \* \*.*minute/],
        ['too few fields', { name: 'a', run, cron: '* * * *' }, /"a".*\* \* \* \*/],
        ['a year field', { name: 'a', run, cron: '0 0 0 1 1 * 2030' }, /"a".*2030/],
        ['an empty expression', { name: 'a', run, cron: '' }, /"a".*cron/],
        ['an expression that is not a string', { name: 'a', run, cron: 5 }, /"a".*cron/],
        ['a date instead of an expression', { name: 'a', run, cron: '2030-01-01 00:00:00' }, /"a".*2030-01-01/],
        ['a colon typo that croner reads as a date', { name: 'a', run, cron: '0 3 * * 1:2' }, /"a".*1:2/],
        ['a day that does not exist', { name: 'a', run, cron: '0 0 30 2 *' }, /"a".*0 0 30 2 \*.*never/],
        ['an unknown time zone', { name: 'a', run, cron: '0 3 * * *', timezone: 'Asia/Seol' }, /"a".*Asia\/Seol/],
        ['a time zone on an interval', { ...ok, timezone: 'Asia/Seoul' }, /"a".*timezone.*cron/],
        ['an interval of zero', { ...ok, every: 0 }, /"a".*every/],
        ['a negative interval', { ...ok, every: -5000 }, /"a".*every/],
        ['an interval that is not a number', { ...ok, every: NaN }, /"a".*every/],
        ['an endless interval', { ...ok, every: Infinity }, /"a".*every/],
        ['seconds given as milliseconds', { ...ok, every: 60 }, /"a".*every.*60.*'60s'/],
        ['an interval below a second', { ...ok, every: '500ms' }, /"a".*every.*1 second/],
        ['an interval that means "never"', { ...ok, every: Number.MAX_SAFE_INTEGER }, /"a".*every.*365 days/],
        ['an unknown unit', { ...ok, every: '10 minutes' }, /"a".*every.*10 minutes/],
        ['a timeout of zero', { ...ok, timeout: 0 }, /"a".*timeout/],
        ['a timeout in seconds given as milliseconds', { ...ok, timeout: 30 }, /"a".*timeout.*30.*'30s'/],
        ['a timeout that setTimeout cannot hold', { ...ok, timeout: '25d' }, /"a".*timeout.*24 days/],
        ['a missing run', { name: 'a', every: '1m' }, /"a".*run/],
        ['an unknown overlap', { ...ok, overlap: 'queue' }, /"a".*overlap.*queue/],
        ['a runOnStart that is not a boolean', { ...ok, runOnStart: 'yes' }, /"a".*runOnStart/],
        ['a lock that is not a function', { ...ok, lock: true }, /"a".*lock/],
        ['a job that is undefined', undefined, /jobs\[0\].*undefined/],
    ])('%s', (_label, job, message) => {
        expect(define([job])).toThrow(message);
    });

    test('two jobs with the same name', () => {
        expect(define([ok, { ...ok }])).toThrow(/jobs\[1\].*"a".*more than once/);
    });

    test('an unknown time zone for all jobs', () => {
        expect(define([], { timezone: 'Mars/Base' })).toThrow(/timezone.*Mars\/Base/);
    });

    test('an empty time zone, e.g. from an unset variable', () => {
        expect(define([], { timezone: '' })).toThrow(/timezone/);
    });

    test('a lock for all jobs that is not a function', () => {
        expect(define([], { lock: 'redis' })).toThrow(/lock/);
    });

    test('an enabled flag that is not a boolean, e.g. the text "false"', () => {
        expect(define([], { enabled: 'false' })).toThrow(/enabled/);
    });

    test('jobs that are not a list', () => {
        expect(define(undefined)).toThrow(/jobs/);
        expect(() => (schedule as any)()).toThrow(/jobs/);
    });

    test('reports every problem at once', () => {
        const boot = define([{ ...ok, every: 5, overlap: 'queue' }, { run }, { name: 'b', run, cron: 'soon' }], {
            timezone: 'Nowhere',
        });
        expect(boot).toThrow(/"a".*every/);
        expect(boot).toThrow(/"a".*overlap/);
        expect(boot).toThrow(/jobs\[1\].*name/);
        expect(boot).toThrow(/"b".*soon/);
        expect(boot).toThrow(/Nowhere/);
    });
});
