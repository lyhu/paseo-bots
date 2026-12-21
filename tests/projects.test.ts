import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BOT_LABEL } from "../shared/bot";
import { DISPATCH_LABEL, DISPATCHED_BY_LABEL, ORIGIN_LABEL, PURPOSE_LABEL, groupName, guessEnv, matchScore, projectGroup, type Dispatch, type ProjectCandidate } from "../shared/projects";
import { bestGroup, groupCandidates, parseCandidateRef } from "../server/remote/discovery";
import { resolveLink, startDispatch, messageDispatch, stopDispatch } from "../server/remote/dispatch";
import { RemoteError, classifyRemoteError } from "../server/remote/hosts";
import { RemoteServices } from "../server/remote/index";
import { memoryFilePath } from "../server/memory";
import { mergeWorkspaces } from "../server/remote/observer";
import { dispatchIdentity, nextState, reportable, reportId, reportText, withReport } from "../server/remote/states";
import { ActivityStore, DispatchStore, LinkStore, trimDispatches } from "../server/remote/stores";
import { PROJECT_TOOLS } from "../server/tools/projects";
import { makeBot } from "./helpers";

// ---------------------------------------------------------------- fake Paseo hosts

interface FakeAgent {
  id: string;
  status: string;
  title: string;
  labels: Record<string, string>;
  workspaceId: string;
  archivedAt: string | null;
  pendingPermissions: { id: string; title: string }[];
  lastUserMessageAt: string | null;
  lastError: string | null;
  reply: string;
  parent?: unknown;
  waiters: ((result: { status: string; error: string | null; lastMessage: string | null }) => void)[];
}

class FakeHost {
  projects: { projectId: string; projectKey: string | null; projectDisplayName: string; projectRootPath: string }[] = [];
  workspaces: { id: string; projectId: string | null; name: string; title: string | null; workspaceDirectory: string; branch: string | null; archivedAt?: string | null }[] = [];
  agents = new Map<string, FakeAgent>();
  creates: { idempotencyKey?: string; labels?: Record<string, string>; parent?: unknown; prompt?: string; config?: unknown }[] = [];
  sent: { agentId: string; text: string; options: unknown }[] = [];
  online = true;
  private seq = 0;

  constructor(readonly serverId: string, readonly label: string) {}

  addProject(name: string, root: string, key: string | null, workspaces: string[] = ["main"]) {
    const projectId = `p-${this.serverId}-${name}`;
    this.projects.push({ projectId, projectKey: key, projectDisplayName: name, projectRootPath: root });
    for (const title of workspaces) this.workspaces.push({ id: `w-${this.serverId}-${name}-${title}`, projectId, name: title, title, workspaceDirectory: root, branch: "main" });
    return projectId;
  }

  addAgent(patch: Partial<FakeAgent> & { workspaceId: string }): FakeAgent {
    const agent: FakeAgent = { id: `a-${this.serverId}-${++this.seq}`, status: "idle", title: "agent", labels: {}, archivedAt: null, pendingPermissions: [], lastUserMessageAt: null, lastError: null, reply: "", waiters: [], ...patch };
    this.agents.set(agent.id, agent);
    return agent;
  }

  /** Ends the agent's turn: idle with a reply, an error, or a permission request. */
  finish(agentId: string, status: "idle" | "error" | "permission", reply = "") {
    const agent = this.agents.get(agentId)!;
    agent.status = status === "permission" ? "running" : status;
    agent.reply = reply;
    if (status === "permission") agent.pendingPermissions = [{ id: "perm-1", title: "Run rm -rf build" }];
    const waiters = agent.waiters.splice(0);
    for (const resolve of waiters) resolve({ status, error: status === "error" ? "boom" : null, lastMessage: status === "idle" ? reply : null });
  }

  /** The host disconnects: calls fail and waits end with a disconnect error. */
  goOffline() {
    this.online = false;
    for (const agent of this.agents.values()) for (const resolve of agent.waiters.splice(0)) resolve({ status: "error", error: `Paseo host is disconnected: ${this.label}`, lastMessage: null });
  }

  private check() {
    if (!this.online) throw new Error(`Paseo host is disconnected: ${this.label}`);
  }

  snapshot(agent: FakeAgent) {
    const { waiters: _waiters, reply: _reply, parent: _parent, ...rest } = agent;
    return { ...rest };
  }

