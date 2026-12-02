import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  AttemptSchema,
  DELIVERY_KINDS,
  DISPATCH_ID_PATTERN,
  EvidenceSchema,
  GATE_ID_PATTERN,
  GateSchema,
  InboxDeliverySchema,
  ReceiptSchema,
  RequesterSchema,
  TASK_ID_PATTERN,
  TASK_STATUSES,
  TaskAcceptanceSchema,
  TaskSchema,
} from "../tasks";

const TaskId = z.string().regex(TASK_ID_PATTERN);
const DispatchId = z.string().regex(DISPATCH_ID_PATTERN);
const GateId = z.string().regex(GATE_ID_PATTERN);
const DeliveryKind = z.enum(DELIVERY_KINDS);

/**
 * Every task and every gate, optionally narrowed to some statuses or one target
 * bot. `gates` is the flat union of the returned tasks' gates, so the pending
 * screen can render every decision that waits on a user.
 */
export const tasksListRpc = defineRpc({
  name: "bots.tasks.list",
  input: z.object({
    statuses: z.array(z.enum(TASK_STATUSES)).max(8).optional(),
    botId: z.string().min(1).max(200).optional(),
  }),
  output: z.object({ tasks: z.array(TaskSchema), gates: z.array(GateSchema) }),
});

/** One task and the receipts its attempts produced. */
export const taskGetRpc = defineRpc({
  name: "bots.tasks.get",
  input: z.object({ taskId: TaskId }),
  output: z.object({ task: TaskSchema.nullable(), receipts: z.array(ReceiptSchema) }),
});

/** Creates a task; a repeated `requestKey` from the same requester returns the existing task. */
export const taskCreateRpc = defineRpc({
  name: "bots.tasks.create",
  input: z.object({
    objective: z.string().min(1).max(2000),
    context: z.string().max(8000).optional(),
    targetBotId: z.string().min(1).max(200),
    requester: RequesterSchema.optional(),
    requestKey: z.string().max(300).optional(),
    dependsOn: z.array(TaskId).max(50).optional(),
    maxAttempts: z.number().int().min(1).max(5).optional(),
  }),
  output: z.object({ task: TaskSchema }),
});

/** Starts an attempt and its worker chat; the coordinator owns the actual dispatch. */
export const taskDispatchRpc = defineRpc({
  name: "bots.tasks.dispatch",
  input: z.object({ taskId: TaskId, retryOf: DispatchId.optional() }),
  output: z.object({ task: TaskSchema, attempt: AttemptSchema }),
});

export const taskCancelRpc = defineRpc({
  name: "bots.tasks.cancel",
  input: z.object({ taskId: TaskId }),
  output: z.object({ task: TaskSchema }),
});

/** Blocks a task so the coordinator stops dispatching it until it is unblocked. */
export const taskBlockRpc = defineRpc({
  name: "bots.tasks.block",
  input: z.object({ taskId: TaskId, reason: z.string().min(1).max(2000) }),
  output: z.object({ task: TaskSchema }),
});

export const taskUnblockRpc = defineRpc({
  name: "bots.tasks.unblock",
  input: z.object({ taskId: TaskId }),
  output: z.object({ task: TaskSchema }),
});

/** Accepts a completed task after checking its evidence; a repeat is idempotent. */
export const taskAcceptRpc = defineRpc({
  name: "bots.tasks.accept",
  input: z.object({
    taskId: TaskId,
    evidence: z.array(EvidenceSchema).max(50).optional(),
    note: z.string().max(2000).optional(),
    by: z.enum(["user", "coordinator"]).optional(),
  }),
  output: z.object({ task: TaskSchema, acceptance: TaskAcceptanceSchema }),
});

/** A worker's report for one dispatch; a repeat is reported back as a duplicate, never applied twice. */
export const taskReportRpc = defineRpc({
  name: "bots.tasks.report",
  input: z.object({
    taskId: TaskId,
    dispatchId: DispatchId,
    outcome: z.enum(["succeeded", "failed"]),
    summary: z.string().max(4000),
    files: z.array(z.string().max(1000)).max(200).optional(),
    evidence: z.array(EvidenceSchema).max(50).optional(),
    remaining: z.string().max(4000).optional(),
  }),
  output: z.object({
    task: TaskSchema,
    receipt: ReceiptSchema,
    delivery: InboxDeliverySchema,
    duplicate: z.boolean(),
  }),
});

/**
 * Waits for inbox deliveries: returns the unacked ones that already match, then
 * the new ones as they arrive, up to `timeoutMs`. Nothing is acknowledged.
 */
export const taskWatchRpc = defineRpc({
  name: "bots.tasks.watch",
  input: z.object({
    taskIds: z.array(TaskId).max(200).optional(),
    kinds: z.array(DeliveryKind).max(DELIVERY_KINDS.length).optional(),
    timeoutMs: z.number().int().min(1).max(900_000).default(900_000),
  }),
  output: z.object({ deliveries: z.array(InboxDeliverySchema) }),
});

export const gateResolveRpc = defineRpc({
  name: "bots.gates.resolve",
  input: z.object({
    gateId: GateId,
    value: z.string().max(2000),
    note: z.string().max(4000).optional(),
    by: z.enum(["user", "coordinator"]).optional(),
  }),
  output: z.object({ task: TaskSchema, gate: GateSchema, delivery: InboxDeliverySchema }),
});

export const inboxListRpc = defineRpc({
  name: "bots.inbox.list",
  input: z.object({ unackedOnly: z.boolean().optional(), kinds: z.array(DeliveryKind).max(DELIVERY_KINDS.length).optional() }),
  output: z.object({ deliveries: z.array(InboxDeliverySchema) }),
});

export const inboxAckRpc = defineRpc({
  name: "bots.inbox.ack",
  input: z.object({ deliveryIds: z.array(z.string().min(1).max(400)).min(1).max(200) }),
  output: z.object({ acked: z.number().int().nonnegative() }),
});
