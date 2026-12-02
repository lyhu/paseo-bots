import { z } from "zod";
import { foldText } from "../../shared/activity";
import { BOT_LABEL, type Bot } from "../../shared/bot";
import { ASKED_BY_LABEL, ASKED_IN_LABEL, ASK_NOTIFY_LABEL } from "../../shared/handoff";
import {
  DELIVERY_KINDS,
  DISPATCH_ID_PATTERN,
  EvidenceSchema,
  TASK_ID_PATTERN,
  TASK_STATUSES,
  TASK_WORKER_LABEL,
  type Attempt,
  type Receipt,
  type Task,
} from "../../shared/tasks";
import { newUuid } from "../../shared/uuid";
import { startChat } from "../chats";
import type { BotsHost } from "../host";
import { interactions } from "../interactions";
import type { Relay } from "../relay";
import { taskStore, tasksEnabled } from "../tasks";
import type { InteractionSpec } from "../../shared/interaction";
import { defineTool, type ToolCaller } from "./mcp";

// Task orchestration tools: one bot creates a durable task, dispatches it as a
// worker chat, and settles it from the worker's report (or a fallback when the
// chat ends without one). The store owns the state machine; these tools add
// identity checks, the dispatch prompt and the human-facing cards.

const TaskId = z.string().regex(TASK_ID_PATTERN);
const DispatchId = z.string().regex(DISPATCH_ID_PATTERN);

function requireTasks(): void {
  if (!tasksEnabled()) throw new Error("Task orchestration is disabled. Set PASEO_BOTS_TASKS=1.");
}

/**
 * Authors create, dispatch and block tasks. A dispatched worker or a delegated
 * chat must not start new work, or every request could fan out again.
 */
async function authoringAvailable(caller: ToolCaller): Promise<boolean> {
  if (!tasksEnabled() || caller.bot.contactBots === "off") return false;
  const chat = await caller.host.chatOf(caller.agentId).catch(() => null);
  const labels = chat?.labels ?? {};
  return !labels[TASK_WORKER_LABEL] && !labels[ASKED_BY_LABEL];
}

function readingAvailable(): boolean {
  return tasksEnabled();
}

/** Reporting and heartbeats only exist for the chat this task was dispatched to. */
async function workerAvailable(caller: ToolCaller): Promise<boolean> {
  if (!tasksEnabled()) return false;
  const tasks = await taskStore().list({ statuses: ["dispatched"] });
  return tasks.some((task) => task.targetBotId === caller.bot.id && task.attempts.some((attempt) => attempt.agentId === caller.agentId));
}

function assertWorker(caller: ToolCaller, task: Task, attempt: Attempt): void {
  if (task.targetBotId !== caller.bot.id) throw new Error("Only the target bot of this task can act on this dispatch.");
  if (attempt.agentId !== caller.agentId) throw new Error("Only the chat this task was dispatched to can act on this dispatch.");
}

async function resolveTarget(caller: ToolCaller, wanted: string): Promise<Bot> {
  const others = (await caller.host.bots()).filter((entry) => entry.id !== caller.bot.id && !entry.archived);
  const key = wanted.trim().toLowerCase();
  const exact = others.find((entry) => entry.id === wanted.trim());
  const named = others.filter((entry) => entry.name.trim().toLowerCase() === key);
  if (!exact && named.length > 1) throw new Error(`More than one bot is called "${wanted}". Use one of their ids: ${named.map((entry) => entry.id).join(", ")}.`);
  const target = exact ?? named[0];
  if (!target) throw new Error(others.length ? `There's no other bot called "${wanted}". Ask one of: ${others.map((entry) => entry.name).join(", ")}.` : "There are no other bots to ask.");
  if (target.hostId) throw new Error("This bot runs on another host. Task orchestration is available only on this Paseo host.");
  return target;
}

