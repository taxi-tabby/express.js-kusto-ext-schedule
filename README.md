# @expressjs-kusto/schedule

Scheduled jobs for the [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) framework:
cron and fixed-interval jobs that run inside your server, do not overlap, never take the process down,
and are waited for when the server stops. No changes to framework core.

## Setup

Requires an Express.js-Kusto project with the extension system (`src/app/extensions/`) and Node.js 20 or later.

```bash
npm install @expressjs-kusto/schedule
```

### 1. Define a job

```typescript
// src/app/jobs/cleanSessions.ts
import { defineJob } from '@expressjs-kusto/schedule';
import { prismaManager } from '@lib/data/database/prismaManager';

export default defineJob({
    name: 'clean-sessions',
    cron: '0 3 * * *',
    timeout: '10m',
    async run({ log }) {
        const db = await prismaManager.getClient('default');
        const { count } = await db.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
        log.Info(`${count} sessions removed`);
    },
});
```

### 2. Activate the extension

```typescript
// src/app/extensions/schedule.ts
import { schedule } from '@expressjs-kusto/schedule';
import cleanSessions from '../jobs/cleanSessions';

export default schedule({
    timezone: 'Asia/Seoul',
    jobs: [cleanSessions],
});
```

Jobs are imported and listed by hand because the production build is one bundle: there is no folder left to
scan at runtime.

Everything is checked at boot. A wrong cron expression, an unknown time zone or a duplicate name refuses to
boot, with one message that lists all problems. The timers start when the server is listening, so
`kusto extensions build` and other scripts that load this file run no jobs. The build does load your job files,
though: open connections (Redis, a queue) when a job first needs them, not at the top of the file, or the open
connection keeps the build from ending.

### 3. Wait for running jobs when the server stops

The framework installs no signal handlers. Add this to the end of `src/index.ts`:

```typescript
async function shutdown(): Promise<void> {
    // Imported here and not at the top, so that `.env` has been loaded before the file is evaluated.
    const { default: jobs } = await import('./app/extensions/schedule');
    await Promise.all([jobs.stop(), app.drain()]);
    await app.stop();
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
```

