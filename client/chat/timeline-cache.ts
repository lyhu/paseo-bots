import type { PaseoAgent } from "../paseo";

// A bounded, in-memory tail snapshot per chat, so returning to a chat shows
// its last good window before the network answers. It is a display cache, not
// a source of truth: the live sync always runs behind it and replaces it when
// the timeline's epoch changed, a page was reset, or the chat is gone.

export interface TimelineCursor {
  epoch: string;
  seq: number;
}

export interface CachedTimeline<E, C extends TimelineCursor> {
  entries: E[];
  agent: PaseoAgent | null;
  hasOlder: boolean;
  /** The page epoch the snapshot belongs to; null when the daemon didn't report one. */
  epoch: string | null;
  startCursor: C | null;
  endCursor: C | null;
  savedAt: number;
}

/** Enough chats to cover a warm A→B→A, without holding a whole account's history. */
const MAX_CHATS = 8;
/** Roughly five 40-item pages; older entries reload on demand instead. */
const MAX_ENTRIES = 200;

const chats = new Map<string, CachedTimeline<unknown, TimelineCursor>>();

function keyOf(hostKey: string, agentId: string): string {
  // A NUL cannot appear in either part, so two hosts can never collide.
  return `${hostKey}\u0000${agentId}`;
}

/** The last good snapshot for this chat, if it is still cached; touching it keeps it warm. */
export function recallTimeline<E, C extends TimelineCursor>(hostKey: string, agentId: string): CachedTimeline<E, C> | null {
  const key = keyOf(hostKey, agentId);
  const hit = chats.get(key);
  if (!hit) return null;
  chats.delete(key);
  chats.set(key, hit);
  return hit as CachedTimeline<E, C>;
}

/**
 * Saves the window currently shown. Entries are trimmed from the oldest side,
 * and the start cursor moves with them so loading older history cannot skip
 * the trimmed gap.
 */
export function rememberTimeline<E, C extends TimelineCursor>(hostKey: string, agentId: string, snapshot: Omit<CachedTimeline<E, C>, "savedAt">): void {
  const key = keyOf(hostKey, agentId);
  const entries = snapshot.entries.length > MAX_ENTRIES ? snapshot.entries.slice(-MAX_ENTRIES) : snapshot.entries;
  const first = entries[0] as (E & { seqStart?: number }) | undefined;
  const startCursor = entries.length === snapshot.entries.length || !snapshot.startCursor || first?.seqStart === undefined
    ? snapshot.startCursor
    : { ...snapshot.startCursor, seq: first.seqStart };
  chats.delete(key);
  chats.set(key, {
    entries: [...entries],
    agent: snapshot.agent,
    hasOlder: snapshot.hasOlder,
    epoch: snapshot.epoch,
    startCursor,
    endCursor: snapshot.endCursor,
    savedAt: Date.now(),
  });
  while (chats.size > MAX_CHATS) {
    const oldest = chats.keys().next().value;
    if (oldest === undefined) break;
    chats.delete(oldest);
  }
}

export function dropTimeline(hostKey: string, agentId: string): void {
  chats.delete(keyOf(hostKey, agentId));
}

/** Drops every chat of a host, for a host that went away. */
export function dropHostTimelines(hostKey: string): void {
  const prefix = `${hostKey}\u0000`;
  for (const key of [...chats.keys()]) if (key.startsWith(prefix)) chats.delete(key);
}

/** Drops a chat on every host; a removal carries no host. */
export function dropAgentTimelines(agentId: string): void {
  const suffix = `\u0000${agentId}`;
  for (const key of [...chats.keys()]) if (key.endsWith(suffix)) chats.delete(key);
}

/** Test and diagnostics hooks. */
export function timelineCacheSize(): number {
  return chats.size;
}

export function clearTimelineCache(): void {
  chats.clear();
}
