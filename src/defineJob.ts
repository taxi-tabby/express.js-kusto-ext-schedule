import type { JobDefinition } from './types';

/** Define a job with full type-checking. Returns it unchanged; `schedule()` validates it at boot. */
export function defineJob(job: JobDefinition): JobDefinition {
    return job;
}
