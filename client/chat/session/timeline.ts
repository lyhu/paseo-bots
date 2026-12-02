import type { PaseoAgent, PaseoApi } from "../../paseo";
import { mergeEntries } from "../stream/model";
import { dropTimeline, recallTimeline, rememberTimeline, type TimelineCursor } from "../timeline-cache";

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;
export type ChatEntry = TimelinePage["entries"][number];
type Cursor = NonNullable<TimelinePage["endCursor"]>;

/** Paseo's TIMELINE_FETCH_PAGE_SIZE (timeline/timeline-fetch-policy.ts). */
const TIMELINE_PAGE_SIZE = 40;

/** A chat's whole timeline, oldest first, page by page (a transcript needs all of it). */
export async function fullTimeline(api: PaseoApi, agentId: string): Promise<ChatEntry[]> {
  const handle = api.agents.ref(agentId);
  let page = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 200 });
  if (page.error) throw new Error(page.error);
  let entries = page.entries;
  for (let pages = 0; pages < 100 && page.hasOlder && page.startCursor; pages++) {
    page = await handle.timeline.refetch({ direction: "before", cursor: page.startCursor, projection: "projected", limit: 200 });
    if (page.error) throw new Error(page.error);
    if (page.entries.length === 0) break;
    entries = mergeEntries(entries, page.entries);
  }
  return entries;
}

/** The display window the reader sees; paging identities stay private to the timeline. */
export interface TimelineWindow {
  entries: ChatEntry[];
  agent: PaseoAgent | null;
  /** The first page hasn't arrived yet. */
  loading: boolean;
  /** The last timeline sync failed; `retry()` tries again. */
  error: string | null;
  /** Older history exists before the first entry we hold. */
  hasOlder: boolean;
  loadingOlder: boolean;
  retrying: boolean;
}

export function emptyWindow(): TimelineWindow {
  return { entries: [], agent: null, loading: false, error: null, hasOlder: false, loadingOlder: false, retrying: false };
}

export interface ChatTimelineOptions {
  handle: AgentHandle;
  hostKey: string;
  agentId: string;
  /** Whether saved interaction cards are restored on a full tail read. */
  restoreCards: boolean;
  /** Restores saved cards; returns anything renderable (io-ts output is irrelevant here). */
  restore: () => Promise<unknown>;
  /** Called for every visible change. */
  onWindow(window: TimelineWindow): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Live timeline state for one agent, synced the way Paseo's timeline sync does it:
 * the tail page once, then only what's new ("after" the end cursor) on each live
 * event, merged by the projected entry's first seq. Older pages load on demand.
 *
 * The epoch/seq/cursor vocabulary is confined here: callers see a window and the
 * two actions, never a pagination identity. `hostKey` scopes the warm snapshot:
 * returning to the same chat on the same host shows its last window immediately,
 * while another host's chat never can.
 */
export class ChatTimeline {
  private readonly handle: AgentHandle;
  private readonly hostKey: string;
  private readonly agentId: string;
  private readonly restoreCards: boolean;
  private readonly restore: () => Promise<unknown>;
  private readonly onWindow: (window: TimelineWindow) => void;

  private disposed = false;
  private endCursor: Cursor | null = null;
  private startCursor: Cursor | null = null;
  private busy = false;
  private queued: "tail" | "after" | null = null;
  private olderBusy = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private entries: ChatEntry[] = [];
  private agent: PaseoAgent | null = null;
  private hasOlder = false;
  private loading = false;
  private error: string | null = null;
  private loadingOlder = false;
  private retrying = false;
  // The epoch of the snapshot we showed; a tail page in another epoch makes
  // it worthless, so it is replaced instead of being rebuilt into a window.
  private cacheEpoch: string | null = null;
  private unsubscribeTimeline: (() => void) | null = null;
  private unsubscribeAgent: (() => void) | null = null;

  constructor(options: ChatTimelineOptions) {
    this.handle = options.handle;
    this.hostKey = options.hostKey;
    this.agentId = options.agentId;
    this.restoreCards = options.restoreCards;
    this.restore = options.restore;
    this.onWindow = options.onWindow;
  }