  api(world?: FakeWorld): unknown {
    const host = this;
    const api = {
      hosts: {
        list: async () => ({ self: { serverId: host.serverId, label: host.label }, hosts: (world?.others ?? []).map((other) => ({ registrationId: other.serverId, serverId: other.serverId, label: other.label, status: other.online ? "online" : "offline", enabled: true, error: null, targetDescription: other.label })) }),
        client: async (serverId: string) => {
          const other = world?.others.find((entry) => entry.serverId === serverId);
          if (!other) throw new Error("host not found");
          return other.api();
        },
      },
      projects: { list: async () => { host.check(); return { projects: host.projects }; } },
      providers: { snapshot: async () => ({ entries: [{ provider: "mock", enabled: true, models: [{ id: "mock-1", isDefault: true }] }] }) },
      workspaces: {
        list: async ({ filter }: { filter?: { projectId?: string } } = {}) => { host.check(); return { entries: host.workspaces.filter((workspace) => !filter?.projectId || workspace.projectId === filter.projectId) }; },
        create: async ({ title, source }: { title?: string; source: { kind: string; path?: string; projectId?: string } }) => {
          host.check();
          if (source.kind === "directory" && !host.projects.some((project) => project.projectRootPath === source.path) && !source.path?.startsWith("/exists")) throw new Error(`directory_not_found: Directory not found: ${source.path}`);
          const projectId = source.projectId ?? host.projects.find((project) => project.projectRootPath === source.path)?.projectId ?? host.addProject(source.path?.split("/").pop() ?? "managed", source.path ?? "/managed", null, []);
          const workspace = { id: `w-${host.serverId}-${++host.seq}`, projectId, name: title ?? "ws", title: title ?? null, workspaceDirectory: source.path ?? "/managed", branch: null };
          host.workspaces.push(workspace);
          return { id: workspace.id, name: workspace.name, projectId, current: () => ({ ...workspace, projectDisplayName: title ?? null }), refresh: async () => workspace };
        },
        // Like Paseo: the folder's existing workspace, else a new one; a missing folder fails.
        open: async (path: string) => {
          host.check();
          const existing = host.workspaces.find((workspace) => workspace.workspaceDirectory === path && !workspace.archivedAt);
          if (existing) return { id: existing.id, name: existing.name, projectId: existing.projectId, current: () => ({ ...existing, projectDisplayName: null }), refresh: async () => existing };
          return api.workspaces.create({ source: { kind: "directory", path } });
        },
        ref: (workspaceId: string) => ({
          agents: {
            create: async (input: { idempotencyKey?: string; labels?: Record<string, string>; title?: string; parent?: unknown; prompt?: string; config?: unknown }) => {
              host.check();
              host.creates.push(input);
              const existing = [...host.agents.values()].find((agent) => input.idempotencyKey && agent.labels["idem"] === input.idempotencyKey);
              if (existing) return { id: existing.id };
              const agent = host.addAgent({ workspaceId, status: "running", title: input.title ?? "agent", labels: { ...input.labels, ...(input.idempotencyKey ? { idem: input.idempotencyKey } : {}) }, parent: input.parent, lastUserMessageAt: new Date().toISOString() });
              return { id: agent.id };
            },
          },
        }),
      },
      agents: {
        list: async ({ filter }: { filter?: { labels?: Record<string, string> } } = {}) => {
          host.check();
          const wanted = Object.entries(filter?.labels ?? {});
          return { entries: [...host.agents.values()].filter((agent) => wanted.every(([key, value]) => agent.labels[key] === value)).map((agent) => ({ agent: host.snapshot(agent), project: null })) };
        },
        ref: (agentId: string) => ({
          refresh: async () => { host.check(); const agent = host.agents.get(agentId); return agent ? { agent: host.snapshot(agent) } : null; },
          waitForFinish: (ms: number) => {
            host.check();
            const agent = host.agents.get(agentId);
            if (!agent) return Promise.reject(new Error("unknown agent"));
            if (agent.pendingPermissions.length) return Promise.resolve({ status: "permission", error: null, lastMessage: null, final: host.snapshot(agent) });
            if (agent.status === "idle") return Promise.resolve({ status: "idle", error: null, lastMessage: agent.reply, final: host.snapshot(agent) });
            return new Promise((resolve) => {
              const timer = setTimeout(() => resolve({ status: "timeout", error: null, lastMessage: null, final: null }), ms);
              agent.waiters.push((result) => { clearTimeout(timer); resolve({ ...result, final: host.snapshot(agent) }); });
            });
          },
          send: async (text: string, options: unknown) => {
            host.check();
            host.sent.push({ agentId, text, options });
            const agent = host.agents.get(agentId);
            if (agent) { agent.status = "running"; agent.lastUserMessageAt = new Date(Date.now() + 1).toISOString(); }
          },
          respondToPermission: async () => { const agent = host.agents.get(agentId)!; agent.pendingPermissions = []; agent.status = "idle"; },
          reload: async () => { host.agents.get(agentId)!.status = "idle"; },
          archive: async () => { host.agents.get(agentId)!.archivedAt = new Date().toISOString(); },
          timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: "task" }, seqEnd: 1 }, { item: { type: "assistant_message", text: host.agents.get(agentId)?.reply ?? "" }, seqEnd: 2 }] }) },
        }),
      },
    };
    return api;
  }
}

