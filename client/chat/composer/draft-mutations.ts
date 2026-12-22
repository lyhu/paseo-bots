import { ComposerDraftStore, type DraftContent, type DraftTarget } from "./draft-store";

export type { DraftContent };
type DraftMutationStore = Pick<ComposerDraftStore, "load" | "get" | "set">;

// 生产路径全部走 ComposerDraftStore 实例字段；此兜底表仅兼容单测传入的轻量假对象。
const fallbackTargets = new WeakMap<DraftMutationStore, Map<string, Set<DraftTarget>>>();

export function listenForDraftMutation(store: DraftMutationStore, key: string, target: DraftTarget): () => void {
  if (store instanceof ComposerDraftStore) return store.listenForMutation(key, target);
  let byKey = fallbackTargets.get(store);
  if (!byKey) { byKey = new Map(); fallbackTargets.set(store, byKey); }
  let listeners = byKey.get(key);
  if (!listeners) { listeners = new Set(); byKey.set(key, listeners); }
  listeners.add(target);
  return () => {
    listeners.delete(target);
    if (!listeners.size && byKey.get(key) === listeners) byKey.delete(key);
  };
}

function activeTarget(store: DraftMutationStore, key: string): DraftTarget | undefined {
  return [...fallbackTargets.get(store)?.get(key) ?? []].reverse().find((target) => target.isActive());
}

export async function mutateDraft(store: DraftMutationStore, key: string, mutate: (current: DraftContent) => DraftContent, options: { focus?: boolean } = {}): Promise<void> {
  if (store instanceof ComposerDraftStore) return store.mutate(key, mutate, options);
  let owner = activeTarget(store, key);
  if (!owner) {
    await store.load();
    owner = activeTarget(store, key);
  }
  const current = owner?.read() ?? store.get(key) ?? { text: "", attachments: [] };
  const next = mutate({ text: current.text, attachments: current.attachments });
  store.set(key, next);
  for (const target of fallbackTargets.get(store)?.get(key) ?? []) target.apply(next, target === owner && options.focus === true);
}
