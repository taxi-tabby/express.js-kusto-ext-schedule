import * as http from 'http';
import type { AddressInfo } from 'net';
import { schedule } from '../src';
import type { JobDefinition, ScheduleExtension } from '../src';
import { controlledRun, recordedRun, recordingLog } from './helpers';

const servers = new Set<http.Server>();
const extensions = new Set<ScheduleExtension>();
const agent = new http.Agent({ keepAlive: true });

afterEach(async () => {
    for (const ext of extensions) await ext.stop(0);
    extensions.clear();
    for (const server of servers) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    servers.clear();
});
afterAll(() => agent.destroy());

/** Set up an app the way the core does: `onInit` first, `app.listen` later. */
async function boot(expressPackage: string, job: Partial<JobDefinition> = {}) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const app = require(expressPackage)();
    const log = recordingLog();
    const ext = schedule({ jobs: [{ name: 'job', every: '1h', run: () => undefined, ...job } as JobDefinition] });
    extensions.add(ext);
    await ext.onInit!({ app, config: {}, registerMiddleware: (mw) => app.use(mw), log });
    const listen = (port = 0) =>
        new Promise<http.Server>((resolve, reject) => {
            const server: http.Server = app.listen(port, '127.0.0.1');
            servers.add(server);
            server.once('listening', () => setImmediate(resolve, server));
            server.once('error', reject);
        });
    return { app, ext, log, listen, scheduled: () => ext.status()[0].nextRunAt !== null };
}

const portOf = (server: http.Server) => (server.address() as AddressInfo).port;
const get = (server: http.Server) =>
    new Promise<string>((resolve, reject) => {
        http.get({ port: portOf(server), host: '127.0.0.1', agent }, (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk)).on('end', () => resolve(body));
        }).on('error', reject);
    });

describe.each([
    ['Express 5', 'express'],
    ['Express 4', 'express4'],
])('%s', (_label, expressPackage) => {
    test('nothing starts before the server is listening', async () => {
        const job = recordedRun();
        const { app, scheduled } = await boot(expressPackage, { run: job.run, runOnStart: true });
        expect(scheduled()).toBe(false);

        const server: http.Server = app.listen(0, '127.0.0.1');
        servers.add(server);
        expect(scheduled()).toBe(false);
        expect(job.runs).toEqual([]);

        await new Promise((resolve) => server.once('listening', () => setImmediate(resolve)));
        expect(scheduled()).toBe(true);
        expect(job.runs.map((r) => r.trigger)).toEqual(['start']);
    });

    test('onShutdown waits for a running job, and aborts it after the grace', async () => {
        const job = controlledRun();
        const { ext, log, listen } = await boot(expressPackage, { run: job.run, runOnStart: true });
        const server = await listen();
        server.close();
        let ended = false;
        const context = { graceMs: 5000, drained: Promise.resolve(true), log };
        const done = Promise.resolve(ext.onShutdown!(context)).then(() => (ended = true));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(ended).toBe(false);
        job.runs[0].finish();
        await done;

        const second = controlledRun();
        const other = await boot(expressPackage, { run: second.run, runOnStart: true });
        await other.listen();
        second.runs[0].context.signal.addEventListener('abort', () => second.runs[0].finish());
        await other.ext.onShutdown!({ ...context, graceMs: 50 });
        expect(second.runs[0].context.signal.aborted).toBe(true);
    });

    test('app.listen still takes a callback, returns the server and serves the app', async () => {
        const { app } = await boot(expressPackage);
        app.get('/', (_req: unknown, res: http.ServerResponse) => res.end('hello'));
        const callback = jest.fn();
        const server: http.Server = app.listen(0, '127.0.0.1', callback);
        servers.add(server);
        await new Promise((resolve) => server.once('listening', resolve));
        expect(callback).toHaveBeenCalledTimes(1);
        await expect(get(server)).resolves.toBe('hello');
    });

    test('a port that is taken starts nothing', async () => {
        const blocker = http.createServer();
        servers.add(blocker);
        await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
        const { listen, scheduled } = await boot(expressPackage);
        await expect(listen(portOf(blocker))).rejects.toMatchObject({ code: 'EADDRINUSE' });
        expect(scheduled()).toBe(false);
    });

    test('server.close() stops the schedule at once, although a connection keeps the server open', async () => {
        const { app, ext, listen, scheduled } = await boot(expressPackage);
        app.get('/', (_req: unknown, res: http.ServerResponse) => res.end('hello'));
        const server = await listen();
        await get(server);
        const closed = jest.fn();
        server.once('close', closed);

        const callback = new Promise<void>((resolve) => server.close(() => resolve()));
        expect(scheduled()).toBe(false);
        expect(closed).not.toHaveBeenCalled();
        await expect(ext.trigger('job')).resolves.toEqual({ status: 'skipped', reason: 'stopped' });

        server.closeAllConnections();
        await callback; // the caller's callback still arrives
        expect(closed).toHaveBeenCalledTimes(1);
    });

    test('listening again, as Core.restart() does, starts the schedule again', async () => {
        const job = recordedRun();
        const { listen, scheduled } = await boot(expressPackage, { run: job.run, runOnStart: true });
        const first = await listen();
        await new Promise((resolve) => first.close(resolve));
        expect(scheduled()).toBe(false);

        await listen();
        expect(scheduled()).toBe(true);
        expect(job.runs.map((r) => r.trigger)).toEqual(['start', 'start']);

        first.close(() => undefined); // a second close of the old server is not about the new one
        expect(scheduled()).toBe(true);
    });
});

