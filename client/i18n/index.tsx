import { createContext, useContext, useMemo, type ReactNode } from "react";
import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import type { Translate, TranslateValues } from "../../shared/translate";
import { common } from "./zh/common";
import { shell } from "./zh/shell";
import { menus } from "./zh/menus";
import { botPanel } from "./zh/bot-panel";
import { chat } from "./zh/chat";
import { library } from "./zh/library";
import { teams } from "./zh/teams";

export type { Translate, TranslateValues } from "../../shared/translate";
export { formatRelativeTime } from "./format";

export const zhModules = { common, shell, menus, botPanel, chat, library, teams };

export const zhResources: Record<string, string> = Object.assign({}, common, shell, menus, botPanel, chat, library, teams);

const enMessages = {
  screens: {
    bots: "Bots",
    chat: "Chat",
    botSettings: "Bot settings",
    skills: "Skills & Tools",
    teamMap: "Team map",
    routines: "Routines",
  },
  sidebar: { bots: "Bots" },
  command: { openBots: "Open Bots", newBot: "New bot" },
};

const zhMessages = {
  screens: {
    bots: "Bots",
    chat: "聊天",
    botSettings: "Bot 设置",
    skills: "技能与工具",
    teamMap: "团队地图",
    routines: "例程",
  },
  sidebar: { bots: "Bots" },
  command: { openBots: "打开 Bots", newBot: "新建 Bot" },
};

export const MESSAGES = defineTranslations({
  resources: { en: enMessages, "zh-CN": zhMessages, zh: zhMessages },
});

// 替换 {{name}} / {{- name}} 占位符；缺值时保留原样。
export function interpolate(source: string, values?: TranslateValues): string {
  return source.replace(/\{\{\s*-?\s*([^},\s]+)[^}]*\}\}/g, (match, name: string) => {
    const value = values?.[name];
    return value === undefined ? match : String(value);
  });
}

export function translate(locale: string, source: string, values?: TranslateValues): string {
  const resolved = locale.toLowerCase().startsWith("zh") ? zhResources[source] ?? source : source;
  return interpolate(resolved, values);
}

interface I18nContextValue {
  locale: string;
  t: Translate;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nValueProvider({ locale, children }: { locale: string; children: ReactNode }) {
  const value = useMemo<I18nContextValue>(
    () => ({ locale, t: (source, values) => translate(locale, source, values) }),
    [locale],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

// 只有这里调用宿主的 useTranslation，测试不渲染它。
export function I18nProvider({ children }: { children: ReactNode }) {
  const { locale } = useTranslation(MESSAGES);
  return <I18nValueProvider locale={locale}>{children}</I18nValueProvider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (context) return context;
  return { locale: "en", t: (source, values) => interpolate(source, values) };
}

export function useT(): Translate {
  return useI18n().t;
}
