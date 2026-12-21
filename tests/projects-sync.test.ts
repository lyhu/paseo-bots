import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteServices } from "../server/remote";
import { resolveWorkspace } from "../server/remote/dispatch";
import { mergeWorkspaces } from "../server/remote/observer";
import { DispatchStore } from "../server/remote/stores";
import { withReport } from "../server/remote/states";
import { DISPATCHED_BY_LABEL, DispatchSchema } from "../shared/projects";
import { redactSecrets } from "../shared/activity";
import { fakeHost, makeBot } from "./helpers";

let home: string;
let remote: RemoteServices;
const bot = makeBot();
const ref = "srv:shop";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "projects-sync-"));
  vi.stubEnv("PASEO_HOME", home);
});
afterEach(async () => {
  await remote?.stop();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function setup() {
  const host = fakeHost([bot]);
  const human = { id: "human", status: "idle", workspaceId: "main", lastUserMessageAt: "2026-01-01T00:00:00Z" };
  const other = { ...human, id: "another", labels: { [DISPATCHED_BY_LABEL]: "bot-2" } };
  const list = vi.fn(async ({ page }: { page: { cursor?: string } }) => ({
    entries: page.cursor ? [{ agent: human }] : [{ agent: other }],
    pageInfo: { hasMore: !page.cursor, nextCursor: page.cursor ? null : "next" },
  }));
  host.attach({
    hosts: { list: async () => ({ self: { serverId: "srv", label: "dev" }, hosts: [] }) },
    projects: { list: async () => ({ projects: [{ projectId: "shop", projectRootPath: "/shop" }] }) },
    workspaces: { list: async ({ page }: { page?: { cursor?: string } }) => ({
      entries: [{ id: page?.cursor ? "main" : "duplicate", projectId: "shop", name: "shop-main" }],
      pageInfo: { hasMore: !page?.cursor, nextCursor: page?.cursor ? null : "second" },
    }) },
    agents: { list, ref: () => ({ timeline: { refetch: async () => ({ entries: [
      { item: { type: "user_message", text: "check" } },
      { item: { type: "assistant_message", text: "fixed" } },
    ] }) } }) },
  } as never);
  remote = new RemoteServices(host);
  return { host, human, other, list };
}

it("distinguishes panel links and removals from fleet-admin bot operations with the same grants", async () => {
  setup();
  for (const source of ["panel", "bot"] as const) {
    const actor = { canGrant: true, ...(source === "panel" ? { source } : {}) };
    const { linked: [link] } = await remote.link(bot, [{ ref }], actor);
    await remote.unlink(bot, link!.id, false, actor);
    expect((await remote.activity.forBot(bot.id)).slice(-2)).toMatchObject([{ kind: "linked", source }, { kind: "unlinked", source }]);
  }
});

it("finds an existing chat's fast next turn on page two exactly once, ignoring other bots", async () => {
  const { human, other } = setup();
  await remote.link(bot, [{ ref }]);
  human.lastUserMessageAt = other.lastUserMessageAt = new Date().toISOString();
  other.id = "another-dispatch";
  await remote.observer.tick();
  await remote.observer.tick();
  const direct = (await remote.activity.forBot(bot.id)).filter((entry) => entry.source === "direct");
  expect(direct).toMatchObject([{ agentId: "human", kind: "agent_finished", summary: "fixed" }]);
});

it("keeps work performed after a failed baseline, without importing earlier history", async () => {
  const { human, list } = setup();
  list.mockRejectedValueOnce(new Error("temporarily unavailable"));
  const result = await remote.link(bot, [{ ref }]);
  expect(result.linked).toHaveLength(1);
  expect(result.errors.join(" ")).toContain("baseline");
  human.lastUserMessageAt = new Date(Date.now() + 500).toISOString();
  await remote.observer.tick();
  expect((await remote.activity.forBot(bot.id)).map((item) => item.kind)).toEqual(["linked", "agent_finished"]);
});

it("preserves a restricted link on re-link and requires an explicit admin grant", async () => {
  setup();
  const { linked: [link] } = await remote.link(bot, [{ ref, allow: [] }]);
  const request = { ref, allow: ["dispatch" as const] };
  expect((await remote.link(bot, [request])).errors).toHaveLength(1);
  expect((await remote.links.get(link.id))?.allow).toEqual([]);
  expect((await remote.link(bot, [request], { canGrant: true })).linked[0]?.allow).toEqual(["dispatch"]);
});

it("prunes the last bot on a ready settings update, never on unreadable settings", async () => {
  const { host } = setup();
  let notify!: (state: unknown) => void;
  const off = vi.fn();
  host.settings.subscribe = vi.fn((listener) => { notify = listener as typeof notify; return off; });
  await remote.link(bot, [{ ref }]);
  remote.start();
  notify({ status: "invalid" });
  expect(await remote.links.all()).toHaveLength(1);
  notify({ status: "ready", values: { bots: [] } });
  await vi.waitFor(async () => {
    expect(await remote.links.all()).toHaveLength(0);
    expect((await remote.activity.read()).seen).toEqual({});
  });
  await remote.stop();
  expect(off).toHaveBeenCalledOnce();
});

it("can read and re-save an oversized legacy ledger, retaining active and unsent rows", async () => {
  const path = join(home, "ledger.json");
  const store = new DispatchStore(path);
  const now = new Date().toISOString();
  const rows = Array.from({ length: 350 }, (_, i) => {
    const row = DispatchSchema.parse({
      id: "dsp_" + String(i).padStart(16, "0"), idempotencyKey: "key", digest: "d", botId: bot.id, chatId: "chat",
      linkId: null, serverId: "srv", workspaceId: "main", agentId: String(i), title: "test", state: i === 0 ? "running" : "done",
      lastReply: "文".repeat(4000), createdAt: now, updatedAt: i === 1 ? "2020-01-01" : now,
    });
    return i === 0 ? row : withReport(row, "state", now, i !== 1);
  });
  await writeFile(path, JSON.stringify({ version: 1, dispatches: rows }, null, 2));
  expect((await stat(path)).size).toBeGreaterThan(8 * 1024 ** 2);
  await store.change(() => {});
  expect((await stat(path)).size).toBeLessThanOrEqual(8 * 1024 ** 2);
  const kept = await store.all();
  expect(kept.slice(0, 2)).toEqual(rows.slice(0, 2));
  expect(kept.at(-1)).toEqual(rows.at(-1));
});

it("redacts credentials in remote URLs and query parameters", () => {
  expect(redactSecrets('password="a long secret"')).toBe("password=[redacted]");
  expect(redactSecrets("https://user:private@host/shop?password=secret&env=dev")).toBe("https://[redacted]@host/shop?password=[redacted]&env=dev");
});

it("upgrades a status-only observer snapshot without replaying historical replies", async () => {
  const { human } = setup();
  const { linked: [link] } = await remote.link(bot, [{ ref }]);
  await remote.activity.change((state) => { delete state.seen[link.id].messages; });
  await remote.observer.tick();
  expect((await remote.activity.forBot(bot.id)).map((entry) => entry.kind)).toEqual(["linked"]);
  human.lastUserMessageAt = "2026-01-02T00:00:00Z";
  await remote.observer.tick();
  expect((await remote.activity.forBot(bot.id)).map((entry) => entry.kind)).toEqual(["linked", "agent_finished"]);
});

it("keeps the last readable activity document if a write would exceed the read limit", async () => {
  setup();
  await remote.link(bot, [{ ref }]);
  const saved = await remote.activity.read();
  await expect(remote.activity.change((state) => {
    state.seen.large = { agents: {}, workspaces: ["文".repeat(3_000_000)] };
  })).rejects.toThrow(/limit/);
  expect(await remote.activity.read()).toEqual(saved);
});

it("prioritizes live workspaces and notes when archiving a full list", () => {
  const now = new Date().toISOString();
  const known = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), name: String(i), branch: null, directory: null, notes: i === 0 ? "release" : "",
    firstSeenAt: now, lastSeenAt: now, archived: false,
  }));
  const merged = mergeWorkspaces(known, [{ ...known[1], id: "live" }], now);
  expect(merged).toHaveLength(100);
  expect(merged).toContainEqual(expect.objectContaining({ id: "0", notes: "release", archived: true }));
  expect(merged).toContainEqual(expect.objectContaining({ id: "live", archived: false }));
});

it("checks all workspace pages before selecting a name or an exact id", async () => {
  const { host } = setup();
  const { linked: [link] } = await remote.link(bot, [{ ref }]);
  expect(link.workspaces.map((workspace) => workspace.id)).toEqual(["duplicate", "main"]);
  await expect(resolveWorkspace(host.requirePaseo(), link, "shop-main", false)).rejects.toThrow("AMBIGUOUS");
  await expect(resolveWorkspace(host.requirePaseo(), link, "main", false)).resolves.toMatchObject({ id: "main" });
});

it("reports partial success when the link was saved but the log failed", async () => {
  setup();
  vi.spyOn(remote.activity, "add").mockRejectedValueOnce(new Error("storage full"));
  const result = await remote.link(bot, [{ ref }]);
  expect(result.created).toBe(1);
  expect(result.linked).toEqual(await remote.links.forBot(bot.id));
  expect(result.errors.join(" ")).toContain("linked, but the activity log could not be saved");
});
