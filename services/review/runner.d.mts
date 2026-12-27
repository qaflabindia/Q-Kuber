export interface ReviewJob { id: string; diff: string; diffSha: string; command: string; timeoutMs?: number; source?: string }
export interface ReviewResult { id: string; diffSha: string; exitCode: number; output: string }
export interface RunOptions { source: string; work: string; uid?: number; env?: Record<string, string> }
export const STALE_RUNNER: string;
export function copySource(from: string, to: string): void;
export function runJob(job: ReviewJob, opts: RunOptions): Promise<ReviewResult>;
export function drain(queue: string, opts: RunOptions): Promise<boolean>;
