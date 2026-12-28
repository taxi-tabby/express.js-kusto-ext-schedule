import type { Express } from 'express';
import type { Server } from 'http';
import { resolveOptions } from './definition';
import { Scheduler } from './scheduler';
import type { ScheduleExtension, ScheduleOptions } from './types';

/**
 * Create the extension: `export default schedule({ jobs: [...] })` in `src/app/extensions/schedule.ts`.
 * Throws, and so refuses to boot, if a job is not valid. Starts nothing until the server is listening.
 */
export function schedule(options: ScheduleOptions): ScheduleExtension {
    const { jobs, enabled } = resolveOptions(options);
    const scheduler = new Scheduler(jobs, enabled);
    return {
        name: '@expressjs-kusto/schedule',
        onInit({ app, log }) {
            scheduler.log = log;
            followServers(app, scheduler);
        },
        async onShutdown({ graceMs }) {
            await scheduler.stop(graceMs);
        },
        start: () => scheduler.start(),
        stop: (graceMs) => scheduler.stop(graceMs),
        trigger: (name) => scheduler.trigger(name),
        status: () => scheduler.status(),
    };
}

/**
 * Run the schedule while a server of `app` is listening. The framework has no hook for either end, but
 * it listens with `app.listen`, and to stop, drain or restart it calls `server.close`. That can be late:
 * `Core.stop()` disconnects the database before it, which is why `stop()` has to come first: core 0.7.0
 * does that through `onShutdown`, and in older projects the users do.
 */
function followServers(app: Express, scheduler: Scheduler): void {
    const listening = new Set<Server>();
    const listen = app.listen as (...args: unknown[]) => Server;

    app.listen = ((...args: unknown[]) => {
        const server = listen.apply(app, args);
        const close = server.close;
        const closing = (): void => {
            if (listening.delete(server) && listening.size === 0) scheduler.halt();
        };
        server.on('listening', () => {
            listening.add(server);
            scheduler.start();
        });
        // The 'close' event alone is too late: it waits for every open connection.
        server.close = (callback) => {
            closing();
            return close.call(server, callback);
        };
        server.on('close', closing);
        return server;
    }) as Express['listen'];
}
