import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { botLimits, botMcpServers, botSkills, estimateTokens, utf8Bytes, type Bot } from "../../shared/bot";
import { teamOf } from "../../shared/groups";
import { describeSchedule } from "../../shared/routines";
import { systemPromptRpc } from "../../shared/rpc";
import { useBotChats, useBotHost } from "../data";
import { formatRelativeTime } from "../i18n/format";
import { translate, useI18n, useT } from "../i18n";
import { MONO_FONT, MONO_PROPS } from "../native";
import { code, codeLine, ui } from "../typography";
import { useAppsCatalog, useAppsStatus } from "../library/apps";
import type { PanelProps } from "./BotPanel";
import { CardNote, DrillRow, SectionMeta } from "./controls";

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

// ---------------------------------------------------------------- overview

function size(text: string): string {
  return `${(utf8Bytes(text) / 1000).toFixed(1)} KB · ≈${estimateTokens(text).toLocaleString()} tokens`;
}

/** "Chief of Staff of Ops", "On Ops, led by Scout" or "No team". */
function teamLine(bot: Bot, groups: PanelProps["groups"], locale: string): string {
  const group = teamOf(bot.id, groups);
  if (!group) return translate(locale, "No team. Put it on one from the Team map.");
  if (group.leadId === bot.id) return translate(locale, "Chief of Staff of {{team}}", { team: group.name });
  return translate(locale, "On {{team}}", { team: group.name });
}

