import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isBotLocal } from "../../shared/bot";
import { projectsDiscoverRpc, projectsLinkRpc, projectsListRpc, projectsUnlinkRpc, projectsUpdateRpc, projectsVerifyRpc } from "../../shared/rpc";
import type { BotsHost } from "../host";
import { candidateRef, groupCandidates } from "../remote/discovery";
import { listBotProjectsView, updateLinkFromPanelOperation } from "../remote/operations";
import type { Attach } from "./types";

export interface ProjectsRegistrationDeps {
  host: BotsHost;
  attach: Attach;
}

/** The bot panel's Projects section. Links live on the plugin's host, so only local bots have them. */
export function registerProjects(server: PluginServerContext, { host, attach }: ProjectsRegistrationDeps): void {
  const localBot = async (botId: string) => {
    const bot = await host.bot(botId);
    if (!bot || !isBotLocal(bot)) throw new Error("Projects belong to bots on this host.");
    return bot;
  };

  server.handle(projectsListRpc, async ({ botId }, context) => {
    attach(context);
    await localBot(botId);
    const remote = host.requireRemote();
    return typeof remote.listBotProjects === "function" ? remote.listBotProjects(botId) : listBotProjectsView(remote, botId);
  });

  server.handle(projectsDiscoverRpc, async ({ query }, context) => {
    attach(context);
    const result = await host.requireRemote().discover(query?.trim() ? { query } : {});
    const groups = groupCandidates(result.candidates)
      .filter((group) => !query?.trim() || group.score > 0)
      .slice(0, 40)
      .map((group) => ({ ...group, copies: group.copies.map((copy) => ({ ...copy, ref: candidateRef(copy) })) }));
    return { hosts: result.hosts, groups };
  });

  server.handle(projectsLinkRpc, async ({ botId, refs }, context) => {
    attach(context);
    const bot = await localBot(botId);
    // The user links from the panel: they may grant what they like, even on a copy another bot leads.
    const result = await host.requireRemote().link(bot, refs, { canGrant: true, source: "panel" });
    return { linked: result.linked, errors: result.errors };
  });

  server.handle(projectsUpdateRpc, async ({ id, patch, expected }, context) => {
    attach(context);
    const remote = host.requireRemote();
    const link = await remote.links.get(id);
    if (!link) throw new Error("That project link no longer exists.");
    await localBot(link.botId);
    return typeof remote.updateLinkFromPanel === "function"
      ? remote.updateLinkFromPanel(id, patch, expected)
      : updateLinkFromPanelOperation(remote, id, patch, expected);
  });

  server.handle(projectsUnlinkRpc, async ({ id }, context) => {
    attach(context);
    const remote = host.requireRemote();
    const link = await remote.links.get(id);
    if (!link) return { ok: true };
    await remote.unlink(await localBot(link.botId), id, false, { canGrant: true, source: "panel" });
    remote.touch(link.botId);
    return { ok: true };
  });

  server.handle(projectsVerifyRpc, async ({ id }, context) => {
    attach(context);
    const remote = host.requireRemote();
    const link = await remote.links.get(id);
    if (!link) return null;
    await localBot(link.botId);
    return remote.verify(id);
  });
}
