import { z } from "zod";

// Project links and remote dispatches: a bot owns a project that lives on one or
// more Paseo hosts (dev, test, prod...). The links, the dispatch ledger and the
// activity feed belong to the host that runs the plugin and never travel in
// bot/team exports, like bookmarks.

/** Labels on agents the plugin starts on other hosts. Never `paseo-bots.bot`: that marks a bot chat. */
export const DISPATCH_LABEL = "paseo-bots.dispatch";
export const DISPATCHED_BY_LABEL = "paseo-bots.dispatched-by";
export const ORIGIN_LABEL = "paseo-bots.origin";
export const LINK_LABEL = "paseo-bots.link";
/** Set to "bootstrap" on setup agents (folder creation for create_project); they aren't project work. */
export const PURPOSE_LABEL = "paseo-bots.purpose";
/** Metadata key on dispatched agents. */
export const DISPATCH_METADATA = "paseo-bots";

/** What a link lets its bot do besides reading: start agents, and create workspaces in the project. */
export const LINK_ACTIONS = ["dispatch", "manage"] as const;
export type LinkAction = (typeof LINK_ACTIONS)[number];

export const LINK_STATUSES = ["ok", "offline", "missing", "unverified"] as const;
export type LinkStatus = (typeof LINK_STATUSES)[number];

export const LinkDefaultsSchema = z.object({
  /** Provider for agents started in this project; null uses the bot's own provider when the host has it. */
  provider: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  modeId: z.string().nullable().default(null),
});
export type LinkDefaults = z.infer<typeof LinkDefaultsSchema>;

/** A workspace seen in a linked project, with what the bot learned about it. */
export const LinkWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string().default(""),
  directory: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  notes: z.string().max(1000).default(""),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  archived: z.boolean().default(false),
});
export type LinkWorkspace = z.infer<typeof LinkWorkspaceSchema>;

