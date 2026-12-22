import { useSyncExternalStore } from "react";
import { appendDraftText } from "./logic";
import { useDeviceStorage } from "./storage";
import type { DeviceStore } from "../../device-store";
import { ComposerDraftStore } from "./draft-store";

// ---------------------------------------------------------------- drafts

const stores = new WeakMap<DeviceStore, ComposerDraftStore>();
export function useDraftStore(): ComposerDraftStore {
  const storage = useDeviceStorage();
  let store = stores.get(storage);
  if (!store) { store = new ComposerDraftStore(storage); stores.set(storage, store); }
  return store;
}

export function useDraftCreationPending(store: ComposerDraftStore, key: string): boolean {
  return useSyncExternalStore(
    (listener) => store.subscribeActivity(key, listener),
    () => store.isCreationPending(key),
    () => store.isCreationPending(key),
  );
}

export function useDraftAttachmentPending(store: ComposerDraftStore, key: string): boolean {
  return useSyncExternalStore(
    (listener) => store.subscribeActivity(key, listener),
    () => store.isAttachmentPending(key),
    () => store.isAttachmentPending(key),
  );
}

export async function insertDraftText(store: ComposerDraftStore, key: string, text: string): Promise<void> {
  if (!text.trim()) return;
  await store.mutate(key, (current) => ({ ...current, text: appendDraftText(current.text, text) }), { focus: true });
}

// ---------------------------------------------------------------- queue

// The session outbox owns the per-chat queue and its pause state; this file
// re-exports its React bindings so the composer imports drafts and queue from one place.
export {
  isQueuePaused,
  queueMessage,
  requeueFront,
  setQueuePaused,
  subscribeQueuePause,
  takeQueuedMessage,
  useQueue,
  useQueuePaused,
} from "../session/outbox";
