import { describe, expect, it, vi } from "vitest";
import type { Bot, Library, PluginServers } from "../shared/bot";
import type { PaseoApi } from "../client/paseo";
import type { StartChatPorts } from "../client/chat/start";
import { planNewChat, startNewChat } from "../client/chat/start";

const bot = (overrides: Partial<Record<"id" | "name" | "provider" | "cwd", unknown>> = {}) => ({
  id: "bot-1",
  name: "Bot",
  provider: "claude",
  cwd: null,
  ...overrides,
}) as unknown as Bot;

const library = {} as Library;
const api = {} as PaseoApi;
const message = { text: "hello bot", messageId: "msg-1", images: [], attachments: [] as never[] };

function ports() {
  const plugins: PluginServers = { tools: { type: "stdio", command: "node", args: [], env: {} }, apps: null };
  const ensureHome = vi.fn(async () => ({ root: "/bots", path: "/bots/bot-1" }));
  const compose = vi.fn(async () => ({ systemPrompt: "You are Bot." }));
  const mount = vi.fn(async (): Promise<PluginServers> => plugins);
  const start = vi.fn(async () => "chat-1");
  const value: StartChatPorts = { ensureHome, compose, mount, start };
  return { value, ensureHome, compose, mount, start, plugins };
}

describe("new chat recipe", () => {
  it("puts a bot without a working folder in its own folder under the Bots project", async () => {
    const p = ports();
    const plan = await planNewChat(p.value, { api, bot: bot(), library, host: { isLocal: true, label: "This Mac" }, message, title: "Hi" });
    expect(p.ensureHome).toHaveBeenCalledWith({ botId: "bot-1" });
    expect(plan.placement).toEqual({ path: "/bots/bot-1", projectRoot: "/bots" });
    expect(plan.prompt).toBe("hello bot");
    expect(plan.systemPrompt).toBe("You are Bot.");
    expect(plan.title).toBe("Hi");
    expect(plan.clientMessageId).toBe("msg-1");
    expect(p.compose).toHaveBeenCalledWith({ bot: expect.objectContaining({ id: "bot-1" }), local: true, message: "hello bot" });
  });

  it("keeps a bot with a chosen working folder there", async () => {
    const p = ports();
    const plan = await planNewChat(p.value, { api, bot: bot({ cwd: "/work/repo" }), library, host: { isLocal: true, label: "This Mac" }, message });
    expect(plan.placement).toEqual({ path: "/work/repo", projectRoot: null });
    // Its folder still holds memory and skills, so it is still ensured.
    expect(p.ensureHome).toHaveBeenCalledTimes(1);
  });

  it("mounts the plugin's servers for a local chat", async () => {
    const p = ports();
    const plan = await planNewChat(p.value, { api, bot: bot(), library, host: { isLocal: true, label: "This Mac" }, message });
    expect(plan.agentId).toBeTypeOf("string");
    expect(p.mount).toHaveBeenCalledWith({ botId: "bot-1", agentId: plan.agentId });
    expect(plan.plugin).toEqual(p.plugins);
  });

  it("never mounts servers or names an agent for a chat on another host", async () => {
    const p = ports();
    const plan = await planNewChat(p.value, { api, bot: bot(), library, host: { isLocal: false, label: "Studio" }, message });
    expect(p.mount).not.toHaveBeenCalled();
    expect(plan.agentId).toBeUndefined();
    expect(plan.plugin).toEqual({});
  });

  it("forwards the first message's images, attachments, and labels to the shared starter", async () => {
    const p = ports();
    const attachments = [{ type: "text", mimeType: "text/plain", title: "n.md", text: "hi" }] as never[];
    const images = [{ data: "AAAA", mimeType: "image/png" }];
    const plan = await planNewChat(p.value, {
      api, bot: bot(), library, host: { isLocal: true, label: "This Mac" },
      message: { ...message, images, attachments }, labels: { routine: "r1" },
    });
    expect(plan.images).toEqual(images);
    expect(plan.attachments).toEqual(attachments);
    expect(plan.labels).toEqual({ routine: "r1" });
  });
});

describe("starting a new chat", () => {
  it("starts the chat with the planned recipe", async () => {
    const p = ports();
    const id = await startNewChat(p.value, { api, bot: bot(), library, host: { isLocal: true, label: "This Mac" }, message });
    expect(id).toBe("chat-1");
    expect(p.start).toHaveBeenCalledTimes(1);
    const [calledApi, plan] = p.start.mock.calls[0] as unknown as [PaseoApi, { prompt: string; systemPrompt: string }];
    expect(calledApi).toBe(api);
    expect(plan.prompt).toBe("hello bot");
    expect(plan.systemPrompt).toBe("You are Bot.");
  });

  it("fails before doing any work on an offline host", async () => {
    const p = ports();
    await expect(startNewChat(p.value, { api: null, bot: bot(), library, host: { isLocal: false, label: "Studio" }, message }))
      .rejects.toThrow("Studio is offline.");
    expect(p.ensureHome).not.toHaveBeenCalled();
    expect(p.compose).not.toHaveBeenCalled();
    expect(p.start).not.toHaveBeenCalled();
  });
});
