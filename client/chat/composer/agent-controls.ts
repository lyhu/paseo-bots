// Pure agent control (model / thinking / mode) resolution, mirrored from Paseo's
// composer. No React or Node imports so it can be unit tested.

export type AgentControlKind = "model" | "thinking" | "mode";

export interface AgentControlOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  isDisabled?: boolean;
  disabledReason?: string;
}

export interface AgentControlValue {
  id: string | null;
  label: string;
}

export interface AgentControlsView {
  model: AgentControlValue;
  models: AgentControlOption[];
  thinking: AgentControlValue | null;
  thinkingOptions: AgentControlOption[];
  mode: AgentControlValue | null;
  modes: AgentControlOption[];
}

export interface ProviderEntryLike {
  provider: string;
  label?: string;
  enabled?: boolean;
  models?: Array<{
    id: string;
    label: string;
    isSelectable?: boolean;
    isDefault?: boolean;
    defaultThinkingOptionId?: string;
    thinkingOptions?: Array<{ id: string; label: string; description?: string; isDefault?: boolean }>;
  }>;
  modes?: Array<{ id: string; label: string; description?: string }>;
  defaultModeId?: string | null;
}

export interface AgentSnapshotLike {
  provider: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  currentModeId: string | null;
}

export interface BotDefaultsLike {
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  modeId: string | null;
}

/** The label for a control value: the matching option label, the raw id, or "Default". */
function valueFor(options: AgentControlOption[], id: string | null): AgentControlValue {
  if (id == null) return { id: null, label: "Default" };
  const option = options.find((candidate) => candidate.id === id);
  return { id, label: option?.label ?? id };
}

/** Builds the model / thinking / mode view for an agent inside a provider entry. */
export function buildAgentControls(input: {
  entry: ProviderEntryLike | null;
  agent: AgentSnapshotLike | null;
  bot: BotDefaultsLike;
}): AgentControlsView | null {
  const { entry, agent, bot } = input;
  if (!entry || !entry.provider) return null;

  const provider = entry.provider;
  const botMatchesProvider = bot.provider === provider;
  const sourceModels = entry.models ?? [];

  const models: AgentControlOption[] = sourceModels.map((model) => ({
    id: model.id,
    label: model.label,
    isDefault: model.isDefault,
    ...(model.isSelectable === false
      ? { isDisabled: true, disabledReason: "Unavailable on this provider" }
      : {}),
  }));

  const agentModel = agent?.model ?? null;
  const botModel = botMatchesProvider ? bot.model : null;
  const defaultModelId = sourceModels.find((model) => model.isDefault)?.id ?? null;
  const firstSelectableId = sourceModels.find((model) => model.isSelectable !== false)?.id ?? null;
  const modelId = agentModel || botModel || defaultModelId || firstSelectableId || null;

  const currentModel = modelId ? sourceModels.find((model) => model.id === modelId) ?? null : null;

  const thinkingOptions: AgentControlOption[] = (currentModel?.thinkingOptions ?? []).map((option) => ({
    id: option.id,
    label: option.label,
    description: option.description,
    isDefault: option.isDefault,
  }));

  let thinking: AgentControlValue | null = null;
  if (thinkingOptions.length > 0) {
    const agentThinking = agent?.thinkingOptionId ?? null;
    const botThinking = botMatchesProvider ? bot.thinkingOptionId : null;
    const modelDefaultThinking = currentModel?.defaultThinkingOptionId ?? null;
    const optionDefaultThinking = thinkingOptions.find((option) => option.isDefault)?.id ?? null;
    const thinkingId =
      agentThinking || botThinking || modelDefaultThinking || optionDefaultThinking || null;
    thinking = valueFor(thinkingOptions, thinkingId);
  }

  const modes: AgentControlOption[] = (entry.modes ?? []).map((mode) => ({
    id: mode.id,
    label: mode.label,
    description: mode.description,
  }));

  let mode: AgentControlValue | null = null;
  if (modes.length > 0) {
    const agentMode = agent?.currentModeId ?? null;
    const botMode = botMatchesProvider ? bot.modeId : null;
    const modeId = agentMode || botMode || entry.defaultModeId || null;
    mode = valueFor(modes, modeId);
  }

  return {
    model: valueFor(models, modelId),
    models,
    thinking,
    thinkingOptions,
    mode,
    modes,
  };
}

/** Whether the composer may switch agent controls for the given agent. */
export function canSwitchAgentControl(input: {
  agentId: string | null;
  hasComposer: boolean;
  hostOnline: boolean;
  status?: string | null;
}): boolean {
  return (
    !!input.agentId &&
    input.hasComposer &&
    input.hostOnline &&
    input.status !== "closed" &&
    input.status !== "initializing"
  );
}

/** The display label for a control value, or null when there is nothing to show. */
export function controlValueLabel(value: AgentControlValue | null): string | null {
  return value ? value.label : null;
}
