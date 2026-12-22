import type { ComposerAttachment } from "../../../shared/attachments";
import type { DraftStorage } from "../../device-store";
import { isDraftEmpty, parseDrafts, serializeDrafts, type ComposerDraft } from "./logic";

const DRAFTS_KEY = "@paseo-bots:composer-drafts";

export type DraftContent = Pick<ComposerDraft, "text" | "attachments">;

export interface DraftTarget {
  isActive(): boolean;
  read(): DraftContent;
  apply(draft: DraftContent, focus: boolean): void;
}

interface DraftActivity {
  creating: boolean;
  attachments: number;
  revision: number;
  listeners: Set<() => void>;
}

/**
 * 单个设备存储上的草稿深 module：
 * 统一持有持久化草稿与墓碑、活跃 composer 目标同步、以及新建会话/附件并发锁（零外挂 WeakMap）。
 */
export class ComposerDraftStore {
  private drafts: Record<string, ComposerDraft>;
  private touched = new Set<string>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private readonly activities = new Map<string, DraftActivity>();
  private readonly targets = new Map<string, Set<DraftTarget>>();

  constructor(private readonly storage: DraftStorage) {
    this.drafts = parseDrafts(storage.readItemSync(DRAFTS_KEY));
    storage.subscribe(() => { if (!this.loaded) void this.load().catch(() => {}); });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  load(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    this.loading ??= this.storage.readItem(DRAFTS_KEY).then((raw) => {
      const stored = parseDrafts(raw);
      for (const key of this.touched) {
        const draft = this.drafts[key];
        if (draft) stored[key] = draft;
        else delete stored[key];
      }
      this.drafts = stored;
      this.loaded = true;
      for (const listener of this.listeners) listener();
      if (this.touched.size) this.schedulePersist();
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  get(key: string): ComposerDraft | null { return this.drafts[key] ?? null; }

  set(key: string, draft: { text: string; attachments: ComposerAttachment[] } | null): void {
    // Deleting a not-yet-loaded draft must leave a tombstone for hydration.
    this.touched.add(key);
    if (isDraftEmpty(draft)) delete this.drafts[key];
    else this.drafts[key] = { text: draft!.text, attachments: draft!.attachments, updatedAt: Date.now() };
    this.schedulePersist();
  }

  private schedulePersist(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush().catch(() => {}); }, 200);
  }

  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    try {
      await this.load();
      const json = serializeDrafts(this.drafts);
      const bounded = parseDrafts(json);
      if (Object.entries(bounded).some(([key, draft]) => draft.text !== this.drafts[key]?.text)) {
        throw new Error("This draft is too large to save. Its full text is still here; shorten it or send it before leaving.");
      }
      await this.storage.writeItem(DRAFTS_KEY, json);
    } catch (error) {
      this.storage.reportError?.(error);
      throw error;
    }
  }

  // ---------------------------------------------------------------- creation & attachment locks

  private activity(key: string): DraftActivity {
    let state = this.activities.get(key);
    if (!state) {
      state = { creating: false, attachments: 0, revision: 0, listeners: new Set() };
      this.activities.set(key, state);
    }
    return state;
  }

  private emitActivity(state: DraftActivity): void {
    for (const listener of state.listeners) listener();
  }

  isCreationPending(key: string): boolean {
    return this.activities.get(key)?.creating ?? false;
  }

  isAttachmentPending(key: string): boolean {
    return (this.activities.get(key)?.attachments ?? 0) > 0;
  }

  subscribeActivity(key: string, listener: () => void): () => void {
    const state = this.activity(key);
    state.listeners.add(listener);
    return () => { state.listeners.delete(listener); };
  }

  /** Acquire before the first await; release in finally, even if creation fails. */
  beginCreation(key: string): () => void {
    const state = this.activity(key);
    if (state.creating) throw new Error("This chat is still being created. Your next message is saved in the draft.");
    if (state.attachments) throw new Error("Wait for the attachments to finish before sending.");
    state.creating = true;
    state.revision++;
    this.emitActivity(state);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.creating = false;
      this.emitActivity(state);
    };
  }

  /** Accepted files finish normally; another mount cannot send ahead of them. */
  beginAttachments(key: string): () => void {
    const state = this.activity(key);
    if (state.creating) throw new Error("Wait for the new chat to open before adding attachments.");
    state.attachments++;
    this.emitActivity(state);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.attachments--;
      this.emitActivity(state);
    };
  }

  /** A picker opened before Send must not attach to its old draft afterward. */
  creationGuard(key: string): () => boolean {
    const state = this.activity(key);
    const revision = state.revision;
    const wasIdle = !state.creating;
    return () => wasIdle && !state.creating && state.revision === revision;
  }

  // ---------------------------------------------------------------- live target mutations

  listenForMutation(key: string, target: DraftTarget): () => void {
    let listeners = this.targets.get(key);
    if (!listeners) { listeners = new Set(); this.targets.set(key, listeners); }
    listeners.add(target);
    return () => {
      listeners.delete(target);
      if (!listeners.size && this.targets.get(key) === listeners) this.targets.delete(key);
    };
  }

  private activeTarget(key: string): DraftTarget | undefined {
    // Prefer the most recently mounted visible composer if a route transition
    // briefly leaves both copies laid out.
    return [...this.targets.get(key) ?? []].reverse().find((target) => target.isActive());
  }

  /** Merge late async work into current typing without returning focus to an old tab. */
  async mutate(key: string, mutate: (current: DraftContent) => DraftContent, options: { focus?: boolean } = {}): Promise<void> {
    let owner = this.activeTarget(key);
    if (!owner) {
      await this.load();
      owner = this.activeTarget(key);
    }
    const current = owner?.read() ?? this.get(key) ?? { text: "", attachments: [] };
    const next = mutate({ text: current.text, attachments: current.attachments });
    this.set(key, next);
    for (const target of this.targets.get(key) ?? []) target.apply(next, target === owner && options.focus === true);
  }
}
