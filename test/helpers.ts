import type { JobContext, KustoLog, ScheduleExtension } from '../src';

export type LogLine = { level: string; message: string; meta?: any };

/** A logger that records lines, so tests can check what an operator would see. */
export function recordingLog(): KustoLog & { lines: LogLine[]; at(level: string): string[] } {
    const lines: LogLine[] = [];
    const write = (level: string) => (message: string, meta?: any) => void lines.push({ level, message, meta });
    return {
        lines,
        at: (level) => lines.filter((l) => l.level === level).map((l) => l.message),
        Debug: write('Debug'),
        Info: write('Info'),
        Warn: write('Warn'),
        Error: write('Error'),
    };
}

/** `meta` as the framework's logger prints it: of an error only name, message, stack and enumerable fields. */
export const printed = (meta: unknown): string =>
    JSON.stringify(meta, (_key, value) =>
        value instanceof Error ? { ...value, name: value.name, message: value.message, stack: value.stack } : value,
    );

/** Give the extension a logger the way the core does, without a real app. */
export function useLog(ext: ScheduleExtension, log = recordingLog()): ReturnType<typeof recordingLog> {
    void ext.onInit!({ app: { listen: () => undefined } as any, config: {}, registerMiddleware: () => undefined, log });
    return log;
}

/** A job body whose runs end only when the test says so. */
export function controlledRun() {
    const runs: { context: JobContext; finish(): void; fail(error: unknown): void }[] = [];
    const run = (context: JobContext) =>
        new Promise<void>((resolve, reject) => {
            runs.push({ context, finish: resolve, fail: reject });
        });
    return { run, runs };
}

/** Record when a job ran and for which scheduled time. */
export function recordedRun() {
    const runs: { at: string; scheduledAt: string; trigger: string }[] = [];
    const run = (context: JobContext) => {
        runs.push({
            at: new Date().toISOString(),
            scheduledAt: context.scheduledAt.toISOString(),
            trigger: context.trigger,
        });
    };
    return { run, runs, times: () => runs.map((r) => r.scheduledAt) };
}
