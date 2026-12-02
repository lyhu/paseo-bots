import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { BotsHost } from "../host";
import { acceptProposal, dismissProposal, getProposal, prepareProposal } from "../proposals";
import { proposalAcceptRpc, proposalDismissRpc, proposalGetRpc, proposalPrepareRpc } from "../../shared/rpc";
import type { Attach } from "./types";

export interface ProposalsRegistrationDeps {
  host: BotsHost;
  attach: Attach;
}

/** proposal 查询与决策；通知由 registerProposalNotifications 单独注册。 */
export function registerProposals(server: PluginServerContext, { host, attach }: ProposalsRegistrationDeps): void {
  server.handle(proposalGetRpc, async ({ id }) => ({ proposal: await getProposal(id) }));
  server.handle(proposalPrepareRpc, ({ id, receiptIds }) => prepareProposal(id, receiptIds));
  server.handle(proposalAcceptRpc, ({ id }, context) => { attach(context); return acceptProposal(id, host); });
  server.handle(proposalDismissRpc, async ({ id }, context) => { attach(context); return { proposal: await dismissProposal(id, host) }; });
}
