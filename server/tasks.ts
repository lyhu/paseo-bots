import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  AttemptSchema,
  GateSchema,
  InboxDeliverySchema,
  ReceiptSchema,
  TaskAcceptanceSchema,
  TaskSchema,
  canDispatch,
  deliveryKey,
  isTerminalTask,
  type Attempt,
  type DeliveryKeyInput,
  type Evidence,
  type Gate,
  type InboxDelivery,
  type InboxDeliveryKind,
  type Placement,
  type Receipt,
  type Requester,
  type Task,
  type TaskAcceptance,
  type TaskStatus,
} from "../shared/tasks";
import { pluginDataPath } from "./bot-home";
import { DocumentStore } from "./document-store";
import { atomicWrite, readRegularText } from "./files";

// Tasks and their inbox share one single-writer queue: a report settles the
// attempt, writes a receipt and appends a delivery, and a reader must never see
// half of that. Both files are rewritten after every change; the store is
// small enough (500 tasks, 2000 deliveries) that this stays simple.

const MAX_TASKS = 500;
const MAX_DELIVERIES = 2_000;
const TASKS_FILE_LIMIT = 32 * 1024 * 1024;
const INBOX_FILE_LIMIT = 32 * 1024 * 1024;

export function tasksEnabled(): boolean {
  return process.env.PASEO_BOTS_TASKS === "1";
}

let sharedStore: Tasks | null = null;

/**
 * The process-wide store. Tools and RPC handlers must share one instance so
 * they share one write queue; a second Tasks() would break single-writer.
 */
export function taskStore(): Tasks {
  sharedStore ??= new Tasks();
  return sharedStore;
}

interface State {
  tasks: Task[];
  receipts: Receipt[];
  deliveries: InboxDelivery[];
}

export interface CreateTaskInput {
  objective: string;
  context?: string;
  targetBotId: string;
  requester: Requester;
  requestKey?: string | null;
  dependsOn?: string[];
  maxAttempts?: number;
}

export interface DispatchInput {
  taskId: string;
  agentId: string;
  placement?: Placement;
  retryOf?: string | null;
}

export interface ReportInput {
  taskId: string;
  dispatchId: string;
  outcome: "succeeded" | "failed";
  summary: string;
  files?: string[];
  evidence?: Evidence[];
  remaining?: string | null;
  reported?: boolean;
}

export interface ReportResult {
  task: Task;
  receipt: Receipt;
  delivery: InboxDelivery;
  duplicate: boolean;
}

export interface AcceptInput {
  by: string;
  evidence?: Evidence[];
  note?: string | null;
}

export interface AcceptResult {
  task: Task;
  acceptance: TaskAcceptance;
}

export interface SettleFromAgentInput {
  dispatchId: string;
  state: "succeeded" | "failed" | "timed-out" | "abandoned";
  summary?: string;
  error?: string;
}

export interface SettleResult {
  task: Task;
  receipt: Receipt;
  delivery: InboxDelivery;
}

export interface CreateGateInput {
  taskId: string;
  question: string;
  options?: string[];
  interactionId: string;
  chatId?: string | null;
}

export interface ResolveGateInput {
  gateId: string;
  value: string;
  note?: string | null;
  by?: "user" | "coordinator";
}

export interface TaskFilter {
  statuses?: TaskStatus[];
  botId?: string;
}

export interface InboxFilter {
  unackedOnly?: boolean;
  kinds?: InboxDeliveryKind[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: "t" | "d" | "g"): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function requesterIdentity(requester: Requester): string {
  switch (requester.kind) {
    case "bot":
      return `bot:${requester.botId}:${requester.agentId}`;
    case "routine":
      return `routine:${requester.routineId}`;
    case "user":
      return "user";
  }
}

function digestOfTask(task: Task): string {
  return JSON.stringify({
    objective: task.objective,
    context: task.context,
    targetBotId: task.targetBotId,
    dependsOn: [...task.dependsOn].sort(),
    maxAttempts: task.maxAttempts,
  });
}

function deliveryIdFor(input: DeliveryKeyInput): string {
  return `dlv-${deliveryKey(input).replace(/\0/g, "~")}`;
}

export class Tasks {
  private listeners = new Set<() => void>();
  /** 两个文件同属一个事务：任何修改都经过同一个写队列。 */
  private readonly document = new DocumentStore<State>(
    () => this.readState(),
    (state) => {
      this.trim(state);
      return this.writeState(state);
    },
    () => this.notify(),
  );

