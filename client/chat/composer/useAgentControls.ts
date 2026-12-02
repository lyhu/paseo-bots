// Turns the pure agent-control view into live composer state: the current
// model / reasoning / approval mode, whether the user may switch them, and the
// action that writes a choice back through Paseo's composer. Only mounted for a
// chat that already has an agent, so it never calls a hook without an agentId.

import { useToast } from "@getpaseo/plugin/client/ui";
import type { PluginComposer } from "@getpaseo/plugin/client";
import { useRef, useState } from "react";
import { errorText } from "../../native";
import {
  buildAgentControls,
  canSwitchAgentControl,
  type AgentControlKind,
  type AgentControlsView,
  type AgentSnapshotLike,
  type BotDefaultsLike,
  type ProviderEntryLike,
} from "./agent-controls";

export interface AgentControlsState {
  view: AgentControlsView | null;
  canSwitch: boolean;
  disabledReason: string | null;
  busyKind: AgentControlKind | null;
  select(kind: AgentControlKind, id: string): Promise<void>;
}

/** Why the controls can't switch right now, in priority order; `null` when they can. */
export function agentControlDisabledReason(input: {
  hostOnline: boolean;
  agentId: string | null;
  hasEntry: boolean;
  status?: string | null;
  hasComposer: boolean;
}): string | null {
  if (!input.hostOnline) return "Host is offline.";
  if (!input.agentId) return "Send the first message to switch the model.";
  if (!input.hasEntry) return "Provider settings are unavailable.";
  if (input.status === "initializing") return "Chat is starting.";
  if (input.status === "closed") return "Chat is closed.";
  if (!input.hasComposer) return "This chat can't change its model.";
  return null;
}

/**
 * The state behind the composer's model controls for a live agent. The caller
 * resolves the provider entry, agent snapshot and composer so this hook only
 * owns the toggle-in-flight state and the write-through `select`.
 */
export function useAgentControls(input: {
  agentId: string;
  hostOnline: boolean;
  entry: ProviderEntryLike | null;
  agent: AgentSnapshotLike | null;
  status?: string | null;
  bot: BotDefaultsLike;
  composer: PluginComposer | null;
}): AgentControlsState {
  const { agentId, hostOnline, entry, agent, status, bot, composer } = input;
  const toast = useToast();
  const [busyKind, setBusyKind] = useState<AgentControlKind | null>(null);
  const inFlight = useRef(false);

  const view = buildAgentControls({ entry, agent, bot });
  const hasComposer = composer !== null;
  const canSwitch =
    view !== null && canSwitchAgentControl({ agentId, hasComposer, hostOnline, status });
  const disabledReason = agentControlDisabledReason({
    hostOnline,
    agentId,
    hasEntry: entry !== null,
    status,
    hasComposer,
  });

  const select = async (kind: AgentControlKind, id: string): Promise<void> => {
    if (!composer || inFlight.current) return;
    inFlight.current = true;
    setBusyKind(kind);
    try {
      if (kind === "model") await composer.setModel(id);
      else if (kind === "thinking") await composer.setThinking(id);
      else await composer.setMode(id);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      inFlight.current = false;
      setBusyKind(null);
    }
  };

  return { view, canSwitch, disabledReason, busyKind, select };
}
