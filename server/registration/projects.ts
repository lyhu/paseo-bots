import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isBotLocal } from "../../shared/bot";
import { projectsDiscoverRpc, projectsLinkRpc, projectsListRpc, projectsUnlinkRpc, projectsUpdateRpc, projectsVerifyRpc } from "../../shared/rpc";
import type { BotsHost } from "../host";
import { candidateRef, groupCandidates } from "../remote/discovery";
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
    const remote = host.requireRemote();
    const [links, dispatches, activity] = await Promise.all([remote.links.forBot(botId), remote.dispatches.all(), remote.activity.forBot(botId, 60)]);
    return { links, dispatches: dispatches.filter((row) => row.botId === botId).slice(-50).map((row) => ({ ...row, notices: row.notices.slice(-3) })), activity: activity.reverse() };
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
    const result = await host.requireRemote().link(bot, refs);
    return { linked: result.linked, errors: result.errors };
  });

  server.handle(projectsUpdateRpc, async ({ id, patch }, context) => {
    attach(context);
    const remote = host.requireRemote();
    const updated = await remote.links.update(id, (current) => ({
      ...(patch.env !== undefined ? { env: patch.env.trim() } : {}),
      ...(patch.purpose !== undefined ? { purpose: patch.purpose } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      ...(patch.allow !== undefined ? { allow: patch.allow } : {}),
      ...(patch.maxConcurrentAgents !== undefined ? { maxConcurrentAgents: patch.maxConcurrentAgents } : {}),
      ...(patch.provider !== undefined || patch.model !== undefined
        ? { defaults: { ...current.defaults, ...(patch.provider !== undefined ? { provider: patch.provider || null } : {}), ...(patch.model !== undefined ? { model: patch.model || null } : {}) } }
        : {}),
    }));
    if (!updated) throw new Error("That project link no longer exists.");
    remote.touch(updated.botId);
    return updated;
  });

  server.handle(projectsUnlinkRpc, async ({ id, force }, context) => {
    attach(context);
    const remote = host.requireRemote();
    const link = await remote.links.get(id);
    if (!link) return { ok: true };
    await remote.unlink(await localBot(link.botId), id, force === true);
    remote.touch(link.botId);
    return { ok: true };
  });

  server.handle(projectsVerifyRpc, async ({ id }, context) => {
    attach(context);
    return host.requireRemote().verify(id);
  });
}