class FakeWorld {
  readonly self = new FakeHost("srv-a", "controller");
  readonly others: FakeHost[] = [];
  add(host: FakeHost) { this.others.push(host); return host; }
}

const LEAD = makeBot({ id: "bot-lead", name: "Shop Lead", provider: "mock" });
const OPS = makeBot({ id: "bot-ops", name: "Fleet Ops", provider: "mock" });
const BUILDER = makeBot({ id: "bot-builder", name: "Bot Builder", provider: "mock", fleetAdmin: true });

function fakeBotsHost(world: FakeWorld, bots = [LEAD, OPS, BUILDER]) {
  const api = world.self.api(world);
  return { paseo: api, requirePaseo: () => api, onAttach: () => () => undefined, bots: async () => bots, bot: async (id: string) => bots.find((bot) => bot.id === id) ?? null } as never;
}

let dir = "";
const previousHome = process.env.PASEO_HOME;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "paseo-bots-projects-"));
  process.env.PASEO_HOME = dir;
});
afterAll(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(dir, { recursive: true, force: true });
});

let counter = 0;
const running: RemoteServices[] = [];
afterEach(async () => {
  for (const services of running.splice(0)) await services.stop();
});

function setup(options: { offlineReportMs?: number } = {}) {
  const world = new FakeWorld();
  const dev = world.add(new FakeHost("srv-b", "dev-box"));
  const prod = world.add(new FakeHost("srv-c", "prod-1"));
  dev.addProject("shop", "/srv/shop", "remote:github.com/acme/shop", ["main", "feature-x"]);
  prod.addProject("shop", "/opt/shop", "remote:github.com/acme/shop");
  prod.addProject("billing", "/opt/billing", "remote:github.com/acme/billing");
  world.self.addAgent({ id: "chat-lead", workspaceId: "w-bots", labels: { [BOT_LABEL]: LEAD.id } });
  world.self.addAgent({ id: "chat-builder", workspaceId: "w-bots", labels: { [BOT_LABEL]: BUILDER.id } });
  const n = ++counter;
  const services = new RemoteServices(fakeBotsHost(world), {
    watcher: { reconcileMs: 3_600_000, waitMs: 2_000, offlineReportMs: options.offlineReportMs ?? 0 },
    observerMs: 3_600_000,
    stores: { links: new LinkStore(join(dir, `links-${n}.json`)), dispatches: new DispatchStore(join(dir, `dispatches-${n}.json`)), activity: new ActivityStore(join(dir, `activity-${n}.json`)) },
  });
  running.push(services);
  return { world, dev, prod, services, host: fakeBotsHost(world) };
}

const until = async (check: () => boolean | Promise<boolean>, ms = 3_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
};

function row(patch: Partial<Dispatch> = {}): Dispatch {
  return {
    id: "dsp_0123456789abcdef", idempotencyKey: "pb:x", digest: "d", botId: LEAD.id, chatId: "chat-lead", linkId: "lnk_aaaaaaaaaaaa", serverId: "srv-b", hostLabel: "dev-box",
    workspaceId: "w1", workspaceName: "main", projectName: "shop", env: "dev", agentId: "a1", title: "Run tests", task: "Run tests", purpose: "task", state: "running",
    stateReason: null, turns: 0, lastReply: null, pendingPermission: null, misses: 0, offlineSince: null, offlineNotified: false, provider: "mock/mock-1", notices: [],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...patch,
  };
}