export function OverviewSection({ colors, bot, library, groups, localHost, onSetup }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const compose = useRpc(systemPromptRpc);
  const promptBot = useDebounced(bot, 600);
  const prompt = useQuery({
    // The server reads skills and teams from the saved settings, so changes there recompose too.
    queryKey: ["paseo-bots", "prompt", JSON.stringify(promptBot), host.isLocal, JSON.stringify(library.skills), JSON.stringify(groups)],
    queryFn: () => compose({ bot: promptBot, local: host.isLocal }),
    // Keep the previous composition while edits recompose it, so the card doesn't jump.
    placeholderData: (previous) => previous,
  });
  const [sheet, setSheet] = useState<"summary" | "prompt" | null>(null);

  const appsStatus = useAppsStatus();
  const appNames = new Map((useAppsCatalog(appsStatus.data?.configured ?? false).data?.apps ?? []).map((app) => [app.slug, app.name]));
  const tools = [
    ...botMcpServers(bot, library).map((server) => server.name),
    ...botSkills(bot, library).map((skill) => `${skill.id} (skill)`),
    ...(appsStatus.data?.configured && host.isLocal ? bot.apps.map((slug) => `${appNames.get(slug) ?? slug} (app)`) : []),
  ];
  const sections = prompt.data?.sections ?? [];

  return (
    <>
      <SettingsSection title={tr("Setup")}>
        <SettingsCard>
          <SettingsAction label={tr("Set up with the bot")} hint={tr("Starts a chat where the bot interviews you and proposes its own instructions and memory")} actionLabel={tr("Start")} onPress={onSetup} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={tr("About this bot")}>
        <SettingsCard>
          <DrillRow colors={colors} label={tr("Summary")} hint={tr("What it does, reaches and won't do")} onPress={() => setSheet("summary")} />
          <DrillRow colors={colors} label={tr("System prompt")} hint={prompt.data ? size(prompt.data.systemPrompt) : prompt.isError ? tr("Unable to compose the prompt") : tr("Loading...")} onPress={() => setSheet("prompt")} />
        </SettingsCard>
      </SettingsSection>
      {sheet === "summary" ? (
        <Modal title={tr("Summary")} open onOpenChange={(next) => !next && setSheet(null)}>
          <Modal.Content>
            <SettingsCard>
              <SettingsRow label={tr("Does")} hint={bot.title || bot.description || tr("No title yet. Add one under Identity.")} />
              <SettingsRow label={tr("Team")} hint={teamLine(bot, groups, locale)} />
              <SettingsRow label={tr("Can reach")} hint={tools.length ? tools.join(", ") : tr("Only its provider's built-in tools and Paseo's tools")} />
              <SettingsRow label={tr("Runs")} hint={bot.routines.length ? bot.routines.map((routine) => `${routine.name}: ${describeSchedule(routine.schedule)}${routine.enabled ? "" : tr(" (paused)")}`).join("\n") : tr("Only when you message it")} />
              <SettingsRow label={tr("Won't")} hint={botLimits(bot, { local: host.isLocal, appsConfigured: !!appsStatus.data?.configured }).map((line) => translate(locale, line)).join("\n")} />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
      {sheet === "prompt" ? (
        <Modal title={tr("System prompt")} open onOpenChange={(next) => !next && setSheet(null)}>
          <Modal.Content>
            <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{tr("Sent with every new chat")}{prompt.data ? `: ${size(prompt.data.systemPrompt)}` : "."}</Text>
            {sections.length === 0 ? <CardNote colors={colors} text={prompt.isError ? tr("Unable to compose the prompt") : tr("Loading...")} loading={!prompt.isError} /> : null}
            {sections.map((section) => (
              <View key={section.title} style={{ gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ fontSize: ui(14), color: colors.foreground }}>{section.title}</Text>
                  <SectionMeta colors={colors} text={size(section.text)} />
                </View>
                <View style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                  <Text selectable {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), lineHeight: codeLine(), color: colors.foreground }}>
                    {section.text}
                  </Text>
                </View>
              </View>
            ))}
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- history

function summarize(before: Bot, after: Bot, locale: string): string {
  const labels: [keyof Bot, string][] = [
    ["name", "name"],
    ["title", "title"],
    ["description", "blurb"],
    ["avatar", "avatar"],
    ["soul", "standing instructions"],
    ["skillIds", "skills"],
    ["routines", "routines"],
    ["playbooks", "playbooks"],
    ["mcpServerIds", "MCP servers"],
    ["apps", "connected apps"],
    ["alwaysAllow", "always-allowed tools"],
    ["contactBots", "contact with other bots"],
    ["cwd", "folder"],
    ["hostId", "host"],
    ["provider", "provider"],
    ["model", "model"],
    ["modeId", "mode"],
    ["thinkingOptionId", "thinking"],
  ];
  const changed = labels.filter(([key]) => JSON.stringify(before[key]) !== JSON.stringify(after[key])).map(([, label]) => translate(locale, label));
  return changed.length ? translate(locale, "Changed since: {{changes}}", { changes: changed.join(", ") }) : translate(locale, "Same as now");
}

export function HistorySection({ colors, bot, history, onRestore }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const mine = history.filter((entry) => entry.botId === bot.id).reverse();
  return (
    <SettingsSection title={tr("Earlier versions")} info={tr("Each burst of edits is kept so you can undo it. Restoring keeps the current version here too.")}>
      <SettingsCard>
        {mine.length === 0 ? <CardNote colors={colors} text={tr("No earlier versions yet")} /> : null}
        {mine.map((entry) => (
          <SettingsAction key={entry.at} label={translate(locale, "Version from {{time}}", { time: formatRelativeTime(entry.at, locale) })} hint={summarize(entry.snapshot, bot, locale)} actionLabel={tr("Restore")} onPress={() => onRestore(entry.snapshot)} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

// ---------------------------------------------------------------- usage

export function UsageSection({ bot, localHost }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const list = chats.data ?? [];
  const sum = (pick: (usage: NonNullable<(typeof list)[number]["lastUsage"]>) => number | undefined) =>
    list.reduce((total, chat) => total + (chat.lastUsage ? (pick(chat.lastUsage) ?? 0) : 0), 0);
  const input = sum((usage) => usage.inputTokens);
  const output = sum((usage) => usage.outputTokens);
  const cost = sum((usage) => usage.totalCostUsd);
  const working = list.filter((chat) => chat.status === "running").length;
  const loading = chats.isLoading;
  return (
    <SettingsSection title={tr("All chats")} info={tr("From each chat's latest turn as reported by the provider. Archived chats aren't counted.")}>
      <SettingsCard>
        <SettingsRow label={tr("Chats")} hint={loading ? tr("Loading...") : `${translate(locale, "{{count}} open", { count: list.length })}${working ? `, ${translate(locale, "{{count}} working now", { count: working })}` : ""}`} />
        <SettingsRow label={tr("Tokens")} hint={loading ? tr("Loading...") : translate(locale, "{{input}} in · {{output}} out", { input: input.toLocaleString(), output: output.toLocaleString() })} />
        <SettingsRow label={tr("Cost")} hint={loading ? tr("Loading...") : cost > 0 ? `$${cost.toFixed(2)}` : tr("Not reported by this provider")} />
      </SettingsCard>
    </SettingsSection>
  );
}
