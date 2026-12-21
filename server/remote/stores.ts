import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ActivitySchema, DispatchSchema, ProjectLinkSchema, isActiveDispatch, type Activity, type Dispatch, type ProjectLink } from "../../shared/projects";
import { pluginDataPath } from "../bot-home";
import { DocumentStore, readJsonDocument, writeJsonDocument } from "../document-store";

// Three single-writer documents under plugin-data/paseo-bots/projects/:
// links (which bot owns which project copy on which host), the dispatch ledger,
// and the activity feed the memory and prompt are built from. Rows that no
// longer parse are skipped rather than failing the whole file.

const LIMIT = 8 * 1024 * 1024;
const MAX_DISPATCHES = 2_000;
const MAX_ACTIVITY = 1_500;
const MAX_SEEN_AGENTS = 4_000;

export function projectsDataPath(...parts: string[]): string {
  return join(pluginDataPath(), "projects", ...parts);
}

function rows<T>(schema: z.ZodType<T>, value: unknown, key: string): T[] {
  const list = (value as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function newLinkId(): string {
  return `lnk_${randomBytes(6).toString("hex")}`;
}

// ---------------------------------------------------------------- links

export interface LinksDocument { links: ProjectLink[] }

export class LinkStore {
  private readonly store: DocumentStore<LinksDocument>;

  constructor(private readonly path = projectsDataPath("links.json"), onChange?: () => void) {
    this.store = new DocumentStore(
      () => readJsonDocument(this.path, LIMIT, () => ({ links: [] }), (value) => ({ links: rows(ProjectLinkSchema, value, "links") })),
      (state) => writeJsonDocument(this.path, { version: 1, links: state.links }),
      onChange,
    );
  }

  async all(): Promise<ProjectLink[]> {
    return (await this.store.read()).links;
  }

  async forBot(botId: string): Promise<ProjectLink[]> {
    return (await this.all()).filter((link) => link.botId === botId);
  }

  async get(id: string): Promise<ProjectLink | null> {
    return (await this.all()).find((link) => link.id === id) ?? null;
  }

  change<R>(work: (links: ProjectLink[]) => R | Promise<R>): Promise<R> {
    return this.store.change((state) => work(state.links));
  }

  /** Adds or refreshes the link of a bot to one project copy; the same copy is never linked twice. */
  upsert(input: Omit<ProjectLink, "id" | "createdAt" | "updatedAt"> & { id?: string }, now = new Date().toISOString()): Promise<{ link: ProjectLink; created: boolean }> {
    return this.change((links) => {
      const index = links.findIndex((link) => link.id === input.id || (link.botId === input.botId && link.serverId === input.serverId && link.projectId === input.projectId));
      if (index >= 0) {
        const previous = links[index]!;
        const link = ProjectLinkSchema.parse({ ...previous, ...input, id: previous.id, createdAt: previous.createdAt, updatedAt: now });
        links[index] = link;
        return { link, created: false };
      }
      if (links.length >= 500) throw new Error("There are 500 project links already. Remove some before adding more.");
      const link = ProjectLinkSchema.parse({ ...input, id: input.id ?? newLinkId(), createdAt: now, updatedAt: now });
      links.push(link);
      return { link, created: true };
    });
  }

  update(id: string, patch: (link: ProjectLink) => Partial<ProjectLink>, now = new Date().toISOString()): Promise<ProjectLink | null> {
    return this.change((links) => {
      const index = links.findIndex((link) => link.id === id);
      if (index < 0) return null;
      const link = ProjectLinkSchema.parse({ ...links[index]!, ...patch(links[index]!), updatedAt: now });
      links[index] = link;
      return link;
    });
  }

  /** Drops the links of bots that no longer exist; returns how many were removed. */
  pruneBots(liveBotIds: ReadonlySet<string>): Promise<number> {
    return this.change((links) => {
      const before = links.length;
      const kept = links.filter((link) => liveBotIds.has(link.botId));
      links.splice(0, links.length, ...kept);
      return before - kept.length;
    });
  }

  remove(id: string): Promise<ProjectLink | null> {
    return this.change((links) => {
      const index = links.findIndex((link) => link.id === id);
      if (index < 0) return null;
      return links.splice(index, 1)[0]!;
    });
  }
}

// ---------------------------------------------------------------- dispatches

export interface DispatchDocument { dispatches: Dispatch[] }

export class DispatchStore {
  private readonly store: DocumentStore<DispatchDocument>;

  constructor(private readonly path = projectsDataPath("dispatches.json"), onChange?: () => void) {
    this.store = new DocumentStore(
      () => readJsonDocument(this.path, LIMIT, () => ({ dispatches: [] }), (value) => ({ dispatches: rows(DispatchSchema, value, "dispatches") })),
      (state) => writeJsonDocument(this.path, { version: 1, dispatches: trimDispatches(state.dispatches) }),
      onChange,
    );
  }

  async all(): Promise<Dispatch[]> {
    return (await this.store.read()).dispatches;
  }

  async get(id: string): Promise<Dispatch | null> {
    return (await this.all()).find((row) => row.id === id) ?? null;
  }

  change<R>(work: (rows: Dispatch[]) => R | Promise<R>): Promise<R> {
    return this.store.change((state) => work(state.dispatches));
  }

  /** Changes one row in place; null when it's gone. */
  patch(id: string, work: (row: Dispatch) => Dispatch | null, now = new Date().toISOString()): Promise<Dispatch | null> {
    return this.change((list) => {
      const index = list.findIndex((row) => row.id === id);
      if (index < 0) return null;
      const next = work(list[index]!);
      if (!next) return list[index]!;
      const saved = DispatchSchema.parse({ ...next, updatedAt: now });
      list[index] = saved;
      return saved;
    });
  }
}

/** Keeps active rows; drops the oldest settled ones past the cap, and settled rows older than 30 days. */
export function trimDispatches(list: Dispatch[], now = Date.now()): Dispatch[] {
  const month = 30 * 24 * 3_600_000;
  const kept = list.filter((row) => isActiveDispatch(row.state) || now - Date.parse(row.updatedAt) < month);
  if (kept.length <= MAX_DISPATCHES) return kept;
  const settled = kept.filter((row) => !isActiveDispatch(row.state)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const drop = new Set(settled.slice(0, kept.length - MAX_DISPATCHES).map((row) => row.id));
  return kept.filter((row) => !drop.has(row.id));
}

// ---------------------------------------------------------------- activity + observer state

export interface ActivityDocument {
  activity: Activity[];
  /** Agents and workspaces the observer has seen, per host, so a restart doesn't report them again. */
  seen: Record<string, { agents: Record<string, string>; workspaces: string[] }>;
}

export class ActivityStore {
  private readonly store: DocumentStore<ActivityDocument>;

  constructor(private readonly path = projectsDataPath("activity.json"), onChange?: () => void) {
    this.store = new DocumentStore(
      () => readJsonDocument(this.path, LIMIT, () => ({ activity: [], seen: {} }), (value) => ({ activity: rows(ActivitySchema, value, "activity"), seen: seenOf(value) })),
      (state) => writeJsonDocument(this.path, { version: 1, activity: state.activity.slice(-MAX_ACTIVITY), seen: trimSeen(state.seen) }),
      onChange,
    );
  }

  async read(): Promise<ActivityDocument> {
    return this.store.read();
  }

  async forBot(botId: string, limit = 50): Promise<Activity[]> {
    return (await this.store.read()).activity.filter((entry) => entry.botId === botId).slice(-limit);
  }

  change<R>(work: (state: ActivityDocument) => R | Promise<R>): Promise<R> {
    return this.store.change(work);
  }

  add(entries: Omit<Activity, "id">[]): Promise<Activity[]> {
    if (entries.length === 0) return Promise.resolve([]);
    return this.change((state) => {
      const added = entries.map((entry) => ActivitySchema.parse({ ...entry, id: `act_${randomBytes(6).toString("hex")}` }));
      state.activity.push(...added);
      return added;
    });
  }
}

function seenOf(value: unknown): ActivityDocument["seen"] {
  const raw = (value as { seen?: unknown } | null)?.seen;
  if (!raw || typeof raw !== "object") return {};
  const out: ActivityDocument["seen"] = {};
  for (const [serverId, entry] of Object.entries(raw as Record<string, unknown>)) {
    const agents = (entry as { agents?: unknown })?.agents;
    const workspaces = (entry as { workspaces?: unknown })?.workspaces;
    out[serverId] = {
      agents: agents && typeof agents === "object" ? Object.fromEntries(Object.entries(agents as Record<string, unknown>).filter(([, status]) => typeof status === "string")) as Record<string, string> : {},
      workspaces: Array.isArray(workspaces) ? workspaces.filter((id): id is string => typeof id === "string") : [],
    };
  }
  return out;
}

function trimSeen(seen: ActivityDocument["seen"]): ActivityDocument["seen"] {
  const out: ActivityDocument["seen"] = {};
  for (const [serverId, entry] of Object.entries(seen)) {
    const agents = Object.entries(entry.agents);
    out[serverId] = { agents: Object.fromEntries(agents.slice(-MAX_SEEN_AGENTS)), workspaces: entry.workspaces.slice(-1000) };
  }
  return out;
}
