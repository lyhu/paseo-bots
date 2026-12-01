import { z } from "zod";

// One incident, from the first alert to closing or rolling back. The record is
// authoritative: chats and cards are projections of it. Every side effect has
// a stable key and a saved request summary, so a restart or a duplicated
// callback resumes the same work instead of starting it again.

export const IncidentStageSchema = z.enum([
  "detected",
  "developing",
  "testing",
  "ready",
  "publishing",
  "observing",
  "closed",
  "rolled-back",
  "blocked",
]);
export type IncidentStage = z.infer<typeof IncidentStageSchema>;

export const EvidenceSchema = z.object({
  id: z.string().max(120),
  kind: z.enum(["alert", "note", "commit", "ci", "artifact", "test-report", "probe", "publish", "rollback", "approval", "reconcile"]),
  summary: z.string().max(1_000),
  value: z.string().max(4_000).nullable(),
  url: z.string().max(2_000).nullable(),
  source: z.string().max(200),
  at: z.string(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const ObservationSchema = z.object({
  id: z.string().max(120),
  source: z.string().max(200),
  deliveryId: z.string().max(300).nullable(),
  symptom: z.string().max(500),
  service: z.string().max(200).nullable(),
  severity: z.enum(["notice", "warning", "critical"]).default("warning"),
  region: z.string().max(100).nullable(),
  productionRevision: z.string().max(200).nullable(),
  at: z.string(),
});
export type Observation = z.infer<typeof ObservationSchema>;

/** One probe reading. `no-data` is a collector fault, not proof the service is down. */
export const ProbeSampleSchema = z.object({
  state: z.enum(["ok", "degraded", "down", "no-data", "maintenance"]),
  latencyP95Ms: z.number().nullable(),
  errorRate: z.number().nullable(),
  detail: z.string().max(1_000).nullable(),
  sampledAt: z.string(),
});
export type ProbeSample = z.infer<typeof ProbeSampleSchema>;

export const AttemptSchema = z.object({
  id: z.string().max(120),
  kind: z.enum(["development", "test", "publish", "observe", "rollback"]),
  status: z.enum(["queued", "running", "succeeded", "failed", "unknown"]),
  targetEnvironment: z.string().max(80),
  serverId: z.string().max(200).nullable(),
  agentId: z.string().max(200).nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  summary: z.string().max(2_000).default(""),
});
export type Attempt = z.infer<typeof AttemptSchema>;

export const CandidateSchema = z.object({
  commit: z.string().max(200),
  /** The immutable artifact the CI built from that commit. */
  artifactDigest: z.string().max(300),
  branch: z.string().max(300).nullable(),
  prUrl: z.string().max(2_000).nullable(),
  ciUrl: z.string().max(2_000).nullable(),
  at: z.string(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const TestResultSchema = z.object({
  attemptId: z.string().max(120),
  commit: z.string().max(200),
  artifactDigest: z.string().max(300),
  runId: z.string().max(300),
  passed: z.boolean(),
  reportUrl: z.string().max(2_000).nullable(),
  logsUrl: z.string().max(2_000).nullable(),
  at: z.string(),
});
export type TestResult = z.infer<typeof TestResultSchema>;

export const PublishRequestSchema = z.object({
  /** Stable: incident + artifact + attempt. A retry finds this, never dispatches a second release. */
  requestId: z.string().max(120),
  artifactDigest: z.string().max(300),
  fromDigest: z.string().max(300).nullable(),
  mode: z.enum(["auto", "manual"]),
  approvalRef: z.string().max(200).nullable(),
  status: z.enum(["pending", "accepted", "rejected", "unknown", "succeeded", "failed", "rolled-back"]),
  deploymentId: z.string().max(300).nullable(),
  requestedAt: z.string(),
  resolvedAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  detail: z.string().max(2_000).nullable(),
});
export type PublishRequest = z.infer<typeof PublishRequestSchema>;

export const IncidentSchema = z.object({
  id: z.string().max(120),
  projectKey: z.string().max(80),
  environment: z.string().max(80),
  title: z.string().max(300),
  stage: IncidentStageSchema,
  status: z.enum(["open", "closed"]),
  severity: z.enum(["notice", "warning", "critical"]).default("warning"),
  services: z.array(z.string().max(200)).default([]),
  productionRevision: z.string().max(200).nullable(),
  /** The last production artifact known healthy; the rollback target. */
  healthyDigest: z.string().max(300).nullable(),
  /** Groups repeated alerts about the same symptom. */
  dedupeKey: z.string().max(400),
  observations: z.array(ObservationSchema).default([]),
  attempts: z.array(AttemptSchema).default([]),
  evidence: z.array(EvidenceSchema).default([]),
  candidate: CandidateSchema.nullable(),
  test: TestResultSchema.nullable(),
  publish: PublishRequestSchema.nullable(),
  blockedReason: z.string().max(1_000).nullable(),
  nextAction: z.string().max(1_000).nullable(),
  owner: z.string().max(200).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Bumped on every accepted change; callbacks carrying an older version are stale. */
  version: z.number().int().min(0),
});
export type Incident = z.infer<typeof IncidentSchema>;

export const OutboxEntrySchema = z.object({
  id: z.string().max(120),
  incidentId: z.string().max(120),
  action: z.enum(["dispatch-development", "request-test", "request-publish", "reconcile-publish", "rollback", "probe"]),
  /** Stable per (incident, stage, action) so a replay resolves to the same attempt. */
  key: z.string().max(300),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum(["pending", "done", "failed"]),
  attempts: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastError: z.string().max(1_000).nullable(),
});
export type OutboxEntry = z.infer<typeof OutboxEntrySchema>;

export const CoordinatorStateSchema = z.object({
  version: z.literal(1),
  incidents: z.array(IncidentSchema),
  outbox: z.array(OutboxEntrySchema),
  /** The last time a job key was seen healthy, for missing-run detection. */
  jobSuccess: z.record(z.string(), z.string()).default({}),
});
export type CoordinatorState = z.infer<typeof CoordinatorStateSchema>;

export const AlertInputSchema = z.object({
  source: z.string().min(1).max(200),
  projectKey: z.string().min(1).max(80),
  environment: z.string().min(1).max(80),
  symptom: z.string().min(1).max(500),
  service: z.string().max(200).optional(),
  severity: z.enum(["notice", "warning", "critical"]).default("warning"),
  region: z.string().max(100).optional(),
  productionRevision: z.string().max(200).optional(),
  deliveryId: z.string().max(300).optional(),
  at: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export type AlertInput = z.infer<typeof AlertInputSchema>;

export const STAGE_LABELS: Record<IncidentStage, string> = {
  detected: "已发现，等待归并或分派",
  developing: "开发复现与修复",
  testing: "测试环境验证候选制品",
  ready: "候选已通过测试，等待上线",
  publishing: "发布请求已提交，等待发布系统",
  observing: "灰度观察",
  closed: "已结案",
  "rolled-back": "已回滚",
  blocked: "受阻，需人工处理",
};

/** The stages an incident may move into from a given stage; everything else needs a deliberate reason. */
export function canMove(from: IncidentStage, to: IncidentStage): boolean {
  const forward: Record<IncidentStage, IncidentStage[]> = {
    detected: ["developing", "blocked", "closed"],
    developing: ["testing", "blocked", "closed"],
    testing: ["developing", "ready", "blocked", "closed"],
    ready: ["testing", "publishing", "blocked", "closed"],
    publishing: ["observing", "ready", "blocked", "rolled-back"],
    observing: ["closed", "rolled-back", "blocked"],
    closed: [],
    "rolled-back": ["developing", "closed"],
    blocked: ["detected", "developing", "testing", "ready", "publishing", "observing", "closed", "rolled-back"],
  };
  return forward[from].includes(to);
}

/** The dedupe identity for an alert; repeated alerts about one symptom merge into one incident. */
export function dedupeKeyOf(alert: Pick<AlertInput, "projectKey" | "environment" | "symptom" | "service">): string {
  return [alert.projectKey, alert.environment, alert.service ?? "-", alert.symptom.trim().toLowerCase()].join("|");
}