// ---------------------------------------------------------------- pure rules

describe("dispatch states", () => {
  const now = "2026-01-01T00:01:00.000Z";

  it("moves on finished turns, permissions, errors and closed agents", () => {
    expect(nextState(row(), { kind: "finished", status: "idle", reply: "ok", error: null, agent: null }, now)).toMatchObject({ state: "done", turns: 1, lastReply: "ok" });
    expect(nextState(row(), { kind: "finished", status: "permission", reply: null, error: null, agent: { pendingPermissions: [{ id: "p", title: "Edit" }] } }, now)).toMatchObject({ state: "needs_input", pendingPermission: { id: "p", title: "Edit" } });
    expect(nextState(row(), { kind: "finished", status: "error", reply: null, error: "bad", agent: null }, now)).toMatchObject({ state: "failed", stateReason: "bad" });
    expect(nextState(row(), { kind: "snapshot", agent: { status: "closed" } }, now).state).toBe("interrupted");
    expect(nextState(row(), { kind: "snapshot", agent: { status: "idle", archivedAt: now } }, now).state).toBe("interrupted");
  });

  it("never reopens settled rows from a snapshot and never changes closed ones", () => {
    const done = row({ state: "done", turns: 1 });
    expect(nextState(done, { kind: "snapshot", agent: { status: "idle" } }, now)).toBe(done);
    const stopped = row({ state: "stopped" });
    expect(nextState(stopped, { kind: "finished", status: "idle", reply: "x", error: null, agent: null }, now)).toBe(stopped);
  });

  it("loses an agent after two misses and marks offline only while it's working", () => {
    const once = nextState(row(), { kind: "missing" }, now);
    expect(once).toMatchObject({ state: "running", misses: 1 });
    expect(nextState(once, { kind: "missing" }, now).state).toBe("lost");
    expect(nextState(row(), { kind: "host_offline", reason: "gone" }, now)).toMatchObject({ state: "host_offline", offlineSince: now });
    const pending = row({ state: "pending" });
    expect(nextState(pending, { kind: "host_offline", reason: "gone" }, now)).toBe(pending);
  });

  it("reports each finished turn once, with a deterministic id", () => {
    const before = row();
    const after = nextState(before, { kind: "finished", status: "idle", reply: "same", error: null, agent: null }, now);
    expect(reportable(before, after)).toBe(true);
    expect(reportable(after, after)).toBe(false);
    const second = nextState({ ...after, state: "running" }, { kind: "finished", status: "idle", reply: "same", error: null, agent: null }, now);
    expect(reportable({ ...after, state: "running" }, second)).toBe(true);
    expect(reportId(after, reportText(after))).toBe(reportId(after, reportText(after)));
    expect(reportId(second, reportText(second))).not.toBe(reportId(after, reportText(after)));
    const reported = withReport(after, "state", now);
    expect(withReport(reported, "state", now).notices).toHaveLength(1);
    expect(reportText(after)).toContain("[Remote agent report");
  });

  it("derives the same identity for the same request", () => {
    const a = dispatchIdentity({ botId: "b", chatId: "c", target: "t", requestKey: "k" });
    expect(a).toEqual(dispatchIdentity({ botId: "b", chatId: "c", target: "t", requestKey: "k" }));
    expect(a.id).toMatch(/^dsp_[a-f0-9]{16}$/);
    expect(a.id).not.toBe(dispatchIdentity({ botId: "b", chatId: "c", target: "t", requestKey: "k2" }).id);
  });

  it("tells a host going away from our own connection closing", () => {
    expect(classifyRemoteError(new Error("Paseo host is disconnected"))).toBe("host_offline");
    expect(classifyRemoteError(new Error("Daemon client closed"))).toBe("local_disconnected");
    expect(classifyRemoteError(new Error("Transport not connected"))).toBe("transport");
    expect(classifyRemoteError(Object.assign(new Error("x"), { code: "agent_request_key_conflict" }))).toBe("key_conflict");
    expect(classifyRemoteError(new Error("request timed out"))).toBe("outcome_unknown");
    expect(classifyRemoteError(new RemoteError("HOST_OFFLINE", "x"))).toBe("host_offline");
  });

  it("keeps active rows when trimming the ledger", () => {
    const old = "2020-01-01T00:00:00.000Z";
    const kept = trimDispatches([row({ id: "dsp_0000000000000001", state: "running", updatedAt: old }), row({ id: "dsp_0000000000000002", state: "done", updatedAt: old })]);
    expect(kept.map((entry) => entry.id)).toEqual(["dsp_0000000000000001"]);
  });
});

