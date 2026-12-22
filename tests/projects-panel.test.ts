import { describe, expect, it, vi } from "vitest";
import { registerProjects } from "../server/registration/projects";
import { applyChanges, changeWarnings, describeChange, type Change } from "../shared/changes";
import { DispatchSchema, ProjectLinkSchema, type ProjectLink } from "../shared/projects";
import { projectsLinkRpc, projectsListRpc, projectsUnlinkRpc, projectsUpdateRpc, projectsVerifyRpc } from "../shared/rpc";
import { BOT_TEMPLATES } from "../shared/templates";
import { makeBot, NOW } from "./helpers";

describe("project roles in setup proposals", () => {
  it.each(["project-lead", "builder", "fleet-ops", "cluster-ops"])("keeps %s rules when adding the project description, but permits an explicit rewrite", (role) => {
    const context = { now: NOW, provider: "claude" };
    const created = applyChanges({ bots: [], history: [] }, [{ type: "create_bot", role, name: "Acme", instructions: "Acme dev and prod" }], context);
    const rules = BOT_TEMPLATES.find((template) => template.id === role)!.soul;
    expect(created.bots[0].soul).toBe(rules + "\n\nAcme dev and prod");
    const updated = applyChanges(created, [{ type: "update_bot", bot: "Acme", instructions: "Custom rules" }], context);
    expect(updated.bots[0].soul).toBe("Custom rules");
  });

  it("discloses grants from templates and explicit changes, respecting overrides", () => {
    const builder: Change = { type: "create_bot", role: "builder", name: "Builder" };
    expect(describeChange(builder)).toContain("fleet admin");
    expect(describeChange(builder)).toContain("contacts other bots freely");
    expect(changeWarnings([builder]).join(" ")).toMatch(/fleet admin/i);
    expect(changeWarnings([{ ...builder, role: "project-lead" }])).toEqual(["Builder may ask other bots without asking you."]);
    expect(changeWarnings([{ ...builder, fleet_admin: false, contact_bots: "ask" }])).toEqual([]);
    expect(changeWarnings([{ type: "update_bot", bot: "Ops", fleet_admin: true }]).join(" ")).toMatch(/fleet admin/i);
  });

  it("keeps instruction replacement for ordinary roles", () => {
    const created = applyChanges({ bots: [], history: [] }, [{ type: "create_bot", role: "assistant", name: "Assistant", instructions: "My own rules" }], { now: NOW, provider: "claude" });
    expect(created.bots[0].soul).toBe("My own rules");
  });
});

const link = ProjectLinkSchema.parse({ id: "lnk_12345678", botId: "bot-1", serverId: "host", projectId: "project", notes: "latest", createdAt: NOW, updatedAt: NOW });

function handlers(dispatches: unknown[] = [], unlink = vi.fn(), bot = makeBot(), extra: Record<string, unknown> = {}) {
  const calls = new Map<string, (input: unknown) => Promise<unknown>>();
  const server = { handle: ({ name }: { name: string }, handler: (input: unknown) => Promise<unknown>) => calls.set(name, handler) };
  const remote = {
    links: { forBot: () => [link], get: () => link, update: (_id: string, patch: (link: ProjectLink) => Partial<ProjectLink>) => ({ ...link, ...patch(link) }) },
    unlink,
    dispatches: { all: () => dispatches },
    activity: { forBot: () => [] },
    touch: vi.fn(),
    verify: vi.fn(async () => link),
    ...extra,
  };
  registerProjects(server as never, { host: { requireRemote: () => remote, bot: () => bot } as never, attach: vi.fn() });
  return calls;
}

