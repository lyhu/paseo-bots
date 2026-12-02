import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ProposalSchema, ProposalSkillSchema } from "../proposals";

const ProposalId = z.string().regex(/^p-[a-z0-9]+$/);

/** A proposal a bot made in a chat; null once it's gone. */
export const proposalGetRpc = defineRpc({
  name: "bots.proposals.get",
  input: z.object({ id: ProposalId }),
  output: z.object({ proposal: ProposalSchema.nullable() }),
});

/** Validates without side effects; only receipts for retired cards may be removed. */
export const proposalPrepareRpc = defineRpc({
  name: "bots.proposals.prepare",
  input: z.object({ id: ProposalId, receiptIds: z.array(ProposalId).max(200) }),
  output: z.object({ proposal: ProposalSchema, skill: ProposalSkillSchema.optional(), expiredReceiptIds: z.array(ProposalId) }),
});

/** Completes an application already committed to settings, then notifies its original chat. */
export const proposalAcceptRpc = defineRpc({
  name: "bots.proposals.accept",
  input: z.object({ id: ProposalId }),
  output: z.object({ proposal: ProposalSchema }),
});

export const proposalDismissRpc = defineRpc({
  name: "bots.proposals.dismiss",
  input: z.object({ id: ProposalId }),
  output: z.object({ proposal: ProposalSchema }),
});