  /** Shows a warm window (if any), subscribes to live changes, and starts the tail sync. */
  start(): Promise<void> {
    // Warm return: show the last good window before the network answers. A
    // first open has no snapshot and keeps the existing loading path.
    const cached = recallTimeline<ChatEntry, Cursor>(this.hostKey, this.agentId);
    if (cached) {
      this.entries = cached.entries;
      this.startCursor = cached.startCursor;
      this.endCursor = cached.endCursor;
      this.agent = cached.agent;
      this.hasOlder = cached.hasOlder;
      this.cacheEpoch = cached.epoch;
      this.emit();
    } else {
      this.loading = true;
      this.emit();
    }

    this.unsubscribeTimeline = this.handle.timeline.subscribe((event) => {
      const kind = (event as { event?: { type?: string } }).event?.type;
      if (kind === "replacement") {
        // The whole timeline was replaced; the snapshot's seqs died with it.
        dropTimeline(this.hostKey, this.agentId);
        void this.sync("tail");
      } else this.schedule();
    });
    this.unsubscribeAgent = this.handle.subscribe(() => {
      const snapshot = this.handle.current();
      if (!snapshot || this.disposed) return;
      if (snapshot.archivedAt) dropTimeline(this.hostKey, this.agentId);
      this.agent = snapshot;
      this.emit();
    });
    void this.handle
      .refresh()
      .then((result) => {
        if (result && !this.disposed) {
          this.agent = result.agent;
          this.emit();
        }
      })
      .catch(() => {});
    return this.sync("tail");
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribeTimeline?.();
    this.unsubscribeAgent?.();
    this.unsubscribeTimeline = null;
    this.unsubscribeAgent = null;
  }

  loadOlder(): void {
    if (this.busy || this.olderBusy || !this.startCursor || this.disposed) return;
    this.olderBusy = true;
    const before = this.startCursor;
    if (this.hasOlder) {
      this.loadingOlder = true;
      this.emit();
    }
    void this.handle.timeline
      .refetch({ direction: "before", cursor: before, projection: "projected", limit: TIMELINE_PAGE_SIZE })
      .then((page) => {
        if (this.disposed) return;
        if (this.endCursor?.epoch !== before.epoch) {
          this.loadingOlder = false;
          this.emit();
          return;
        }
        if (page.error) throw new Error(page.error);
        if (page.staleCursor || page.reset || page.gap || (page.startCursor && page.startCursor.epoch !== before.epoch)) {
          this.loadingOlder = false;
          this.emit();
          void this.sync("tail");
          return;
        }
        if (page.startCursor) this.startCursor = page.startCursor;
        this.entries = mergeEntries(this.entries, page.entries);
        this.hasOlder = page.hasOlder && page.entries.length > 0;
        this.loadingOlder = false;
        this.emit();
        this.rememberNow();
      })
      .catch((error: unknown) => {
        if (this.disposed) return;
        this.loadingOlder = false;
        this.error = message(error);
        this.emit();
      })
      .finally(() => {
        this.olderBusy = false;
        this.pump();
      });
  }

  retry(): void {
    this.retrying = true;
    this.emit();
    void this.sync("tail");
  }

  private emit(): void {
    if (this.disposed) return;
    this.onWindow({
      entries: this.entries,
      agent: this.agent,
      loading: this.loading,
      error: this.error,
      hasOlder: this.hasOlder,
      loadingOlder: this.loadingOlder,
      retrying: this.retrying,
    });
  }

  private agentFrom(page: TimelinePage, current: PaseoAgent | null): PaseoAgent | null {
    return (page.agent as PaseoAgent | null) ?? this.handle.current() ?? current;
  }

  // Keeps the warm snapshot in step with what the reader sees. An archived or
  // emptied chat is not worth restoring, so its snapshot goes away instead.
  private rememberNow(): void {
    if (this.disposed) return;
    if (this.agent?.archivedAt || this.entries.length === 0) {
      dropTimeline(this.hostKey, this.agentId);
      return;
    }
    rememberTimeline<ChatEntry, Cursor>(this.hostKey, this.agentId, {
      entries: this.entries,
      agent: this.agent,
      hasOlder: this.hasOlder,
      epoch: this.endCursor?.epoch ?? null,
      startCursor: this.startCursor,
      endCursor: this.endCursor,
    });
  }