The order matters: `app.stop()` disconnects the database first, so everything that may still use it has to
end before that. See [Shutdown](#shutdown).

Have only one such function. If there are two, the faster one ends the process while the other still waits for your
jobs. So if your project already handles `SIGTERM`, for example as the framework's docs show, change that code instead
of adding this. If you use `@expressjs-kusto/socket`, take [the function for both](#with-expressjs-kustosocket).

## Jobs

| Option | | Default |
|---|---|---|
| `name` | Unique. Made of `a-z`, `A-Z`, `0-9` and `_ . : -`. | required |
| `cron` | Cron expression with 5 fields, or 6 with seconds first. | one of the two |
| `every` | Interval, `'1s'` to `'365d'`. | is required |
| `run(context)` | The work. May be async. The return value is ignored. | required |
| `timezone` | IANA time zone of `cron`. | that of `schedule()` |
| `timeout` | Time limit of one run, up to `'24d'`. | none |
| `overlap` | `'skip'` or `'allow'` a run while the previous one has not ended. | `'skip'` |
| `runOnStart` | Also run each time the scheduler starts. | `false` |
| `lock` | Lock hook of this job, or `false` for none. See [Several instances](#several-instances). | that of `schedule()` |

Durations are text such as `'500ms'`, `'30s'`, `'10m'`, `'1.5h'`, `'1d'`, or numbers in milliseconds. A number
below 1000 is refused, because it is nearly always meant to be seconds.

`run` receives:

| | |
|---|---|
| `name` | The job's name. |
| `scheduledAt` | `Date` this run was due. For `start` and `manual` runs, when it was asked for. |
| `trigger` | `'schedule'`, `'start'` (from `runOnStart`) or `'manual'`. |
| `signal` | `AbortSignal`, aborted on timeout and when `stop()` runs out of time. |
| `isStopping()` | `true` once the scheduler is stopping. |
| `log` | The framework logger: `log.Debug`, `log.Info`, `log.Warn` and `log.Error`. |

And `schedule()` takes:

| Option | | Default |
|---|---|---|
| `jobs` | The jobs. | required |
| `timezone` | IANA time zone for cron jobs without their own. | that of the process, often UTC in containers |
| `lock` | Lock hook for jobs without their own. | none |
| `enabled` | `false` starts no timers. Jobs are still checked, and `trigger()` still works. | `true` |

### When a job runs

- **`cron`** follows the wall clock. Names (`MON-FRI`) and `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`
  work too; [croner](https://github.com/hexagon/croner) reads the expressions. If both day fields are set, either
  one is enough: `0 0 13 * FRI` means every 13th *and* every Friday. On the days the clocks change, a job at a
  fixed time of day neither misses its run nor runs twice.
- **`every`** counts from the start of the scheduler, and the first run comes after one interval. It does not
  drift.
- **If the machine's clock is set back,** `every` does not notice, and `cron` goes on from the new time. If only
  the last run lies between the two times, it is not repeated, even if it was hours early. If there are several,
  they take place again.
- **Missed times are not made up for.** After the process was blocked, the machine slept or its clock was set
  ahead, the job runs once, late, and then on time again. Runs that were due while the server was down are lost.

### When a run goes wrong

- **It throws or rejects:** the error is logged with its causes, and the job runs again at its next time. There
  are no retries.
- **The previous run has not ended:** the new one is skipped with a warning.
- **It takes longer than `timeout`:** `signal` is aborted and the run is reported as timed out. JavaScript
  cannot stop a function from outside, so pass `signal` on, e.g. `fetch(url, { signal })`, or check it in loops.
  A run that ignores it keeps running, and until it has really ended the job still counts as running.

A job without a `timeout` that hangs is skipped from then on, so give every job one.

## Control

The default export of the activation file controls the schedule:

```typescript
// src/app/routes/admin/jobs/route.ts
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import jobs from '@app/extensions/schedule';

const router = new ExpressRouter();

// Protect this route: whoever reaches it can start jobs and read their error messages,
// which may name hosts, users or addresses.
router.GET(async (_req, res) => {
    res.json(jobs.status());
});
router.POST(async (req, res) => {
    const { status } = await jobs.trigger(req.body.name);
    res.json({ status });
});

export default router.build();
```

**`status()`** lists the jobs, each like this:

```json
{
    "name": "clean-sessions",
    "schedule": "0 3 * * *",
    "timezone": "Asia/Seoul",
    "nextRunAt": "2026-12-25T18:00:00.000Z",
    "running": 0,
    "runningSince": null,
    "lastRun": {
        "status": "success",
        "trigger": "schedule",
        "scheduledAt": "2026-12-24T18:00:00.000Z",
        "startedAt": "2026-12-24T18:00:00.002Z",
        "durationMs": 412,
        "error": null
    }
}
```

**`trigger(name)`** runs a job now and resolves when it has ended. It respects `overlap` and `lock`, and does not
move the schedule. A failing job does not reject; look at `status`:

| `status` | | Also has |
|---|---|---|
| `success` | | `durationMs` |
| `failed` | It threw, or the lock hook did. | `durationMs`, `error` |
| `timeout` | It took longer than `timeout`. | `durationMs`, `error` |
| `aborted` | `stop()` ran out of time. | `durationMs`, `error` |
| `skipped` | It did not run. | `reason`: `overlap`, `locked` or `stopped` |

**`stop(graceMs?)`** starts no more runs and waits for the running ones, see [Shutdown](#shutdown).

**`start()`** is called for you when the server is listening. Call it to go on after a `stop()`. One that is still
waiting then lets the running jobs finish instead of aborting them.

## Shutdown

`jobs.stop(graceMs?)` starts no more runs and waits for the running ones. After the grace it aborts their
`signal` and gives them one more second. It resolves to `true` if every run ended by itself and to `false` if
any had to be aborted.

The grace is `SHUTDOWN_DRAIN_MS`, or 25 seconds, the same as for `app.drain()`, and the two wait at the same
time. Keep it a few seconds below what your platform allows between SIGTERM and SIGKILL: Kubernetes waits
30 seconds, but `docker stop` only 10.

A job that takes minutes will not finish in that time. Let it leave at a safe point:

```typescript
async run({ isStopping }) {
    while (await copyNextBatch()) {
        if (isStopping()) return; // the next run goes on from here
    }
}
```

If you leave out step 3 of the setup, closing the server still stops the timers, but nothing waits for running
jobs, and `app.stop()` takes the database away from them. So does `app.restart()`: call `jobs.stop()` before it.

### With `@expressjs-kusto/socket`

The [WebSocket extension](https://github.com/taxi-tabby/express.js-kusto-ext-socket) needs some time at the end too. This
function waits for both. Use it instead of the one in step 3 and the one in the README of that extension:

```typescript
async function shutdown(): Promise<void> {
    // Imported here and not at the top, so that `.env` has been loaded before the files are evaluated.
    const { default: jobs } = await import('./app/extensions/schedule');
    const { default: sockets } = await import('./app/extensions/socket');
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await Promise.all([jobs.stop(), app.drain()]);
    while (sockets.clientCount > 0) await wait(100);
    await wait(1000); // for async `close` handlers that still need the database
    await app.stop();
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
```

With [`@expressjs-kusto/queue`](https://github.com/taxi-tabby/express.js-kusto-ext-queue) as well, take
[the function for all three](https://github.com/taxi-tabby/express.js-kusto-ext-queue#with-other-extensions).

## Several instances

**There is no built-in distributed lock.** Every instance of your server runs every job. If a job must run only
once, do one of these:

**Run the schedule on one instance only.** The simplest way, if you can set a variable for one instance:

```typescript
export default schedule({ enabled: process.env.RUN_JOBS === 'true', jobs });
```

**Let the job add a task.** With [`@expressjs-kusto/queue`](https://github.com/taxi-tabby/express.js-kusto-ext-queue) a task that has the
scheduled time as its id is added only once, although every instance runs the job. If the process that works on it dies,
another one takes over. See [Periodic tasks](https://github.com/taxi-tabby/express.js-kusto-ext-queue#periodic-tasks).

**Give a lock hook.** It is asked before each run, and returns `true` to run or `false` to skip. Let the
instances claim each scheduled time in a place they share, for example a table with a unique key:

```prisma
model JobRun {
  name        String
  scheduledAt DateTime
  @@id([name, scheduledAt])
}
```

```typescript
export default schedule({
    jobs,
    async lock({ name, scheduledAt }) {
        const db = await prismaManager.getClient('default');
        const { count } = await db.jobRun.createMany({ data: [{ name, scheduledAt }], skipDuplicates: true });
        return count === 1; // whoever inserted the row does the run
    },
});
```

With Redis, the same is `SET <name>:<scheduledAt> 1 NX EX 86400`. Things to know:

- **Claim the time, do not just lock the run.** The clocks of two machines are never quite equal. With a lock
  that is held only during the run, the second instance finds it free again after a short job, and runs it too.
- **Use `cron` for such jobs.** Its `scheduledAt` is the same on every instance. That of `every` depends on when
  the instance started, and that of `runOnStart` and `trigger()` is the current time.
- **A claimed run is lost if its instance dies.** Another one does not take over.
- Delete old rows from time to time, for example with a job.

The hook may also return a function, which is called when the run has ended, to give a lock back. Until that is
done, the job counts as running. If the hook throws, the job does not run and is reported as failed. The job's
`timeout` includes waiting for the hook.

## Limits

- Jobs share the process and its event loop with your requests. Move heavy computation to a worker thread or
  another process.
- Nothing is stored: `status()` starts empty after every restart.
- There can be one schedule activation file. The framework ignores a second extension of the same name.
- `runOnStart` runs at every start, so also each time the dev server reloads.
- The schedule follows servers made by `app.listen`, as the framework does. If you serve the app in another way,
  e.g. `https.createServer(options, app.express)`, call `jobs.start()` and `jobs.stop()` yourself.
- Where the platform freezes idle instances, timers do not run. Use its scheduler and call `trigger()` from a route.

## Development

```bash
npm test
npm run typecheck
npm run build
```

## Related

- [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto): the framework
- [@expressjs-kusto/queue](https://github.com/taxi-tabby/express.js-kusto-ext-queue): background tasks
- [@expressjs-kusto/react](https://github.com/taxi-tabby/express.js-kusto-ext-react): React rendering extension

## License

MIT