describe("project discovery", () => {
  const candidate = (patch: Partial<ProjectCandidate>): ProjectCandidate => ({ serverId: "s", hostLabel: "h", self: false, projectId: "p", projectKey: null, projectName: "shop", rootPath: "/srv/shop", workspaces: [], score: 0, linkedBy: [], envGuess: "", ...patch });

  it("guesses env and scores names", () => {
    expect(guessEnv("prod-1")).toBe("prod");
    expect(guessEnv("box", "/home/dev/shop")).toBe("dev");
    expect(guessEnv("qa_server")).toBe("test");
    expect(guessEnv("worker-7")).toBe("");
    expect(matchScore("shop", candidate({}))).toBe(1);
    expect(matchScore("shop api", candidate({}))).toBe(0.5);
    expect(matchScore("billing", candidate({}))).toBe(0);
  });

  it("groups copies by git remote, else folder name, and refuses ties", () => {
    const a = candidate({ serverId: "b", projectKey: "remote:github.com/acme/shop", rootPath: "/srv/shop", score: 1 });
    const b = candidate({ serverId: "c", projectKey: "remote:github.com/acme/shop", rootPath: "/opt/shop-prod", score: 1 });
    const c = candidate({ serverId: "d", projectKey: null, rootPath: "/x/shop", projectName: "shop", score: 1 });
    expect(projectGroup(a)).toBe(projectGroup(b));
    expect(projectGroup(c)).toBe("name:shop");
    expect(groupCandidates([a, b])[0]!.copies).toHaveLength(2);
    // Copies share one name (shop@dev, shop@prod) even when a folder is called shop-prod.
    expect(groupName(b)).toBe("shop");
    expect(groupName({ projectKey: "remote:git@host:acme/billing.git", rootPath: "/srv/x", projectName: "x" })).toBe("billing");
    expect(groupName(c)).toBe("shop");
    expect(bestGroup([a, b, c])).toBeNull();
    expect(bestGroup([a, b, { ...c, score: 0.6 }])?.copies).toHaveLength(2);
    expect(parseCandidateRef("srv-b:p-1")).toEqual({ serverId: "srv-b", projectId: "p-1" });
    expect(parseCandidateRef("nocolon")).toBeNull();
  });

  it("keeps workspace notes when the host's list changes", () => {
    const now = "2026-01-01T00:00:00.000Z";
    const merged = mergeWorkspaces([{ id: "w1", name: "main", directory: "/a", branch: "main", notes: "the release branch", firstSeenAt: now, lastSeenAt: now, archived: false }, { id: "w2", name: "old", directory: "/b", branch: null, notes: "", firstSeenAt: now, lastSeenAt: now, archived: false }], [{ id: "w1", name: "main", directory: "/a", branch: "release" }, { id: "w3", name: "new", directory: "/c", branch: null }], now);
    expect(merged.find((workspace) => workspace.id === "w1")).toMatchObject({ notes: "the release branch", branch: "release" });
    expect(merged.find((workspace) => workspace.id === "w2")?.archived).toBe(true);
    expect(merged.find((workspace) => workspace.id === "w3")?.archived).toBe(false);
  });
});

// ---------------------------------------------------------------- services against fake hosts

