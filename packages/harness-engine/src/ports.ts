import type { Check, State } from "./contracts.ts";
export type Files = Record<string, string>;
export interface Intent { id: string; project: string; outcome: string; contract: string }
export interface Policy { project: string; allowedPaths: string[]; requiredChecks: string[]; oracle: string; expiresAt: number; maxCandidates: number; timeoutMs: number; automaticRelease: boolean }
export interface Candidate { files: Files; model: string; prompt: string }
export interface Artifact { digest: string; signature: string }
export interface Evaluation { tree: string; oracle: string; checks: Check[] }
export interface Context { key: string; project: string; signal: AbortSignal }
export interface Job {
  intent: Intent; state: State; revision: number; attempts: number;
  baseline?: Files; sourceTree?: string; candidate?: Candidate; candidateTree?: string;
  policy?: Policy; previous?: Artifact; artifact?: Artifact; evaluation?: Evaluation;
  events: { id: string; state: State; receipt: string }[];
  error?: { code: string; message: string };
}
export interface Store { acquire?(id: string): () => void; get(id: string): Job | undefined; put(job: Job, expectedRevision: number): void }
export interface Ports {
  store: Store;
  authorize(intent: Intent): Promise<Policy>;
  repository: {
    snapshot(c: Context): Promise<Files>;
    merge(c: Context, files: Files, expectedTree: string): Promise<{ tree: string }>;
  };
  generator: { propose(c: Context, intent: Intent, baseline: Files, attempt: number, feedback?: { candidate?: Files; checks?: Check[] }): Promise<Candidate> };
  evaluator: { evaluate(c: Context, files: Files): Promise<Evaluation> };
  artifacts: {
    publish(c: Context, files: Files): Promise<Artifact>;
    verify(c: Context, artifact: Artifact): Promise<boolean>;
  };
  deployment: {
    current(c: Context): Promise<Artifact | undefined>;
    stage(c: Context, artifact: Artifact): Promise<string>;
    observe(c: Context, artifact: Artifact): Promise<{ passed: boolean; receipt: string }>;
    activate(c: Context, artifact: Artifact, expected: Artifact): Promise<string>;
    restore(c: Context, previous: Artifact, expected: Artifact): Promise<string>;
  };
  now(): number;
}
