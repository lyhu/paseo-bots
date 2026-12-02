// Bots' composer model controls. The outer component always reads the host's
// providers (so a draft can show bot defaults read-only); the live agent's
// composer and snapshot are only read by the inner component, which is mounted
// only when there is an agentId.

import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useComposers } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import type { Bot } from "../../../shared/bot";
import { useProviders, type BotHost } from "../../data";
import { AgentControls } from "./AgentControls";
import { buildAgentControls, type ProviderEntryLike } from "./agent-controls";
import { agentControlDisabledReason, useAgentControls } from "./useAgentControls";

type Colors = PluginTheme["colors"];

export interface ChatAgentControlsProps {
  colors: Colors;
  compact: boolean;
  host: BotHost;
  bot: Bot;
  agentId: string | null;
  availableWidth?: number;
  onOpenModelSettings?: () => void;
}

/** The model / reasoning / approval-mode pills for one composer. Renders nothing without a provider entry. */
export function ChatAgentControls(props: ChatAgentControlsProps): ReactNode {
  const { colors, compact, host, bot, agentId, availableWidth, onOpenModelSettings } = props;
  const providers = useProviders(host);
  const entries = providers.data ?? null;

  if (!agentId) {
    const entry = entries?.find((candidate) => candidate.provider === bot.provider) ?? null;
    const view = buildAgentControls({ entry, agent: null, bot });
    if (!view) return null;
    const disabledReason = agentControlDisabledReason({
      hostOnline: host.online,
      agentId: null,
      hasEntry: entry !== null,
      hasComposer: false,
    });
    return (
      <AgentControls
        colors={colors}
        compact={compact}
        view={view}
        canSwitch={false}
        disabledReason={disabledReason}
        busyKind={null}
        availableWidth={availableWidth}
        onSelect={() => {}}
        onOpenModelSettings={onOpenModelSettings}
      />
    );
  }

  return (
    <LiveAgentControls
      colors={colors}
      compact={compact}
      host={host}
      bot={bot}
      agentId={agentId}
      entries={entries}
      availableWidth={availableWidth}
      onOpenModelSettings={onOpenModelSettings}
    />
  );
}

function LiveAgentControls({
  colors,
  compact,
  host,
  bot,
  agentId,
  entries,
  availableWidth,
  onOpenModelSettings,
}: ChatAgentControlsProps & { agentId: string; entries: readonly ProviderEntryLike[] | null }): ReactNode {
  const agent = useAgent(agentId);
  const composer = useComposers({ agentId })[0] ?? null;
  const provider = agent?.provider ?? bot.provider;
  const entry = entries?.find((candidate) => candidate.provider === provider) ?? null;

  const state = useAgentControls({
    agentId,
    hostOnline: host.online,
    entry,
    agent,
    status: agent?.status ?? null,
    bot,
    composer,
  });

  if (!state.view) return null;
  return (
    <AgentControls
      colors={colors}
      compact={compact}
      view={state.view}
      canSwitch={state.canSwitch}
      disabledReason={state.disabledReason}
      busyKind={state.busyKind}
      availableWidth={availableWidth}
      onSelect={state.select}
      onOpenModelSettings={onOpenModelSettings}
    />
  );
}
