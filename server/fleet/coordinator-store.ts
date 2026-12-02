import { join } from "node:path";
import { CoordinatorStateSchema, type Incident, type OutboxEntry, type CoordinatorState } from "../../shared/incident";
import { pluginDataPath } from "../bot-home";
import { DocumentStore, readJsonDocument, writeJsonDocument } from "../document-store";

// Incidents and the actions still owed are one document, replaced atomically:
// a transition and its outbox entry are always saved together, so a restart
// cannot remember the new stage but forget the release it was about to send.

const EMPTY: CoordinatorState = { version: 1, incidents: [], outbox: [], jobSuccess: {} };
const FILE_LIMIT = 16 * 1024 * 1024;

export class CoordinatorStore {
  private readonly document = new DocumentStore<CoordinatorState>(
    () => this.readState(),
    (state) => writeJsonDocument(this.path, state),
  );

  constructor(private readonly path = join(pluginDataPath(), "fleet", "coordinator.json")) {}

  private readState(): Promise<CoordinatorState> {
    return readJsonDocument(this.path, FILE_LIMIT, () => ({ ...EMPTY, incidents: [], outbox: [], jobSuccess: {} }), (raw) => {
      const parsed = CoordinatorStateSchema.safeParse(raw);
      if (!parsed.success) throw new Error(`The incident store is not valid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
      return parsed.data;
    });
  }

  /** 只读：读取不会触发写入。 */
  read(): Promise<CoordinatorState> {
    return this.document.read();
  }

  /** One change at a time; the callback mutates the state it is given. */
  change<T>(work: (state: CoordinatorState) => T | Promise<T>): Promise<T> {
    return this.document.change(work);
  }

  /** 只读：当前事件列表。 */
  incidents(): Promise<Incident[]> {
    return this.document.readQueued((state) => [...state.incidents]);
  }

  /** 只读：按 id 查一个事件。 */
  incident(id: string): Promise<Incident | null> {
    return this.document.readQueued((state) => state.incidents.find((entry) => entry.id === id) ?? null);
  }

  /** 只读：仍在等待投递的 outbox。 */
  pendingOutbox(): Promise<OutboxEntry[]> {
    return this.document.readQueued((state) => state.outbox.filter((entry) => entry.status === "pending"));
  }
}