describe("project links and remote dispatch", () => {
  it("finds a project's copies on every host and links them with env guesses", async () => {
    const { services } = setup();
    const found = await services.discover({ query: "shop" });
    expect(found.hosts.map((host) => host.hostLabel)).toEqual(["controller", "dev-box", "prod-1"]);
    const group = bestGroup(found.candidates)!;
    expect(group.copies.map((copy) => copy.hostLabel).sort()).toEqual(["dev-box", "prod-1"]);
    const result = await services.link(LEAD, group.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    expect(result.errors).toEqual([]);
    expect(result.linked.map((link) => `${link.projectName}@${link.env}`).sort()).toEqual(["shop@dev", "shop@prod"]);
    // Linking again refreshes instead of duplicating.
    const again = await services.link(LEAD, [{ ref: `srv-b:${group.copies.find((copy) => copy.serverId === "srv-b")!.projectId}`, purpose: "development copy" }]);
    expect(again.created).toBe(0);
    expect(await services.links.forBot(LEAD.id)).toHaveLength(2);
    const prompt = await services.prompt(LEAD);
    expect(prompt).toContain("shop@dev");
    expect(prompt).toContain("development copy");
    expect(await services.prompt(OPS)).toBeNull();
    // A deleted bot's links go away; an unreadable (empty) bot list never wipes them.
    expect(await services.links.pruneBots(new Set([LEAD.id, OPS.id]))).toBe(0);
    expect(await services.links.pruneBots(new Set([OPS.id]))).toBe(2);
    expect(await services.links.forBot(LEAD.id)).toHaveLength(0);
    await services.link(LEAD, group.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    await services.writeMemory(LEAD.id);
    expect(await readFile(memoryFilePath(LEAD.id, "projects.md"), "utf8")).toContain("### shop@prod — host prod-1");
  });

  it("dispatches an agent on the right host, reports its result once, and remembers it", async () => {
    const { services, dev, world } = setup();
    const found = await services.discover({ query: "shop" });
    await services.link(LEAD, bestGroup(found.candidates)!.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    const links = await services.links.forBot(LEAD.id);
    const link = resolveLink(links, "shop@dev");
    const target = { link, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, maxConcurrent: 1 };
    const started = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Run the tests and report", requestKey: "tests-1" });
    expect(started.row.state).toBe("dispatched");
    expect(dev.creates).toHaveLength(1);
    expect(dev.creates[0]).toMatchObject({ parent: { serverId: "srv-a", agentId: "chat-lead" }, labels: { [DISPATCH_LABEL]: started.row.id, [DISPATCHED_BY_LABEL]: LEAD.id, [ORIGIN_LABEL]: "srv-a" } });
    expect(dev.creates[0]!.prompt).toContain("[Task from Shop Lead");

    // Same key, same task: not sent again. Same key, other task: refused. A second task: no slot.
    expect((await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Run the tests and report", requestKey: "tests-1" })).reused).toBe(true);
    await expect(startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Something else", requestKey: "tests-1" })).rejects.toThrow("REQUEST_KEY_CONFLICT");
    await expect(startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Another", requestKey: "tests-2" })).rejects.toThrow("MAX_CONCURRENT");
    expect(dev.creates).toHaveLength(1);

    dev.finish(started.row.agentId!, "idle", "All 42 tests pass.");
    await until(async () => (await services.dispatches.get(started.row.id))?.notices.some((notice) => notice.sent) === true);
    const reports = world.self.sent.filter((message) => message.agentId === "chat-lead");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.text).toContain("All 42 tests pass.");
    expect(reports[0]!.options).toMatchObject({ activeTurnBehavior: "queue" });
    // A reconcile pass after delivery doesn't send it again.
    await services.watcher.tick();
    expect(world.self.sent.filter((message) => message.agentId === "chat-lead")).toHaveLength(1);
    // Activity and memory.
    const activity = await services.activity.forBot(LEAD.id);
    expect(activity.map((entry) => entry.kind)).toEqual(expect.arrayContaining(["linked", "dispatch_started", "dispatch_finished"]));
    expect(await services.writeMemory(LEAD.id)).toBe(true);
    expect(await readFile(memoryFilePath(LEAD.id, "projects.md"), "utf8")).toContain("All 42 tests pass.");

    // A follow-up continues the same agent and reports its next turn.
    await messageDispatch(services, LEAD, started.row.id, "Now run the linter", "lint-1");
    expect(dev.sent.at(-1)).toMatchObject({ agentId: started.row.agentId, options: { activeTurnBehavior: "queue" } });
    dev.finish(started.row.agentId!, "idle", "Lint is clean.");
    await until(() => world.self.sent.filter((message) => message.agentId === "chat-lead").length === 2);
    expect((await services.dispatches.get(started.row.id))?.turns).toBe(2);

    // Another bot can't steer it.
    await expect(messageDispatch(services, OPS, started.row.id, "hi")).rejects.toThrow("NOT_MINE");
  });

  it("reports a pending approval and stops cleanly", async () => {
    const { services, dev, world } = setup();
    const found = await services.discover({ query: "shop" });
    await services.link(LEAD, bestGroup(found.candidates)!.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    const started = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, { link, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, maxConcurrent: 3 }, { task: "Clean the build" });
    dev.finish(started.row.agentId!, "permission");
    await until(async () => (await services.dispatches.get(started.row.id))?.state === "needs_input");
    await until(() => world.self.sent.some((message) => message.text.includes("waiting for approval")));
    const stopped = await stopDispatch(services, LEAD, started.row.id, true);
    expect(stopped.state).toBe("stopped");
    expect(dev.agents.get(started.row.agentId!)?.archivedAt).not.toBeNull();
  });

  it("marks agents on a host that went away and tells the chat once", async () => {
    const { services, dev, world } = setup({ offlineReportMs: 0 });
    const found = await services.discover({ query: "shop" });
    await services.link(LEAD, bestGroup(found.candidates)!.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    const started = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, { link, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, maxConcurrent: 3 }, { task: "Long job" });
    await until(() => services.watcher.watching === 1);
    dev.goOffline();
    await until(() => services.watcher.watching === 0);
    await services.watcher.tick();
    await services.watcher.tick();
    const offline = await services.dispatches.get(started.row.id);
    expect(offline?.state).toBe("host_offline");
    expect(world.self.sent.filter((message) => message.text.includes("host offline"))).toHaveLength(1);
    // Back online and finished: the reconcile pass picks up the result.
    dev.online = true;
    dev.finish(started.row.agentId!, "idle", "Done at last.");
    await services.watcher.tick();
    expect((await services.dispatches.get(started.row.id))?.state).toBe("done");
    expect(world.self.sent.some((message) => message.text.includes("Done at last."))).toBe(true);
  });

  it("records what people do directly in a linked project, with the baseline taken when it's linked", async () => {
    const { services, dev } = setup();
    const found = await services.discover({ query: "shop" });
    const devCopy = bestGroup(found.candidates)!.copies.find((copy) => copy.serverId === dev.serverId)!;
    // Work from before the link is history, not news.
    dev.addAgent({ workspaceId: devCopy.workspaces.find((workspace) => workspace.name === "main")!.id, status: "idle", title: "old chat", lastUserMessageAt: "2026-01-01T00:00:00.000Z" });
    await services.link(LEAD, bestGroup(found.candidates)!.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    const main = link.workspaces.find((workspace) => workspace.name === "main")!;
    await services.observer.tick();
    expect((await services.activity.forBot(LEAD.id)).filter((entry) => entry.source === "direct")).toHaveLength(0);

    dev.workspaces.push({ id: "w-new", projectId: link.projectId, name: "hotfix", title: "hotfix", workspaceDirectory: "/srv/shop-hotfix", branch: "hotfix/1" });
    const human = dev.addAgent({ workspaceId: "w-new", status: "running", title: "fix login" });
    dev.addAgent({ workspaceId: main.id, status: "running", title: "Shop Lead: x", labels: { [DISPATCHED_BY_LABEL]: LEAD.id } });
    await services.observer.tick();
    dev.finish(human.id, "idle", "Fixed the login redirect.");
    await services.observer.tick();
    const direct = (await services.activity.forBot(LEAD.id)).filter((entry) => entry.source === "direct");
    expect(direct.map((entry) => entry.kind)).toEqual(["workspace_created", "agent_started", "agent_finished"]);
    expect(direct[2]!.summary).toContain("Fixed the login redirect.");
    expect((await services.links.get(link.id))?.workspaces.some((workspace) => workspace.id === "w-new")).toBe(true);
  });

  it("records direct work done between linking and the next pass", async () => {
    const { services, dev } = setup();
    const found = await services.discover({ query: "shop" });
    await services.link(LEAD, bestGroup(found.candidates)!.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    dev.workspaces.push({ id: "w-quick", projectId: link.projectId, name: "quick", title: "quick", workspaceDirectory: "/srv/shop-quick", branch: "quick" });
    const quick = dev.addAgent({ workspaceId: "w-quick", status: "running", title: "quick fix", lastUserMessageAt: new Date().toISOString() });
    dev.finish(quick.id, "idle", "Done quickly.");
    // Setup agents of create_project aren't project work.
    const setupAgent = dev.addAgent({ workspaceId: "w-quick", status: "running", title: "Builder: Set up /srv/x", labels: { [DISPATCHED_BY_LABEL]: "bot-builder", [PURPOSE_LABEL]: "bootstrap" }, lastUserMessageAt: new Date().toISOString() });
    dev.finish(setupAgent.id, "idle", "made the folder");
    await services.observer.tick();
    const direct = (await services.activity.forBot(LEAD.id)).filter((entry) => entry.source === "direct");
    expect(direct.map((entry) => entry.kind)).toEqual(["workspace_created", "agent_finished"]);
    expect(direct[1]!.summary).toContain("Done quickly.");
  });
});

// ---------------------------------------------------------------- tools

describe("project tools", () => {
  const tool = (name: string) => PROJECT_TOOLS.find((entry) => entry.name === name)!;

  it("keeps fleet tools to fleet admins and other bots' links to them", async () => {
    const { services, host } = setup();
    const withRemote = Object.assign(Object.create(null), host as object, { requireRemote: () => services }) as never;
    const caller = (bot: typeof LEAD, agentId: string) => ({ bot, agentId, host: withRemote, relay: null as never });
    expect(tool("fleet_overview").available?.(caller(LEAD, "chat-lead"))).toBe(false);
    expect(tool("fleet_overview").available?.(caller(BUILDER, "chat-builder"))).toBe(true);
    await expect(tool("link_projects").run({ query: "shop", bot: "Fleet Ops" }, caller(LEAD, "chat-lead"))).rejects.toThrow("NOT_ALLOWED");

    const linked = await tool("link_projects").run({ query: "shop", bot: "Shop Lead" }, caller(BUILDER, "chat-builder"));
    expect(linked).toContain("Shop Lead now leads 2 project copies");
    expect(await tool("list_projects").run({}, caller(LEAD, "chat-lead"))).toContain("shop@prod");
    const notes = await tool("update_project_notes").run({ project: "shop@prod", append_notes: "Deploy with make release" }, caller(LEAD, "chat-lead"));
    expect(notes).toContain("Saved notes");
    expect((await services.links.forBot(LEAD.id)).find((link) => link.env === "prod")?.notes).toContain("make release");
    await expect(tool("delegate_task").run({ task: "x" }, caller(LEAD, "chat-lead"))).rejects.toThrow("AMBIGUOUS");
    const overview = await tool("fleet_overview").run({}, caller(BUILDER, "chat-builder"));
    expect(overview).toContain("led by Shop Lead");
  });

  it("creates a project on a host, or bootstraps its folder with a setup agent", async () => {
    const { services, host, prod } = setup();
    const withRemote = Object.assign(Object.create(null), host as object, { requireRemote: () => services }) as never;
    const caller = { bot: BUILDER, agentId: "chat-builder", host: withRemote, relay: null as never };
    const created = await tool("create_project").run({ host: "prod-1", path: "/exists/ops", link_to: "Fleet Ops", env: "prod" }, caller);
    expect(created).toContain("is open with workspace");
    expect(created).toContain("Linked it to Fleet Ops");
    // Calling again reuses the folder's workspace instead of opening another one.
    const workspacesBefore = prod.workspaces.length;
    await tool("create_project").run({ host: "prod-1", path: "/exists/ops", link_to: "Fleet Ops" }, caller);
    expect(prod.workspaces.length).toBe(workspacesBefore);
    await expect(tool("create_project").run({ host: "prod-1", path: "/nowhere/new" }, caller)).rejects.toThrow("NO_FOLDER");
    const bootstrap = await tool("create_project").run({ host: "prod-1", path: "/nowhere/new", bootstrap: true, clone_url: "https://example.com/r.git" }, caller);
    expect(bootstrap).toContain("setup agent");
    expect(prod.creates.at(-1)?.prompt).toContain("$ git clone 'https://example.com/r.git' '/nowhere/new'");
    expect(prod.creates.at(-1)?.labels?.["paseo-bots.purpose"]).toBe("bootstrap");
  });
});