function resolvedGateNotes(task: Task): string {
  const lines = task.gates
    .filter((gate) => gate.status === "resolved" && gate.resolution)
    .map((gate) => {
      const note = gate.resolution?.note ? ` (${gate.resolution.note})` : "";
      return `- Q: ${foldText(gate.question, 500)} A: ${foldText(gate.resolution?.value ?? "", 500)}${note}`;
    });
  if (lines.length === 0) return "";
  const text = lines.join("\n");
  return `\nDecisions already made by the user:\n${text.length > 4_000 ? `${text.slice(0, 3_999)}…` : text}\n`;
}

function dispatchPrompt(task: Task, attempt: Attempt, target: Bot, note?: string): string {
  const context = task.context.trim() ? `\nContext:\n${task.context.trim()}\n` : "";
  const extra = note?.trim() ? `\nAdditional note from the requester:\n${note.trim()}\n` : "";
  const decisions = resolvedGateNotes(task);
  return `You are the worker for task ${task.taskId} (dispatch ${attempt.dispatchId}) on ${target.name}.
Objective: ${task.objective}
${context}${extra}${decisions}
Constraints:
- Work only on this task. Do not merge, publish, delete data or change shared branches.
- Do not ask the user in this chat. If a decision is needed, call gate_create with the question and options, then end your turn.
Reporting:
- Before you end this turn, call report_done with task_id "${task.taskId}", dispatch_id "${attempt.dispatchId}", outcome ("succeeded" or "failed"), a summary, files, evidence, and remaining work.
- Evidence must be checkable: the commands you ran and their results, test names, URLs, or file paths with line numbers. A report is your claim, not acceptance; the coordinator verifies it.
- For work longer than about 10 minutes, call heartbeat with the same task_id and dispatch_id so the coordinator can tell "still working" from "lost".
- If you need a human decision, call gate_create instead of waiting here.`;
}

export interface DispatchTaskOptions {
  retryOf?: string | null;
  /** The bot the caller expected to reach; a mismatch with the task is refused. */
  expectedTargetId?: string;
  /** Extra instructions from an ask_bot call, appended to the dispatch prompt. */
  note?: string;
}

function dispatchResult(input: { taskId: string; dispatchId: string; agentId: string; status: string; message: string }): string {
  return JSON.stringify(input);
}

interface DispatchCoreOptions extends DispatchTaskOptions {
  /** Who to attribute the chat to when the task was not created by a bot. */
  fallbackRequester?: { botId: string; agentId: string };
}

type DispatchCoreResult =
  | { ok: true; task: Task; attempt: Attempt; chatId: string }
  | { ok: false; kind: "not-dispatched"; task: Task; attempt: Attempt; message: string }
  | { ok: false; kind: "unknown"; task: Task; attempt: Attempt; chatId: string; message: string }
  | { ok: false; kind: "absent"; task: Task; attempt: Attempt; message: string; error: unknown };