test('a server that closes and then listens again starts the schedule again', async () => {
    const { listen, scheduled } = await boot('express');
    const server = await listen();
    await new Promise((resolve) => server.close(resolve));
    expect(scheduled()).toBe(false);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    expect(scheduled()).toBe(true);
});

test('with two servers the schedule runs until the last one closes, and starts only once', async () => {
    const job = recordedRun();
    const { listen, scheduled } = await boot('express', { run: job.run, runOnStart: true });
    const [a, b] = [await listen(), await listen()];
    expect(job.runs).toHaveLength(1);
    a.close();
    expect(scheduled()).toBe(true);
    b.close();
    expect(scheduled()).toBe(false);
});

test('a server closed without calling its own close() stops the schedule too', async () => {
    const { listen, scheduled } = await boot('express');
    const server = await listen();
    await new Promise<void>((resolve) => http.Server.prototype.close.call(server, () => resolve()));
    expect(scheduled()).toBe(false);
});

test('stop() waits for a running job while the server is closing, as in Promise.all([stop(), drain()])', async () => {
    const job = controlledRun();
    const { ext, listen } = await boot('express', { run: job.run, runOnStart: true });
    const server = await listen();
    let stopped: boolean | undefined;
    const stopping = ext.stop(20_000).then((value) => (stopped = value));
    await new Promise((resolve) => server.close(resolve));
    expect(stopped).toBeUndefined(); // the server has closed, the job is still running
    expect(job.runs[0].context.signal.aborted).toBe(false);
    job.runs[0].finish();
    await stopping;
    expect(stopped).toBe(true);
});

test('the start is logged with the next times, and closing with the jobs that still run', async () => {
    const job = controlledRun();
    const { ext, log, listen } = await boot('express', { run: job.run, runOnStart: true });
    const server = await listen();
    expect(log.at('Info')).toEqual([expect.stringContaining(ext.status()[0].nextRunAt!.toISOString())]);
    server.close();
    expect(log.at('Info')).toHaveLength(2);
    expect(log.at('Info')[1]).toMatch(/clos.*job/);
    job.runs[0].finish();
});

test('stop() is logged once too, and closing the server after it adds nothing', async () => {
    const { ext, log, listen } = await boot('express');
    const server = await listen();
    await ext.stop();
    await new Promise((resolve) => server.close(resolve));
    expect(log.at('Info')).toEqual([expect.stringMatching(/started/), expect.stringMatching(/stopping/)]);
});

test('enabled: false is logged, so nobody wonders why nothing runs', async () => {
    const ext = schedule({ enabled: false, jobs: [{ name: 'job', every: '1h', run: () => undefined }] });
    extensions.add(ext);
    const log = recordingLog();
    void ext.onInit!({ app: { listen: () => undefined } as any, config: {}, registerMiddleware: () => undefined, log });
    ext.start();
    expect(log.at('Info')).toEqual([expect.stringMatching(/disabled/)]);
});
