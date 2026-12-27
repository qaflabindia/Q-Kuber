export function hash(value: string): string;
export function mac(secret: string, value: string): string;
export function atomic(path: string, data: unknown): void;
export function json(path: string, fallback?: unknown): any;
export function assertion(secret: string, method: string, path: string, body: string): string;
export function verify(secret: string, header: unknown, method: string, path: string, body: string): boolean;
export function stable(value: unknown): string;

export interface RetryApproval {
  tenant: string;
  book: string;
  requestId: string;
  contractHash: string;
  expectedAttempts: number;
}
export interface RetryableJob {
  tenant: string;
  book: string;
  requestId: string;
  contractHash: string;
  state: string;
  attempts?: number;
  cancelled?: boolean;
  attemptHistory?: unknown[];
  [field: string]: unknown;
}
export function retryJob(job: RetryableJob, approval: RetryApproval): RetryableJob;
