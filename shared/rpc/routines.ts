import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { BotId } from "./core";

/**
 * Where the run's card in the results chat stands. The obligation is saved with
 * the run itself, so a card whose last write failed is retried after a restart
 * without re-running the routine. Absent until a finished run's card is due.
 */
export const RoutineRunDeliverySchema = z.object({
  state: z.enum(["pending", "delivered", "undeliverable"]),
  attempts: z.number().int().min(0),
  lastAttemptAt: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
  lastError: z.string().nullable(),
  deliveredAt: z.string().nullable(),
});
export type RoutineRunDelivery = z.infer<typeof RoutineRunDeliverySchema>;

/** One run of a routine, like Paseo's ScheduleRun. */
export const RoutineRunSchema = z.object({
  id: z.string(),
  trigger: z.enum(["schedule", "manual", "webhook"]),
  /** When the run was due; for manual and webhook runs, when it was asked for. */
  scheduledFor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  status: z.enum(["running", "succeeded", "failed", "canceled", "skipped-busy", "skipped-missed"]),
  agentId: z.string().nullable(),
  /** The start of the bot's reply once the run finished. */
  output: z.string().nullable(),
  /** The run finished, but its reply couldn't be read back yet: the status is real, the summary is owed. */
  outputPending: z.boolean().optional(),
  error: z.string().nullable(),
  /** The results-chat card's delivery state; absent for runs without a results chat. */
  delivery: RoutineRunDeliverySchema.optional(),
});
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

/** A webhook request already accepted for a routine: same source, key and body must not start a second run. */
export const RoutineWebhookRequestSchema = z.object({
  runId: z.string(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.string(),
  at: z.string(),
});
export type RoutineWebhookRequest = z.infer<typeof RoutineWebhookRequestSchema>;

/** A run's card in the routine's results chat: a plugin timeline item that's replaced (same id) when the run finishes. */
export const RoutineRunCardSchema = RoutineRunSchema.pick({ trigger: true, scheduledFor: true, status: true, agentId: true, output: true, outputPending: true, error: true }).extend({ routineName: z.string() });
export type RoutineRunCard = z.infer<typeof RoutineRunCardSchema>;
export const ROUTINE_RUN_CARD = { kind: "routine-run", version: 1 } as const;

export const RoutineRecordSchema = z.object({
  /** The last time the schedule fired (runs, skips and misses), which the next due time counts from. */
  lastRunAt: z.string().nullable(),
  /** The latest runs, oldest first. */
  runs: z.array(RoutineRunSchema),
  /** Hashes of manual tool requests survive history trimming, so an old retry never reruns work. */
  manualRequests: z.record(z.string(), z.string()).optional(),
  /** Webhook requests by receipt (source + key), so a retried delivery never starts a second run. */
  webhookRequests: z.record(z.string(), RoutineWebhookRequestSchema).optional(),
});
export type RoutineRecord = z.infer<typeof RoutineRecordSchema>;

export const routineStatusRpc = defineRpc({
  name: "bots.routines.status",
  input: z.object({}),
  output: z.object({ scheduler: z.boolean(), timeZone: z.string(), error: z.string().nullable(), routines: z.record(z.string(), RoutineRecordSchema) }),
});

export const routineRunNowRpc = defineRpc({
  name: "bots.routines.run-now",
  input: z.object({ botId: BotId, routineId: z.string() }),
  output: z.object({ run: RoutineRunSchema }),
});

export const routineCancelRunRpc = defineRpc({
  name: "bots.routines.cancel-run",
  input: z.object({ botId: BotId, routineId: z.string().min(1).max(100), runId: z.string().min(1).max(100) }).strict(),
  output: z.object({ run: RoutineRunSchema, sessionReopened: z.boolean() }),
});

/** The routine's webhook URL on this host; `rotate` replaces its secret so the old URL stops working. */
export const routineWebhookRpc = defineRpc({
  name: "bots.routines.webhook",
  input: z.object({ routineId: z.string().regex(/^[a-z0-9-]+$/), rotate: z.boolean().optional() }),
  output: z.object({ url: z.string() }),
});
