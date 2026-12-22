import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { pluginDataPath } from "./bot-home";
import { DocumentStore, readJsonDocument, writeJsonDocument } from "./document-store";

// A delegation's identity, remembered before it is dispatched. When a tool
// response is lost, a retry with the same key must check the host for this
// identity instead of sending a second request to the other bot.

const BindingSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  requesterBotId: z.string(),
  requesterAgentId: z.string(),
  targetBotId: z.string(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  agentId: z.string(),
  state: z.enum(["reserved", "dispatched", "failed"]),
  at: z.string(),
});
export type DelegationBinding = z.infer<typeof BindingSchema>;

export type Claim =
  | { kind: "new"; binding: DelegationBinding }
  | { kind: "existing"; binding: DelegationBinding }
  | { kind: "conflict"; binding: DelegationBinding };

const MAX_BINDINGS = 2_000;
const MAX_LEDGER_BYTES = 1024 * 1024;

function requestKeyHash(input: { requesterBotId: string; requesterAgentId: string; targetBotId: string; requestKey: string }): string {
  return createHash("sha256").update([input.requesterBotId, input.requesterAgentId, input.targetBotId, input.requestKey].join("\0")).digest("hex");
}

/** The ledger key for one requester's request to one bot. */
export function delegationKey(input: { requesterBotId: string; requesterAgentId: string; targetBotId: string; requestKey: string }): string {
  return requestKeyHash(input);
}

/** Stable message id for a follow-up sent with a request key, so a retried send is not a second message. */
export function followupMessageId(requesterBotId: string, requesterAgentId: string, targetBotId: string, requestKey: string): string {
  return `bots-followup-${requestKeyHash({ requesterBotId, requesterAgentId, targetBotId, requestKey }).slice(0, 40)}`;
}

function parseLedger(raw: unknown): Record<string, DelegationBinding> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The delegation ledger must be an object.");
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).flatMap(([key, value]) => {
    const parsed = BindingSchema.safeParse(value);
    return parsed.success ? [[key, parsed.data]] : [];
  }));
}

export class Delegations {
  private readonly store: DocumentStore<Record<string, DelegationBinding>>;

  constructor(private readonly path = join(pluginDataPath(), "delegations.json")) {
    this.store = new DocumentStore(
      () => readJsonDocument(this.path, MAX_LEDGER_BYTES, () => ({}), parseLedger),
      (records) => writeJsonDocument(this.path, records),
    );
  }

  /**
   * Reserves a request key before dispatching. An existing key with different
   * content is a conflict; the caller decides how to verify an existing one.
   */
  claim(input: { requesterBotId: string; requesterAgentId: string; targetBotId: string; requestKey: string; digest: string; agentId: string }): Promise<Claim> {
    const key = requestKeyHash(input);
    return this.store.change((records) => {
      const existing = records[key];
      if (existing) {
        if (existing.digest !== input.digest) return { kind: "conflict" as const, binding: existing };
        return { kind: "existing" as const, binding: existing };
      }
      const binding: DelegationBinding = {
        key,
        requesterBotId: input.requesterBotId,
        requesterAgentId: input.requesterAgentId,
        targetBotId: input.targetBotId,
        digest: input.digest,
        agentId: input.agentId,
        state: "reserved",
        at: new Date().toISOString(),
      };
      records[key] = binding;
      const all = Object.entries(records);
      if (all.length > MAX_BINDINGS) {
        for (const [oldKey] of all.sort((left, right) => Date.parse(left[1].at) - Date.parse(right[1].at)).slice(0, all.length - MAX_BINDINGS)) delete records[oldKey];
      }
      return { kind: "new" as const, binding };
    });
  }

  mark(key: string, state: DelegationBinding["state"]): Promise<void> {
    return this.store.change((records) => {
      const found = records[key];
      if (found) found.state = state;
    });
  }

  /** The saved binding for an exact key, for diagnostics. */
  get(key: string): Promise<DelegationBinding | null> {
    return this.store.readQueued((records) => records[key] ?? null);
  }
}
