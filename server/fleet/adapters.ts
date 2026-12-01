// The systems that own build and release facts. A coordinator never decides
// that a build passed or a release worked: it asks these adapters, and records
// what they said as evidence. Replace the simulated ones with real CI/CD and
// monitoring clients without touching the incident logic.

import type { ProbeSample } from "../../shared/incident";

export type { ProbeSample };

export interface CiResult {
  commit: string;
  passed: boolean;
  artifactDigest: string | null;
  pipelineUrl: string | null;
  reportUrl: string | null;
}

export interface CiAdapter {
  /** The build for an exact commit; null when CI has no record of it yet. */
  result(commit: string): Promise<CiResult | null>;
}

export interface PublishDispatch {
  status: "accepted" | "rejected" | "unknown";
  deploymentId: string | null;
  detail: string | null;
}

export interface PublishLookup {
  status: "accepted" | "rejected" | "succeeded" | "failed" | "unknown";
  deploymentId: string | null;
  detail: string | null;
}

export interface PublishAdapter {
  /** Sends one release request; `requestId` is stable, so a retry must be resolvable to the same release. */
  request(input: { requestId: string; artifactDigest: string; environment: string; fromDigest: string | null }): Promise<PublishDispatch>;
  getRequest(requestId: string): Promise<PublishLookup | null>;
  rollback(input: { requestId: string; deploymentId: string; targetDigest: string | null }): Promise<PublishDispatch>;
}

export interface ProbeAdapter {
  check(input: { projectKey: string; environment: string; service: string | null }): Promise<ProbeSample>;
}

export interface DevelopmentInput {
  incidentId: string;
  projectKey: string;
  environment: string;
  /** The production revision, or the project's maintenance branch, to branch from. */
  baseRef: string | null;
  branch: string;
  worktreeSlug: string | null;
  prompt: string;
}

export interface DevelopmentExecutor {
  dispatch(input: DevelopmentInput): Promise<{ agentId: string | null; detail: string }>;
}
