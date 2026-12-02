import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";
import { taskStore, tasksEnabled } from "./tasks";

// Fallback settlement: when a dispatched worker chat ends without calling
// report_done, the task must not sit in "dispatched" forever. The runtime
// watches agent updates and closes the matching attempt as reported:false.
// settleFromAgent is idempotent, so repeated updates (or a report racing the
// update) cannot settle the same attempt twice.

interface AgentUpdateLike {
  kind?: string;
  agent?: {
    id?: string;
    status?: string;
    lastError?: string | null;
    archivedAt?: string | null;
  };
}

type Terminal = "succeeded" | "failed" | "abandoned";

function terminalState(agent: NonNullable<AgentUpdateLike["agent"]>): Terminal | null {
  if (agent.archivedAt) return "abandoned";
  if (agent.status === "idle") return "succeeded";
  if (agent.status === "error") return "failed";
  return null;
}

async function settleFromUpdate(update: AgentUpdateLike): Promise<void> {
  if (update.kind !== "upsert" || !update.agent?.id) return;
  const state = terminalState(update.agent);
  if (!state) return;
  const agentId = update.agent.id;
  const tasks = await taskStore().list({ statuses: ["dispatched"] });
  for (const task of tasks) {
    const dispatchId = task.activeDispatchId;
    if (!dispatchId) continue;
    const attempt = task.attempts.find((candidate) => candidate.dispatchId === dispatchId);
    if (!attempt || attempt.agentId !== agentId) continue;
    const summary = state === "succeeded"
      ? "The worker chat finished without a report; the attempt was settled from the agent state."
      : update.agent.lastError?.slice(0, 4000) ?? `The worker chat ended as ${update.agent.status ?? "archived"} without a report.`;
    await taskStore().settleFromAgent({ dispatchId, state, summary, error: update.agent.lastError ?? undefined });
  }
}

/**
 * Starts the fallback watcher. Returns a stop function. Called by the plugin
 * once the host exists; never at module load.
 */
export function startTaskRuntime(host: BotsHost): () => void {
  if (!tasksEnabled()) return () => {};
  let stopped = false;
  let unsubscribe = (): void => {};
  const handler = (update: AgentUpdateLike): Promise<void> => {
    if (stopped) return Promise.resolve();
    return settleFromUpdate(update).catch(() => {
      // A transient store or agent error must not stop the watcher; the next
      // update, or a real report, settles the task.
    });
  };
  const subscribe = (paseo: PaseoApi): void => {
    if (stopped) return;
    unsubscribe();
    unsubscribe = paseo.agents.subscribe(handler);
  };
  const stopAttach = host.onAttach(subscribe);
  return () => {
    stopped = true;
    unsubscribe();
    stopAttach();
  };
}
