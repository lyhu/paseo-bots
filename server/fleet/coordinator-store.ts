import { join } from "node:path";
import { CoordinatorStateSchema, type Incident, type OutboxEntry, type CoordinatorState } from "../../shared/incident";
import { pluginDataPath } from "../bot-home";
import { atomicWrite, readRegularText } from "../files";

// Incidents and the actions still owed are one document, replaced atomically:
// a transition and its outbox entry are always saved together, so a restart
// cannot remember the new stage but forget the release it was about to send.

const EMPTY: CoordinatorState = { version: 1, incidents: [], outbox: [], jobSuccess: {} };

export class CoordinatorStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path = join(pluginDataPath(), "fleet", "coordinator.json")) {}

  async read(): Promise<CoordinatorState> {
    const text = await readRegularText(this.path, 16 * 1024 * 1024);
    if (text === null) return { ...EMPTY, incidents: [], outbox: [], jobSuccess: {} };
    const parsed = CoordinatorStateSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error(`The incident store is not valid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
    return parsed.data;
  }

  /** One change at a time; the callback mutates the state it is given. */
  change<T>(work: (state: CoordinatorState) => T | Promise<T>): Promise<T> {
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

  incidents(): Promise<Incident[]> {
    return this.change((state) => [...state.incidents]);
  }

  incident(id: string): Promise<Incident | null> {
    return this.change((state) => state.incidents.find((entry) => entry.id === id) ?? null);
  }

  pendingOutbox(): Promise<OutboxEntry[]> {
    return this.change((state) => state.outbox.filter((entry) => entry.status === "pending"));
  }
}
