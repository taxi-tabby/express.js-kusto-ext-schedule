export { schedule } from './scheduleExtension';
export { defineJob } from './defineJob';

export type {
    ScheduleOptions,
    ScheduleExtension,
    JobDefinition,
    CronJobDefinition,
    IntervalJobDefinition,
    JobContext,
    JobLog,
    JobStatus,
    RunResult,
    RunTrigger,
    LockHook,
    LockRequest,
    LockResult,
    Duration,
    KustoExtension,
    KustoRouterContext,
    KustoExtensionInitContext,
    KustoExtensionShutdownContext,
    KustoExtensionBuildContext,
    KustoLog,
} from './types';
