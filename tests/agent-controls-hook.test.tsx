import type { PluginComposer } from "@getpaseo/plugin/client";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  toast: { error: vi.fn(), show: vi.fn() },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({ useToast: () => mocked.toast }));
vi.mock("../client/native", () => ({
  errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

import {
  useAgentControls,
  type AgentControlsState,
} from "../client/chat/composer/useAgentControls";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let latest: AgentControlsState | undefined;

function Probe({ input }: { input: Parameters<typeof useAgentControls>[0] }) {
  latest = useAgentControls(input);
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeComposer() {
  return {
    setModel: vi.fn(),
    setThinking: vi.fn(),
    setMode: vi.fn(),
  } as unknown as PluginComposer & {
    setModel: ReturnType<typeof vi.fn>;
    setThinking: ReturnType<typeof vi.fn>;
    setMode: ReturnType<typeof vi.fn>;
  };
}

function makeInput(composer: PluginComposer) {
  return {
    agentId: "agent-1",
    hostOnline: true,
    entry: {
      provider: "openai",
      models: [
        {
          id: "gpt-a",
          label: "GPT A",
          isDefault: true,
          defaultThinkingOptionId: "medium",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
          ],
        },
      ],
      modes: [{ id: "chat", label: "Chat" }],
      defaultModeId: "chat",
    },
    agent: null,
    status: "ready",
    bot: { provider: "openai", model: null, thinkingOptionId: null, modeId: null },
    composer,
  };
}

let root: ReactTestRenderer | undefined;

async function mount(composer: PluginComposer) {
  await act(async () => {
    root = create(<Probe input={makeInput(composer)} />);
  });
  return root!;
}

beforeEach(() => {
  vi.clearAllMocks();
  latest = undefined;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
});

describe("useAgentControls select", () => {
  it("ignores re-entrant selects while a write is in flight", async () => {
    const composer = makeComposer();
    const waiting = deferred<void>();
    composer.setModel.mockReturnValue(waiting.promise);
    await mount(composer);

    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = latest!.select("model", "gpt-a");
      second = latest!.select("model", "gpt-a");
    });
    expect(composer.setModel).toHaveBeenCalledOnce();
    expect(composer.setModel).toHaveBeenCalledWith("gpt-a");

    await act(async () => {
      waiting.resolve();
      await Promise.all([first, second]);
    });
    expect(composer.setModel).toHaveBeenCalledOnce();
    expect(latest!.busyKind).toBeNull();
  });

  it("reports write failures and clears the busy state", async () => {
    const composer = makeComposer();
    composer.setModel.mockRejectedValueOnce(new Error("Switch failed"));
    await mount(composer);

    await act(async () => {
      await latest!.select("model", "gpt-a");
    });
    expect(mocked.toast.error).toHaveBeenCalledWith("Switch failed");
    expect(latest!.busyKind).toBeNull();
  });

  it("clears the busy state after a successful write", async () => {
    const composer = makeComposer();
    composer.setThinking.mockResolvedValueOnce(undefined);
    await mount(composer);

    await act(async () => {
      await latest!.select("thinking", "low");
    });
    expect(composer.setThinking).toHaveBeenCalledWith("low");
    expect(mocked.toast.error).not.toHaveBeenCalled();
    expect(latest!.busyKind).toBeNull();
  });
});
