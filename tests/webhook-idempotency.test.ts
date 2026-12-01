import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Routine } from "../shared/bot";
import { fakeHost, makeBot } from "./helpers";

function routine(patch: Partial<Routine> = {}): Routine {
  return { id: "rt-h", name: "Hook", prompt: "Handle the event.", enabled: true, schedule: { kind: "webhook" }, resultsChatId: null, createdAt: new Date().toISOString(), ...patch };
}

describe("webhook idempotency", () => {
  let home: string;
  beforeAll(async () => {
    const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
    home = await mkdtemp(join(temporary, "paseo-bots-idem-"));
    process.env.PASEO_HOME = home;
  });
  afterAll(async () => {
    delete process.env.PASEO_HOME;
    await rm(home, { recursive: true, force: true });
  });

  async function setup() {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const host = fakeHost([makeBot({ id: "bot-h", routines: [routine()] })]);
    host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle", archivedAt: null } }), timeline: { append: async () => {} } }) } } as never);
    const scheduler = new RoutineScheduler(host, new Relay(host, []), { autoStart: false });
    let started = 0;
    (scheduler as unknown as { newChat: (...args: unknown[]) => Promise<string> }).newChat = async () => `chat-${++started}`;
    const { url } = await scheduler.webhookUrl("rt-h");
    const post = (body: string, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "content-type": "text/plain", ...headers }, body });
    return { scheduler, post, started: () => started };
  }

  it("starts one run for the same source, key and body, and answers the retry with it", async () => {
    const { scheduler, post, started } = await setup();
    const first = await post("order 42", { "idempotency-key": "evt-1", "x-webhook-source": "stripe" });
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { status: string; chat: string };
    const second = await post("order 42", { "idempotency-key": "evt-1", "x-webhook-source": "stripe" });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ status: firstBody.status, replayed: true, chat: firstBody.chat });
    expect(started()).toBe(1);
    expect((await scheduler.status()).routines["rt-h"]!.runs).toHaveLength(1);
  });

  it("rejects the same key with different content and starts nothing new", async () => {
    const { post, started } = await setup();
    expect((await post("order 42", { "idempotency-key": "evt-2" })).status).toBe(202);
    const conflict = await post("order 43", { "idempotency-key": "evt-2" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "idempotency-conflict" });
    expect(started()).toBe(1);
  });

  it("treats a different key with the same body as a separate request", async () => {
    const { post, started } = await setup();
    expect((await post("order 42", { "idempotency-key": "evt-3" })).status).toBe(202);
    expect((await post("order 42", { "idempotency-key": "evt-4" })).status).toBe(202);
    expect(started()).toBe(2);
  });

  it("keeps accepting callers that send no key", async () => {
    const { post, started } = await setup();
    expect((await post("order 42")).status).toBe(202);
    expect((await post("order 42")).status).toBe(202);
    expect(started()).toBe(2);
  });

  it("starts one run when the same key arrives twice at once", async () => {
    const { post, started } = await setup();
    const [left, right] = await Promise.all([
      post("order 42", { "idempotency-key": "evt-5" }),
      post("order 42", { "idempotency-key": "evt-5" }),
    ]);
    expect([left.status, right.status].sort()).toEqual([200, 202]);
    expect(started()).toBe(1);
  });

  it("rejects an empty key instead of silently ignoring it", async () => {
    const { post, started } = await setup();
    expect((await post("order 42", { "idempotency-key": "  " })).status).toBe(400);
    expect(started()).toBe(0);
  });
});
