import type { PluginSettings } from "@getpaseo/plugin/server";
import { EMPTY_LIBRARY, type Bot, type BotSettingsValues, type botSettings, type Library } from "../shared/bot";
import { BotChatIndex, type BotChatInfo } from "./host/bot-chat-index";
import type { PaseoApi } from "./paseo";
import { PaseoConnection, type PaseoListener } from "./host/paseo-connection";
import { RoutineRegistry } from "./host/routine-registry";
import type { RoutineService } from "./routine-service";
import type { RemoteServices } from "./remote";
import { HandoffService } from "./handoffs";

// 每个 server 功能都需要两样东西：已保存的 settings（server 端只读）与插件的 Paseo API。
// 这里只做 settings 读取与三个内部 module 的组合；连接、chat 归属索引与 routine 注册
// 各自维护自己的状态，BotsHost 仍是它们对外的统一门面。

export class BotsHost {
  readonly settings: PluginSettings<typeof botSettings.schema>;
  private readonly connection = new PaseoConnection();
  private readonly chats: BotChatIndex;
  private readonly routines = new RoutineRegistry();

  constructor(settings: PluginSettings<typeof botSettings.schema>) {
    this.settings = settings;
    this.chats = new BotChatIndex(() => this.connection.paseo);
  }

  attachRoutines(service: RoutineService): () => void {
    return this.routines.attach(service);
  }

  requireRoutines(): RoutineService {
    return this.routines.require();
  }

  private remote: RemoteServices | null = null;
  private handoffService: HandoffService | null = null;

  /** 单宿主共享的 Bot Handoff 深 module（持有唯一 Delegations 写队列与续聊锁）。 */
  get handoffs(): HandoffService {
    if (!this.handoffService) this.handoffService = new HandoffService(this);
    return this.handoffService;
  }

  /** Project links, remote dispatch and activity (server/remote). */
  attachRemote(services: RemoteServices): () => void {
    this.remote = services;
    return () => { if (this.remote === services) this.remote = null; };
  }

  get remoteServices(): RemoteServices | null {
    return this.remote;
  }

  requireRemote(): RemoteServices {
    if (!this.remote) throw new Error("Project links aren't ready yet. Try again in a moment.");
    return this.remote;
  }

  attach(paseo: PaseoApi, fallback = false): void {
    this.connection.attach(paseo, fallback);
  }

  onAttach(listener: PaseoListener): () => void {
    return this.connection.onAttach(listener);
  }

  get hasPluginApi(): boolean { return this.connection.hasPluginApi; }

  get paseo(): PaseoApi | null {
    return this.connection.paseo;
  }

  /** The Paseo API, or an error a tool can show the agent. */
  requirePaseo(): PaseoApi {
    return this.connection.requirePaseo();
  }

  get bootstrapError(): string | null { return this.connection.bootstrapError; }
  set bootstrapError(value: string | null) { this.connection.bootstrapError = value; }

  async values(): Promise<BotSettingsValues | null> {
    const state = await this.settings.read();
    return state.status === "ready" ? state.values : null;
  }

  async library(): Promise<Library> {
    return (await this.values())?.library ?? EMPTY_LIBRARY;
  }

  async bots(): Promise<Bot[]> {
    return (await this.values())?.bots ?? [];
  }

  async bot(botId: string): Promise<Bot | null> {
    return (await this.bots()).find((bot) => bot.id === botId) ?? null;
  }

  /** A bot chat's bot, its current title (Paseo names chats after their first message), routine and labels; null for other agents. */
  async chatOf(agentId: string): Promise<BotChatInfo | null> {
    return this.chats.chatOf(agentId);
  }

  /** The bot a chat belongs to, from the label it was created with; null for other agents. */
  async botIdOf(agentId: string): Promise<string | null> {
    return this.chats.botIdOf(agentId);
  }
}
