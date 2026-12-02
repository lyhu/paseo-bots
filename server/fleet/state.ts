import { join } from "node:path";
import { z } from "zod";
import { FleetStateSchema, type FleetBinding, type FleetState } from "../../shared/fleet";
import { pluginDataPath } from "../bot-home";
import { DocumentStore, readJsonDocument, writeJsonDocument } from "../document-store";

// Receipts from bootstrap runs: which real id a logical resource resolved to,
// and when it was last verified. A receipt is ordinary state, so it is written
// with an atomic replace and never holds a credential.

const EMPTY: FleetState = { version: 1, bindings: [] };
const FILE_LIMIT = 4 * 1024 * 1024;

export class FleetStateStore {
  private readonly document = new DocumentStore<FleetState>(
    () => this.readState(),
    (state) => writeJsonDocument(this.path, state),
  );

  constructor(private readonly path = join(pluginDataPath(), "fleet", "state.json")) {}

  private readState(): Promise<FleetState> {
    return readJsonDocument(this.path, FILE_LIMIT, () => ({ ...EMPTY, bindings: [] }), (raw) => {
      const parsed = FleetStateSchema.safeParse(raw);
      if (!parsed.success) throw new Error(`The fleet receipt file is not valid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
      return parsed.data;
    });
  }

  /** 只读：查询回执不会触发写入。 */
  read(): Promise<FleetState> {
    return this.document.read();
  }

  /** Saves one receipt, replacing any earlier receipt for the same logical resource. */
  put(binding: FleetBinding): Promise<void> {
    return this.document.change((state) => {
      state.bindings = [
        ...state.bindings.filter((entry) => !sameAddress(entry, binding)),
        binding,
      ];
    });
  }

  putMany(bindings: FleetBinding[]): Promise<void> {
    if (bindings.length === 0) return Promise.resolve();
    return this.document.change((state) => {
      const keys = new Set(bindings.map(addressKey));
      state.bindings = [...state.bindings.filter((entry) => !keys.has(addressKey(entry))), ...bindings];
    });
  }

  /** A receipt for one resource, if it was recorded. Read-only. */
  find(address: { projectKey: string; environment: string; serverId: string; kind: FleetBinding["kind"]; key: string }): Promise<FleetBinding | null> {
    return this.document.readQueued((state) => state.bindings.find((entry) => matches(entry, address)) ?? null);
  }

  /** All receipts. Read-only. */
  snapshot(): Promise<FleetBinding[]> {
    return this.document.readQueued((state) => [...state.bindings]);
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
