import type { PaseoAgent } from "./paseo";

// Keeps the chat-list subscription alive. The daemon only pushes agent updates
// to sessions that registered through a list request, so a failed registration
// would silently freeze every chat list. This retries with a bounded backoff,
// refreshes at a low rate until it succeeds, and invalidates only the hosting
// bot's list when an agent changes hands.

export type ChatSubscriptionChange =
  | { kind: "upsert"; agentId: string; hostKey: string; botId: string | null }
  | { kind: "remove"; agentId: string };

export interface ChatSubscriptionDeps {
  /** The local host's stable key, as the chat queries use it. */
  localHost: string;
  /** Registers for pushes; the daemon also needs a list call to start sending. */
  register(): Promise<{ subscription: { release(): Promise<void> } }>;
  subscribe(handler: (change: ChatSubscriptionChange) => void): () => void;
  /** One refresh of every chat list, used when the affected list is unknown. */
  refreshAll(): void;
  /** One refresh of a host's chats, or only one bot's on that host. */
  refresh(hostKey: string, botId: string | null): void;
  /** How long changes are collected before a refresh. */
  debounceMs?: number;
  /** The low-rate refresh while no push subscription is registered. */
  fallbackMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
}

/** Starts the subscription and returns its stop function; stopping releases the push. */
export function startChatSubscription(deps: ChatSubscriptionDeps): () => void {
  const debounceMs = deps.debounceMs ?? 500;
  const fallbackMs = deps.fallbackMs ?? 30_000;
  const retryMinMs = deps.retryMinMs ?? 1_000;
  const retryMaxMs = deps.retryMaxMs ?? 60_000;

  let closed = false;
  let subscription: { release(): Promise<void> } | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let fallback: ReturnType<typeof setInterval> | null = null;
  let backoff = retryMinMs;
  /** Where each agent was last listed, so a rename refreshes both bots and a removal knows its host. */
  const owners = new Map<string, { hostKey: string; botId: string | null }>();
  const pending = new Map<string, { hostKey: string; botId: string | null }>();

  const flush = () => {
    debounce = null;
    for (const owner of pending.values()) deps.refresh(owner.hostKey, owner.botId);
    pending.clear();
  };
  const queue = (owner: { hostKey: string; botId: string | null }) => {
    pending.set(`${owner.hostKey}\u0000${owner.botId ?? ""}`, owner);
    if (!debounce) debounce = setTimeout(flush, debounceMs);
  };
  const stopFallback = () => {
    if (fallback) clearInterval(fallback);
    fallback = null;
  };
  const ensureFallback = () => {
    if (fallback || closed) return;
    fallback = setInterval(() => {
      if (!subscription) deps.refreshAll();
    }, fallbackMs);
  };

  const register = () => {
    if (closed) return;
    deps.register().then((result) => {
      if (closed) {
        void result.subscription.release();
        return;
      }
      subscription = result.subscription;
      backoff = retryMinMs;
      stopFallback();
      // Whatever changed while unsubscribed is caught by one refresh, not by
      // trusting an empty event history.
      deps.refreshAll();
    }).catch(() => {
      if (closed) return;
      ensureFallback();
      retry = setTimeout(register, backoff);
      backoff = Math.min(backoff * 2, retryMaxMs);
    });
  };

  const unsubscribe = deps.subscribe((change) => {
    if (change.kind === "upsert") {
      const owner = { hostKey: change.hostKey || deps.localHost, botId: change.botId };
      const previous = owners.get(change.agentId);
      owners.set(change.agentId, owner);
      // Re-labelled to another bot: the old bot's list is now wrong too.
      if (previous && (previous.hostKey !== owner.hostKey || previous.botId !== owner.botId)) queue(previous);
      queue(owner);
      return;
    }
    const previous = owners.get(change.agentId);
    owners.delete(change.agentId);
    // A removal carries no labels. Without a remembered owner, refresh
    // conservatively rather than guess which list dropped the chat.
    if (previous) queue(previous);
    else deps.refreshAll();
  });

  register();

  return () => {
    closed = true;
    if (debounce) clearTimeout(debounce);
    if (retry) clearTimeout(retry);
    stopFallback();
    unsubscribe();
    void subscription?.release();
  };
}

/** The bot id a chat carries, or null when it is not one of ours. */
export function botIdOfAgent(agent: Pick<PaseoAgent, "labels"> | { labels?: Record<string, string> }, label: string): string | null {
  const labels = (agent as { labels?: Record<string, string> }).labels;
  return labels?.[label] ?? null;
}
