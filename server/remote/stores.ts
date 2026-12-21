import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ActivitySchema, DispatchSchema, ProjectLinkSchema, isActiveDispatch, type Activity, type Dispatch, type ProjectLink } from "../../shared/projects";
import { canRecoverLost } from "./states";
import { pluginDataPath } from "../bot-home";
import { DocumentStore, readJsonDocument, writeJsonDocument } from "../document-store";

// Three single-writer documents under plugin-data/paseo-bots/projects/:
// links (which bot owns which project copy on which host), the dispatch ledger,
// and the activity feed the memory and prompt are built from. Rows that no
// longer parse are skipped rather than failing the whole file.

const LIMIT = 8 * 1024 * 1024;
// Existing ledgers were only capped by row count. Allow headroom to compact
// them on the next write, and for rows that must still be reconciled/delivered.
const LEDGER_LIMIT = 64 * 1024 * 1024;
const MAX_DISPATCHES = 2_000;
const MAX_ACTIVITY = 1_500;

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

export type LinkInput = Omit<ProjectLink, "id" | "createdAt" | "updatedAt"> & { id?: string; updatedAt?: string };

export class LinkStore {
  private readonly store: DocumentStore<LinksDocument>;

  constructor(private readonly path = projectsDataPath("links.json"), onChange?: () => void) {
    this.store = new DocumentStore(
      () => readJsonDocument(this.path, LIMIT, () => ({ links: [] }), (value) => ({ links: rows(ProjectLinkSchema, value, "links") })),
      (state) => writeJsonDocument(this.path, { version: 1, links: state.links }, LIMIT),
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

  /**
   * Adds or refreshes the link of a bot to one project copy; the same copy is never linked twice.
   * Pass a function to build the fields from the link as it is inside the write (null when new),
   * so a concurrent change (notes saved, workspaces observed) isn't overwritten by a stale copy.
   */
  upsert(input: LinkInput | ((previous: ProjectLink | null, links: readonly ProjectLink[]) => LinkInput), now = new Date().toISOString(), canGrant = false): Promise<{ link: ProjectLink; created: boolean }> {
    return this.change((links) => {
      const probe = typeof input === "function" ? null : input;
      const find = (fields: LinkInput) => links.findIndex((link) => link.id === fields.id || (link.botId === fields.botId && link.serverId === fields.serverId && link.projectId === fields.projectId));
      let index = probe ? find(probe) : -1;
      let fields = probe;
      if (!fields) {
        const build = input as (previous: ProjectLink | null, links: readonly ProjectLink[]) => LinkInput;
        const draft = build(null, links);
        index = find(draft);
        fields = index >= 0 ? build(links[index]!, links) : draft;
      }
      if (index >= 0) {
        const previous = links[index]!;
        if (fields.updatedAt && previous.updatedAt !== fields.updatedAt) {
          throw new Error("This project link changed. Read the latest link before trying again.");
        }
        if (!canGrant && fields.allow.some((action) => !previous.allow.includes(action))) {
          throw new Error("Only a fleet admin or the user can increase an existing project's permissions.");
        }
        const link = ProjectLinkSchema.parse({ ...previous, ...fields, id: previous.id, createdAt: previous.createdAt, updatedAt: now });
        links[index] = link;
        return { link, created: false };
      }
      if (links.length >= 500) throw new Error("There are 500 project links already. Remove some before adding more.");
      const link = ProjectLinkSchema.parse({ ...fields, id: fields.id ?? newLinkId(), createdAt: now, updatedAt: now });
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

  /** Return exactly the link ids removed in this transaction for observer cleanup. */
  pruneBots(liveBotIds: ReadonlySet<string>): Promise<string[]> {
    return this.change((links) => {
      const removed = links.filter((link) => !liveBotIds.has(link.botId)).map((link) => link.id);
      links.splice(0, links.length, ...links.filter((link) => liveBotIds.has(link.botId)));
      return removed;
    });
  }

  remove(id: string, check: (link: ProjectLink) => void): Promise<ProjectLink | null> {
    return this.change((links) => {
      const index = links.findIndex((link) => link.id === id);
      if (index < 0) return null;
      check(links[index]!);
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
      () => readJsonDocument(this.path, LEDGER_LIMIT, () => ({ dispatches: [] }), (value) => ({ dispatches: rows(DispatchSchema, value, "dispatches") })),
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

/** Never evict a running job, recoverable lost create or undelivered report to make room for history. */
export function trimDispatches(list: Dispatch[], now = Date.now()): Dispatch[] {
  const month = 30 * 24 * 3_600_000;
  const required = (row: Dispatch) => isActiveDispatch(row.state) || canRecoverLost(row, now) || row.notices.some((notice) => !notice.sent && !notice.orphaned);
  const kept = list.filter((row) => required(row) || now - Date.parse(row.updatedAt) < month);
  let bytes = Buffer.byteLength(JSON.stringify({ version: 1, dispatches: kept }, null, 2));
  if (kept.length <= MAX_DISPATCHES && bytes <= LIMIT) return kept;
  const settled = kept.filter((row) => !required(row)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const drop = new Set<Dispatch>();
  for (const row of settled) {
    if (bytes <= LIMIT && kept.length - drop.size <= MAX_DISPATCHES) break;
    // The actual saving includes additional indentation and separators.
    bytes -= Buffer.byteLength(JSON.stringify(row, null, 2));
    drop.add(row);
  }
  if (bytes > LEDGER_LIMIT) throw new Error("Too many active jobs or undelivered reports. The original ledger was preserved.");
  return kept.filter((row) => !drop.has(row));
}

// ---------------------------------------------------------------- activity + observer state

export interface ActivityDocument {
  activity: Activity[];
  /** Per link. Older documents only stored the agent status. */
  seen: Record<string, { agents: Record<string, string>; workspaces: string[]; messages?: Record<string, string> }>;
}

export class ActivityStore {
  private readonly store: DocumentStore<ActivityDocument>;

  constructor(private readonly path = projectsDataPath("activity.json"), onChange?: () => void) {
    this.store = new DocumentStore(
      () => readJsonDocument(this.path, LIMIT, () => ({ activity: [], seen: {} }), (value) => ({ activity: rows(ActivitySchema, value, "activity"), seen: seenOf(value) })),
      (state) => writeJsonDocument(this.path, { version: 1, activity: state.activity.slice(-MAX_ACTIVITY), seen: state.seen }, LIMIT),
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
  for (const [linkId, entry] of Object.entries(raw as Record<string, unknown>)) {
    const agents = (entry as { agents?: unknown })?.agents;
    const workspaces = (entry as { workspaces?: unknown })?.workspaces;
    const messages = (entry as { messages?: unknown })?.messages;
    out[linkId] = {
      messages: messages && typeof messages === "object" ? Object.fromEntries(Object.entries(messages).filter(([, at]) => typeof at === "string")) : {},
      agents: agents && typeof agents === "object" ? Object.fromEntries(Object.entries(agents as Record<string, unknown>).filter(([, status]) => typeof status === "string")) as Record<string, string> : {},
      workspaces: Array.isArray(workspaces) ? workspaces.filter((id): id is string => typeof id === "string") : [],
    };
  }
  return out;
}
