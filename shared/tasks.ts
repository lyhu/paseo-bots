import { z } from "zod";

// A task is the durable record of work one bot asked another bot to do. The
// coordinator owns the state machine: it dispatches attempts, waits for a
// receipt or a gate, and only then lets the task settle. These shapes are pure
// data so the client, the server and the coordinator all read the same ones.

export const TASK_STATUSES = ["pending", "ready", "dispatched", "waiting-gate", "completed", "failed", "blocked", "cancelled"] as const;
export const ATTEMPT_STATES = ["dispatched", "running", "succeeded", "failed", "timed-out", "abandoned"] as const;
export const DELIVERY_KINDS = ["worker_done", "escalation", "question", "heartbeat", "gate_resolved"] as const;
export const GATE_STATUSES = ["pending", "resolved", "expired"] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];
export type AttemptState = (typeof ATTEMPT_STATES)[number];
export type InboxDeliveryKind = (typeof DELIVERY_KINDS)[number];
export type GateStatus = (typeof GATE_STATUSES)[number];

export const TASK_ID_PATTERN = /^t-[a-z0-9]{12}$/;
export const DISPATCH_ID_PATTERN = /^d-[a-z0-9]{12}$/;
export const GATE_ID_PATTERN = /^g-[a-z0-9]{12}$/;

/** Marks the chat a task was dispatched to, so it cannot ask another bot back. */
export const TASK_WORKER_LABEL = "paseo-bots.task-worker";

export const RequesterSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bot"), botId: z.string().min(1).max(200), agentId: z.string().min(1).max(200) }),
  z.object({ kind: z.literal("user") }),
  z.object({ kind: z.literal("routine"), routineId: z.string().min(1).max(200) }),
]);
export type Requester = z.infer<typeof RequesterSchema>;

export const PlacementSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bot-home") }),
  z.object({ kind: z.literal("worktree"), branch: z.string().min(1).max(500), base: z.string().max(500) }),
]);
export type Placement = z.infer<typeof PlacementSchema>;

export const AttemptSchema = z.object({
  dispatchId: z.string().regex(DISPATCH_ID_PATTERN),
  taskId: z.string().regex(TASK_ID_PATTERN),
  index: z.number().int().min(1),
  agentId: z.string().min(1).max(300),
  placement: PlacementSchema,
  state: z.enum(ATTEMPT_STATES),
  retryOf: z.string().regex(DISPATCH_ID_PATTERN).nullable(),
  startedAt: z.string(),
  settledAt: z.string().nullable(),
  heartbeatAt: z.string().nullable(),
});
export type Attempt = z.infer<typeof AttemptSchema>;

export const GateResolutionSchema = z.object({
  value: z.string().max(2000),
  note: z.string().max(4000).nullable(),
  by: z.enum(["user", "coordinator"]),
  at: z.string(),
});
export type GateResolution = z.infer<typeof GateResolutionSchema>;

export const GateSchema = z.object({
  gateId: z.string().regex(GATE_ID_PATTERN),
  taskId: z.string().regex(TASK_ID_PATTERN),
  question: z.string().min(1).max(4000),
  options: z.array(z.string().max(500)).max(20).default([]),
  status: z.enum(GATE_STATUSES),
  interactionId: z.string().min(1).max(300),
  chatId: z.string().max(300).nullable(),
  resolution: GateResolutionSchema.nullable(),
  createdAt: z.string(),
});
export type Gate = z.infer<typeof GateSchema>;