  constructor(
    private readonly tasksPath = join(pluginDataPath(), "tasks.json"),
    private readonly inboxPath = join(pluginDataPath(), "inbox.json"),
  ) {}

  private async readJson(path: string, limit: number): Promise<unknown> {
    const text = await readRegularText(path, limit);
    if (text === null) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new Error(`Couldn't parse ${path}. The existing file was kept intact.`, { cause: error });
    }
  }

  /** Reads both files, skipping individual rows that no longer match the schema. */
  private async readState(): Promise<State> {
    const rawTasks = await this.readJson(this.tasksPath, TASKS_FILE_LIMIT);
    let tasksRaw: unknown = [];
    let receiptsRaw: unknown = [];
    if (Array.isArray(rawTasks)) {
      tasksRaw = rawTasks;
    } else if (rawTasks && typeof rawTasks === "object") {
      const envelope = rawTasks as { tasks?: unknown; receipts?: unknown };
      tasksRaw = envelope.tasks ?? [];
      receiptsRaw = envelope.receipts ?? [];
      if (!Array.isArray(tasksRaw)) throw new Error("The tasks file must contain a tasks array.");
    }
    const tasks: Task[] = [];
    for (const [index, value] of (Array.isArray(tasksRaw) ? tasksRaw : []).entries()) {
      const parsed = TaskSchema.safeParse(value);
      if (!parsed.success) {
        console.warn(`paseo-bots: skipped invalid task in ${this.tasksPath} at index ${index}: ${parsed.error.message}`);
        continue;
      }
      // A task can never hold more attempts than it allows; a row that does is corrupt.
      if (parsed.data.attempts.length > parsed.data.maxAttempts) {
        console.warn(`paseo-bots: skipped task ${parsed.data.taskId} in ${this.tasksPath} at index ${index}: more attempts than its limit`);
        continue;
      }
      tasks.push(parsed.data);
    }
    const receipts: Receipt[] = [];
    for (const [index, value] of (Array.isArray(receiptsRaw) ? receiptsRaw : []).entries()) {
      const parsed = ReceiptSchema.safeParse(value);
      if (!parsed.success) {
        console.warn(`paseo-bots: skipped invalid receipt in ${this.tasksPath} at index ${index}: ${parsed.error.message}`);
        continue;
      }
      receipts.push(parsed.data);
    }

    const rawInbox = await this.readJson(this.inboxPath, INBOX_FILE_LIMIT);
    let deliveriesRaw: unknown = [];
    if (Array.isArray(rawInbox)) {
      deliveriesRaw = rawInbox;
    } else if (rawInbox && typeof rawInbox === "object") {
      deliveriesRaw = (rawInbox as { deliveries?: unknown }).deliveries ?? [];
      if (!Array.isArray(deliveriesRaw)) throw new Error("The inbox file must contain a deliveries array.");
    }
    const deliveries: InboxDelivery[] = [];
    for (const [index, value] of (Array.isArray(deliveriesRaw) ? deliveriesRaw : []).entries()) {
      const parsed = InboxDeliverySchema.safeParse(value);
      if (!parsed.success) {
        console.warn(`paseo-bots: skipped invalid delivery in ${this.inboxPath} at index ${index}: ${parsed.error.message}`);
        continue;
      }
      deliveries.push(parsed.data);
    }
    return { tasks, receipts, deliveries };
  }

