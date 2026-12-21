import { groupName, guessEnv, matchScore, projectGroup, type HostScan, type ProjectCandidate, type ProjectLink } from "../../shared/projects";
import { botsHomePath } from "../bot-home";
import type { PaseoApi } from "../paseo";
import type { HostEntry, RemoteHosts } from "./hosts";

// Finds Paseo projects on this host and every online registered host, scores
// them against what the user asked for, and groups copies of the same project
// (same git remote, else same folder name) across hosts.

const SCAN_TIMEOUT_MS = 15_000;

const normalize = (path: string | null | undefined) => (path ?? "").replace(/\/+$/, "");

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    work.finally(() => timer && clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
      timer.unref?.();
    }),
  ]);
}

interface RawProject { projectId: string | null; projectKey?: string | null; projectDisplayName?: string | null; projectRootPath?: string | null }
interface RawWorkspace { id: string; projectId: string | null; name?: string | null; title?: string | null; workspaceDirectory?: string | null; branch?: string | null; background?: boolean; archivedAt?: string | null }

/** The projects and workspaces of one host, leaving out the Bots project and background workspaces. */
export async function readHostProjects(api: PaseoApi, self: boolean): Promise<{ projects: RawProject[]; workspaces: RawWorkspace[] }> {
  const [{ projects }, { entries }] = await Promise.all([api.projects.list(), api.workspaces.list({ filter: { includeBackground: false } })]);
  const botsRoot = self ? normalize(botsHomePath()) : null;
  return {
    projects: (projects as RawProject[]).filter((project) => project.projectId && (!botsRoot || normalize(project.projectRootPath) !== botsRoot)),
    workspaces: (entries as unknown as RawWorkspace[]).filter((workspace) => !workspace.background && !workspace.archivedAt),
  };
}

export function workspaceName(workspace: Pick<RawWorkspace, "title" | "name" | "workspaceDirectory">): string {
  return workspace.title?.trim() || workspace.name?.trim() || (workspace.workspaceDirectory ?? "").split("/").pop() || "workspace";
}

export function candidatesOf(host: Pick<HostEntry, "serverId" | "label" | "self">, data: { projects: RawProject[]; workspaces: RawWorkspace[] }, links: readonly ProjectLink[], botNames: ReadonlyMap<string, string>, query: string): ProjectCandidate[] {
  return data.projects.map((project) => {
    const workspaces = data.workspaces
      .filter((workspace) => workspace.projectId === project.projectId)
      .map((workspace) => ({ id: workspace.id, name: workspaceName(workspace), directory: workspace.workspaceDirectory ?? null, branch: workspace.branch ?? null }));
    const base = {
      serverId: host.serverId,
      hostLabel: host.label,
      self: host.self,
      projectId: project.projectId!,
      projectKey: project.projectKey ?? null,
      projectName: project.projectDisplayName?.trim() || normalize(project.projectRootPath).split("/").pop() || project.projectId!,
      rootPath: project.projectRootPath ?? null,
      workspaces,
    };
    return {
      ...base,
      score: matchScore(query, base),
      linkedBy: links.filter((link) => link.serverId === host.serverId && link.projectId === base.projectId).map((link) => botNames.get(link.botId) ?? link.botId),
      envGuess: guessEnv(host.label, base.rootPath, ...workspaces.map((workspace) => workspace.branch)),
    };
  });
}

export interface DiscoveryResult {
  hosts: HostScan[];
  candidates: ProjectCandidate[];
}

/** Scans every online host (or the given ones) in parallel; a host that fails is reported, not fatal. */
export async function discoverProjects(remote: RemoteHosts, input: { query?: string; hosts?: string[]; links: readonly ProjectLink[]; botNames: ReadonlyMap<string, string> }): Promise<DiscoveryResult> {
  const entries = await remote.list();
  const wanted = input.hosts?.length ? entries.filter((entry) => input.hosts!.some((ref) => ref === entry.serverId || ref.toLowerCase() === entry.label.toLowerCase())) : entries;
  const hosts: HostScan[] = [];
  const candidates: ProjectCandidate[] = [];
  await Promise.all(
    wanted.map(async (entry) => {
      if (entry.status !== "online") {
        hosts.push({ serverId: entry.serverId, hostLabel: entry.label, self: entry.self, status: entry.status, error: entry.error });
        return;
      }
      try {
        const data = await remote.use(entry.serverId, (api) => withTimeout(readHostProjects(api, entry.self), SCAN_TIMEOUT_MS, `Reading ${entry.label}`), { checkOnline: false });
        candidates.push(...candidatesOf(entry, data, input.links, input.botNames, input.query ?? ""));
        hosts.push({ serverId: entry.serverId, hostLabel: entry.label, self: entry.self, status: "online", error: null });
      } catch (error) {
        hosts.push({ serverId: entry.serverId, hostLabel: entry.label, self: entry.self, status: "error", error: error instanceof Error ? error.message : String(error) });
      }
    }),
  );
  const order = new Map(entries.map((entry, index) => [entry.serverId, index]));
  hosts.sort((a, b) => (order.get(a.serverId) ?? 0) - (order.get(b.serverId) ?? 0));
  candidates.sort((a, b) => b.score - a.score || a.projectName.localeCompare(b.projectName) || (order.get(a.serverId) ?? 0) - (order.get(b.serverId) ?? 0));
  return { hosts, candidates };
}

export interface CandidateGroup {
  key: string;
  name: string;
  score: number;
  copies: ProjectCandidate[];
}

/** Copies of one project across hosts, best match first. */
export function groupCandidates(candidates: readonly ProjectCandidate[]): CandidateGroup[] {
  const groups = new Map<string, CandidateGroup>();
  for (const candidate of candidates) {
    const key = projectGroup(candidate);
    const group = groups.get(key) ?? { key, name: groupName(candidate), score: 0, copies: [] };
    group.copies.push(candidate);
    group.score = Math.max(group.score, candidate.score);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

/** The single best group for a query, or null when nothing matches well or two groups tie. */
export function bestGroup(candidates: readonly ProjectCandidate[], minScore = 0.5): CandidateGroup | null {
  const groups = groupCandidates(candidates).filter((group) => group.score >= minScore);
  if (groups.length === 0) return null;
  if (groups.length > 1 && groups[1]!.score >= groups[0]!.score) return null;
  return groups[0]!;
}

export function candidateRef(candidate: Pick<ProjectCandidate, "serverId" | "projectId">): string {
  return `${candidate.serverId}:${candidate.projectId}`;
}

export function parseCandidateRef(ref: string): { serverId: string; projectId: string } | null {
  const index = ref.indexOf(":");
  if (index <= 0 || index === ref.length - 1) return null;
  return { serverId: ref.slice(0, index).trim(), projectId: ref.slice(index + 1).trim() };
}
