import type { WireAttachment } from "../../shared/attachments";
import type { Bot, Library, PluginServers } from "../../shared/bot";
import { startBotChat, type StartChatInput as SharedStartChatInput } from "../../shared/chat";
import { newUuid } from "../../shared/uuid";
import type { PaseoApi } from "../paseo";

/** The first message a new chat is created with. */
export interface NewChatMessage {
  text: string;
  messageId: string;
  images: { data: string; mimeType: string }[];
  attachments: WireAttachment[];
}

export interface NewChatHost {
  isLocal: boolean;
  label: string;
}

/** The RPCs a new chat needs; injected so the recipe is testable outside React. */
export interface StartChatPorts {
  /** Creates (if needed) the bot's folder; `root` backs the Bots project, `path` the bot's workspace. */
  ensureHome(input: { botId: string }): Promise<{ root: string; path: string }>;
  /** Renders the system prompt, with the first message so its playbooks are picked. */
  compose(input: { bot: Bot; local: boolean; message: string }): Promise<{ systemPrompt: string }>;
  /** The plugin's servers for a local chat (tools, connected apps). */
  mount(input: { botId: string; agentId: string }): Promise<PluginServers>;
  /** Defaults to the shared starter; tests can substitute it. */
  start?(api: Parameters<typeof startBotChat>[0], input: SharedStartChatInput): Promise<string>;
}

export interface StartChatRequest {
  api: PaseoApi | null;
  bot: Bot;
  library: Library;
  host: NewChatHost;
  message: NewChatMessage;
  title?: string;
  labels?: Record<string, string>;
}

/**
 * Builds everything `startBotChat` needs before the chat exists: where it lives,
 * the system prompt rendered for its first message, and the plugin's servers on
 * a local host. This is the one place a new chat's recipe is assembled.
 */
export async function planNewChat(ports: StartChatPorts, request: StartChatRequest): Promise<SharedStartChatInput> {
  const { bot, library, host, message } = request;
  // The bot's folder holds its memory and skills even when it works elsewhere.
  const home = await ports.ensureHome({ botId: bot.id });
  const placement = bot.cwd ? { path: bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root };
  const { systemPrompt } = await ports.compose({ bot, local: host.isLocal, message: message.text });
  // The plugin's tools and connected apps go through this host's relay, so only bots here get them.
  const agentId = newUuid();
  const plugin = host.isLocal ? await ports.mount({ botId: bot.id, agentId }) : {};
  return {
    bot,
    library,
    ...(host.isLocal ? { agentId } : {}),
    plugin,
    placement,
    prompt: message.text,
    ...(request.title !== undefined ? { title: request.title } : {}),
    systemPrompt,
    ...(message.images.length ? { images: message.images } : {}),
    ...(message.attachments.length ? { attachments: message.attachments } : {}),
    clientMessageId: message.messageId,
    ...(request.labels ? { labels: request.labels } : {}),
  };
}

/**
 * Starts a new chat for a bot through the shared recipe. Fails before touching
 * anything when the host is offline, as the app always has.
 */
export async function startNewChat(ports: StartChatPorts, request: StartChatRequest): Promise<string> {
  if (!request.api) throw new Error(`${request.host.label} is offline.`);
  const plan = await planNewChat(ports, request);
  return (ports.start ?? startBotChat)(request.api, plan);
}
