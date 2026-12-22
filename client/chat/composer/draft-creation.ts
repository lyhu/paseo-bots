import { ComposerDraftStore } from "./draft-store";

interface DraftActivity {
  creating: boolean;
  attachments: number;
  revision: number;
  listeners: Set<() => void>;
}

// 生产路径全部走 ComposerDraftStore 实例字段；此兜底表仅兼容单测传入的轻量假对象。
const fallbackStores = new WeakMap<object, Map<string, DraftActivity>>();

function activity(store: object, key: string): DraftActivity {
  let drafts = fallbackStores.get(store);
  if (!drafts) { drafts = new Map(); fallbackStores.set(store, drafts); }
  let state = drafts.get(key);
  if (!state) {
    state = { creating: false, attachments: 0, revision: 0, listeners: new Set() };
    drafts.set(key, state);
  }
  return state;
}

function emit(state: DraftActivity): void {
  for (const listener of state.listeners) listener();
}

export function isDraftCreationPending(store: object, key: string): boolean {
  if (store instanceof ComposerDraftStore) return store.isCreationPending(key);
  return fallbackStores.get(store)?.get(key)?.creating ?? false;
}

export function isDraftAttachmentPending(store: object, key: string): boolean {
  if (store instanceof ComposerDraftStore) return store.isAttachmentPending(key);
  return (fallbackStores.get(store)?.get(key)?.attachments ?? 0) > 0;
}

export function subscribeDraftCreation(store: object, key: string, listener: () => void): () => void {
  if (store instanceof ComposerDraftStore) return store.subscribeActivity(key, listener);
  const state = activity(store, key);
  state.listeners.add(listener);
  return () => { state.listeners.delete(listener); };
}

export function beginDraftCreation(store: object, key: string): () => void {
  if (store instanceof ComposerDraftStore) return store.beginCreation(key);
  const state = activity(store, key);
  if (state.creating) throw new Error("This chat is still being created. Your next message is saved in the draft.");
  if (state.attachments) throw new Error("Wait for the attachments to finish before sending.");
  state.creating = true;
  state.revision++;
  emit(state);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.creating = false;
    emit(state);
  };
}

export function beginDraftAttachments(store: object, key: string): () => void {
  if (store instanceof ComposerDraftStore) return store.beginAttachments(key);
  const state = activity(store, key);
  if (state.creating) throw new Error("Wait for the new chat to open before adding attachments.");
  state.attachments++;
  emit(state);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.attachments--;
    emit(state);
  };
}

export function draftCreationGuard(store: object, key: string): () => boolean {
  if (store instanceof ComposerDraftStore) return store.creationGuard(key);
  const state = activity(store, key);
  const revision = state.revision;
  const wasIdle = !state.creating;
  return () => wasIdle && !state.creating && state.revision === revision;
}
