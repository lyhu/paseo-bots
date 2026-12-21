import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { ensureBotsHome, migrateRenamedPluginData } from "./server/bot-home";
import { CommandAllowlist } from "./server/commands";
import { MemoryJournal } from "./server/journal";
import { RoutineScheduler } from "./server/scheduler";
import { migrateBotSkills } from "./server/library";
import { McpOAuth } from "./server/mcp-oauth";
import { McpOAuthProxy } from "./server/mcp-oauth-proxy";
import { registerMcpOAuthLifecycle } from "./server/mcp-oauth-lifecycle";
import { BotsHost } from "./server/host";
import { RemoteServices } from "./server/remote";
import { registerInteractions } from "./server/interactions";
import { registerTaskRpc } from "./server/task-rpc";
import { startTaskRuntime } from "./server/task-runtime";
import { registerHandoffs } from "./server/handoffs";
import { connectSchedulerHost } from "./server/connection";
import { Relay } from "./server/relay";
import { cancelLogin } from "./server/composio";
import { registerProposalNotifications } from "./server/proposals";
import { BOT_TOOLS } from "./server/tools";
import { botSettings } from "./shared/bot";
import { registerApps } from "./server/registration/apps";
import { registerCommands } from "./server/registration/commands";
import { registerCore } from "./server/registration/core";
import { registerFleet } from "./server/registration/fleet";
import { registerInbox } from "./server/registration/inbox";
import { registerLibrary } from "./server/registration/library";
import { registerMcp } from "./server/registration/mcp";
import { registerMemory } from "./server/registration/memory";
import { registerProjects } from "./server/registration/projects";
import { registerProposals } from "./server/registration/proposals";
import { registerRoutines } from "./server/registration/routines";
import { registerShare } from "./server/registration/share";
import { registerTurnHooks } from "./server/registration/turns";

export default function contribute(server: PluginServerContext) {
  try {
    migrateRenamedPluginData();
  } catch (error) {
    console.error("paseo-bots: couldn't move the data of the old paseo-bot plugin", error);
  }
  // Moves the old folder if needed and writes the Bots project icon.
  void ensureBotsHome()
    .then(migrateBotSkills)
    .catch((error: unknown) => console.error("paseo-bots: couldn't prepare the Bots folder", error));
  const settings = server.registerSettings(botSettings);
  const host = new BotsHost(settings);
  const library = () => host.library();
  const stopInteractions = registerInteractions(server, host);
  const stopHandoffs = registerHandoffs(server, host);
  const stopProposalNotifications = registerProposalNotifications(server, host);
  const disconnectSchedulerHost = connectSchedulerHost(host);
  // Project links on other Paseo machines: dispatch watcher and activity observer.
  const remote = new RemoteServices(host);
  const detachRemote = host.attachRemote(remote);
  remote.start();
  // Bots' tools and connected apps go through this relay; it reads the saved settings on every call.
  const relay = new Relay(host, BOT_TOOLS);
  const oauth = new McpOAuth(host, () => relay.start());
  const oauthProxy = new McpOAuthProxy(host, relay, oauth);
  registerMcpOAuthLifecycle(server, host, oauthProxy);
  void relay.start().catch((error: unknown) => console.error("paseo-bots: couldn't start the relay", error));
  // Settles dispatches whose worker chat ended without a report.
  const stopTaskRuntime = startTaskRuntime(host);
  const scheduler = new RoutineScheduler(host, relay);
  const journal = new MemoryJournal();
  const commands = new CommandAllowlist();
  // Every handler and hook receives the plugin's Paseo API; features that start chats need it.
  const attach = ({ paseo }: PluginHandlerContext) => host.attach(paseo);

  registerCore(server, { host, scheduler, library, attach });
  registerMemory(server, { journal });
  registerLibrary(server);
  registerMcp(server, { oauth, oauthProxy });
  registerApps(server, { host, relay });

  registerInbox(server, { host, attach });
  registerTaskRpc(server, host, relay, attach);
  registerProposals(server, { host, attach });
  registerRoutines(server, { scheduler, attach });
  registerCommands(server, { commands, host });
  registerFleet(server);
  registerProjects(server, { host, attach });
  registerShare(server, { library });

  registerTurnHooks(server, { host, journal, scheduler });

  return async () => {
    oauthProxy.stop();
    await oauth.stop();
    cancelLogin();
    stopInteractions();
    await stopHandoffs();
    await stopProposalNotifications();
    await scheduler.stop();
    await disconnectSchedulerHost();
    stopTaskRuntime();
    await remote.stop();
    detachRemote();
    relay.stop();
  };
}
