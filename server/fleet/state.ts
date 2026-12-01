import { join } from "node:path";
import { z } from "zod";
import { FleetStateSchema, type FleetBinding, type FleetState } from "../../shared/fleet";
import { pluginDataPath } from "../bot-home";
import { atomicWrite, readRegularText } from "../files";

// Receipts from bootstrap runs: which real id a logical resource resolved to,
// what it was asked to be, and when it was last verified. A receipt is ordinary
// state, so it is written with an atomic replace and never holds a credential.

const EMPTY: FleetState = { version: 1, bindings: [] };

export class FleetStateStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path = join(pluginDataPath(), "fleet", "state.json")) {}

  async read(): Promise<FleetState> {
    const text = await readRegularText(this.path, 4 * 1024 * 1024);
    if (text === null) return { ...EMPTY, bindings: [] };
    const parsed = FleetStateSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error(`The fleet receipt file is not valid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
    return parsed.data;
  }

  private change<T>(work: (state: FleetState) => T | Promise<T>): Promise<T> {
    const run = async () => {
      const state = await this.read();
      const result = await work(state);
      await atomicWrite(this.path, JSON.stringify(state, null, 2));
      return result;
    };
    const next = this.queue.then(run);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Saves one receipt, replacing any earlier receipt for the same logical resource. */
  put(binding: FleetBinding): Promise<void> {
    return this.change((state) => {
      state.bindings = [
        ...state.bindings.filter((entry) => !sameAddress(entry, binding)),
        binding,
      ];
    });
  }

  putMany(bindings: FleetBinding[]): Promise<void> {
    if (bindings.length === 0) return Promise.resolve();
    return this.change((state) => {
      const keys = new Set(bindings.map(addressKey));
      state.bindings = [...state.bindings.filter((entry) => !keys.has(addressKey(entry))), ...bindings];
    });
  }

  /** A receipt for one resource, if it was recorded. */
  find(address: { projectKey: string; environment: string; serverId: string; kind: FleetBinding["kind"]; key: string }): Promise<FleetBinding | null> {
    return this.change((state) => state.bindings.find((entry) => matches(entry, address)) ?? null);
  }

  snapshot(): Promise<FleetBinding[]> {
    return this.change((state) => [...state.bindings]);
  }
}

function addressKey(entry: { projectKey: string; environment: string; serverId: string; kind: string; key: string }): string {
  return [entry.projectKey, entry.environment, entry.serverId, entry.kind, entry.key].join("\0");
}

function sameAddress(left: { projectKey: string; environment: string; serverId: string; kind: string; key: string }, right: { projectKey: string; environment: string; serverId: string; kind: string; key: string }): boolean {
  return addressKey(left) === addressKey(right);
}

function matches(entry: FleetBinding, address: { projectKey: string; environment: string; serverId: string; kind: string; key: string }): boolean {
  return sameAddress(entry, address);
}

/** The schema version written alongside receipts, for a future migration. */
export const FLEET_STATE_VERSION = z.literal(1);
