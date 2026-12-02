import { useSyncExternalStore } from "react";
import { appendDraftText } from "./logic";
import { useDeviceStorage } from "./storage";
import type { DeviceStore } from "../../device-store";
import { ComposerDraftStore } from "./draft-store";
import { mutateDraft } from "./draft-mutations";
import { isDraftAttachmentPending, isDraftCreationPending, subscribeDraftCreation } from "./draft-creation";
import { isQueuePaused, subscribeQueuePause } from "./queue-pause";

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
    (listener) => subscribeDraftCreation(store, key, listener),
    () => isDraftCreationPending(store, key),
    () => isDraftCreationPending(store, key),
  );
}

export function useDraftAttachmentPending(store: ComposerDraftStore, key: string): boolean {
  return useSyncExternalStore(
    (listener) => subscribeDraftCreation(store, key, listener),
    () => isDraftAttachmentPending(store, key),
    () => isDraftAttachmentPending(store, key),
  );
}

export async function insertDraftText(store: ComposerDraftStore, key: string, text: string): Promise<void> {
  if (!text.trim()) return;
  await mutateDraft(store, key, (current) => ({ ...current, text: appendDraftText(current.text, text) }), { focus: true });
}

// ---------------------------------------------------------------- queue

// The session outbox owns the per-chat queue; this file re-exports its React
// bindings so the composer keeps importing drafts and queue from one place.
export {
  queueMessage,
  requeueFront,
  takeQueuedMessage,
  useQueue,
} from "../session/outbox";

export function useQueuePaused(key: string): boolean {
  return useSyncExternalStore(subscribeQueuePause, () => isQueuePaused(key), () => isQueuePaused(key));
}