  private async writeState(state: State): Promise<void> {
    for (const [index, task] of state.tasks.entries()) {
      const parsed = TaskSchema.safeParse(task);
      if (!parsed.success) throw new Error(`Refusing to write invalid task at index ${index}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    for (const [index, delivery] of state.deliveries.entries()) {
      const parsed = InboxDeliverySchema.safeParse(delivery);
      if (!parsed.success) throw new Error(`Refusing to write invalid delivery at index ${index}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    await atomicWrite(this.tasksPath, JSON.stringify({ version: 1, tasks: state.tasks, receipts: state.receipts }, null, 2));
    await atomicWrite(this.inboxPath, JSON.stringify({ version: 1, deliveries: state.deliveries }, null, 2));
  }

  /**
   * Evicts the oldest terminal tasks and already-acked deliveries when a store
   * grows past its cap. Anything over the cap that cannot be evicted is an
   * error, never a silent truncation.
   */
  private trim(state: State): void {
    if (state.tasks.length > MAX_TASKS) {
      const removable = state.tasks
        .filter((task) => isTerminalTask(task.status))
        .sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt));
      while (state.tasks.length > MAX_TASKS && removable.length > 0) {
        const victim = removable.shift()!;
        const index = state.tasks.indexOf(victim);
        if (index >= 0) state.tasks.splice(index, 1);
      }
      if (state.tasks.length > MAX_TASKS) throw new Error(`The task store is full (${MAX_TASKS} tasks). Finish or cancel a task before creating another.`);
    }
    for (const task of state.tasks) {
      if (task.attempts.length > task.maxAttempts) throw new Error(`Task ${task.taskId} has more attempts than its limit (${task.maxAttempts}).`);
    }
    const liveTaskIds = new Set(state.tasks.map((task) => task.taskId));
    state.receipts = state.receipts.filter((receipt) => liveTaskIds.has(receipt.taskId));

    if (state.deliveries.length > MAX_DELIVERIES) {
      const removable = state.deliveries
        .filter((delivery) => delivery.ackedAt !== null)
        .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
      while (state.deliveries.length > MAX_DELIVERIES && removable.length > 0) {
        const victim = removable.shift()!;
        const index = state.deliveries.indexOf(victim);
        if (index >= 0) state.deliveries.splice(index, 1);
      }
      if (state.deliveries.length > MAX_DELIVERIES) throw new Error(`The inbox is full (${MAX_DELIVERIES} deliveries). Acknowledge some before producing more.`);
    }
  }

