import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ActivitySchema, DispatchSchema, LINK_ACTIONS, ProjectLinkSchema } from "../projects";
import { BotId } from "./core";

// The bot panel's Projects section: links of a bot to project copies on any
// host, the agents it started there, and what happened in them.

const LinkId = z.string().regex(/^lnk_[a-z0-9]{8,24}$/);

const CandidateSchema = z.object({
  ref: z.string(),
  serverId: z.string(),
  hostLabel: z.string(),
  self: z.boolean(),
  projectId: z.string(),
  projectKey: z.string().nullable(),
  projectName: z.string(),
  rootPath: z.string().nullable(),
  workspaces: z.array(z.object({ id: z.string(), name: z.string(), directory: z.string().nullable(), branch: z.string().nullable() })),
  score: z.number(),
  linkedBy: z.array(z.string()),
  envGuess: z.string(),
});
export type ProjectCandidateRow = z.infer<typeof CandidateSchema>;

const HostScanSchema = z.object({ serverId: z.string(), hostLabel: z.string(), self: z.boolean(), status: z.string(), error: z.string().nullable() });

export const projectsListRpc = defineRpc({
  name: "bots.projects.list",
  input: z.object({ botId: BotId }),
  output: z.object({ links: z.array(ProjectLinkSchema), dispatches: z.array(DispatchSchema), activity: z.array(ActivitySchema) }),
});

export const projectsDiscoverRpc = defineRpc({
  name: "bots.projects.discover",
  input: z.object({ query: z.string().max(200).optional() }),
  output: z.object({ hosts: z.array(HostScanSchema), groups: z.array(z.object({ key: z.string(), name: z.string(), score: z.number(), copies: z.array(CandidateSchema) })) }),
});

export const projectsLinkRpc = defineRpc({
  name: "bots.projects.link",
  input: z.object({ botId: BotId, refs: z.array(z.object({ ref: z.string().min(3).max(300), env: z.string().max(24).optional(), purpose: z.string().max(1000).optional() })).min(1).max(30) }),
  output: z.object({ linked: z.array(ProjectLinkSchema), errors: z.array(z.string()) }),
});

const LinkPatch = z.object({
  env: z.string().max(24).optional(),
  purpose: z.string().max(1000).optional(),
  notes: z.string().max(6000).optional(),
  allow: z.array(z.enum(LINK_ACTIONS)).optional(),
  maxConcurrentAgents: z.number().int().min(1).max(8).optional(),
  provider: z.string().max(100).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  defaultWorkspaceId: z.string().max(200).nullable().optional(),
  workspaceNotes: z.record(z.string().max(200), z.string().max(1000)).optional(),
});

export const projectsUpdateRpc = defineRpc({
  name: "bots.projects.update",
  input: z.object({ id: LinkId, patch: LinkPatch, expected: LinkPatch }),
  output: ProjectLinkSchema,
});

export const projectsUnlinkRpc = defineRpc({
  name: "bots.projects.unlink",
  input: z.object({ id: LinkId }),
  output: z.object({ ok: z.boolean() }),
});

export const projectsVerifyRpc = defineRpc({
  name: "bots.projects.verify",
  input: z.object({ id: LinkId }),
  output: ProjectLinkSchema.nullable(),
});
