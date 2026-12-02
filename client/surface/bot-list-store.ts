import { DEFAULT_BOT_LIST_UI, pushHistory, type Bot, type BotListUi, type BotSettingsValues } from "../../shared/bot";
import { mergeBotEdit, type BotEdit } from "../../shared/bot-edits";
import type { BotSettingsState } from "../useBotSettings";

/** Autosave delay after the last edit in the settings panel. */
export const SAVE_DELAY_MS = 600;

type Mutate = (values: BotSettingsValues) => BotSettingsValues;

export interface BotListStoreDeps {
  /** 当前设置文档；每次读写都取最新值，避免闭包持有旧 revision。 */
  latest(): BotSettingsState;
  /** 串行化的设置写入；成功返回 true。 */
  commit(mutate: Mutate): Promise<boolean>;
  /** 测试可注入时钟，默认真实时间。 */
  now?(): Date;
}

/**
 * 未保存的 Bot 编辑与列表偏好。草稿在 600ms 后合并写入；
 * 写入失败时保留草稿，下一次 flush 重试。列表偏好立即生效、后台写入。
 */
export interface BotListStore {
  readonly drafts: Readonly<Record<string, BotEdit>>;
  readonly uiOverride: BotListUi | null;
  /** 记录草稿并重置 autosave 计时。 */
  patch(botId: string, patch: Partial<Bot>): void;
  /** 立即写入一个 patch，并同步到同一 Bot 的未保存草稿。 */
  update(botId: string, patch: Partial<Bot>, recordHistory?: boolean): Promise<boolean>;
  /** 写入所有待保存草稿；成功时清掉对应草稿。 */
  flush(): Promise<boolean>;
  /** 卸载：停止计时并写入待保存草稿。 */
  dispose(): Promise<boolean>;
  currentUi(): BotListUi;
  updateUi(mutate: (current: BotListUi) => BotListUi): void;
  subscribe(listener: () => void): () => void;
}

export function createBotListStore(deps: BotListStoreDeps): BotListStore {
  const now = deps.now ?? (() => new Date());
  let drafts: Record<string, BotEdit> = {};
  let uiOverride: BotListUi | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const savedUi = (): BotListUi | undefined => {
    const current = deps.latest();
    return current.status === "ready" ? current.values.ui : undefined;
  };

  const currentUi = (): BotListUi => uiOverride ?? savedUi() ?? DEFAULT_BOT_LIST_UI;

  const flush = async (): Promise<boolean> => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const pending = drafts;
    if (Object.keys(pending).length === 0) return true;
    const ok = await deps.commit((values) => {
      let history = values.history;
      const bots = values.bots.map((bot) => {
        const draft = pending[bot.id];
        if (!draft) return bot;
        history = pushHistory(history, bot, now());
        return { ...mergeBotEdit(bot, draft), updatedAt: now().toISOString() };
      });
      return { ...values, bots, history };
    });
    if (ok) {
      // 只清掉仍与写入时相同的草稿；写入期间的新编辑留给下一次。
      const next = { ...drafts };
      for (const [id, edit] of Object.entries(pending)) if (next[id] === edit) delete next[id];
      drafts = next;
      notify();
    }
    return ok;
  };

  const schedule = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flush();
    }, SAVE_DELAY_MS);
  };

  return {
    get drafts() {
      return drafts;
    },
    get uiOverride() {
      return uiOverride;
    },
    patch(botId, patch) {
      const current = drafts;
      const latest = deps.latest();
      const base = current[botId]?.base ?? (latest.status === "ready" ? latest.values.bots.find((bot) => bot.id === botId) : undefined);
      if (!base) return;
      drafts = {
        ...current,
        [botId]: { base, patch: { ...current[botId]?.patch, ...patch, updatedAt: now().toISOString() } },
      };
      notify();
      schedule();
    },
    update(botId, patch, recordHistory = false) {
      // 已保存值和未保存草稿一起改，避免 autosave 把这次修改覆盖回去。
      if (drafts[botId]) {
        drafts = { ...drafts, [botId]: { ...drafts[botId], patch: { ...drafts[botId].patch, ...patch } } };
        notify();
      }
      return deps.commit((values) => {
        const previous = values.bots.find((entry) => entry.id === botId);
        if (!previous) return values;
        return {
          ...values,
          bots: values.bots.map((entry) => (entry.id === botId ? { ...entry, ...patch, updatedAt: now().toISOString() } : entry)),
          history: recordHistory ? pushHistory(values.history, previous, now()) : values.history,
        };
      });
    },
    flush,
    dispose() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      // 直接调用；flush 不会再重复清理计时器。
      return flush();
    },
    currentUi,
    updateUi(mutate) {
      const next = mutate(currentUi());
      uiOverride = next;
      notify();
      void deps.commit((values) => ({ ...values, ui: uiOverride ?? next }));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