  private change<T>(work: (state: State) => T | Promise<T>): Promise<T> {
    return this.document.change(work);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A UI subscriber must not break persistence.
      }
    }
  }

  /** Appends one delivery, or returns the existing one with the same stable id. */
  private deliver(state: State, input: { kind: InboxDeliveryKind; taskId: string | null; dispatchId: string | null; seq: number; subject: string; body: string }): InboxDelivery {
    const deliveryId = deliveryIdFor(input);
    const existing = state.deliveries.find((delivery) => delivery.deliveryId === deliveryId);
    if (existing) return existing;
    const delivery: InboxDelivery = {
      deliveryId,
      kind: input.kind,
      taskId: input.taskId,
      dispatchId: input.dispatchId,
      subject: input.subject.slice(0, 500),
      body: input.body.slice(0, 8000),
      createdAt: nowIso(),
      ackedAt: null,
    };
    state.deliveries.push(delivery);
    return delivery;
  }

  private escalation(state: State, task: Task, attempt: Attempt, detail: string): InboxDelivery {
    return this.deliver(state, {
      kind: "escalation",
      taskId: task.taskId,
      dispatchId: attempt.dispatchId,
      seq: 0,
      subject: `Task ${task.taskId} needs attention`,
      body: `All ${task.maxAttempts} attempts failed.\n\n${detail}`,
    });
  }

  private findTask(state: State, taskId: string): Task {
    const task = state.tasks.find((candidate) => candidate.taskId === taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    return task;
  }

  private findAttempt(task: Task, dispatchId: string): Attempt {
    const attempt = task.attempts.find((candidate) => candidate.dispatchId === dispatchId);
    if (!attempt) throw new Error(`Unknown dispatch ${dispatchId} for task ${task.taskId}`);
    return attempt;
  }

  create(input: CreateTaskInput): Promise<Task> {
    const at = nowIso();
    const digest = JSON.stringify({
      objective: input.objective,
      context: input.context ?? "",
      targetBotId: input.targetBotId,
      dependsOn: [...(input.dependsOn ?? [])].sort(),
      maxAttempts: input.maxAttempts ?? 3,
    });
    return this.change((state) => {
      if (input.requestKey != null) {
        const identity = requesterIdentity(input.requester);
        const existing = state.tasks.find((task) => task.requestKey === input.requestKey && requesterIdentity(task.requester) === identity);
        if (existing) {
          if (digestOfTask(existing) !== digest) throw new Error(`requestKey "${input.requestKey}" was already used for a different task.`);
          return existing;
        }
      }
      const task: Task = {
        taskId: newId("t"),
        objective: input.objective,
        context: input.context ?? "",
        targetBotId: input.targetBotId,
        requester: input.requester,
        requestKey: input.requestKey ?? null,
        dependsOn: input.dependsOn ?? [],
        maxAttempts: input.maxAttempts ?? 3,
        status: "ready",
        blockedReason: null,
        result: null,
        acceptance: null,
        activeDispatchId: null,
        attempts: [],
        gates: [],
        createdAt: at,
        updatedAt: at,
      };
      const parsed = TaskSchema.safeParse(task);
      if (!parsed.success) throw new Error(`Cannot create this task: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
      state.tasks.push(parsed.data);
      return parsed.data;
    });
  }

  get(taskId: string): Promise<Task | null> {
    return this.document.readQueued((state) => state.tasks.find((task) => task.taskId === taskId) ?? null);
  }

  list(filter: TaskFilter = {}): Promise<Task[]> {
    return this.document.readQueued((state) => state.tasks.filter((task) => {
      if (filter.statuses && !filter.statuses.includes(task.status)) return false;
      if (filter.botId && task.targetBotId !== filter.botId) return false;
      return true;
    }));
  }

  /** The task a worker chat belongs to, preferring the most recently updated match. */
  taskForAgent(agentId: string): Promise<Task | null> {
    return this.document.readQueued((state) => {
      let found: Task | null = null;
      for (const task of state.tasks) {
        if (!task.attempts.some((attempt) => attempt.agentId === agentId)) continue;
        if (!found || Date.parse(task.updatedAt) > Date.parse(found.updatedAt)) found = task;
      }
      return found;
    });
  }

  /** The live (dispatched or running) attempt of a worker chat, with its task. */
  activeAttemptForAgent(agentId: string): Promise<{ task: Task; attempt: Attempt } | null> {
    return this.document.readQueued((state) => {
      for (const task of state.tasks) {
        const attempt = task.attempts.find((candidate) => candidate.agentId === agentId
          && (candidate.state === "dispatched" || candidate.state === "running"));
        if (attempt) return { task, attempt };
      }
      return null;
    });
  }

  /** The task gate shown by an interaction card, if any. */
  taskForInteraction(interactionId: string): Promise<{ task: Task; gate: Gate } | null> {
    return this.document.readQueued((state) => {
      for (const task of state.tasks) {
        const gate = task.gates.find((candidate) => candidate.interactionId === interactionId);
        if (gate) return { task, gate };
      }
      return null;
    });
  }

  dispatch(input: DispatchInput): Promise<{ task: Task; attempt: Attempt }> {
    const at = nowIso();
    return this.change((state) => {
      const task = this.findTask(state, input.taskId);
      if (input.retryOf != null) {
        const source = task.attempts.find((attempt) => attempt.dispatchId === input.retryOf);
        if (!source) throw new Error(`retryOf ${input.retryOf} is not an attempt of task ${task.taskId}.`);
        if (task.activeDispatchId === input.retryOf) throw new Error(`retryOf cannot point at the active attempt ${input.retryOf}.`);
      }
      const check = canDispatch(task);
      if (!check.ok) {
        // Only a ready task that somehow kept an exhausted attempt list may be
        // auto-failed; an active, gated or blocked task keeps its state.
        if (task.status === "ready" && task.attempts.length >= task.maxAttempts) {
          task.status = "failed";
          task.activeDispatchId = null;
          task.updatedAt = at;
          const last = task.attempts[task.attempts.length - 1];
          if (last) this.escalation(state, task, last, "No attempts remain after the last failure.");
          if (!last) throw new Error(`Task ${task.taskId} has no attempts left and no attempt to report.`);
          return { task, attempt: last };
        }
        throw new Error(check.reason);
      }
      for (const dependencyId of task.dependsOn) {
        const dependency = state.tasks.find((candidate) => candidate.taskId === dependencyId);
        if (!dependency) throw new Error(`Task ${task.taskId} depends on unknown task ${dependencyId}.`);
        if (dependency.status !== "completed") throw new Error(`Task ${task.taskId} depends on ${dependencyId}, which is ${dependency.status}, not completed.`);
        if (dependency.acceptance === null) throw new Error(`Task ${task.taskId} depends on ${dependencyId}, which is completed but not accepted.`);
      }
      const attempt: Attempt = {
        dispatchId: newId("d"),
        taskId: task.taskId,
        index: task.attempts.length + 1,
        agentId: input.agentId,
        placement: input.placement ?? { kind: "bot-home" },
        state: "dispatched",
        retryOf: input.retryOf ?? null,
        startedAt: at,
        settledAt: null,
        heartbeatAt: null,
      };
      const parsed = AttemptSchema.safeParse(attempt);
      if (!parsed.success) throw new Error(`Cannot dispatch this task: ${parsed.error.issues[0]?.message ?? "invalid attempt"}`);
      task.attempts.push(parsed.data);
      task.status = "dispatched";
      task.activeDispatchId = parsed.data.dispatchId;
      task.updatedAt = at;
      return { task, attempt: parsed.data };
    });
  }

  markRunning(dispatchId: string): Promise<void> {
    const at = nowIso();
    return this.change((state) => {
      const task = state.tasks.find((candidate) => candidate.activeDispatchId === dispatchId);
      if (!task) return;
      const attempt = task.attempts.find((candidate) => candidate.dispatchId === dispatchId);
      if (!attempt) return;
      attempt.state = "running";
      attempt.heartbeatAt = at;
      task.updatedAt = at;
    });
  }

  report(input: ReportInput): Promise<ReportResult> {
    const at = nowIso();
    return this.change((state) => {
      const task = this.findTask(state, input.taskId);
      const attempt = this.findAttempt(task, input.dispatchId);
      const existingReceipt = state.receipts.find((receipt) => receipt.dispatchId === input.dispatchId);
      const existingDelivery = state.deliveries.find((delivery) => delivery.kind === "worker_done" && delivery.dispatchId === input.dispatchId);

      // A stale dispatch cannot move the task; report it back as a duplicate
      // without touching state. A repeated report of the active attempt is the
      // same case once the first report has cleared activeDispatchId.
      if (task.activeDispatchId !== input.dispatchId) {
        const receipt = existingReceipt ?? this.conflictReceipt(task, attempt, input, at);
        const delivery = existingDelivery ?? {
          deliveryId: deliveryIdFor({ kind: "worker_done", taskId: task.taskId, dispatchId: attempt.dispatchId, seq: attempt.index }),
          kind: "worker_done" as const,
          taskId: task.taskId,
          dispatchId: attempt.dispatchId,
          subject: `Task ${task.taskId}: ${input.outcome}`,
          body: input.summary.slice(0, 8000),
          createdAt: at,
          ackedAt: null,
        };
        return { task, receipt, delivery, duplicate: true };
      }

      if (existingReceipt) return { task, receipt: existingReceipt, delivery: existingDelivery ?? this.deliver(state, {
        kind: "worker_done", taskId: task.taskId, dispatchId: attempt.dispatchId, seq: attempt.index, subject: `Task ${task.taskId}: ${existingReceipt.outcome}`, body: existingReceipt.summary,
      }), duplicate: true };

      const receipt = this.buildReceipt(task, attempt, {
        outcome: input.outcome,
        summary: input.summary,
        files: input.files ?? [],
        evidence: input.evidence ?? [],
        remaining: input.remaining ?? null,
        reported: input.reported ?? true,
        at,
      });
      state.receipts.push(receipt);

      attempt.state = input.outcome === "succeeded" ? "succeeded" : "failed";
      attempt.settledAt = at;
      task.activeDispatchId = null;
      task.updatedAt = at;
      if (input.outcome === "succeeded") {
        task.status = "completed";
        task.result = { summary: receipt.summary, evidence: receipt.evidence.map((evidence) => evidence.text), files: receipt.files };
      } else if (task.attempts.length < task.maxAttempts) {
        task.status = "ready";
      } else {
        task.status = "failed";
        this.escalation(state, task, attempt, receipt.summary || "The worker reported a failure.");
      }
      const delivery = this.deliver(state, {
        kind: "worker_done",
        taskId: task.taskId,
        dispatchId: attempt.dispatchId,
        seq: attempt.index,
        subject: `Task ${task.taskId}: ${input.outcome}`,
        body: receipt.summary,
      });
      return { task, receipt, delivery, duplicate: false };
    });
  }

  /** A fallback settle when the worker agent ends without a report. */
  settleFromAgent(input: SettleFromAgentInput): Promise<SettleResult | null> {
    const at = nowIso();
    return this.change((state) => {
      const task = state.tasks.find((candidate) => candidate.activeDispatchId === input.dispatchId);
      if (!task) return null;
      const attempt = task.attempts.find((candidate) => candidate.dispatchId === input.dispatchId);
      if (!attempt) return null;
      if (state.receipts.some((receipt) => receipt.dispatchId === input.dispatchId)) return null;

      const outcome: "succeeded" | "failed" = input.state === "succeeded" ? "succeeded" : "failed";
      const summary = input.summary ?? input.error ?? `Agent ${input.state}.`;
      const receipt = this.buildReceipt(task, attempt, { outcome, summary, files: [], evidence: [], remaining: null, reported: false, at });
      state.receipts.push(receipt);
      attempt.state = input.state;
      attempt.settledAt = at;
      task.activeDispatchId = null;
      task.updatedAt = at;
      if (outcome === "succeeded") {
        task.status = "completed";
        task.result = { summary: receipt.summary, evidence: [], files: [] };
      } else if (task.attempts.length < task.maxAttempts) {
        task.status = "ready";
      } else {
        task.status = "failed";
        this.escalation(state, task, attempt, receipt.summary);
      }
      const delivery = this.deliver(state, { kind: "worker_done", taskId: task.taskId, dispatchId: attempt.dispatchId, seq: attempt.index, subject: `Task ${task.taskId}: ${outcome}`, body: receipt.summary });
      return { task, receipt, delivery };
    });
  }

  /** Records that a coordinator checked a completed task's evidence. */
  accept(taskId: string, input: AcceptInput): Promise<AcceptResult> {
    const at = nowIso();
    return this.change((state) => {
      const task = this.findTask(state, taskId);
      if (task.status !== "completed") throw new Error(`Task ${taskId} is ${task.status}; only completed tasks can be accepted.`);
      if (task.acceptance !== null) return { task, acceptance: task.acceptance };

      const latest = [...state.receipts].reverse().find((receipt) => receipt.taskId === taskId);
      const seen = new Set<string>();
      const evidence = [...(latest?.evidence ?? []), ...(input.evidence ?? [])].filter((entry) => {
        const key = `${entry.kind}\0${entry.text}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (evidence.length === 0) throw new Error("No evidence to accept: the latest receipt has none and none was supplied.");
      if (evidence.length > 50) throw new Error("Acceptance evidence exceeds 50 items.");

      const acceptance: TaskAcceptance = { at, by: input.by, evidence, note: input.note ?? null };
      const parsed = TaskAcceptanceSchema.safeParse(acceptance);
      if (!parsed.success) throw new Error(`Cannot accept this task: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
      task.acceptance = parsed.data;
      task.updatedAt = at;
      return { task, acceptance: parsed.data };
    });
  }

  heartbeat(dispatchId: string, note?: string): Promise<void> {
    const at = nowIso();
    return this.change((state) => {
      const task = state.tasks.find((candidate) => candidate.activeDispatchId === dispatchId);
      if (!task) return;
      const attempt = task.attempts.find((candidate) => candidate.dispatchId === dispatchId);
      if (!attempt) return;
      attempt.heartbeatAt = at;
      task.updatedAt = at;
      this.deliver(state, {
        kind: "heartbeat",
        taskId: task.taskId,
        dispatchId: attempt.dispatchId,
        seq: 0,
        subject: `Task ${task.taskId} heartbeat`,
        body: note ?? "still running",
      });
    });
  }

  createGate(input: CreateGateInput): Promise<{ task: Task; gate: Gate }> {
    const at = nowIso();
    return this.change((state) => {
      const task = this.findTask(state, input.taskId);
      if (isTerminalTask(task.status)) throw new Error(`Task ${task.taskId} is ${task.status}; it cannot open a gate.`);
      const gate: Gate = {
        gateId: newId("g"),
        taskId: task.taskId,
        question: input.question,
        options: input.options ?? [],
        status: "pending",
        interactionId: input.interactionId,
        chatId: input.chatId ?? null,
        resolution: null,
        createdAt: at,
      };
      const parsed = GateSchema.safeParse(gate);
      if (!parsed.success) throw new Error(`Cannot open this gate: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
      const seq = task.gates.length;
      task.gates.push(parsed.data);
      for (const attempt of task.attempts) {
        if (attempt.state === "dispatched" || attempt.state === "running") {
          attempt.state = "abandoned";
          attempt.settledAt = at;
        }
      }
      task.activeDispatchId = null;
      task.status = "waiting-gate";
      task.updatedAt = at;
      this.deliver(state, {
        kind: "question",
        taskId: task.taskId,
        dispatchId: null,
        seq,
        subject: parsed.data.question.slice(0, 120),
        body: parsed.data.question,
      });
      return { task, gate: parsed.data };
    });
  }

  resolveGate(input: ResolveGateInput): Promise<{ task: Task; gate: Gate; delivery: InboxDelivery }> {
    const at = nowIso();
    return this.change((state) => {
      const task = state.tasks.find((candidate) => candidate.gates.some((gate) => gate.gateId === input.gateId));
      if (!task) throw new Error(`Unknown gate: ${input.gateId}`);
      const index = task.gates.findIndex((gate) => gate.gateId === input.gateId);
      const gate = task.gates[index]!;
      if (gate.status === "expired") throw new Error(`Gate ${input.gateId} has expired.`);
      if (gate.status === "resolved") {
        const delivery = this.deliver(state, {
          kind: "gate_resolved", taskId: task.taskId, dispatchId: null, seq: index + 1,
          subject: `Gate resolved: ${gate.question.slice(0, 120)}`, body: gate.resolution ? `${gate.question}\n\n=> ${gate.resolution.value}` : gate.question,
        });
        return { task, gate, delivery };
      }
      gate.status = "resolved";
      gate.resolution = { value: input.value, note: input.note ?? null, by: input.by ?? "user", at };
      // Only the last pending gate returns the task to the scheduler; with
      // another gate open the task must stay visibly waiting.
      if (task.status === "waiting-gate" && !task.gates.some((candidate) => candidate.status === "pending")) task.status = "ready";
      task.updatedAt = at;
      const delivery = this.deliver(state, {
        kind: "gate_resolved",
        taskId: task.taskId,
        dispatchId: null,
        seq: index + 1,
        subject: `Gate resolved: ${gate.question.slice(0, 120)}`,
        body: `${gate.question}\n\n=> ${input.value}${input.note ? `\n${input.note}` : ""}`,
      });
      return { task, gate, delivery };
    });
  }

  cancel(taskId: string): Promise<Task> {
    const at = nowIso();
    return this.change((state) => {
      const task = this.findTask(state, taskId);
      if (isTerminalTask(task.status)) throw new Error(`Task ${taskId} is already ${task.status}.`);
      for (const attempt of task.attempts) {
        if (attempt.state === "dispatched" || attempt.state === "running") {
          attempt.state = "abandoned";
          attempt.settledAt = at;
        }
      }
      for (const gate of task.gates) {
        if (gate.status === "pending") gate.status = "expired";
      }
      task.activeDispatchId = null;
      task.status = "cancelled";
      task.blockedReason = null;
      task.updatedAt = at;
      return task;
    });
  }

  /** Parks a non-terminal task, abandoning any open attempt. */
  async block(taskId: string, reason: string): Promise<Task> {
    const trimmed = reason.trim();
    if (trimmed.length < 1 || trimmed.length > 2000) throw new Error("A block reason must be 1-2000 characters after trimming.");
    const at = nowIso();
    return this.change((state) => {
      const task = this.findTask(state, taskId);
      if (isTerminalTask(task.status)) throw new Error(`Task ${taskId} is ${task.status}; it cannot be blocked.`);
      for (const attempt of task.attempts) {
        if (attempt.state === "dispatched" || attempt.state === "running") {
          attempt.state = "abandoned";
          attempt.settledAt = at;
        }
      }
      task.activeDispatchId = null;
      task.status = "blocked";
      task.blockedReason = trimmed;
      task.updatedAt = at;
      return task;
    });
  }

  /** Returns a blocked task to the scheduler, unless a gate or attempt limit still stops it. */
  unblock(taskId: string): Promise<Task> {
    const at = nowIso();
    return this.change((state) => {
      const task = this.findTask(state, taskId);
      if (task.status !== "blocked") throw new Error(`Task ${taskId} is ${task.status}, not blocked.`);
      if (task.gates.some((gate) => gate.status === "pending")) throw new Error(`Task ${taskId} still has a pending gate.`);
      if (task.attempts.length >= task.maxAttempts) throw new Error(`Task ${taskId} has used all ${task.maxAttempts} attempts.`);
      task.status = "ready";
      task.blockedReason = null;
      task.updatedAt = at;
      return task;
    });
  }

  /** Receipts for one task, oldest first. Missing tasks read as an empty array. */
  listReceipts(taskId: string): Promise<Receipt[]> {
    return this.document.readQueued((state) => state.receipts.filter((receipt) => receipt.taskId === taskId));
  }

  listInbox(filter: InboxFilter = {}): Promise<InboxDelivery[]> {
    return this.document.readQueued((state) => state.deliveries
      .filter((delivery) => {
        if (filter.unackedOnly && delivery.ackedAt !== null) return false;
        if (filter.kinds && !filter.kinds.includes(delivery.kind)) return false;
        return true;
      })
      .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt)));
  }

  ack(deliveryIds: string[]): Promise<number> {
    const at = nowIso();
    return this.change((state) => {
      const wanted = new Set(deliveryIds);
      let acknowledged = 0;
      for (const delivery of state.deliveries) {
        if (!wanted.has(delivery.deliveryId) || delivery.ackedAt !== null) continue;
        delivery.ackedAt = at;
        acknowledged += 1;
      }
      return acknowledged;
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private buildReceipt(task: Task, attempt: Attempt, input: { outcome: "succeeded" | "failed"; summary: string; files: string[]; evidence: Evidence[]; remaining: string | null; reported: boolean; at: string }): Receipt {
    const receipt: Receipt = {
      dispatchId: attempt.dispatchId,
      taskId: task.taskId,
      outcome: input.outcome,
      summary: input.summary,
      files: input.files,
      evidence: input.evidence,
      remaining: input.remaining,
      reported: input.reported,
      at: input.at,
    };
    const parsed = ReceiptSchema.safeParse(receipt);
    if (!parsed.success) throw new Error(`Receipt is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
    return parsed.data;
  }

  private conflictReceipt(task: Task, attempt: Attempt, input: ReportInput, at: string): Receipt {
    return this.buildReceipt(task, attempt, {
      outcome: input.outcome,
      summary: input.summary,
      files: input.files ?? [],
      evidence: input.evidence ?? [],
      remaining: input.remaining ?? null,
      reported: false,
      at,
    });
  }
}
