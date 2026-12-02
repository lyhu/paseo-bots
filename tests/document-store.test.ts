import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DocumentStore, readJsonDocument, writeJsonDocument } from "../server/document-store";

let directory: string;
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "paseo-document-store-")); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("document store", () => {
  it("serializes concurrent changes and lets a queued read see the last write", async () => {
    let state = { count: 0 };
    const saved: number[] = [];
    const changes: number[] = [];
    const store = new DocumentStore<{ count: number }>(
      async () => ({ ...state }),
      async (next) => { await wait(1); state = next; saved.push(next.count); },
      () => changes.push(1),
    );

    await Promise.all([
      store.change((next) => { next.count += 1; }),
      store.change((next) => { next.count += 1; }),
    ]);
    expect(state.count).toBe(2);
    expect(saved).toEqual([1, 2]);
    expect(changes).toHaveLength(2);
    expect(await store.readQueued((next) => next.count)).toBe(2);
  });

  it("keeps accepting changes after one work callback fails", async () => {
    let state = { count: 0 };
    const store = new DocumentStore<{ count: number }>(
      async () => ({ ...state }),
      async (next) => { state = next; },
    );

    await expect(store.change(() => { throw new Error("bad change"); })).rejects.toThrow("bad change");
    await store.change((next) => { next.count = 7; });
    expect(state.count).toBe(7);
  });
});

describe("json documents", () => {
  it("returns the empty value for a missing file and round-trips a written one", async () => {
    const path = join(directory, "missing.json");
    expect(await readJsonDocument(path, 1024, () => ({ ok: true }), () => ({ ok: false }))).toEqual({ ok: true });

    await writeJsonDocument(path, { value: 3 });
    const parsed = await readJsonDocument(path, 1024, () => ({ value: 0 }), (raw) => raw as { value: number });
    expect(parsed).toEqual({ value: 3 });
  });

  it("keeps a damaged file intact and reports the path", async () => {
    const path = join(directory, "damaged.json");
    await writeFile(path, "{not json", "utf8");
    await expect(readJsonDocument(path, 1024, () => null, (raw) => raw)).rejects.toThrow(`Couldn't parse ${path}`);
    expect(await readFile(path, "utf8")).toBe("{not json");
  });
});
