import { describe, expect, it } from "vitest";
import {
  buildAgentControls,
  canSwitchAgentControl,
  controlValueLabel,
  type AgentSnapshotLike,
  type BotDefaultsLike,
  type ProviderEntryLike,
} from "../client/chat/composer/agent-controls";

function makeEntry(patch: Partial<ProviderEntryLike> = {}): ProviderEntryLike {
  return {
    provider: "openai",
    models: [
      {
        id: "gpt-a",
        label: "GPT A",
        defaultThinkingOptionId: "medium",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
      { id: "gpt-b", label: "GPT B" },
    ],
    modes: [
      { id: "chat", label: "Chat" },
      { id: "code", label: "Code" },
    ],
    defaultModeId: "chat",
    ...patch,
  };
}

function makeAgent(patch: Partial<AgentSnapshotLike> = {}): AgentSnapshotLike {
  return { provider: "openai", model: null, thinkingOptionId: null, currentModeId: null, ...patch };
}

function makeBot(patch: Partial<BotDefaultsLike> = {}): BotDefaultsLike {
  return { provider: "openai", model: null, thinkingOptionId: null, modeId: null, ...patch };
}

describe("buildAgentControls entry guard", () => {
  it("returns null without an entry or provider", () => {
    expect(buildAgentControls({ entry: null, agent: null, bot: makeBot() })).toBeNull();
    expect(buildAgentControls({ entry: makeEntry({ provider: "" }), agent: null, bot: makeBot() })).toBeNull();
  });
});

describe("buildAgentControls model resolution", () => {
  it("prefers the agent snapshot over bot defaults", () => {
    const view = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent({ model: "gpt-a" }),
      bot: makeBot({ model: "gpt-b" }),
    });
    expect(view?.model).toEqual({ id: "gpt-a", label: "GPT A" });
  });

  it("uses the bot default only when the provider matches", () => {
    const matched = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent(),
      bot: makeBot({ model: "gpt-b" }),
    });
    expect(matched?.model).toEqual({ id: "gpt-b", label: "GPT B" });

    const mismatched = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent(),
      bot: makeBot({ provider: "anthropic", model: "gpt-b" }),
    });
    expect(mismatched?.model).toEqual({ id: "gpt-a", label: "GPT A" });
  });

  it("falls back to the default model before the first selectable model", () => {
    const withDefault = buildAgentControls({
      entry: makeEntry({
        models: [
          { id: "first", label: "First" },
          { id: "picked", label: "Picked", isDefault: true },
        ],
      }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(withDefault?.model).toEqual({ id: "picked", label: "Picked" });

    const withoutDefault = buildAgentControls({
      entry: makeEntry({
        models: [
          { id: "locked", label: "Locked", isSelectable: false },
          { id: "second", label: "Second" },
        ],
      }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(withoutDefault?.model).toEqual({ id: "second", label: "Second" });
  });

  it("maps unselectable models to disabled options with a reason", () => {
    const view = buildAgentControls({
      entry: makeEntry({
        models: [
          { id: "locked", label: "Locked", isSelectable: false },
          { id: "ok", label: "OK", isDefault: true },
        ],
      }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(view?.models[0]).toEqual({
      id: "locked",
      label: "Locked",
      isDisabled: true,
      disabledReason: "Unavailable on this provider",
    });
    expect(view?.models[1].isDisabled).toBeUndefined();
  });

  it("falls back to the raw id when the current model is unknown", () => {
    const view = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent({ model: "ghost" }),
      bot: makeBot(),
    });
    expect(view?.model).toEqual({ id: "ghost", label: "ghost" });
  });
});

describe("buildAgentControls thinking resolution", () => {
  it("reports no thinking when the current model has no options", () => {
    const view = buildAgentControls({
      entry: makeEntry({ models: [{ id: "plain", label: "Plain", isDefault: true }] }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(view?.thinking).toBeNull();
    expect(view?.thinkingOptions).toEqual([]);
  });

  it("walks agent, bot, model default, then option default", () => {
    const fromAgent = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent({ thinkingOptionId: "high" }),
      bot: makeBot({ thinkingOptionId: "low" }),
    });
    expect(fromAgent?.thinking).toEqual({ id: "high", label: "High" });

    const fromBot = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent(),
      bot: makeBot({ thinkingOptionId: "low" }),
    });
    expect(fromBot?.thinking).toEqual({ id: "low", label: "Low" });

    const fromModelDefault = buildAgentControls({
      entry: makeEntry({
        models: [
          {
            id: "only",
            label: "Only",
            isDefault: true,
            defaultThinkingOptionId: "deep",
            thinkingOptions: [
              { id: "shallow", label: "Shallow" },
              { id: "deep", label: "Deep" },
            ],
          },
        ],
      }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(fromModelDefault?.thinking).toEqual({ id: "deep", label: "Deep" });

    const fromOptionDefault = buildAgentControls({
      entry: makeEntry({
        models: [
          {
            id: "only",
            label: "Only",
            isDefault: true,
            thinkingOptions: [
              { id: "shallow", label: "Shallow" },
              { id: "balanced", label: "Balanced", isDefault: true },
            ],
          },
        ],
      }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(fromOptionDefault?.thinking).toEqual({ id: "balanced", label: "Balanced" });
  });

  it("ignores a bot thinking default from another provider", () => {
    const view = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent(),
      bot: makeBot({ provider: "anthropic", thinkingOptionId: "high" }),
    });
    expect(view?.thinking).toEqual({ id: "medium", label: "Medium" });
  });
});

describe("buildAgentControls mode resolution", () => {
  it("reports no mode when the entry has none", () => {
    const view = buildAgentControls({
      entry: makeEntry({ modes: [] }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(view?.mode).toBeNull();
    expect(view?.modes).toEqual([]);
  });

  it("falls back to the entry default mode", () => {
    const view = buildAgentControls({
      entry: makeEntry({ defaultModeId: "code" }),
      agent: makeAgent(),
      bot: makeBot(),
    });
    expect(view?.mode).toEqual({ id: "code", label: "Code" });
  });

  it("falls back to the raw id when the current mode is unknown", () => {
    const view = buildAgentControls({
      entry: makeEntry(),
      agent: makeAgent({ currentModeId: "ghost-mode" }),
      bot: makeBot(),
    });
    expect(view?.mode).toEqual({ id: "ghost-mode", label: "ghost-mode" });
  });
});

describe("canSwitchAgentControl", () => {
  const allowed = { agentId: "agent-1", hasComposer: true, hostOnline: true, status: "ready" };

  it("allows switching only when every condition holds", () => {
    expect(canSwitchAgentControl(allowed)).toBe(true);
    expect(canSwitchAgentControl({ ...allowed, agentId: null })).toBe(false);
    expect(canSwitchAgentControl({ ...allowed, hasComposer: false })).toBe(false);
    expect(canSwitchAgentControl({ ...allowed, hostOnline: false })).toBe(false);
    expect(canSwitchAgentControl({ ...allowed, status: "closed" })).toBe(false);
  });

  it("blocks switching while the chat is still initializing", () => {
    expect(canSwitchAgentControl({ ...allowed, status: "initializing" })).toBe(false);
    expect(canSwitchAgentControl({ ...allowed, status: undefined })).toBe(true);
  });
});

describe("controlValueLabel", () => {
  it("returns the label or null", () => {
    expect(controlValueLabel({ id: "gpt-a", label: "GPT A" })).toBe("GPT A");
    expect(controlValueLabel(null)).toBeNull();
  });
});
