import { foldText } from "../shared/activity";
import { BOT_LABEL, type Bot } from "../shared/bot";
import { ASKED_BY_LABEL, ASKED_IN_LABEL, ASK_NOTIFY_LABEL } from "../shared/handoff";
import { TASK_WORKER_LABEL, type Attempt, type Task } from "../shared/tasks";
import { newUuid } from "../shared/uuid";
import { startChat } from "./chats";
import type { BotsHost } from "./host";
import type { Relay } from "./relay";
import { taskStore, tasksEnabled } from "./tasks";
import type { ToolCaller } from "./tools/mcp";

// Task dispatch orchestration: validate the target, open an attempt, start the
// worker chat and settle the attempt's fate when the chat cannot be confirmed.
// Both the MCP tools and the task RPC depend on this module instead of on each
// other; it owns the prompt, the labels and the unknown/absent outcomes.

export interface DispatchTaskOptions {
  retryOf?: string | null;
  /** The bot the caller expected to reach; a mismatch with the task is refused. */
  expectedTargetId?: string;
  /** Extra instructions from an ask_bot call, appended to the dispatch prompt. */
  note?: string;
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

function requireTasks(): void {
  if (!tasksEnabled()) throw new Error("Task orchestration is disabled. Set PASEO_BOTS_TASKS=1.");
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

function dispatchResult(input: { taskId: string; dispatchId: string; agentId: string; status: string; message: string }): string {
  return JSON.stringify(input);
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