describe("project panel RPCs", () => {
  it("never forwards force even if an old panel tries to unlink after an agent starts", async () => {
    const unlink = vi.fn().mockRejectedValue(new Error("Active agents"));
    const remove = handlers([], unlink).get(projectsUnlinkRpc.name)!;
    await expect(remove(projectsUnlinkRpc.input.parse({ id: link.id, force: true }))).rejects.toThrow("Active agents");
    expect(unlink).toHaveBeenCalledWith(expect.objectContaining({ id: link.botId }), link.id, false, { canGrant: true, source: "panel" });
  });

  it("checks only edited fields against their opening values inside the update", async () => {
    const update = handlers().get(projectsUpdateRpc.name)!;
    const expected = { env: "", notes: "old" };
    await expect(update(projectsUpdateRpc.input.parse({ id: link.id, patch: { env: "dev" }, expected }))).resolves.toMatchObject({ env: "dev", notes: "latest" });
    await expect(update(projectsUpdateRpc.input.parse({ id: link.id, patch: { notes: "my edits" }, expected }))).rejects.toThrow(/notes.*changed/i);
  });

  it("keeps active dispatches and orphan reports even after fifty later completions", async () => {
    const rows = Array.from({ length: 54 }, (_, i) => DispatchSchema.parse({
      id: "dsp_" + i.toString().padStart(16, "0"), botId: link.botId, idempotencyKey: "", digest: "", chatId: "chat", linkId: link.id,
      serverId: "host", workspaceId: "ws", agentId: "agent", title: "Work", state: i === 0 ? "running" : "done", createdAt: NOW, updatedAt: NOW,
      notices: i === 1 ? [{ messageId: "report", at: NOW, state: "done", sent: false, orphaned: true, text: "Result" }] : [],
    }));
    const list = handlers(rows).get(projectsListRpc.name)!;
    const result = projectsListRpc.output.parse(await list({ botId: link.botId }));
    expect(result.dispatches).toContainEqual(rows[0]);
    expect(result.dispatches).toContainEqual(rows[1]);
  });

  it("edits a link only for bots on this host, and saves limits and provider into the link's defaults", async () => {
    const remote = makeBot({ hostId: "other-host" });
    const calls = handlers([], vi.fn(), remote);
    await expect(calls.get(projectsListRpc.name)!(projectsListRpc.input.parse({ botId: link.botId }))).rejects.toThrow("bots on this host");
    await expect(calls.get(projectsUpdateRpc.name)!(projectsUpdateRpc.input.parse({ id: link.id, patch: { env: "dev" }, expected: { env: "" } }))).rejects.toThrow("bots on this host");
    await expect(calls.get(projectsVerifyRpc.name)!(projectsVerifyRpc.input.parse({ id: link.id }))).rejects.toThrow("bots on this host");
    const update = handlers().get(projectsUpdateRpc.name)!;
    const saved = await update(projectsUpdateRpc.input.parse({ id: link.id, patch: { maxConcurrentAgents: 2, provider: "codex", model: "" }, expected: { maxConcurrentAgents: 3, provider: null, model: null } }));
    expect(saved).toMatchObject({ maxConcurrentAgents: 2, defaults: { provider: "codex", model: null } });
    // The opening provider must match what's saved now.
    await expect(update(projectsUpdateRpc.input.parse({ id: link.id, patch: { provider: "claude" }, expected: { provider: "codex" } }))).rejects.toThrow(/provider.*changed/i);
  });

  it("saves default workspace and workspace notes with optimistic locking", async () => {
    const withWs = ProjectLinkSchema.parse({
      ...link,
      workspaces: [{ id: "ws-1", name: "main", directory: "/repo", branch: "main", notes: "old note", archived: false, firstSeenAt: NOW, lastSeenAt: NOW }],
    });
    const calls = handlers([], vi.fn(), makeBot(), {
      links: { forBot: () => [withWs], get: () => withWs, update: (_id: string, patch: (current: ProjectLink) => Partial<ProjectLink>) => ({ ...withWs, ...patch(withWs) }) },
    });
    const update = calls.get(projectsUpdateRpc.name)!;
    const saved = await update(projectsUpdateRpc.input.parse({
      id: withWs.id,
      patch: { defaultWorkspaceId: "ws-1", workspaceNotes: { "ws-1": "build here" } },
      expected: { defaultWorkspaceId: null, workspaceNotes: { "ws-1": "old note" } },
    }));
    expect(saved).toMatchObject({ defaultWorkspaceId: "ws-1", workspaces: [expect.objectContaining({ id: "ws-1", notes: "build here" })] });
    await expect(update(projectsUpdateRpc.input.parse({
      id: withWs.id,
      patch: { workspaceNotes: { "ws-1": "new" } },
      expected: { workspaceNotes: { "ws-1": "stale" } },
    }))).rejects.toThrow(/workspaceNotes.*changed/i);
  });

  it("links from the panel with the user's authority to grant", async () => {
    const linkFn = vi.fn(async () => ({ linked: [link], created: 1, errors: [], warnings: [] }));
    const calls = handlers([], vi.fn(), makeBot(), { link: linkFn });
    await expect(calls.get(projectsLinkRpc.name)!(projectsLinkRpc.input.parse({ botId: link.botId, refs: [{ ref: "host:project" }] }))).resolves.toEqual({ linked: [link], errors: [] });
    expect(linkFn).toHaveBeenCalledWith(expect.objectContaining({ id: "bot-1" }), [{ ref: "host:project" }], { canGrant: true, source: "panel" });
  });
});
