import { useEffect, useRef, useState } from "react";
import type { BotSettingsValues } from "../../shared/bot";
import type { BotSettingsState } from "../useBotSettings";
import { createBotListStore, type BotListStore } from "./bot-list-store";

type Mutate = (values: BotSettingsValues) => BotSettingsValues;

/**
 * 把草稿/列表偏好 store 接到 React。store 本身不依赖 React；
 * 这里只负责订阅变化与卸载时的 flush。
 */
export function useBotListStore(latest: { current: BotSettingsState }, commit: (mutate: Mutate) => Promise<boolean>) {
  const deps = useRef({ latest, commit });
  deps.current = { latest, commit };
  const storeRef = useRef<BotListStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createBotListStore({
      latest: () => deps.current.latest.current,
      commit: (mutate) => deps.current.commit(mutate),
    });
  }
  const store = storeRef.current;
  const [, setVersion] = useState(0);

  useEffect(() => store.subscribe(() => setVersion((version) => version + 1)), [store]);
  // 表面关闭时保存待写入的编辑。
  useEffect(() => () => void store.dispose(), [store]);

  return {
    store,
    drafts: store.drafts,
    uiOverride: store.uiOverride,
    patchBot: store.patch,
    updateBot: store.update,
    flush: store.flush,
    currentUi: store.currentUi,
    updateUi: store.updateUi,
  };
}