export const ProjectLinkSchema = z.object({
  id: z.string().regex(/^lnk_[a-z0-9]{8,24}$/),
  botId: z.string().min(1),
  serverId: z.string().min(1),
  hostLabel: z.string().default(""),
  projectId: z.string().min(1),
  /** Paseo's project key; git projects with the same remote share it across hosts. */
  projectKey: z.string().nullable().default(null),
  projectName: z.string().default(""),
  rootPath: z.string().nullable().default(null),
  /** Free label for the copy's role, such as dev, test or prod. */
  env: z.string().max(24).default(""),
  purpose: z.string().max(1000).default(""),
  /** What the bot learned about this copy: services, commands, caveats. */
  notes: z.string().max(6000).default(""),
  allow: z.array(z.enum(LINK_ACTIONS)).default(["dispatch"]),
  defaultWorkspaceId: z.string().nullable().default(null),
  defaults: LinkDefaultsSchema.default({ provider: null, model: null, modeId: null }),
  maxConcurrentAgents: z.number().int().min(1).max(8).default(3),
  status: z.enum(LINK_STATUSES).default("unverified"),
  statusReason: z.string().nullable().default(null),
  verifiedAt: z.string().nullable().default(null),
  workspaces: z.array(LinkWorkspaceSchema).max(100).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectLink = z.infer<typeof ProjectLinkSchema>;

// ---------------------------------------------------------------- dispatches

export const DISPATCH_STATES = ["pending", "unknown", "dispatched", "running", "needs_input", "done", "failed", "host_offline", "interrupted", "stopped", "lost"] as const;
export type DispatchState = (typeof DISPATCH_STATES)[number];
/** States that hold a concurrency slot and are watched. */
export const ACTIVE_DISPATCH_STATES: readonly DispatchState[] = ["pending", "unknown", "dispatched", "running", "needs_input", "host_offline"];
/** States a dispatch can't leave: the remote agent is gone or was stopped. */
export const CLOSED_DISPATCH_STATES: readonly DispatchState[] = ["interrupted", "stopped", "lost"];

export function isActiveDispatch(state: DispatchState): boolean {
  return ACTIVE_DISPATCH_STATES.includes(state);
}

export const DispatchNoticeSchema = z.object({
  messageId: z.string(),
  state: z.string(),
  text: z.string().max(12_000),
  sent: z.boolean(),
  /** The bot chat is gone or archived; shown in the project's remote agent panel. */
  orphaned: z.boolean().default(false),
  at: z.string(),
});
export type DispatchNotice = z.infer<typeof DispatchNoticeSchema>;

export const DispatchSchema = z.object({
  id: z.string().regex(/^dsp_[a-f0-9]{16}$/),
  idempotencyKey: z.string(),
  /** Hash of the task and target, to refuse a request key reused for other work. */
  digest: z.string(),
  botId: z.string(),
  /** The bot chat that dispatched it, which receives the reports. */
  chatId: z.string(),
  linkId: z.string().nullable(),
  serverId: z.string(),
  hostLabel: z.string().default(""),
  workspaceId: z.string(),
  workspaceName: z.string().default(""),
  projectName: z.string().default(""),
  env: z.string().default(""),
  agentId: z.string().nullable(),
  title: z.string(),
  task: z.string().max(2000).default(""),
  /** "bootstrap" for the agent that prepares a new project's folder. */
  purpose: z.enum(["task", "bootstrap"]).default("task"),
  setup: z.object({ pathHash: z.string(), remoteHash: z.string().nullable() }).optional(),
  state: z.enum(DISPATCH_STATES),
  stateReason: z.string().nullable().default(null),
  /** Finished turns observed, part of the report id so identical replies still report. */
  turns: z.number().int().default(0),
  /** Follow-ups sent with message_agent, part of the report id so a repeated failure after a retry still reports. */
  followUps: z.number().int().default(0),
  /** Message id to text digest, retained with the dispatch for keyed replays. */
  followUpKeys: z.record(z.string(), z.object({ digest: z.string(), confirmed: z.boolean() })).optional(),
  /** A wake whose remote turn has yet to be observed. */
  wake: z.object({ confirmed: z.boolean().optional(), previous: z.enum(["done", "failed"]), lastUserMessageAt: z.string().nullable() }).optional(),
  lastReply: z.string().max(8000).nullable().default(null),
  pendingPermission: z.object({ id: z.string(), title: z.string() }).nullable().default(null),
  misses: z.number().int().default(0),
  offlineSince: z.string().nullable().default(null),
  offlineNotified: z.boolean().default(false),
  /** Provider/model the agent was started with, for the record. */
  provider: z.string().default(""),
  thinking: z.string().optional(),
  notices: z.array(DispatchNoticeSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Dispatch = z.infer<typeof DispatchSchema>;

// ---------------------------------------------------------------- activity

export const ACTIVITY_KINDS = ["linked", "unlinked", "workspace_created", "workspace_archived", "agent_started", "agent_finished", "dispatch_started", "dispatch_finished", "note"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const ActivitySchema = z.object({
  id: z.string(),
  botId: z.string(),
  linkId: z.string().nullable(),
  serverId: z.string(),
  hostLabel: z.string().default(""),
  projectName: z.string().default(""),
  env: z.string().default(""),
  kind: z.enum(ACTIVITY_KINDS),
  workspaceId: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  /** Panel edits are distinct from bot tools and direct work on a host. */
  source: z.enum(["bot", "direct", "panel"]).default("direct"),
  title: z.string().default(""),
  summary: z.string().max(800).default(""),
  at: z.string(),
});
export type Activity = z.infer<typeof ActivitySchema>;

// ---------------------------------------------------------------- discovery

export interface ProjectCandidate {
  serverId: string;
  hostLabel: string;
  self: boolean;
  projectId: string;
  projectKey: string | null;
  projectName: string;
  rootPath: string | null;
  workspaces: { id: string; name: string; directory: string | null; branch: string | null }[];
  /** How well it matches the query, 0 when there's no query. */
  score: number;
  /** Bots already linked to it. */
  linkedBy: string[];
  /** A guess at its role from its path, branch or host name. */
  envGuess: string;
}

export interface HostScan {
  serverId: string;
  hostLabel: string;
  self: boolean;
  status: string;
  error: string | null;
}

/** "main, master ×3": repeated entries (several workspaces on one folder) folded with a count; `separator` joins them. */
export function countedNames(names: readonly string[], separator = ", "): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(separator);
}

/** Display name of a link: "name@env" or "name@host". */
export function linkLabel(link: Pick<ProjectLink, "projectName" | "env" | "hostLabel">): string {
  return `${link.projectName || "project"}@${link.env || link.hostLabel || "host"}`;
}

const ENV_WORDS: [string, RegExp][] = [
  ["prod", /\b(prod|production|live|prd)\b/i],
  ["staging", /\b(staging|stage|stg|pre-?prod|uat)\b/i],
  ["test", /\b(test|testing|qa|tst)\b/i],
  ["dev", /\b(dev|develop|development|local)\b/i],
];

/** dev / test / staging / prod from a host label, path or branch; "" when nothing says. */
export function guessEnv(...texts: (string | null | undefined)[]): string {
  for (const source of texts) {
    if (!source) continue;
    // A home folder names a user, not a role: /home/dev/shop isn't a dev copy.
    const text = source.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "").replace(/[_./:-]+/g, " ").replace(/\bpre +prod(uction)?\b/gi, "preprod");
    for (const [env, pattern] of ENV_WORDS) if (pattern.test(text)) return env;
  }
  return "";
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2);
}

/** 0..1: the share of query tokens found in the candidate's name, key, path and workspaces. */
export function matchScore(query: string, candidate: Pick<ProjectCandidate, "projectName" | "projectKey" | "rootPath" | "workspaces">): number {
  const wanted = [...new Set(tokens(query))];
  if (wanted.length === 0) return 0;
  const name = tokens(candidate.projectName).join(" ");
  const haystack = [candidate.projectName, candidate.projectKey ?? "", candidate.rootPath ?? "", ...candidate.workspaces.map((workspace) => `${workspace.name} ${workspace.directory ?? ""}`)].join(" ").toLowerCase();
  let score = 0;
  for (const token of wanted) {
    if (name.split(" ").includes(token)) score += 1;
    else if (haystack.includes(token)) score += 0.6;
  }
  return Math.min(1, score / wanted.length);
}

/** The name copies of one project share across hosts: the repository name for a git remote, else the folder name. */
export function groupName(candidate: Pick<ProjectCandidate, "projectKey" | "rootPath" | "projectName">): string {
  const key = projectGroup(candidate);
  const name = key.startsWith("remote:") ? key.replace(/\.git$/i, "").replace(/\/+$/, "").split(/[/:]/).pop() : key.slice("name:".length);
  return name || candidate.projectName;
}

/** Candidates of the same project on different hosts share a group: the project key, else the folder name. */
export function projectGroup(candidate: Pick<ProjectCandidate, "projectKey" | "rootPath" | "projectName">): string {
  if (candidate.projectKey?.startsWith("remote:")) return candidate.projectKey;
  const folder = (candidate.rootPath ?? "").replace(/\/+$/, "").split("/").pop();
  return `name:${(folder || candidate.projectName).toLowerCase()}`;
}