  // Replacement notifications invalidate sequence identities, not the reader's
  // history window. Rebuild that window before committing it so a 40-item tail
  // cannot erase loaded prompts or answers. Include the first visible prompt
  // on daemons that don't support whole-turn pagination yet.
  private async restoreWindow(tail: TimelinePage): Promise<TimelinePage> {
    let result = tail;
    const oldest = this.startCursor && this.startCursor.epoch === tail.startCursor?.epoch ? this.startCursor.seq : null;
    const count = Math.max(this.entries.length, tail.entries.length);
    while (!this.disposed && result.startCursor && result.entries.length > 0) {
      const first = result.entries[0]!;
      const covered = oldest !== null ? first.seqStart <= oldest : result.entries.length >= count;
      if (covered) {
        const boundary = oldest !== null
          ? result.entries.findLastIndex((entry) => entry.seqStart <= oldest)
          : result.entries.length - count;
        const prompt = result.entries.findLastIndex((entry, index) => index <= boundary && entry.item.type === "user_message");
        if (prompt >= 0) {
          result = { ...result, entries: result.entries.slice(prompt), startCursor: { ...result.startCursor, seq: result.entries[prompt]!.seqStart }, hasOlder: result.hasOlder || prompt > 0 };
          break;
        }
      }
      if (!result.hasOlder) break;
      const before = result.startCursor;
      const older = await this.handle.timeline.refetch({ direction: "before", cursor: before, projection: "projected", limit: TIMELINE_PAGE_SIZE });
      if (older.error) throw new Error(older.error);
      if (older.reset || older.staleCursor || older.gap || older.startCursor?.epoch !== before.epoch) {
        throw new Error("Chat history changed while refreshing. Retry to load it again.");
      }
      if (!older.entries.length) break;
      if (!older.startCursor || older.startCursor.seq >= before.seq) throw new Error("Chat history did not advance while refreshing.");
      result = { ...result, entries: mergeEntries(result.entries, older.entries), startCursor: older.startCursor, hasOlder: older.hasOlder };
    }
    return result;
  }

  private async sync(mode: "tail" | "after"): Promise<void> {
    if (this.busy || this.olderBusy) {
      if (this.queued !== "tail") this.queued = mode;
      return;
    }
    this.busy = true;
    try {
      let recoveryError: string | null = null;
      if (this.restoreCards && mode === "tail") {
        try { await this.restore(); }
        catch (error) { recoveryError = `Could not restore saved cards: ${message(error)}`; }
        if (this.disposed) return;
      }
      let replace = mode === "tail" || this.endCursor === null;
      // A snapshot recalled from another epoch cannot be rebuilt into: its
      // sequence identities are gone, so it is replaced instead of spliced.
      const snapshotEpoch = mode === "tail" ? this.cacheEpoch : null;
      if (mode === "tail") this.cacheEpoch = null;

      const commit = (page: TimelinePage, merge: boolean) => {
        if (merge) {
          if (page.endCursor) this.endCursor = page.endCursor;
        } else {
          this.startCursor = page.startCursor;
          this.endCursor = page.endCursor;
          this.hasOlder = page.hasOlder;
        }
        this.entries = merge ? mergeEntries(this.entries, page.entries) : page.entries;
        this.agent = this.agentFrom(page, this.agent);
        this.loading = false;
        this.error = recoveryError;
        this.retrying = false;
        this.emit();
      };

      for (let pages = 0; pages < 25 && !this.disposed; pages++) {
        let page = replace
          ? await this.handle.timeline.refetch({ direction: "tail", projection: "projected", limit: TIMELINE_PAGE_SIZE })
          : await this.handle.timeline.refetch({ direction: "after", cursor: this.endCursor!, projection: "projected", limit: TIMELINE_PAGE_SIZE });
        if (this.disposed) return;
        if (page.error) throw new Error(page.error);
        // The warm window is still current when the fresh tail begins where it
        // ends: merging it in needs no rebuilding, and no extra page reads.
        const joinsWarm = replace
          && snapshotEpoch !== null && page.epoch === snapshotEpoch
          && !page.reset && !page.staleCursor && !page.gap
          && this.startCursor !== null && page.endCursor !== null
          && page.endCursor.seq + 1 >= this.startCursor.seq;
        if (joinsWarm) {
          this.hasOlder = this.hasOlder || page.hasOlder;
          commit(page, true);
        } else {
          // A new epoch or a gap means our cursor no longer lines up: the page is a fresh tail.
          const mismatched = snapshotEpoch !== null && page.epoch !== snapshotEpoch;
          const discardSnapshot = mismatched || page.staleCursor || page.gap;
          const reset = replace || page.reset || page.staleCursor || page.gap || mismatched;
          if (reset && !mismatched) page = await this.restoreWindow(page);
          if (this.disposed) return;
          if (discardSnapshot) dropTimeline(this.hostKey, this.agentId);
          commit(page, !reset);
        }
        if (!page.hasNewer || page.entries.length === 0) break;
        replace = false;
      }
      this.rememberNow();
    } catch (error) {
      if (!this.disposed) {
        this.loading = false;
        this.retrying = false;
        this.error = message(error);
        this.emit();
      }
    } finally {
      this.busy = false;
      this.pump();
    }
  }

  private pump(): void {
    if (this.queued && !this.disposed) {
      const next = this.queued;
      this.queued = null;
      void this.sync(next);
    }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sync("after");
    }, 80);
  }
}