export const EvidenceSchema = z.object({
  kind: z.enum(["test", "command", "url", "note"]),
  text: z.string().max(4000),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** A coordinator's record that it checked a completed task's evidence. */
export const TaskAcceptanceSchema = z.object({
  at: z.string(),
  by: z.string().min(1).max(200),
  evidence: z.array(EvidenceSchema).max(50),
  note: z.string().max(2000).nullable(),
});
export type TaskAcceptance = z.infer<typeof TaskAcceptanceSchema>;

export const TaskResultSchema = z.object({
  summary: z.string().max(4000),
  evidence: z.array(z.string().max(4000)).max(200),
  files: z.array(z.string().max(1000)).max(200),
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

export const TaskSchema = z.object({
  taskId: z.string().regex(TASK_ID_PATTERN),
  objective: z.string().min(1).max(2000),
  context: z.string().max(8000).default(""),
  targetBotId: z.string().min(1).max(200),
  requester: RequesterSchema,
  requestKey: z.string().max(300).nullable(),
  dependsOn: z.array(z.string().regex(TASK_ID_PATTERN)).max(50).default([]),
  maxAttempts: z.number().int().min(1).max(5).default(3),
  status: z.enum(TASK_STATUSES),
  /** Present only while the task is blocked; cleared when it unblocks or cancels. */
  blockedReason: z.string().max(2000).nullable().default(null),
  result: TaskResultSchema.nullable(),
  /** Set when a coordinator confirms the evidence; completed tasks may lack it. */
  acceptance: TaskAcceptanceSchema.nullable().default(null),
  activeDispatchId: z.string().regex(DISPATCH_ID_PATTERN).nullable(),
  attempts: z.array(AttemptSchema).default([]),
  gates: z.array(GateSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

export const ReceiptSchema = z.object({
  dispatchId: z.string().regex(DISPATCH_ID_PATTERN),
  taskId: z.string().regex(TASK_ID_PATTERN),
  outcome: z.enum(["succeeded", "failed"]),
  summary: z.string().max(4000),
  files: z.array(z.string().max(1000)).max(200),
  evidence: z.array(EvidenceSchema).max(50),
  remaining: z.string().max(4000).nullable(),
  reported: z.boolean(),
  at: z.string(),
});
export type Receipt = z.infer<typeof ReceiptSchema>;

export const InboxDeliverySchema = z.object({
  deliveryId: z.string().min(1).max(400),
  kind: z.enum(DELIVERY_KINDS),
  taskId: z.string().regex(TASK_ID_PATTERN).nullable(),
  dispatchId: z.string().regex(DISPATCH_ID_PATTERN).nullable(),
  subject: z.string().min(1).max(500),
  body: z.string().max(8000),
  createdAt: z.string(),
  ackedAt: z.string().nullable(),
});
export type InboxDelivery = z.infer<typeof InboxDeliverySchema>;

/** Terminal tasks never leave their final state; cancel and dispatch refuse them. */
export function isTerminalTask(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export type DispatchCheck = { ok: true } | { ok: false; reason: string };

/**
 * Whether this task can take a new attempt right now. Dependencies are checked
 * separately by the caller: this only looks at the task's own state. A task
 * with a pending gate, an open attempt, or no attempts left cannot dispatch.
 */
export function canDispatch(task: Task): DispatchCheck {
  if (task.status !== "ready") return { ok: false, reason: `Task is ${task.status}, not ready.` };
  if (task.activeDispatchId !== null) return { ok: false, reason: "A dispatch is already active." };
  if (task.attempts.some((attempt) => attempt.state === "dispatched" || attempt.state === "running")) return { ok: false, reason: "An attempt is still open." };
  if (task.attempts.length >= task.maxAttempts) return { ok: false, reason: `All ${task.maxAttempts} attempts are used.` };
  if (task.gates.some((gate) => gate.status === "pending")) return { ok: false, reason: "A gate is awaiting resolution." };
  return { ok: true };
}

export interface DeliveryKeyInput {
  kind: InboxDeliveryKind;
  taskId: string | null;
  dispatchId: string | null;
  seq: number;
}

/**
 * A stable name for one delivery. Repeating the same event (a retried report,
 * a repeat fallback settle) produces the same key, so the inbox stores it
 * once. Uses a separator, not a hash, so it stays dependency-free.
 */
export function deliveryKey(input: DeliveryKeyInput): string {
  return [input.kind, input.taskId ?? "", input.dispatchId ?? "", String(input.seq)].join("\0");
}