/** The one dispatch implementation: validate, open an attempt, start the worker chat, mark it running. */
async function dispatchCore(host: BotsHost, relay: Relay, taskId: string, options: DispatchCoreOptions): Promise<DispatchCoreResult> {
  requireTasks();
  const store = taskStore();
  const task = await store.get(taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  if (options.expectedTargetId && task.targetBotId !== options.expectedTargetId) {
    throw new Error(`Task ${taskId} is assigned to a different bot.`);
  }
  const target = await host.bot(task.targetBotId);
  if (!target) throw new Error(`The bot this task targets (${task.targetBotId}) no longer exists.`);
  if (target.archived) throw new Error(`${target.name} is archived, so this task cannot be dispatched.`);
  if (target.hostId) throw new Error(`${target.name} runs on another host, so its chats can't be started from here.`);

  const agentId = newUuid();
  const dispatched = await store.dispatch({ taskId, agentId, retryOf: options.retryOf ?? null });
  const attempt = dispatched.attempt;
  if (dispatched.task.status !== "dispatched") {
    return { ok: false, kind: "not-dispatched", task: dispatched.task, attempt, message: `Task ${taskId} did not dispatch (it is ${dispatched.task.status}).` };
  }

  const requester = task.requester;
  const fallback = options.fallbackRequester;
  const askedBy = requester.kind === "bot" ? requester.botId : fallback?.botId;
  const askedIn = requester.kind === "bot" ? requester.agentId : fallback?.agentId;
  const labels: Record<string, string> = { [BOT_LABEL]: target.id, [TASK_WORKER_LABEL]: task.taskId };
  if (askedBy && askedIn) {
    labels[ASKED_BY_LABEL] = askedBy;
    labels[ASKED_IN_LABEL] = askedIn;
    labels[ASK_NOTIFY_LABEL] = "true";
  }

  let chatId = agentId;
  try {
    chatId = await startChat(host, relay, target, {
      agentId,
      prompt: dispatchPrompt(task, attempt, target, options.note),
      title: `Task ${task.taskId}: ${foldText(task.objective, 120)}`.slice(0, 200),
      labels,
    });
  } catch (error) {
    // A failed create may still have been accepted. Check once before saying anything.
    const snapshot = await host.requirePaseo().agents.ref(agentId).refresh().catch(() => "unreachable" as const);
    if (snapshot && snapshot !== "unreachable") {
      await store.markRunning(attempt.dispatchId).catch(() => {});
      return {
        ok: false,
        kind: "unknown",
        task: dispatched.task,
        attempt,
        chatId: agentId,
        message: `The chat for ${target.name} (${agentId}) exists but starting it could not be confirmed. Do not dispatch it again; check the host or use get_task.`,
      };
    }
    if (snapshot === null) {
      // Confirmed absent: close this attempt so the task does not stay stuck.
      await store.settleFromAgent({ dispatchId: attempt.dispatchId, state: "abandoned", summary: `The chat for ${target.name} was not created.` }).catch(() => {});
      return {
        ok: false,
        kind: "absent",
        task: dispatched.task,
        attempt,
        message: `The chat for ${target.name} could not be created, so this attempt was closed. Nothing was delivered; check the host before dispatching again.`,
        error,
      };
    }
    return {
      ok: false,
      kind: "unknown",
      task: dispatched.task,
      attempt,
      chatId: agentId,
      message: `Dispatching task ${taskId} to ${target.name} could not be confirmed. The outcome is unknown; do not dispatch it again. Check the host or use get_task.`,
    };
  }
  await store.markRunning(attempt.dispatchId);
  return { ok: true, task: dispatched.task, attempt, chatId };
}

/**
 * Dispatch one ready task from code that has no chat context (the RPC surface
 * used by a coordinator). Returns the task and the new attempt; the worker chat
 * uses the task's requester for its labels.
 */
export async function dispatchTaskToBot(host: BotsHost, relay: Relay, taskId: string, retryOf: string | null = null): Promise<{ task: Task; attempt: Attempt }> {
  const result = await dispatchCore(host, relay, taskId, { retryOf });
  if (result.ok) return { task: result.task, attempt: result.attempt };
  throw result.kind === "absent" && result.error instanceof Error ? result.error : new Error(result.message);
}

/**
 * Dispatch one ready task as a new worker chat. Shared by dispatch_task and by
 * ask_bot when it is given a task_id, so both paths write the same labels and
 * preamble.
 */
export async function dispatchTask(caller: ToolCaller, taskId: string, options: DispatchTaskOptions = {}): Promise<string> {
  const result = await dispatchCore(caller.host, caller.relay, taskId, { ...options, fallbackRequester: { botId: caller.bot.id, agentId: caller.agentId } });
  if (result.ok) {
    return dispatchResult({ taskId, dispatchId: result.attempt.dispatchId, agentId: result.chatId, status: "dispatched", message: `Dispatched task ${taskId} to the target bot in chat ${result.chatId}.` });
  }
  return dispatchResult({
    taskId,
    dispatchId: result.attempt.dispatchId,
    agentId: result.kind === "absent" || result.kind === "not-dispatched" ? "" : result.chatId,
    status: result.kind === "not-dispatched" ? result.task.status : result.kind === "absent" ? "ready" : "unknown",
    message: result.message,
  });
}

export const createTask = defineTool({
  name: "create_task",
  description: "Create a durable task for another bot on this host. Reuse the same request_key to make a retry safe: the same key and content return the existing task instead of creating another.",
  input: z.object({
    objective: z.string().trim().min(1).max(2000).describe("What must be done, stated so the worker can act on it without this chat."),
    context: z.string().max(8000).optional().describe("Background the worker needs: paths, constraints, links, prior decisions."),
    target_bot: z.string().trim().min(1).max(100).describe("The other bot's name or id."),
    request_key: z.string().trim().min(1).max(300).optional().describe("A stable key for this request. Reuse it exactly when retrying a lost response."),
    depends_on: z.array(TaskId).max(50).optional().describe("Tasks that must be completed before this one can dispatch."),
    max_attempts: z.number().int().min(1).max(5).optional().describe("How many attempts this task may use (default 3)."),
  }),
  available: authoringAvailable,
  async run({ objective, context, target_bot, request_key, depends_on, max_attempts }, caller) {
    requireTasks();
    const target = await resolveTarget(caller, target_bot);
    const task = await taskStore().create({
      objective,
      context: context ?? "",
      targetBotId: target.id,
      requester: { kind: "bot", botId: caller.bot.id, agentId: caller.agentId },
      requestKey: request_key ?? null,
      dependsOn: depends_on ?? [],
      maxAttempts: max_attempts ?? 3,
    });
    return JSON.stringify({ taskId: task.taskId, status: task.status, targetBotId: task.targetBotId, objective: task.objective, requestKey: task.requestKey });
  },
});

export const dispatchTaskTool = defineTool({
  name: "dispatch_task",
  description: "Dispatch a ready task to its target bot as a new worker chat. The worker gets the task id, dispatch id and reporting rules; do not call it twice for the same attempt.",
  input: z.object({
    task_id: TaskId.describe("The task to dispatch."),
    retry_of: DispatchId.optional().describe("The earlier dispatch this attempt retries, if any."),
  }),
  available: authoringAvailable,
  async run({ task_id, retry_of }, caller) {
    return dispatchTask(caller, task_id, { retryOf: retry_of ?? null });
  },
});

function receiptSummary(receipt: Receipt): Omit<Receipt, "evidence"> & { evidence: number } {
  const { evidence, ...rest } = receipt;
  return { ...rest, evidence: evidence.length };
}

export const reportDone = defineTool({
  name: "report_done",
  description: "Report the result of a dispatched task before you end your turn. This is the only way the coordinator learns the work is done; include checkable evidence.",
  input: z.object({
    task_id: TaskId.describe("The task id from the dispatch preamble."),
    dispatch_id: DispatchId.describe("This attempt's dispatch id. A receipt for an older dispatch is ignored."),
    outcome: z.enum(["succeeded", "failed"]).describe("Whether the task's objective was met."),
    summary: z.string().trim().min(1).max(4000).describe("What you did and what the result means; on failure, where it stopped."),
    files: z.array(z.string().max(1000)).max(200).optional().describe("Files created or changed."),
    evidence: z.array(EvidenceSchema).max(50).optional().describe("Checkable evidence: command and result, test names, URLs, file:line."),
    remaining: z.string().max(4000).optional().describe("What is left unfinished, if anything."),
  }),
  available: workerAvailable,
  async run({ task_id, dispatch_id, outcome, summary, files, evidence, remaining }, caller) {
    requireTasks();
    const store = taskStore();
    const task = await store.get(task_id);
    if (!task) throw new Error(`Unknown task: ${task_id}`);
    const attempt = task.attempts.find((candidate) => candidate.dispatchId === dispatch_id);
    if (!attempt) throw new Error(`Unknown dispatch ${dispatch_id} for task ${task_id}.`);
    assertWorker(caller, task, attempt);
    const result = await store.report({
      taskId: task_id,
      dispatchId: dispatch_id,
      outcome,
      summary,
      files: files ?? [],
      evidence: evidence ?? [],
      remaining: remaining ?? null,
      reported: true,
    });
    return JSON.stringify({
      taskId: task_id,
      dispatchId: dispatch_id,
      taskStatus: result.task.status,
      duplicate: result.duplicate,
      receipt: receiptSummary(result.receipt),
      deliveryId: result.delivery.deliveryId,
      ...(result.duplicate ? { note: "This dispatch was already settled; the task was not changed." } : {}),
    });
  },
});

export const listTasks = defineTool({
  name: "list_tasks",
  description: "List tasks on this host, optionally narrowed by status or target bot. Reads the store, not the chat history.",
  input: z.object({
    statuses: z.array(z.enum(TASK_STATUSES)).max(TASK_STATUSES.length).optional().describe("Only tasks in these states."),
    bot_id: z.string().trim().min(1).max(200).optional().describe("Only tasks targeting this bot id."),
  }),
  available: readingAvailable,
  async run({ statuses, bot_id }, _caller) {
    requireTasks();
    const tasks = await taskStore().list({ statuses, botId: bot_id });
    return JSON.stringify({ tasks });
  },
});

export const getTask = defineTool({
  name: "get_task",
  description: "Read one task with its attempts and gates, plus the receipts its attempts produced.",
  input: z.object({ task_id: TaskId.describe("The task id.") }),
  available: readingAvailable,
  async run({ task_id }, _caller) {
    requireTasks();
    const task = await taskStore().get(task_id);
    const receipts: Receipt[] = task ? await taskStore().listReceipts(task_id) : [];
    return JSON.stringify({ task, receipts });
  },
});

export const heartbeat = defineTool({
  name: "heartbeat",
  description: "Mark a long dispatch as still running so the coordinator can tell it apart from a lost worker.",
  input: z.object({
    task_id: TaskId.describe("The task id from the dispatch preamble."),
    dispatch_id: DispatchId.describe("This attempt's dispatch id."),
    note: z.string().max(1000).optional().describe("A short progress note."),
  }),
  available: workerAvailable,
  async run({ task_id, dispatch_id, note }, caller) {
    requireTasks();
    const store = taskStore();
    const task = await store.get(task_id);
    if (!task) throw new Error(`Unknown task: ${task_id}`);
    const attempt = task.attempts.find((candidate) => candidate.dispatchId === dispatch_id);
    if (!attempt) throw new Error(`Unknown dispatch ${dispatch_id} for task ${task_id}.`);
    assertWorker(caller, task, attempt);
    await store.heartbeat(dispatch_id, note);
    return JSON.stringify({ taskId: task_id, dispatchId: dispatch_id, ok: true });
  },
});

function gateSpec(question: string, options: string[], taskId: string): InteractionSpec {
  const title = question.slice(0, 160);
  const description = `Task ${taskId} is blocked until you answer.`;
  const choices = options.map((option) => option.trim()).filter(Boolean).slice(0, 20);
  if (choices.length > 0) {
    return {
      kind: "choice",
      title,
      description,
      options: choices.map((label, index) => ({ id: `option-${index + 1}`, label: label.slice(0, 160) })),
      multiple: false,
      submitLabel: "Answer",
    };
  }
  return {
    kind: "confirm",
    title,
    description,
    preview: question,
    actions: [
      { id: "approve", label: "Approve", primary: true },
      { id: "reject", label: "Reject", primary: false },
    ],
  };
}

export const gateCreate = defineTool({
  name: "gate_create",
  description: "Ask the user for a decision the task needs. This shows a card in this chat and blocks the task until it is answered; do not keep working in the chat.",
  input: z.object({
    task_id: TaskId.describe("The task id from the dispatch preamble."),
    dispatch_id: DispatchId.describe("This attempt's dispatch id."),
    question: z.string().trim().min(1).max(4000).describe("The decision needed, short enough to read in a card."),
    options: z.array(z.string().max(500)).max(20).optional().describe("Answers to choose from; omit for a yes/no confirmation."),
  }),
  available: workerAvailable,
  async run({ task_id, dispatch_id, question, options }, caller) {
    requireTasks();
    const store = taskStore();
    const task = await store.get(task_id);
    if (!task) throw new Error(`Unknown task: ${task_id}`);
    const attempt = task.attempts.find((candidate) => candidate.dispatchId === dispatch_id);
    if (!attempt) throw new Error(`Unknown dispatch ${dispatch_id} for task ${task_id}.`);
    assertWorker(caller, task, attempt);
    const card = await interactions.create({
      botId: caller.bot.id,
      agentId: caller.agentId,
      spec: gateSpec(question, options ?? [], task_id),
      key: `task-gate-${task_id}-${dispatch_id}`,
    }, caller.host.requirePaseo());
    const { gate } = await store.createGate({ taskId: task_id, question, options: options ?? [], interactionId: card.id, chatId: caller.agentId });
    return JSON.stringify({ gateId: gate.gateId, interactionId: card.id, taskId: task_id, status: "waiting-gate", message: "The task is blocked until the user answers this card." });
  },
});

export const acceptTask = defineTool({
  name: "accept_task",
  description: "Accept a finished task after checking its evidence. Acceptance records who verified it; repeating it returns the existing acceptance instead of creating another.",
  input: z.object({
    task_id: TaskId.describe("The task to accept."),
    evidence: z.array(EvidenceSchema).max(50).optional().describe("The evidence you checked: commands and results, test names, URLs, file:line."),
    note: z.string().max(2000).optional().describe("What you verified, or anything the result leaves open."),
  }),
  available: authoringAvailable,
  async run({ task_id, evidence, note }, caller) {
    requireTasks();
    const result = await taskStore().accept(task_id, { by: caller.bot.id, evidence: evidence ?? [], note: note ?? null });
    return JSON.stringify({ task: result.task, acceptance: result.acceptance });
  },
});

export const blockTask = defineTool({
  name: "block_task",
  description: "Park a task as blocked so no attempt is dispatched. Use it when the coordinator cannot decide or needs outside action; unblock it before dispatch again.",
  input: z.object({
    task_id: TaskId.describe("The task to block."),
    reason: z.string().trim().min(1).max(2000).describe("Why the task is blocked and what must change before it continues."),
  }),
  available: authoringAvailable,
  async run({ task_id, reason }, _caller) {
    requireTasks();
    const task = await taskStore().block(task_id, reason);
    return JSON.stringify({ task });
  },
});

export const unblockTask = defineTool({
  name: "unblock_task",
  description: "Return a blocked task to the ready queue.",
  input: z.object({
    task_id: TaskId.describe("The task to unblock."),
  }),
  available: authoringAvailable,
  async run({ task_id }, _caller) {
    requireTasks();
    const task = await taskStore().unblock(task_id);
    return JSON.stringify({ task });
  },
});

export const inboxList = defineTool({
  name: "inbox_list",
  description: "Read the task inbox: worker completions, escalations, questions and gate resolutions. Acknowledge what you have read with inbox_ack.",
  input: z.object({
    unacked_only: z.boolean().optional().describe("Only deliveries not acknowledged yet."),
    kinds: z.array(z.enum(DELIVERY_KINDS)).max(DELIVERY_KINDS.length).optional().describe("Only these delivery kinds."),
  }),
  available: authoringAvailable,
  async run({ unacked_only, kinds }, _caller) {
    requireTasks();
    const deliveries = await taskStore().listInbox({ unackedOnly: unacked_only ?? false, kinds });
    return JSON.stringify({ deliveries });
  },
});

export const inboxAck = defineTool({
  name: "inbox_ack",
  description: "Mark inbox deliveries as read. Unacknowledged deliveries are delivered again by the coordinator.",
  input: z.object({
    delivery_ids: z.array(z.string().min(1).max(400)).min(1).max(400).describe("The delivery ids to acknowledge."),
  }),
  available: authoringAvailable,
  async run({ delivery_ids }, _caller) {
    requireTasks();
    const acknowledged = await taskStore().ack(delivery_ids);
    return JSON.stringify({ acknowledged });
  },
});

export const TASK_TOOLS = [createTask, dispatchTaskTool, reportDone, acceptTask, listTasks, getTask, heartbeat, gateCreate, blockTask, unblockTask, inboxList, inboxAck] as const;
