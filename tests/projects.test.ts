import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BOT_LABEL } from "../shared/bot";
import { DispatchSchema, DISPATCH_LABEL, DISPATCHED_BY_LABEL, ORIGIN_LABEL, PURPOSE_LABEL, groupName, guessEnv, matchScore, projectGroup, type Dispatch, type ProjectCandidate } from "../shared/projects";
import { bestGroup, findHostWorkspace, groupCandidates, parseCandidateRef } from "../server/remote/discovery";
import { resolveProvider, resolveLink, startDispatch, messageDispatch, stopDispatch } from "../server/remote/dispatch";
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
  everConnected = true;
  projects: { projectId: string; projectKey: string | null; projectDisplayName: string; projectRootPath: string }[] = [];
  workspaces: { id: string; projectId: string | null; name: string; title: string | null; workspaceDirectory: string; branch: string | null; archivedAt?: string | null }[] = [];
  agents = new Map<string, FakeAgent>();
  creates: { idempotencyKey?: string; labels?: Record<string, string>; parent?: unknown; prompt?: string; config?: unknown }[] = [];
  sent: { agentId: string; text: string; options: unknown }[] = [];
  /** Messages waiting in agents' queues (Paseo's agent queue). */
  queued: { agentId: string; id: string; text: string }[] = [];
  /** Git branches in the project folders; like Paseo, a worktree on an existing branch gets a "-1" name. */
  gitBranches = new Set<string>(["main"]);
  /** Hold agent creates / agent lists until released, like a slow host. */
  reloadIgnored = false;
  queueBroken = false;
  refuseWithdraw = false;
  rejectSend = false;
  loseSendAck = false;
  timeoutBeforeSend = false;
  delayWake = false;
  sendGate: Promise<void> | null = null;
  createError: Error | null = null;
  createGate: Promise<void> | null = null;
  listGate: Promise<void> | null = null;
  listWaiting = false;
  online = true;
  private seq = 0;

  constructor(readonly serverId: string, readonly label: string) {}

  addProject(name: string, root: string, key: string | null, workspaces: string[] = ["main"]) {
    const projectId = `p-${this.serverId}-${name}`;
    this.projects.push({ projectId, projectKey: key, projectDisplayName: name, projectRootPath: root });
    for (const title of workspaces) this.workspaces.push({ id: `w-${this.serverId}-${name}-${title}`, projectId, name: title, title, workspaceDirectory: root, branch: "main" });
    return projectId;
  }

  delayWorktree = false;

  addAgent(patch: Partial<FakeAgent> & { workspaceId: string }): FakeAgent {
    const agent: FakeAgent = { id: `a-${this.serverId}-${++this.seq}`, status: "idle", title: "agent", labels: {}, archivedAt: null, pendingPermissions: [], lastUserMessageAt: null, lastError: null, reply: "", waiters: [], ...patch };
    this.agents.set(agent.id, agent);
    return agent;
  }

  /** Ends the agent's turn: idle with a reply, an error, or a permission request. */
  finish(agentId: string, status: "idle" | "error" | "permission", reply = "", permission = { id: "perm-1", title: "Run rm -rf build" }) {
    const agent = this.agents.get(agentId)!;
    agent.status = status === "permission" ? "running" : status;
    agent.reply = reply;
    if (status === "permission") agent.pendingPermissions = [permission];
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
        list: async () => ({ self: { serverId: host.serverId, label: host.label }, hosts: (world?.others ?? []).map((other) => ({ registrationId: other.serverId, serverId: other.online || other.everConnected ? other.serverId : null, label: other.label, status: other.online ? "online" : "offline", enabled: true, error: null, targetDescription: other.label })) }),
        client: async (serverId: string) => {
          const other = world?.others.find((entry) => entry.serverId === serverId);
          if (!other) throw new Error("host not found");
          return other.api();
        },
      },
      projects: { list: async () => { host.check(); return { projects: host.projects }; } },
      providers: { snapshot: async () => ({ entries: [{ provider: "mock", enabled: true, models: [{ id: "mock-1", isDefault: true, thinkingOptions: [{ id: "low" }, { id: "high" }] }, { id: "alternate" }] }] }) },
      workspaces: {
        list: async ({ filter }: { filter?: { projectId?: string } } = {}) => { host.check(); return { entries: host.workspaces.filter((workspace) => !filter?.projectId || workspace.projectId === filter.projectId) }; },
        create: async ({ title, source }: { title?: string; source: { kind: string; path?: string; projectId?: string; branchName?: string } }) => {
          host.check();
          if (source.kind === "directory" && !host.projects.some((project) => project.projectRootPath === source.path) && !source.path?.startsWith("/exists")) throw new Error(`directory_not_found: Directory not found: ${source.path}`);
          const projectId = source.projectId ?? host.projects.find((project) => project.projectRootPath === source.path)?.projectId ?? host.addProject(source.path?.split("/").pop() ?? "managed", source.path ?? "/managed", null, []);
          let branch: string | null = null;
          if (source.kind === "worktree" && source.branchName) {
            if (host.delayWorktree) await new Promise((resolve) => setTimeout(resolve, 30));
            branch = host.gitBranches.has(source.branchName) ? `${source.branchName}-1` : source.branchName;
            host.gitBranches.add(branch);
          }
          const workspace = { id: `w-${host.serverId}-${++host.seq}`, projectId, name: title ?? branch ?? "ws", title: title ?? null, workspaceDirectory: branch ? `/wt/${branch}` : source.path ?? "/managed", branch };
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
              if (host.createError) throw host.createError;
              if (host.createGate) await host.createGate;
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
        list: async ({ filter, page }: { filter?: { labels?: Record<string, string> }; page?: { limit?: number } } = {}) => {
          host.check();
          if (host.listGate) { host.listWaiting = true; await host.listGate; host.listWaiting = false; }
          const wanted = Object.entries(filter?.labels ?? {});
          return { entries: [...host.agents.values()].filter((agent) => wanted.every(([key, value]) => agent.labels[key] === value)).slice(0, page?.limit ?? 200).map((agent) => ({ agent: host.snapshot(agent), project: null })) };
        },
        ref: (agentId: string) => ({
          refresh: async () => { host.check(); const agent = host.agents.get(agentId); return agent ? { agent: host.snapshot(agent) } : null; },
          waitForFinish: (ms: number) => {
            host.check();
            const agent = host.agents.get(agentId);
            if (!agent) return Promise.reject(new Error("unknown agent"));
            if (agent.pendingPermissions.length) return Promise.resolve({ status: "permission", error: null, lastMessage: null, final: host.snapshot(agent) });
            if (agent.status === "idle") return Promise.resolve({ status: "idle", error: null, lastMessage: agent.reply, final: host.snapshot(agent) });
            // Like Paseo, a turn that already ended in an error answers at once.
            if (agent.status === "error") return Promise.resolve({ status: "error", error: "boom", lastMessage: null, final: host.snapshot(agent) });
            return new Promise((resolve) => {
              const timer = setTimeout(() => resolve({ status: "timeout", error: null, lastMessage: null, final: null }), ms);
              agent.waiters.push((result) => { clearTimeout(timer); resolve({ ...result, final: host.snapshot(agent) }); });
            });
          },
          send: async (text: string, options: unknown) => {
            host.check();
            if (host.timeoutBeforeSend) throw new Error("send timeout");
            if (host.rejectSend) throw new Error("send refused");
            host.sent.push({ agentId, text, options });
            if (host.sendGate) await host.sendGate;
            const agent = host.agents.get(agentId);
            if (agent && !host.delayWake) { agent.status = "running"; agent.lastUserMessageAt = new Date(Date.now() + 1).toISOString(); }
            if (host.loseSendAck) throw new Error("send timeout");
          },
          respondToPermission: async () => { const agent = host.agents.get(agentId)!; agent.pendingPermissions = []; agent.status = "idle"; },
          reload: async () => { if (!host.reloadIgnored) host.agents.get(agentId)!.status = "idle"; },
          archive: async () => { host.agents.get(agentId)!.archivedAt = new Date().toISOString(); },
          queue: {
            list: async () => { if (host.queueBroken) throw new Error("queue offline"); return { held: false, items: host.queued.filter((item) => item.agentId === agentId).map((item) => ({ id: item.id, text: item.text, state: "queued" })) }; },
            withdraw: async (id: string) => {
              const index = host.queued.findIndex((item) => item.agentId === agentId && item.id === id);
              if (host.refuseWithdraw || index < 0) return { withdrawn: false, reason: "not_found" };
              return { withdrawn: true, item: host.queued.splice(index, 1)[0] };
            },
          },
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
    stateReason: null, turns: 0, followUps: 0, lastReply: null, pendingPermission: null, misses: 0, offlineSince: null, offlineNotified: false, provider: "mock/mock-1", notices: [],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...patch,
  };
}

// ---------------------------------------------------------------- pure rules

describe("dispatch states", () => {
  const now = "2026-01-01T00:01:00.000Z";

  it("recovers a late agent after restarting from the ledger alone, ignoring expired and stopped rows", async () => {
    const { services, host, dev, world } = setup();
    const now = new Date().toISOString();
    const lost = withReport(row({ state: "lost", agentId: null, updatedAt: now }), "state", now, true);
    const expired = withReport(row({ id: "dsp_0000000000000001", state: "lost", agentId: null, updatedAt: now }), "state", "2020-01-01T00:00:00.000Z", true);
    const stopped = row({ id: "dsp_0000000000000002", state: "stopped", agentId: null, updatedAt: now });
    await services.dispatches.change((rows) => rows.push(lost, expired, stopped));
    await services.stop();
    for (const task of [lost, expired, stopped]) {
      dev.addAgent({ workspaceId: task.workspaceId, labels: { [ORIGIN_LABEL]: world.self.serverId, [DISPATCH_LABEL]: task.id }, reply: "Recovered result" });
    }
    const restarted = new RemoteServices(host, { stores: { dispatches: new DispatchStore(join(dir, `dispatches-${counter}.json`)), activity: services.activity, links: services.links } });
    running.push(restarted);
    await restarted.watcher.resume();
    await restarted.watcher.tick();
    expect(await restarted.dispatches.get(lost.id)).toMatchObject({ state: "done", agentId: expect.any(String) });
    expect((await restarted.dispatches.get(expired.id))?.agentId).toBeNull();
    expect((await restarted.dispatches.get(stopped.id))?.agentId).toBeNull();
    const reports = world.self.sent.filter((item) => item.agentId === lost.chatId);
    expect(reports).toHaveLength(2);
    expect(reports[0]!.text).toContain("found on its host after all");
    expect(reports[1]!.text).toContain("Recovered result");
  });

  it("skips providers with only unselectable models", async () => {
    const api = { providers: { snapshot: async () => ({ entries: [
      { provider: "mock", models: [{ id: "disabled", isSelectable: false }] },
      { provider: "other", models: [{ id: "usable" }] },
    ] }) } } as never;
    expect(await resolveProvider(api, {}, null, LEAD)).toMatchObject({ provider: "other", model: "usable" });
    await expect(resolveProvider(api, { provider: "mock" }, null, LEAD)).rejects.toThrow("NO_PROVIDER");
  });

  it("resolves a combined Antigravity model ID without falling back to the default effort", async () => {
    const models = [{ id: "neon", isDefault: true }, { id: "gemini-helium", thinkingOptions: [{ id: "low" }] }];
    const api = { providers: { snapshot: async () => ({ entries: [{ provider: "antigravity", models }] }) } } as never;
    const defaults = { provider: "antigravity", model: "gemini-helium-low", modeId: null };
    expect(await resolveProvider(api, {}, { defaults }, LEAD)).toMatchObject({ model: "gemini-helium", thinking: "low", note: null });
    await expect(resolveProvider(api, { model: "gemini-helium-high" }, { defaults }, LEAD)).rejects.toThrow("NO_THINKING_OPTION");
    models.push({ id: "gemini-helium-low", isDefault: false });
    expect((await resolveProvider(api, {}, { defaults }, LEAD)).model).toBe("gemini-helium-low");
  });

  it("reports the actual fallback model and respects model-only link settings", async () => {
    const api = { providers: { snapshot: async () => ({ entries: [{ provider: "mock", models: [{ id: "base", isDefault: true }, { id: "preferred" }, { id: "hidden", isSelectable: false }] }] }) } } as never;
    const defaults = { provider: null, model: "preferred", modeId: null };
    const bot = { ...LEAD, model: null };
    expect(await resolveProvider(api, {}, { defaults }, bot)).toMatchObject({ model: "preferred" });
    expect(await resolveProvider(api, { model: "bad" }, { defaults: { ...defaults, provider: "mock" } }, bot)).toMatchObject({ model: "preferred", note: expect.stringContaining("mock/preferred") });
    expect(await resolveProvider(api, { provider: "mock", model: "hidden" }, null, bot)).toMatchObject({ model: "base", note: expect.stringContaining("mock/base") });
    expect(await resolveProvider(api, {}, { defaults: { ...defaults, model: "retired" } }, bot)).toMatchObject({ model: "base", note: expect.stringContaining("retired") });
  });

  it("moves on finished turns, permissions, errors and closed agents", () => {
    expect(nextState(row(), { kind: "finished", status: "idle", reply: "ok", error: null, agent: null }, now)).toMatchObject({ state: "done", turns: 1, lastReply: "ok" });
    expect(nextState(row(), { kind: "finished", status: "permission", reply: null, error: null, agent: { pendingPermissions: [{ id: "p", title: "Edit" }] } }, now)).toMatchObject({ state: "needs_input", pendingPermission: { id: "p", title: "Edit" } });
    expect(nextState(row(), { kind: "finished", status: "error", reply: null, error: "bad", agent: null }, now)).toMatchObject({ state: "failed", stateReason: "bad" });
    expect(nextState(row(), { kind: "snapshot", agent: { status: "closed" } }, now).state).toBe("interrupted");
    expect(nextState(row(), { kind: "snapshot", agent: { status: "closed" } }, now).stateReason).toContain("completion could not be verified");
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

  it("does not discard an undelivered notice after 30 more reports", () => {
    let dispatch = row();
    for (let turns = 1; turns <= 31; turns++) {
      dispatch = withReport({ ...dispatch, state: "done", turns }, "state", now);
    }
    const notices = DispatchSchema.parse(dispatch).notices;
    expect(notices).toHaveLength(31);
    expect(notices[0].text).toContain("turn 1)");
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
    // A host that answered with an error refused the request, even if the text mentions a timeout;
    // only a missing answer leaves the outcome unknown.
    expect(classifyRemoteError(Object.assign(new Error("Provider startup timeout requestType=agent.create code=provider_failed"), { name: "DaemonRpcError" }))).toBe("other");
    expect(classifyRemoteError(Object.assign(new Error("No response to agent.create after 30000ms"), { code: "DAEMON_REQUEST_TIMEOUT" }))).toBe("outcome_unknown");
  });

  it.each([[2_000, 0], [1_100, 8_000]])("protects the lost recovery window when trimming %i rows with %i reply bytes", (count, bytes) => {
    const at = "2026-01-01T00:00:00.000Z";
    const lost = withReport(row({ state: "lost", agentId: null, updatedAt: at }), "state", at, true);
    const history = Array.from({ length: count }, (_, i) => row({
      id: `dsp_${i.toString(16).padStart(16, "0")}`, state: "done", updatedAt: "2026-01-01T01:00:00.000Z", lastReply: "x".repeat(bytes),
    }));
    const expiry = Date.parse(at) + 86_400_000;
    expect(trimDispatches([lost, ...history], expiry - 1)).toContain(lost);
    expect(trimDispatches([lost, ...history], expiry)).not.toContain(lost);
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
    expect(guessEnv("pre-prod-1")).toBe("staging");
    expect(guessEnv("dev-box", "/srv/shop", "production")).toBe("dev");
    // A home folder names a user, not a role.
    expect(guessEnv("box", "/home/dev/shop")).toBe("");
    expect(guessEnv("box", "/Users/prod")).toBe("");
    expect(guessEnv("box", "/home/alice/shop-prod")).toBe("prod");
    expect(guessEnv("box", "/srv/dev/shop")).toBe("dev");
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
  it("reports an offline registration before its first handshake without losing online copies", async () => {
    const { services, prod } = setup();
    prod.online = false;
    prod.everConnected = false;
    const found = await services.discover({ query: "shop" });
    expect(found.hosts).toContainEqual(expect.objectContaining({ hostLabel: "prod-1", status: "offline" }));
    expect(found.candidates.map((copy) => copy.hostLabel)).toEqual(["dev-box"]);
  });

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
    // Pruning returns the links whose observer state should be removed.
    expect(await services.links.pruneBots(new Set([LEAD.id, OPS.id]))).toEqual([]);
    expect(await services.links.pruneBots(new Set([OPS.id]))).toEqual(result.linked.map((link) => link.id));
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
    expect(dev.creates[0]!.prompt).toContain("already running on target host dev-box in the assigned workspace");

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

  function callers() {
    const env = setup();
    const host = Object.assign(Object.create(null), env.host as object, { requireRemote: () => env.services }) as never;
    const caller = (bot: typeof LEAD, agentId: string) => ({ bot, agentId, host, relay: null as never });
    return { ...env, lead: caller(LEAD, "chat-lead"), builder: caller(BUILDER, "chat-builder") };
  }

  it("keeps older active dispatches in list_my_agents past 40 newer results", async () => {
    const { lead, services } = callers();
    const updatedAt = new Date().toISOString();
    await services.dispatches.change((rows) => {
      rows.push(row({ updatedAt }));
      for (let i = 0; i < 41; i++) rows.push(row({ id: "dsp_" + String(i).padStart(16, "0"), updatedAt, state: "done" }));
    });
    expect(await tool("list_my_agents").run({}, lead)).toContain(row().id);
  });

  it("requires ids for ambiguous project copies, hosts, workspaces and bots", async () => {
    const { lead, builder, services, dev, world } = callers();
    dev.workspaces[1]!.title = "main";
    await tool("link_projects").run({ query: "shop" }, lead);
    const links = await services.links.forBot(LEAD.id);
    expect(() => resolveLink(links.map((link) => ({ ...link, env: "test" })), "shop@test")).toThrow("AMBIGUOUS");
    expect(() => resolveLink(links.map((link) => ({ ...link, hostLabel: "box" })), "shop@box")).toThrow("AMBIGUOUS");
    await expect(tool("delegate_task").run({ project: "dev", workspace: "main", task: "x" }, lead)).rejects.toThrow("AMBIGUOUS");
    await expect(tool("update_project_notes").run({ project: "dev", default_workspace: "main" }, lead)).rejects.toThrow("AMBIGUOUS");
    await expect(tool("delegate_task").run({ host: dev.label, workspace: "main", task: "x" }, builder)).rejects.toThrow("AMBIGUOUS");
    await expect(tool("delegate_task").run({ host: dev.label, project: "prod", task: "x" }, lead)).rejects.toThrow("INVALID");
    world.add(new FakeHost("srv-d", dev.label));
    await expect(tool("create_project").run({ host: dev.label, path: "/exists/new" }, builder)).rejects.toThrow("AMBIGUOUS");
    const duplicate = { ...builder, host: { ...(builder.host as object), bots: async () => [LEAD, { ...OPS, name: LEAD.name }] } as never };
    await expect(tool("create_project").run({ host: dev.serverId, path: "/exists/new", link_to: LEAD.name }, duplicate)).rejects.toThrow("AMBIGUOUS");
    expect(dev.projects).toHaveLength(1);
    expect(dev.creates).toHaveLength(0);
  });

  it("requires explicit refs for same-folder copies without a shared remote", async () => {
    const { lead, dev, prod, services } = callers();
    dev.addProject("local", "/dev/local", null);
    prod.addProject("local", "/prod/local", null);
    const reply = await tool("link_projects").run({ query: "local" }, lead);
    expect(reply).toContain("srv-b:p-srv-b-local");
    expect(reply).toContain("srv-c:p-srv-c-local");
    expect(await services.links.forBot(LEAD.id)).toHaveLength(0);
  });

  it("does not claim notes were saved after the link disappeared", async () => {
    const { lead, services } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    services.links.update = async () => null;
    await expect(tool("update_project_notes").run({ project: "dev", notes: "x" }, lead)).rejects.toThrow("NOT_LINKED");
  });

  it("refuses unavailable explicit providers and prevents restricted link removal", async () => {
    const { lead, dev } = callers();
    await tool("link_projects").run({ projects: [{ ref: "srv-b:p-srv-b-shop", allow: ["dispatch"] }] }, lead);
    await expect(tool("delegate_task").run({ task: "x", provider: "missing" }, lead)).rejects.toThrow("NO_PROVIDER");
    expect(dev.creates).toHaveLength(0);
    await expect(tool("unlink_project").run({ project: "dev", force: true }, lead)).rejects.toThrow("NOT_ALLOWED");
  });

  it("leaves uncertain dispatches reconcilable and archives a previously stopped agent on request", async () => {
    const { lead, services, dev } = callers();
    const pending = row({ state: "unknown", agentId: null, createdAt: new Date().toISOString() });
    await services.dispatches.change((list) => list.push(pending));
    await expect(tool("stop_agent").run({ agent: pending.id, archive: true }, lead)).rejects.toThrow("OUTCOME_UNKNOWN");
    expect((await services.dispatches.get(pending.id))?.state).toBe("unknown");
    for (let i = 0; i < 200; i++) dev.addAgent({ workspaceId: "w1", labels: { [ORIGIN_LABEL]: "srv-a", [DISPATCH_LABEL]: `other-${i}` } });
    const agent = dev.addAgent({ workspaceId: "w1", status: "running", labels: { [DISPATCH_LABEL]: pending.id, [ORIGIN_LABEL]: "srv-a" } });
    await services.watcher.tick();
    expect((await services.dispatches.get(pending.id))?.agentId).toBe(agent.id);
    await tool("stop_agent").run({ agent: pending.id }, lead);
    await tool("stop_agent").run({ agent: pending.id, archive: true }, lead);
    expect(agent.archivedAt).toBeTruthy();
  });

  it("reports to the originating chat when another chat checks, and guards follow-ups", async () => {
    const { lead, services, dev, world } = callers();
    const agent = dev.addAgent({ workspaceId: "w1", reply: "Bearer abcdefghijklmnopqrstuvwxyz0123" });
    const dispatch = row({ agentId: agent.id, createdAt: new Date().toISOString() });
    await services.dispatches.change((list) => list.push(dispatch));
    const other = { ...lead, agentId: "chat-other" };
    const checked = await tool("check_agent").run({ agent: dispatch.id }, other);
    expect(checked).toContain("[redacted]");
    expect(world.self.sent).toHaveLength(1);
    expect(world.self.sent[0]?.agentId).toBe(lead.agentId);
    expect(JSON.stringify([await services.dispatches.all(), world.self.sent, await services.activity.forBot(LEAD.id)])).not.toContain("abcdefghijklmnopqrstuvwxyz");
    await expect(tool("message_agent").run({ agent: dispatch.id, message: "continue" }, lead)).rejects.toThrow("NOT_ALLOWED");
    await services.dispatches.patch(dispatch.id, (current) => ({ ...current, linkId: null }));
    await expect(tool("message_agent").run({ agent: dispatch.id, message: "continue" }, lead)).rejects.toThrow("NOT_ALLOWED");
    expect(dev.sent).toHaveLength(0);
  });

  it("honors linked permissions even when an admin targets a workspace by host", async () => {
    const { builder, dev } = callers();
    await tool("link_projects").run({ projects: [{ ref: "srv-b:p-srv-b-shop", allow: ["manage"] }] }, builder);
    await expect(tool("delegate_task").run({ host: dev.label, workspace: "main", task: "x" }, builder)).rejects.toThrow("NOT_ALLOWED");
    expect(dev.creates).toHaveLength(0);
  });

  it("redacts recorded tasks and names the original chat when following up from elsewhere", async () => {
    const { lead, services, dev, world } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    await tool("delegate_task").run({ project: "dev", task: "Bearer abcdefghijklmnopqrstuvwxyz0123" }, lead);
    const [dispatch] = await services.dispatches.all();
    expect(dispatch?.task).toContain("[redacted]");
    expect(JSON.stringify([dispatch, await services.activity.forBot(LEAD.id)])).not.toContain("abcdefghijklmnopqrstuvwxyz");
    dev.finish(dispatch!.agentId!, "idle", "first");
    await until(() => world.self.sent.length === 1 && services.watcher.watching === 0);
    const reply = await tool("message_agent").run({ agent: dispatch!.id, message: "continue" }, { ...lead, agentId: "chat-other" });
    expect(reply).toContain(lead.agentId);
    dev.finish(dispatch!.agentId!, "idle", "second");
    await until(() => world.self.sent.length === 2 && services.watcher.watching === 0);
    expect(world.self.sent.at(-1)?.agentId).toBe(lead.agentId);
  });

  it("keeps a confirmed create reconcilable if saving its remote id fails", async () => {
    const { lead, services, dev } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const patch = services.dispatches.patch.bind(services.dispatches);
    services.dispatches.patch = async () => {
      services.dispatches.patch = patch;
      throw new Error("disk full");
    };
    const reply = await tool("delegate_task").run({ project: "dev", task: "first" }, lead);
    expect(reply).toContain("Do not resend");
    expect(dev.creates).toHaveLength(1);
    expect((await services.dispatches.all())[0]?.state).toBe("pending");
  });

  it("lets admins create a workspace for another bot only with manage and records its full notes", async () => {
    const { lead, builder, services, dev } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const args = { bot: LEAD.name, project: "shop@dev", title: "docs", purpose: "x".repeat(1000) };
    await expect(tool("create_workspace").run(args, { ...lead, bot: OPS })).rejects.toThrow("NOT_ALLOWED");
    await tool("create_workspace").run(args, builder);
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    expect(link.workspaces.at(-1)?.notes).toBe(args.purpose);
    expect(await tool("list_projects").run({}, lead)).toContain("x".repeat(160));
    expect((await services.activity.forBot(LEAD.id)).at(-1)?.summary).toHaveLength(800);
    expect(await services.activity.forBot(BUILDER.id)).toHaveLength(0);
    services.record = async () => { throw new Error("disk full"); };
    expect(await tool("create_workspace").run({ ...args, title: "docs2" }, builder)).toContain("Created workspace");
    await services.links.update(link.id, () => ({ allow: ["dispatch"] }));
    await expect(tool("create_workspace").run(args, builder)).rejects.toThrow("NOT_ALLOWED");
    expect(dev.workspaces).toHaveLength(4);
  });

  it("rejects colliding titles and folder names without dispatching, and requires proof of a main checkout", async () => {
    const { dev, builder } = callers();
    dev.addProject("billing", "/srv/billing", null, ["trunk"]);
    dev.addProject("other", "/wt/other", null, ["billing"]);
    await expect(tool("delegate_task").run({ host: "dev-box", workspace: "billing", task: "x" }, builder)).rejects.toThrow("AMBIGUOUS");
    expect(dev.creates).toHaveLength(0);
    expect(findHostWorkspace([{ id: "a", projectDisplayName: "svc", workspaceDirectory: "/wt/fix" }], "svc")).toBeUndefined();
  });

  it("serializes concurrent worktree creation for the same branch", async () => {
    const { lead, dev } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const count = dev.workspaces.length;
    dev.delayWorktree = true;
    const create = () => tool("create_workspace").run({ project: "shop@dev", branch: "fix" }, lead);
    dev.goOffline();
    await expect(create()).rejects.toThrow();
    dev.online = true;
    const replies = await Promise.all([create(), create()]);
    expect(dev.workspaces.length).toBe(count + 1);
    for (const reply of replies) expect(reply).toContain(dev.workspaces.at(-1)!.id);
  });

  it("never treats a missing workspace directory as the root path", () => {
    expect(findHostWorkspace([{ id: "missing", workspaceDirectory: null }], "/")).toBeUndefined();
    expect(findHostWorkspace([{ id: "root", workspaceDirectory: "/" }], "/")?.id).toBe("root");
  });

  it("shares a renamed concurrent worktree across authorized bots with independent notes", async () => {
    const { lead, builder, dev, services } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    await tool("link_projects").run({ query: "shop" }, builder);
    dev.delayWorktree = true;
    dev.gitBranches.add("hotfix");
    const count = dev.workspaces.length;
    const create = (caller: typeof lead) => tool("create_workspace").run({ project: "shop@dev", branch: "hotfix", purpose: caller.bot.id }, caller);
    const readOnly = { ...lead, bot: OPS };
    await tool("link_projects").run({ query: "shop" }, readOnly);
    const results = await Promise.all([create(lead), create(builder), expect(create(readOnly)).rejects.toThrow("NOT_ALLOWED")]);
    expect(resolveLink(await services.links.forBot(OPS.id), "dev").workspaces.some((entry) => entry.branch === "hotfix-1")).toBe(false);
    expect(dev.workspaces.length).toBe(count + 1);
    for (const reply of results.slice(0, 2)) expect(reply).toContain("hotfix-1");
    for (const caller of [lead, builder]) {
      const link = resolveLink(await services.links.forBot(caller.bot.id), "dev");
      expect(link.workspaces.at(-1)).toMatchObject({ branch: "hotfix-1", notes: caller.bot.id, id: dev.workspaces.at(-1)!.id });
    }
  });

  it("matches mixed-case GitHub clone URLs but preserves case for private forge paths", async () => {
    const { builder, prod } = callers();
    const id = prod.addProject("new", "/missing/new", "remote:github.com/acme/new");
    const create = (clone_url: string) => tool("create_project").run({ host: "prod-1", path: "/missing/new", clone_url }, builder);
    expect(await create("https://GitHub.com/ACME/New.git")).toContain("is open");
    expect(await create("git@github.com:ACME/New.git")).toContain("is open");
    prod.projects.find((entry) => entry.projectId === id)!.projectKey = "remote:example.com/acme/new";
    await expect(create("https://example.com/ACME/New.git")).rejects.toThrow("CLONE_UNVERIFIED");
  });

  it("checks the clone root and accepts scp paths starting with digits", async () => {
    const { builder, prod } = callers();
    const id = prod.addProject("new", "/missing/new", "remote:example.com/123org/new");
    const project = prod.projects.find((entry) => entry.projectId === id)!;
    const args = { host: "prod-1", path: "/missing/new", clone_url: "https://example.com/123org/new.git" };
    project.projectRootPath = "/missing";
    await expect(tool("create_project").run(args, builder)).rejects.toThrow("CLONE_UNVERIFIED");
    project.projectRootPath = "/missing//new/";
    expect(await tool("create_project").run({ ...args, clone_url: "git@example.com:123org/new.git" }, builder)).toContain("is open");
  });

  it("refreshes reused workspace metadata while preserving notes", async () => {
    const { lead, services } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const create = (purpose: string) => tool("create_workspace").run({ project: "shop@dev", branch: "fix", purpose }, lead);
    await create("");
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    await services.links.update(link.id, (current) => ({ workspaces: current.workspaces.map((ws) => ws.branch === "fix" ? { ...ws, archived: true, directory: "stale" } : ws) }));
    const touched: string[] = [];
    services.touch = (id) => { touched.push(id); };
    await create("first");
    expect(touched).toContain(LEAD.id);
    expect(await create("second")).toContain("update_project_notes");
    expect((await services.links.get(link.id))!.workspaces.at(-1)).toMatchObject({ archived: false, directory: "/wt/fix", notes: "first" });
  });

  it("deduplicates cross-chat setup by host and normalized path even if the directory appears", async () => {
    const { builder, services, prod } = callers();
    const create = (path: string, agentId: string) => tool("create_project").run({ host: "prod-1", path, bootstrap: true }, { ...builder, agentId });
    await Promise.all([create("/new/x", "one"), create("/new//./x/", "two")]);
    expect(prod.creates).toHaveLength(1);
    const row = (await services.dispatches.all())[0]!;
    expect(await tool("create_project").run({ host: "prod-1", path: "/new/x" }, builder)).toContain(row.id);
    prod.addProject("x", "/new/x", null);
    expect(await create("/new/x", "three")).toContain(row.id);
    expect((await services.dispatches.all())[0]!.chatId).toBe(row.chatId);
  });

  it("does not link an unverified clone left after setup", async () => {
    const { builder, services, prod } = callers();
    const args = { host: "prod-1", path: "/missing/new", link_to: OPS.name };
    await tool("create_project").run({ ...args, bootstrap: true, clone_url: "https://example.com/new.git" }, builder);
    const row = (await services.dispatches.all())[0]!;
    prod.finish(row.agentId!, "idle", "clone failed");
    await until(async () => (await services.dispatches.get(row.id))?.state === "done");
    const id = prod.addProject("new", args.path, null);
    await expect(tool("create_project").run(args, builder)).rejects.toThrow("CLONE_UNVERIFIED");
    expect(await services.links.forBot(OPS.id)).toHaveLength(0);
    prod.projects.find((project) => project.projectId === id)!.projectKey = "remote:example.com/new";
    expect(await tool("create_project").run(args, builder)).toContain("Linked it");
  });

  it("returns the workspace already on a branch instead of creating a renamed one, and names the branch Paseo used", async () => {
    const { lead, services, dev } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const first = await tool("create_workspace").run({ project: "shop@dev", branch: "hotfix-cart" }, lead);
    expect(first).toContain('Created workspace "hotfix-cart"');
    expect(first).toContain("on branch hotfix-cart.");
    const count = dev.workspaces.length;
    const again = await tool("create_workspace").run({ project: "shop@dev", branch: "hotfix-cart" }, lead);
    expect(again).toContain("is already on branch hotfix-cart; use it");
    expect(dev.workspaces).toHaveLength(count);
    // Known to the host but not yet to the link: it's added to the link's workspaces.
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    await services.links.update(link.id, (current) => ({ workspaces: current.workspaces.filter((workspace) => workspace.name !== "hotfix-cart") }));
    await tool("create_workspace").run({ project: "shop@dev", branch: "hotfix-cart" }, lead);
    expect(resolveLink(await services.links.forBot(LEAD.id), "dev").workspaces.filter((workspace) => workspace.branch === "hotfix-cart")).toHaveLength(1);
    // A git branch without a workspace: Paseo cuts a renamed branch, and the reply says so.
    dev.gitBranches.add("release");
    const renamed = await tool("create_workspace").run({ project: "shop@dev", branch: "release" }, lead);
    expect(renamed).toContain("on branch release-1 (branch release already exists, so Paseo used release-1)");
  });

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
    await expect(tool("create_project").run({ host: "prod-1", path: "~/shop", bootstrap: true }, caller)).rejects.toThrow("INVALID");
    const bootstrap = await tool("create_project").run({ host: "prod-1", path: "/nowhere/new", bootstrap: true, clone_url: "https://example.com/r.git" }, caller);
    expect(bootstrap).toContain("setup agent");
    expect(prod.creates.at(-1)?.prompt).toContain("$ git clone 'https://example.com/r.git' '/nowhere/new'");
    expect(prod.creates.at(-1)?.labels?.["paseo-bots.purpose"]).toBe("bootstrap");
    expect(prod.creates.at(-1)?.prompt).not.toContain("Work only in");
    const dispatch = (await services.dispatches.all())[0]!;
    prod.finish(dispatch.agentId!, "idle", "setup failed");
    await until(async () => (await services.dispatches.get(dispatch.id))?.notices.some((notice) => notice.sent) === true);
    expect(await services.activity.forBot(BUILDER.id)).toHaveLength(0);
    // The folder is still missing: calling again starts a new setup agent (a new remote request)...
    const retry = await tool("create_project").run({ host: "prod-1", path: "/nowhere/new", bootstrap: true, clone_url: "https://example.com/r.git" }, caller);
    expect(retry).toContain(`previous setup attempt (${dispatch.id}) ended done`);
    expect(retry).toContain("a new setup agent was started");
    expect(prod.creates).toHaveLength(2);
    expect(prod.creates[1]!.idempotencyKey).not.toBe(prod.creates[0]!.idempotencyKey);
    // ...but never a second one while that one is still working.
    const busy = await tool("create_project").run({ host: "prod-1", path: "/nowhere/new", bootstrap: true, clone_url: "https://example.com/r.git" }, caller);
    expect(busy).toContain("still working");
    expect(prod.creates).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- QA round 2: defects found in acceptance review

describe("acceptance review regressions", () => {
  const tool = (name: string) => PROJECT_TOOLS.find((entry) => entry.name === name)!;
  const now = "2026-01-01T00:01:00.000Z";
  const chatTexts = (world: FakeWorld, marker: string) => world.self.sent.filter((message) => message.agentId === "chat-lead" && message.text.includes(marker));

  function callers() {
    const env = setup();
    const host = Object.assign(Object.create(null), env.host as object, { requireRemote: () => env.services }) as never;
    const caller = (bot: typeof LEAD, agentId: string) => ({ bot, agentId, host, relay: null as never });
    return { ...env, lead: caller(LEAD, "chat-lead"), ops: caller(OPS, "chat-ops"), builder: caller(BUILDER, "chat-builder") };
  }

  async function linkedShop(services: RemoteServices) {
    const found = await services.discover({ query: "shop" });
    await services.link(LEAD, bestGroup(found.candidates)!.copies.map((copy) => ({ ref: `${copy.serverId}:${copy.projectId}` })));
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    return { link, target: { link, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, maxConcurrent: 3 } };
  }

  it("passes an explicit thinking level to the remote model and rejects unsupported choices", async () => {
    const { lead, services, dev } = callers();
    await linkedShop(services);
    const args = { project: "dev", task: "verify", request_key: "check", thinking: "low" };
    const delegate = tool("delegate_task");
    expect(await delegate.run(args, lead)).toContain('"thinking": "low"');
    expect((await services.dispatches.all())[0]?.thinking).toBe("low");
    expect(dev.creates[0]?.config).toMatchObject({ provider: "mock/mock-1", thinkingOptionId: "low" });
    await expect(delegate.run({ ...args, thinking: "high" }, lead)).rejects.toThrow("REQUEST_KEY_CONFLICT");
    await expect(delegate.run({ ...args, thinking: "invalid" }, lead)).rejects.toThrow("NO_THINKING_OPTION");
    expect(dev.creates).toHaveLength(1);
  });

  it("identifies the failed dispatch when the remote provider refuses agent creation", async () => {
    const { lead, services, dev } = callers();
    await linkedShop(services);
    dev.createError = new Error("ACP session does not expose model configuration");
    const result = tool("delegate_task").run({ project: "dev", task: "verify" }, lead);
    await expect(result).rejects.toThrow("ACP session does not expose model configuration");
    const [failed] = await services.dispatches.all();
    expect(failed).toMatchObject({ state: "failed", agentId: null });
    await expect(result).rejects.toThrow(failed!.id);
  });

  it("reports a second approval request with the same title, but not the same request seen first without an id", () => {
    const asked = withReport(nextState(row(), { kind: "snapshot", agent: { status: "running", pendingPermissions: [{ id: "perm-1", title: "Bash" }] } }, now), "state", now);
    const approved = nextState(asked, { kind: "snapshot", agent: { status: "running" } }, now);
    expect(approved.state).toBe("running");
    const again = nextState(approved, { kind: "snapshot", agent: { status: "running", pendingPermissions: [{ id: "perm-2", title: "Bash" }] } }, now);
    expect(reportable(approved, again)).toBe(true);
    const reported = withReport(again, "state", now);
    expect(reported.notices).toHaveLength(2);
    expect(reported.notices[1]!.text).toContain("[request perm-2]");
    expect(withReport(reported, "state", now).notices).toHaveLength(2);
    // Two permissions in a row without a turn between them.
    expect(reportable(asked, nextState(asked, { kind: "snapshot", agent: { status: "running", pendingPermissions: [{ id: "perm-3", title: "Bash" }] } }, now))).toBe(true);
    const unnamed = nextState(row(), { kind: "finished", status: "permission", reply: null, error: null, agent: null }, now);
    expect(reportable(unnamed, nextState(unnamed, { kind: "snapshot", agent: { status: "running", pendingPermissions: [{ id: "perm-9", title: "Edit" }] } }, now))).toBe(false);
  });

  it("reports the same failure again after a follow-up", () => {
    const failed = withReport(nextState(row(), { kind: "finished", status: "error", reply: null, error: "boom", agent: null }, now), "state", now);
    const retried: Dispatch = { ...failed, state: "running", followUps: failed.followUps + 1 };
    const failedAgain = nextState(retried, { kind: "finished", status: "error", reply: null, error: "boom", agent: null }, now);
    expect(reportable(retried, failedAgain)).toBe(true);
    const reported = withReport(failedAgain, "state", now);
    expect(reported.notices).toHaveLength(2);
    expect(new Set(reported.notices.map((notice) => notice.messageId)).size).toBe(2);
  });

  it("gives an unconfirmed create a grace period before calling it lost", () => {
    let unconfirmed = row({ state: "unknown", agentId: null, createdAt: now });
    for (let i = 0; i < 5; i++) unconfirmed = nextState(unconfirmed, { kind: "missing" }, now);
    expect(unconfirmed).toMatchObject({ state: "unknown", misses: 5 });
    expect(nextState(unconfirmed, { kind: "missing" }, "2026-01-01T00:12:00.000Z").state).toBe("lost");
    // A known agent that vanished is still lost after two reads.
    expect(nextState(nextState(row(), { kind: "missing" }, now), { kind: "missing" }, now).state).toBe("lost");
  });

  it("delivers both approval requests and both failures to the bot chat end to end", async () => {
    const { services, dev, world } = setup();
    const { target } = await linkedShop(services);
    const started = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Deploy", requestKey: "deploy-1" });
    const agentId = started.row.agentId!;
    dev.finish(agentId, "permission", "", { id: "perm-1", title: "Bash" });
    await until(() => chatTexts(world, "waiting for approval").length === 1);
    // Someone approves it on the host; the agent works on and asks again with the same title.
    const agent = dev.agents.get(agentId)!;
    agent.pendingPermissions = [];
    await services.watcher.tick();
    await until(() => services.watcher.watching === 1);
    expect((await services.dispatches.get(started.row.id))?.state).toBe("running");
    dev.finish(agentId, "permission", "", { id: "perm-2", title: "Bash" });
    await until(() => chatTexts(world, "waiting for approval").length === 2);
    agent.pendingPermissions = [];
    agent.status = "idle";
    await stopDispatch(services, LEAD, started.row.id, false);

    const second = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Build", requestKey: "build-1" });
    dev.finish(second.row.agentId!, "error");
    await until(() => chatTexts(world, "state: failed").length === 1);
    await messageDispatch(services, LEAD, second.row.id, "Try again", "retry-1");
    dev.finish(second.row.agentId!, "error");
    await until(() => chatTexts(world, "state: failed").length === 2);
  });

  it("keeps a slow create watched instead of losing it, and corrects a lost report when the agent turns up", async () => {
    const { services, dev, world } = setup();
    const { target } = await linkedShop(services);
    let release!: () => void;
    dev.createGate = new Promise((resolve) => { release = resolve; });
    const slow = startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Slow host", requestKey: "slow-1" });
    await until(async () => (await services.dispatches.all()).length === 1);
    const id = (await services.dispatches.all())[0]!.id;
    // Older than every grace period, and several reconcile passes while the create is still in flight.
    await services.dispatches.patch(id, (current) => ({ ...current, createdAt: "2020-01-01T00:00:00.000Z" }));
    for (let i = 0; i < 4; i++) await services.watcher.tick();
    expect((await services.dispatches.get(id))?.state).toBe("pending");
    dev.createGate = null;
    release();
    const result = await slow;
    expect(result.row).toMatchObject({ state: "dispatched", agentId: expect.any(String) });
    dev.finish(result.row.agentId!, "idle", "Slow but done.");
    await until(() => chatTexts(world, "Slow but done.").length === 1);

    // After a restart there's no in-flight marker: the row may be reported lost before the create returns.
    dev.createGate = new Promise((resolve) => { release = resolve; });
    const late = startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Very slow host", requestKey: "slow-2" });
    await until(async () => (await services.dispatches.all()).length === 2);
    const lateId = (await services.dispatches.all()).find((entry) => entry.title === "Very slow host")!.id;
    await services.dispatches.patch(lateId, (current) => withReport({ ...current, state: "lost", stateReason: "The remote agent can't be found on its host." }, "state", now, true));
    dev.createGate = null;
    release();
    const revived = await late;
    expect(revived.row).toMatchObject({ state: "dispatched", agentId: expect.any(String) });
    await until(() => chatTexts(world, "found on its host after all").length === 1);
    dev.finish(revived.row.agentId!, "idle", "Finished after all.");
    await until(() => chatTexts(world, "Finished after all.").length === 1);
  });

  it("reserves the last slot before waking and rolls back a rejected send", async () => {
    const { services, dev } = setup();
    const { link, target } = await linkedShop(services);
    const ids: string[] = [];
    for (const task of ["first", "second"]) {
      const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task });
      dev.finish(row.agentId!, "idle", "ok");
      await until(async () => (await services.dispatches.get(row.id))?.state === "done");
      ids.push(row.id);
    }
    await services.links.update(link.id, () => ({ maxConcurrentAgents: 1 }));
    dev.rejectSend = true;
    await expect(messageDispatch(services, LEAD, ids[0]!, "go", "k")).rejects.toThrow("send refused");
    expect(await services.dispatches.get(ids[0]!)).toMatchObject({ state: "done", followUps: 0 });
    dev.rejectSend = false;
    const results = await Promise.allSettled(ids.map((id) => messageDispatch(services, LEAD, id, "go", "k")));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(dev.sent).toHaveLength(1);
  });

  it("keeps a waking agent counted against new starts and orders stop after its send", async () => {
    const { services, dev } = setup();
    const { link, target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.finish(row.agentId!, "idle", "ok");
    await until(async () => (await services.dispatches.get(row.id))?.state === "done");
    const updated = await services.links.update(link.id, () => ({ maxConcurrentAgents: 1 }));
    let release!: () => void;
    dev.sendGate = new Promise((resolve) => { release = resolve; });
    const sending = messageDispatch(services, LEAD, row.id, "go", "again");
    await until(() => dev.sent.length === 1);
    const stopping = stopDispatch(services, LEAD, row.id, false);
    try {
      await services.watcher.tick();
      await expect(startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, { ...target, link: updated!, maxConcurrent: 1 }, { task: "new" })).rejects.toThrow("MAX_CONCURRENT");
    } finally {
      release();
    }
    await Promise.all([sending, stopping]);
    expect((await services.dispatches.get(row.id))?.state).toBe("stopped");
    expect(dev.agents.get(row.agentId!)?.status).toBe("idle");
  });

  it("deduplicates concurrent and later keyed follow-ups and rejects changed text", async () => {
    const { services, dev, host: servicesHost } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    const send = () => messageDispatch(services, LEAD, row.id, "go", "again");
    await Promise.all([send(), send()]);
    await messageDispatch(services, LEAD, row.id, "next", "next");
    expect((await send()).followUps).toBe(2);
    await expect(messageDispatch(services, LEAD, row.id, "changed", "again")).rejects.toThrow("MESSAGE_KEY_CONFLICT");
    await services.stop();
    const restarted = new RemoteServices(servicesHost, { stores: { dispatches: new DispatchStore(join(dir, `dispatches-${counter}.json`)), activity: services.activity, links: services.links } });
    running.push(restarted);
    expect((await messageDispatch(restarted, LEAD, row.id, "go", "again")).followUps).toBe(2);
    expect(dev.sent).toHaveLength(2);
  });

  it.each(["idle", "error"] as const)("does not replay an old %s result after an undelivered wake and restart", async (status) => {
    const { services, dev, host, world } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.finish(row.agentId!, status, "old");
    await until(() => chatTexts(world, "state:").length === 1);
    dev.timeoutBeforeSend = true;
    await expect(messageDispatch(services, LEAD, row.id, "go", "k")).rejects.toThrow("OUTCOME_UNKNOWN");
    await services.stop();
    const restarted = new RemoteServices(host, { stores: { dispatches: new DispatchStore(join(dir, `dispatches-${counter}.json`)), activity: services.activity, links: services.links } });
    running.push(restarted);
    await restarted.watcher.resume();
    expect((await restarted.dispatches.get(row.id))?.state).toBe("unknown");
    await restarted.dispatches.patch(row.id, (current) => ({ ...current, updatedAt: "2020-01-01T00:00:00.000Z" }), "2020-01-01T00:00:00.000Z");
    await restarted.watcher.tick();
    expect((await restarted.dispatches.get(row.id))?.state).toBe(status === "idle" ? "done" : "failed");
    expect(chatTexts(world, "state:")).toHaveLength(1);
    await expect(messageDispatch(restarted, LEAD, row.id, "go", "k")).rejects.toThrow("OUTCOME_UNKNOWN");
    expect(dev.sent).toHaveLength(0);
  });

  it("rejects a model change while retrying an uncertain create", async () => {
    const { services, dev } = setup();
    const { target } = await linkedShop(services);
    const start = (model: string) => startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run", requestKey: "once", model });
    dev.createError = new Error("request timed out");
    expect((await start("mock-1")).note).toBe("OUTCOME_UNKNOWN");
    dev.createError = null;
    await expect(start("alternate")).rejects.toThrow("REQUEST_KEY_CONFLICT");
    expect(dev.creates).toHaveLength(0);
    expect((await start("mock-1")).row.agentId).toBeTruthy();
    expect(dev.creates).toHaveLength(1);
  });

  it("does not retry creation while a known agent awaits a follow-up", async () => {
    const { services, dev, world } = setup();
    const { target } = await linkedShop(services);
    const start = () => startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run", requestKey: "once" });
    const { row } = await start();
    dev.finish(row.agentId!, "idle", "old");
    await until(() => chatTexts(world, "state: done").length === 1 && !services.watcher.watching);
    dev.delayWake = true;
    await messageDispatch(services, LEAD, row.id, "again");
    expect((await start()).row.agentId).toBe(row.agentId);
    expect(dev.creates).toHaveLength(1);
  });

  it("distinguishes a queued wake from an outage without showing the previous reply", async () => {
    const { lead, services, dev, world } = callers();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: lead.agentId }, target, { task: "run" });
    dev.finish(row.agentId!, "idle", "previous result");
    await until(() => chatTexts(world, "state: done").length === 1 && !services.watcher.watching);
    dev.delayWake = true;
    await messageDispatch(services, LEAD, row.id, "again");
    await until(() => !services.watcher.watching);
    const check = () => tool("check_agent").run({ agent: row.id }, lead);
    const online = await check();
    expect.soft(online).not.toMatch(/unreachable|previous result/);
    expect.soft(online).toContain("waiting for follow-up");
    dev.online = false;
    await services.watcher.tick();
    await services.watcher.tick();
    const offline = await check();
    expect.soft(offline).toContain("host unreachable");
    expect.soft(offline).not.toContain("previous result");
    expect.soft(chatTexts(world, "host offline")).toHaveLength(1);
    dev.online = true;
    expect(await check()).not.toMatch(/host_offline|unreachable|previous result/);
    expect(await services.dispatches.get(row.id)).toMatchObject({ state: "unknown", offlineSince: null, wake: { confirmed: true } });
    dev.finish(row.agentId!, "permission", "previous result", { id: "p2", title: "Shell" });
    const pending = await check();
    expect(pending).toContain("waiting for approval");
    expect(pending).toContain("Previous reply (turn 1)");
    expect(pending).not.toContain("Latest reply:");
  });

  it("keeps a confirmed wake through a long outage and reports a new approval on reconnect", async () => {
    const { services, dev, world } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.finish(row.agentId!, "idle", "old");
    await until(() => chatTexts(world, "state: done").length === 1 && !services.watcher.watching);
    dev.delayWake = true;
    await messageDispatch(services, LEAD, row.id, "again");
    await until(() => !services.watcher.watching);
    dev.online = false;
    await services.dispatches.patch(row.id, (current) => current, "2020-01-01T00:00:00.000Z");
    await services.watcher.tick();
    expect((await services.dispatches.get(row.id))?.wake).toBeDefined();
    dev.online = true;
    await services.watcher.tick();
    expect((await services.dispatches.get(row.id))?.wake).toBeDefined();
    dev.finish(row.agentId!, "permission", "", { id: "p2", title: "Shell" });
    await services.watcher.tick();
    expect(chatTexts(world, "[request p2]")).toHaveLength(1);
  });

  it("does not announce a pending approval again when a follow-up queues behind it", async () => {
    const { services, dev, world } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.finish(row.agentId!, "permission", "", { id: "p1", title: "Shell" });
    await until(() => chatTexts(world, "[request p1]").length === 1 && !services.watcher.watching);
    dev.delayWake = true;
    await messageDispatch(services, LEAD, row.id, "queued");
    await until(() => !services.watcher.watching);
    await services.watcher.tick();
    expect(chatTexts(world, "[request p1]")).toHaveLength(1);
    dev.finish(row.agentId!, "permission", "", { id: "p2", title: "Shell" });
    await services.watcher.tick();
    expect(chatTexts(world, "[request p2]")).toHaveLength(1);
  });

  it("does not turn a queued wake acknowledgement into a repeat of the old reply", async () => {
    const { services, dev, world } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.finish(row.agentId!, "idle", "old");
    await until(() => chatTexts(world, "state: done").length === 1 && !services.watcher.watching);
    dev.delayWake = true;
    await messageDispatch(services, LEAD, row.id, "go", "k");
    await until(() => !services.watcher.watching);
    expect(chatTexts(world, "state: done")).toHaveLength(1);
    const agent = dev.agents.get(row.agentId!)!;
    agent.lastUserMessageAt = new Date(Date.now() + 1000).toISOString();
    agent.reply = "new result";
    await services.watcher.tick();
    expect(chatTexts(world, "new result")).toHaveLength(1);
  });

  it("retains an unconfirmed keyed wake across restart and reports an identical failure again", async () => {
    const { services, dev, host, world } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.finish(row.agentId!, "error", "boom");
    await until(() => chatTexts(world, "state: failed").length === 1);
    dev.loseSendAck = true;
    await expect(messageDispatch(services, LEAD, row.id, "go", "k")).rejects.toThrow("OUTCOME_UNKNOWN");
    dev.finish(row.agentId!, "error", "boom");
    await until(() => chatTexts(world, "state: failed").length === 2);
    await services.stop();
    const restarted = new RemoteServices(host, { stores: { dispatches: new DispatchStore(join(dir, `dispatches-${counter}.json`)), activity: services.activity, links: services.links } });
    running.push(restarted);
    await expect(messageDispatch(restarted, LEAD, row.id, "go", "k")).rejects.toThrow("OUTCOME_UNKNOWN");
    await expect(messageDispatch(restarted, LEAD, row.id, "changed", "k")).rejects.toThrow("MESSAGE_KEY_CONFLICT");
    expect(dev.sent).toHaveLength(1);
    expect((await restarted.dispatches.get(row.id))?.followUps).toBe(1);
  });

  it("rechecks a stale stopped row and interrupts its still-running agent", async () => {
    const { services, dev } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    await services.dispatches.patch(row.id, (current) => ({ ...current, state: "stopped" }));
    await stopDispatch(services, LEAD, row.id, false);
    expect(dev.agents.get(row.agentId!)?.status).toBe("idle");
  });

  it.each(["queueBroken", "refuseWithdraw", "reloadIgnored"] as const)("keeps stop retryable on %s", async (fault) => {
    const { services, dev } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.queued.push({ agentId: row.agentId!, id: `${row.id}:msg:123`, text: "go" });
    dev[fault] = true;
    await expect(stopDispatch(services, LEAD, row.id, true)).rejects.toThrow("STOP_UNCONFIRMED");
    expect((await services.dispatches.get(row.id))?.state).not.toBe("stopped");
    expect(dev.agents.get(row.agentId!)?.archivedAt).toBeNull();
    dev[fault] = false;
    expect((await stopDispatch(services, LEAD, row.id, false)).state).toBe("stopped");
  });

  it("counts a woken finished agent against the project's limit", async () => {
    const { lead, services, dev } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const devLink = resolveLink(await services.links.forBot(LEAD.id), "dev");
    await services.links.update(devLink.id, () => ({ maxConcurrentAgents: 1 }));
    await tool("delegate_task").run({ project: "dev", task: "first", request_key: "a" }, lead);
    const first = (await services.dispatches.all())[0]!;
    dev.finish(first.agentId!, "idle", "ok");
    await until(async () => (await services.dispatches.get(first.id))?.state === "done");
    await tool("delegate_task").run({ project: "dev", task: "second", request_key: "b" }, lead);
    await expect(tool("message_agent").run({ agent: first.id, message: "more" }, lead)).rejects.toThrow("MAX_CONCURRENT");
    expect(dev.sent).toHaveLength(0);
  });

  it.each(["idle", "error", "permission"] as const)("includes the chosen fallback in inline %s results without sending a second report", async (status) => {
    const { lead, services, dev, world } = callers();
    await linkedShop(services);
    const pending = tool("delegate_task").run({ project: "dev", task: "quick", model: "unknown", wait: true }, lead);
    await until(() => [...dev.agents.values()].some((agent) => agent.waiters.length >= 1));
    await services.watcher.resume();
    dev.finish([...dev.agents.keys()][0]!, status, "quick result");
    expect(await pending).toContain("used mock/mock-1");
    await until(() => services.watcher.watching === 0);
    await services.watcher.tick();
    expect(chatTexts(world, "Remote agent report")).toHaveLength(0);
  });

  it("keeps tracking when the inline wait returns a disconnect as an error result", async () => {
    const { lead, services, dev, world } = callers();
    await linkedShop(services);
    const pending = tool("delegate_task").run({ project: "dev", task: "slow", wait: true }, lead);
    await until(() => [...dev.agents.values()].some((agent) => agent.waiters.length > 0));
    dev.goOffline();
    expect(await pending).toContain("Its report will arrive");
    await until(() => !services.watcher.watching);
    await services.watcher.tick();
    expect((await services.dispatches.all())[0]?.state).toBe("host_offline");
    dev.online = true;
    dev.finish([...dev.agents.keys()][0]!, "idle", "recovered");
    await services.watcher.tick();
    await services.watcher.tick();
    expect(chatTexts(world, "state: failed")).toHaveLength(0);
    expect(chatTexts(world, "recovered")).toHaveLength(1);
  });

  it("hands an inline timeout back to the watcher for exactly one later report", async () => {
    const { lead, services, dev, world } = callers();
    await linkedShop(services);
    const pending = tool("delegate_task").run({ project: "dev", task: "slow", wait: true }, lead);
    await until(() => [...dev.agents.values()].some((agent) => agent.waiters.length > 0));
    const agent = [...dev.agents.values()][0]!;
    expect(agent.waiters).toHaveLength(1);
    agent.waiters.shift()!({ status: "timeout", error: null, lastMessage: null });
    expect(await pending).toContain("Its report will arrive");
    await until(() => agent.waiters.length === 1);
    dev.finish(agent.id, "idle", "late result");
    await until(() => !services.watcher.watching);
    await services.watcher.tick();
    expect(chatTexts(world, "late result")).toHaveLength(1);
  });

  it("never swaps a project's pinned provider silently and ignores a model the provider lacks", async () => {
    const { lead, services, dev, prod } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const devLink = resolveLink(await services.links.forBot(LEAD.id), "dev");
    await services.links.update(devLink.id, () => ({ defaults: { provider: "claude", model: null, modeId: null } }));
    await expect(tool("delegate_task").run({ project: "dev", task: "x" }, lead)).rejects.toThrow("NO_PROVIDER");
    expect(dev.creates).toHaveLength(0);
    await tool("delegate_task").run({ project: "dev", task: "x", provider: "mock" }, lead);
    expect(dev.creates[0]!.config).toMatchObject({ provider: "mock/mock-1" });
    const reply = await tool("delegate_task").run({ project: "prod", task: "y", model: "gpt-9" }, lead);
    expect(reply).toContain("isn't offered by mock");
    expect(prod.creates[0]!.config).toMatchObject({ provider: "mock/mock-1" });
  });

  it("withdraws only this dispatch's queued follow-ups when stopping", async () => {
    const { services, dev } = setup();
    const { target } = await linkedShop(services);
    const started = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "Long job" });
    const agentId = started.row.agentId!;
    dev.queued.push({ agentId, id: `${started.row.id}:msg:0123456789abcdef`, text: "[Follow-up from Shop Lead, not from a human.]" }, { agentId, id: "human-1", text: "from a person" });
    const stopped = await stopDispatch(services, LEAD, started.row.id, false);
    expect(stopped.state).toBe("stopped");
    expect(dev.queued.map((item) => item.id)).toEqual(["human-1"]);
  });

  it("keeps user limits from bots and gives a second bot read-only access to a copy another bot leads", async () => {
    const { lead, ops, builder, services } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const devLink = resolveLink(await services.links.forBot(LEAD.id), "dev");
    // As the user would in the panel.
    await services.links.update(devLink.id, () => ({ maxConcurrentAgents: 1, defaults: { provider: "mock", model: "mock-1", modeId: null } }));
    await expect(tool("update_project_notes").run({ project: "dev", max_agents: 8 }, lead)).rejects.toThrow("NOT_ALLOWED");
    await expect(tool("update_project_notes").run({ project: "dev", provider: "other" }, lead)).rejects.toThrow("NOT_ALLOWED");
    await expect(tool("update_project_notes").run({ project: "dev", model: "" }, lead)).rejects.toThrow("NOT_ALLOWED");
    await expect(services.link(LEAD, [{ ref: `${devLink.serverId}:${devLink.projectId}`, maxConcurrentAgents: 8 }])).resolves.toMatchObject({ errors: [expect.stringContaining("NOT_ALLOWED")] });
    expect(await services.links.get(devLink.id)).toMatchObject({ maxConcurrentAgents: 1, defaults: { provider: "mock", model: "mock-1" } });
    // Lowering, repeating the same value, and filling in an empty provider are fine.
    await tool("update_project_notes").run({ project: "dev", max_agents: 1, provider: "mock", append_notes: "ok" }, lead);
    await tool("update_project_notes").run({ project: "prod", provider: "mock", max_agents: 2 }, lead);
    expect(resolveLink(await services.links.forBot(LEAD.id), "prod")).toMatchObject({ maxConcurrentAgents: 2, defaults: { provider: "mock" } });
    // A fleet admin may raise its own.
    await tool("link_projects").run({ projects: [{ ref: `${devLink.serverId}:${devLink.projectId}` }] }, builder);
    await tool("update_project_notes").run({ project: "dev", max_agents: 8 }, builder);
    expect(resolveLink(await services.links.forBot(BUILDER.id), "dev").maxConcurrentAgents).toBe(8);

    // Fleet Ops links the dev copy Shop Lead leads: read-only, even when it asks for more.
    const reply = await tool("link_projects").run({ projects: [{ ref: `${devLink.serverId}:${devLink.projectId}`, allow: ["dispatch", "manage"] }] }, ops);
    expect(reply).toContain("already led by Shop Lead, Bot Builder");
    expect(reply).toContain("read-only");
    expect((await services.links.forBot(OPS.id))[0]!.allow).toEqual([]);
    await expect(tool("delegate_task").run({ task: "x" }, ops)).rejects.toThrow("NOT_ALLOWED");
    const asked = await tool("link_projects").run({ projects: [{ ref: `${devLink.serverId}:${devLink.projectId}`, allow: ["dispatch"] }] }, ops);
    expect(asked).toContain("Only a fleet admin or the user can increase");
    expect((await services.links.forBot(OPS.id))[0]!.allow).toEqual([]);
    // The Builder (or the user, in the panel) can grant it.
    await tool("link_projects").run({ projects: [{ ref: `${devLink.serverId}:${devLink.projectId}`, allow: ["dispatch"] }], bot: "Fleet Ops" }, builder);
    expect((await services.links.forBot(OPS.id))[0]!.allow).toEqual(["dispatch"]);
  });

  it("re-linking keeps notes saved meanwhile instead of failing or overwriting them", async () => {
    const { services } = setup();
    const { link } = await linkedShop(services);
    const all = services.links.all.bind(services.links);
    services.links.all = async () => {
      const list = await all();
      services.links.all = all;
      // The bot saves notes (or the observer refreshes workspaces) right after link() read the links.
      await services.links.update(link.id, () => ({ notes: "saved meanwhile" }));
      return list;
    };
    const result = await services.link(LEAD, [{ ref: `${link.serverId}:${link.projectId}`, purpose: "development copy" }]);
    expect(result.errors).toEqual([]);
    expect(await services.links.get(link.id)).toMatchObject({ notes: "saved meanwhile", purpose: "development copy" });
  });

  it("doesn't bring back observer state of a project unlinked during a scan, and forgets orphans", async () => {
    const { services, dev } = setup();
    const { link } = await linkedShop(services);
    let release!: () => void;
    dev.listGate = new Promise((resolve) => { release = resolve; });
    const scan = services.observer.tick();
    await until(() => dev.listWaiting);
    await services.unlink(LEAD, link.id, true);
    dev.listGate = null;
    release();
    await scan;
    expect((await services.activity.read()).seen[link.id]).toBeUndefined();
    expect((await services.activity.forBot(LEAD.id)).filter((entry) => entry.linkId === link.id && entry.source === "direct")).toEqual([]);

    const orphan = { agents: {}, workspaces: [], messages: {} };
    await services.activity.change((state) => { state.seen.lnk_orphan000001 = orphan; });
    await services.observer.tick();
    expect(Object.keys((await services.activity.read()).seen)).toEqual([resolveLink(await services.links.forBot(LEAD.id), "prod").id]);
    // Also when no link is left at all.
    await services.unlink(LEAD, resolveLink(await services.links.forBot(LEAD.id), "prod").id, true);
    await services.activity.change((state) => { state.seen.lnk_orphan000002 = orphan; });
    await services.observer.tick();
    expect((await services.activity.read()).seen).toEqual({});
  });

  it("names an unknown host as such instead of calling it offline", async () => {
    const { builder } = callers();
    await expect(tool("create_project").run({ host: "nowhere", path: "/exists/x" }, builder)).rejects.toThrow("NO_HOST");
  });

  it("finds a host workspace by folder or project name, preferring a project's main checkout", () => {
    const ws = (id: string, name: string, dir: string, project: string, root: string) => ({ id, name, title: null, workspaceDirectory: dir, projectDisplayName: project, projectRootPath: root });
    const list = [
      ws("w1", "main", "/srv/billing", "billing", "/srv/billing"),
      ws("w2", "main", "/srv/pay-svc/", "payments", "/srv/pay-svc"),
      ws("w3", "fix-refund", "/wt/abc/fix-refund", "payments", "/srv/pay-svc"),
      ws("w4", "main", "/a/ops", "ops", "/a/ops"),
      ws("w5", "main", "/b/ops", "ops", "/b/ops"),
    ];
    expect(findHostWorkspace(list, "w3")?.id).toBe("w3");
    expect(findHostWorkspace(list, "fix-refund")?.id).toBe("w3");
    expect(findHostWorkspace(list, "/srv/billing")?.id).toBe("w1");
    expect(findHostWorkspace(list, "Billing")?.id).toBe("w1");
    expect(findHostWorkspace(list, "pay-svc")?.id).toBe("w2");
    // The project name counts only the main checkout, so the worktree doesn't make it ambiguous.
    expect(findHostWorkspace(list, "payments")?.id).toBe("w2");
    expect(() => findHostWorkspace(list, "ops")).toThrow("AMBIGUOUS");
    expect(() => findHostWorkspace(list, "main")).toThrow("AMBIGUOUS");
    expect(findHostWorkspace(list, "nothing")).toBeUndefined();
  });

  it("lets the builder start an agent in a host workspace named by its folder, and lists workspaces when none matches", async () => {
    const { builder, prod } = callers();
    const reply = await tool("delegate_task").run({ host: prod.label, workspace: "billing", task: "pwd" }, builder);
    expect(reply).toContain("Started an agent");
    expect([...prod.agents.values()].some((agent) => agent.workspaceId === "w-srv-c-billing-main")).toBe(true);
    const missing = tool("delegate_task").run({ host: prod.label, workspace: "payroll", task: "pwd" }, builder);
    await expect(missing).rejects.toThrow("NO_WORKSPACE");
    await expect(missing).rejects.toThrow("/opt/billing, id w-srv-c-billing-main");
  });

  it("releases the pending concurrency slot when create fails with key_conflict", async () => {
    const { lead, services, dev } = callers();
    const { link } = await linkedShop(services);
    await services.links.update(link.id, () => ({ maxConcurrentAgents: 1 }));
    dev.createError = Object.assign(new Error("agent_request_key_conflict"), { code: "agent_request_key_conflict" });
    await expect(tool("delegate_task").run({ project: "dev", task: "conflict", request_key: "dup-key" }, lead)).rejects.toThrow("REQUEST_KEY_CONFLICT");
    const [failed] = await services.dispatches.all();
    expect(failed).toMatchObject({ state: "failed", agentId: null });
    dev.createError = null;
    const retried = await tool("delegate_task").run({ project: "dev", task: "fresh", request_key: "new-key" }, lead);
    expect(retried).toContain("Started an agent");
  });

  it("treats returned wait timeouts as transient while still failing on a real agent error", async () => {
    const { lead, services, dev, world } = callers();
    await linkedShop(services);
    const pending = tool("delegate_task").run({ project: "dev", task: "slow-timeout", wait: true }, lead);
    await until(() => [...dev.agents.values()].some((agent) => agent.waiters.length > 0));
    const first = [...dev.agents.values()][0]!;
    first.waiters.shift()!({ status: "error", error: "Request timed out", lastMessage: null });
    const [row1] = await services.dispatches.all();
    expect(await pending).toContain("Its report will arrive");
    expect(await pending).toContain(row1!.id);
    expect((await services.dispatches.get(row1!.id))?.state).not.toBe("failed");
    dev.finish(first.id, "idle", "after timeout");
    await until(() => chatTexts(world, "after timeout").length === 1);
    expect(chatTexts(world, "state: failed")).toHaveLength(0);

    const secondPending = tool("delegate_task").run({ project: "dev", task: "real-error", request_key: "err-key", wait: true }, lead);
    await until(() => dev.agents.size === 2 && [...dev.agents.values()].some((agent) => agent.id !== first.id && agent.waiters.length > 0));
    const second = [...dev.agents.values()].find((agent) => agent.id !== first.id)!;
    second.status = "error";
    second.lastError = "Provider timed out";
    second.waiters.shift()!({ status: "error", error: "Provider timed out", lastMessage: null });
    expect(await secondPending).toContain("failed");
    const row2 = (await services.dispatches.all()).find((entry) => entry.agentId === second.id)!;
    expect(row2.state).toBe("failed");
  });

  it("keeps the dispatchId receipt and background tracking when inline wait throws DAEMON_REQUEST_TIMEOUT", async () => {
    const { lead, services, dev, world } = callers();
    await linkedShop(services);
    const originalApi = dev.api.bind(dev);
    let threw = false;
    dev.api = (w: FakeWorld) => {
      const api = originalApi(w) as { agents: { ref: (id: string) => { waitForFinish: (ms: number) => Promise<unknown> } } };
      const originalRef = api.agents.ref.bind(api.agents);
      api.agents.ref = (agentId: string) => {
        const ref = originalRef(agentId);
        const originalWait = ref.waitForFinish.bind(ref);
        return {
          ...ref,
          waitForFinish: (ms: number) => {
            if (!threw) {
              threw = true;
              return Promise.reject(Object.assign(new Error("Request timed out"), { code: "DAEMON_REQUEST_TIMEOUT" }));
            }
            return originalWait(ms);
          },
        };
      };
      return api;
    };
    services.hosts.reset();
    const reply = await tool("delegate_task").run({ project: "dev", task: "rpc-timeout", wait: true }, lead);
    const [row1] = await services.dispatches.all();
    expect(reply).toContain(row1!.id);
    expect(reply).toContain("Its report will arrive");
    dev.finish(row1!.agentId!, "idle", "done after rpc timeout");
    await services.watcher.tick();
    await until(() => chatTexts(world, "done after rpc timeout").length === 1);
  });

  it("reports a new error during a confirmed wake from done even before lastUserMessageAt changes", async () => {
    const { services, dev, world } = setup();
    const { target } = await linkedShop(services);
    const { row } = await startDispatch(services, { bot: LEAD, chatId: "chat-lead" }, target, { task: "run" });
    dev.finish(row.agentId!, "idle", "ok");
    await until(async () => (await services.dispatches.get(row.id))?.state === "done" && !services.watcher.watching);
    dev.delayWake = true;
    await messageDispatch(services, LEAD, row.id, "again");
    await until(() => !services.watcher.watching);
    const agent = dev.agents.get(row.agentId!)!;
    agent.status = "error";
    agent.lastError = "provider crash";
    await services.watcher.tick();
    const updated = await services.dispatches.get(row.id);
    expect(updated?.state).toBe("failed");
    expect(updated?.wake).toBeUndefined();
    expect(chatTexts(world, "state: failed")).toHaveLength(1);
  });

  it("drops archived workspaces without notes before live ones when create_workspace hits the 100-workspace cap", async () => {
    const { lead, services } = callers();
    await tool("link_projects").run({ query: "shop" }, lead);
    const link = resolveLink(await services.links.forBot(LEAD.id), "dev");
    const archived = Array.from({ length: 99 }, (_, index) => ({
      id: `arch-${index}`, name: `old-${index}`, directory: `/old/${index}`, branch: null, notes: "", firstSeenAt: now, lastSeenAt: now, archived: true,
    }));
    await services.links.update(link.id, (current) => ({
      workspaces: [{ ...current.workspaces[0]!, name: "main", notes: "keep main", archived: false }, ...archived],
    }));
    await tool("create_workspace").run({ project: "shop@dev", branch: "cap-test" }, lead);
    const updated = await services.links.get(link.id);
    expect(updated?.workspaces).toHaveLength(100);
    expect(updated?.workspaces.find((entry) => entry.name === "main")?.notes).toBe("keep main");
    expect(updated?.workspaces.some((entry) => entry.branch === "cap-test")).toBe(true);
  });

  it("does not block linking a manually created folder after a failed bootstrap when clone_url is omitted", async () => {
    const { builder, services, prod } = callers();
    const args = { host: "prod-1", path: "/manual/app", link_to: OPS.name };
    await tool("create_project").run({ ...args, bootstrap: true, clone_url: "https://example.com/a.git" }, builder);
    const row = (await services.dispatches.all())[0]!;
    prod.finish(row.agentId!, "error", "clone error");
    await until(async () => (await services.dispatches.get(row.id))?.state === "failed");
    prod.addProject("app", "/manual/app", null);
    expect(await tool("create_project").run(args, builder)).toContain("Linked it");
  });

  it("rejects control characters and newlines in create_project path and clone_url", async () => {
    const { builder } = callers();
    await expect(tool("create_project").run({ host: "prod-1", path: "/srv/app\nrm -rf /" }, builder)).rejects.toThrow("INVALID");
    await expect(tool("create_project").run({ host: "prod-1", path: "/srv/app", bootstrap: true, clone_url: "https://example.com/r.git\necho hi" }, builder)).rejects.toThrow("INVALID");
  });
});

describe("project ownership transactions", () => {
  it("grants only one ordinary bot write access when two link the same unowned copy at once", async () => {
    const { services } = setup();
    const copy = (await services.discover({ query: "shop" })).candidates[0]!;
    const ref = `${copy.serverId}:${copy.projectId}`;
    const results = await Promise.all([LEAD, OPS].map((bot) => services.link(bot, [{ ref }])));
    expect(results.flatMap((result) => result.errors)).toEqual([]);
    expect(results.map((result) => result.linked[0]!.allow.length).sort()).toEqual([0, 2]);
    expect(results.flatMap((result) => result.warnings)).toHaveLength(1);
  });

  it("checks the latest restrictions during removal and refuses ordinary force on active work", async () => {
    const { services } = setup();
    const copy = (await services.discover({ query: "shop" })).candidates[0]!;
    const { linked: [link] } = await services.link(LEAD, [{ ref: `${copy.serverId}:${copy.projectId}` }]);
    const all = services.dispatches.all.bind(services.dispatches);
    services.dispatches.all = async () => [row({ linkId: link!.id })];
    await expect(services.unlink(LEAD, link!.id, true)).rejects.toThrow("ACTIVE_AGENTS");
    services.dispatches.all = async () => {
      services.dispatches.all = all;
      await services.links.update(link!.id, () => ({ maxConcurrentAgents: 1 }));
      return [];
    };
    await expect(services.unlink(LEAD, link!.id)).rejects.toThrow("NOT_ALLOWED");
    expect(await services.links.get(link!.id)).toMatchObject({ maxConcurrentAgents: 1 });
  });

  it("keeps limits and pins through ordinary unlink attempts, including force, but allows the builder", async () => {
    const { services, host } = setup();
    const copy = (await services.discover({ query: "shop" })).candidates[0]!;
    const { linked: [link] } = await services.link(LEAD, [{ ref: `${copy.serverId}:${copy.projectId}` }]);
    const unlink = PROJECT_TOOLS.find((entry) => entry.name === "unlink_project")!;
    const caller = (bot: typeof LEAD) => ({ bot, agentId: "chat", host: Object.assign(Object.create(null), host, { requireRemote: () => services }) as never, relay: null as never });
    for (const [limit, provider, model] of [[1, null, null], [3, "mock", null], [3, null, "mock-1"]] as const) {
      const saved = await services.links.update(link!.id, () => ({ notes: "keep me", maxConcurrentAgents: limit, defaults: { provider, model, modeId: null } }));
      for (const force of [false, true]) {
        await expect(unlink.run({ project: link!.id, force }, caller(LEAD))).rejects.toThrow("NOT_ALLOWED");
        expect(await services.links.get(link!.id)).toEqual(saved);
      }
    }
    await unlink.run({ project: link!.id, bot: LEAD.id }, caller(BUILDER));
    expect(await services.links.get(link!.id)).toBeNull();
  });
});
