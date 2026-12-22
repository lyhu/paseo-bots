import type { BotsHost } from "../host";
import type { PaseoApi } from "../paseo";

// Every call to another host goes through here: which hosts exist and are
// online, a cached client per host, and one place that tells a host going away
// from this plugin's own connection closing (spike E2/E6/E7, K9, F6).

export type RemoteErrorKind =
  | "host_offline" // the other host disconnected or isn't online
  | "local_disconnected" // this plugin's own connection to its daemon closed
  | "transport" // a cached host channel went stale; drop it and retry
  | "outcome_unknown" // sent, but whether it happened is unknown
  | "key_conflict" // an idempotency key reused with other content
  | "not_found"
  | "other";

export interface HostEntry {
  serverId: string;
  label: string;
  self: boolean;
  status: string;
  error: string | null;
}

/** A tool error with a stable code the model can act on. */
export class RemoteError extends Error {
  constructor(readonly code: string, message: string) {
    super(`[${code}] ${message}`);
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function isTransientRemoteError(kind: RemoteErrorKind): boolean {
  return kind === "outcome_unknown" || kind === "transport" || kind === "host_offline" || kind === "local_disconnected";
}

export function classifyRemoteError(error: unknown): RemoteErrorKind {
  if (error instanceof RemoteError && error.code === "HOST_OFFLINE") return "host_offline";
  const text = message(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "agent_request_key_conflict" || /agent_request_key_conflict/.test(text)) return "key_conflict";
  if (code === "agent_request_outcome_unknown" || code === "DAEMON_REQUEST_TIMEOUT" || /outcome_unknown/i.test(text)) return "outcome_unknown";
  // The host answered with an error (DaemonRpcError): a definite refusal even when its text says
  // "timeout" (a provider that timed out starting). Only a missing answer leaves the outcome unknown.
  const answered = (error as { name?: unknown } | null)?.name === "DaemonRpcError";
  if (!answered && /timed? ?out|timeout/i.test(text)) return "outcome_unknown";
  if (/daemon client closed/i.test(text)) return "local_disconnected";
  if (/transport not connected|econnreset|econnrefused|epipe|socket hang up|connection reset|connection closed/i.test(text)) return "transport";
  if (/\bhost\b.*\b(disconnected|offline|not online|unreachable)\b|paseo host is disconnected|no route to host|host .* not found/i.test(text)) return "host_offline";
  if (/not found|no such|unknown agent/i.test(text)) return "not_found";
  return "other";
}

export class RemoteHosts {
  private readonly clients = new Map<string, Promise<PaseoApi>>();
  private self: { serverId: string; label: string } | null = null;
  private readonly detach: () => void;

  constructor(private readonly host: Pick<BotsHost, "requirePaseo" | "onAttach">) {
    // A borrowed API replacing the fallback (or the reverse) invalidates every derived client.
    this.detach = host.onAttach(() => this.reset());
  }

  dispose(): void {
    this.detach();
    this.reset();
  }

  reset(): void {
    this.clients.clear();
  }

  drop(serverId: string): void {
    this.clients.delete(serverId);
  }

  async selfInfo(): Promise<{ serverId: string; label: string }> {
    if (!this.self) {
      const directory = await this.host.requirePaseo().hosts.list();
      if (!directory?.self?.serverId) throw new Error("Paseo didn't report this host's server id.");
      this.self = { serverId: directory.self.serverId, label: directory.self.label || "this host" };
    }
    return this.self;
  }

  async selfServerId(): Promise<string> {
    return (await this.selfInfo()).serverId;
  }

  /** This host first, then every registered host with its status. */
  async list(): Promise<HostEntry[]> {
    const directory = await this.host.requirePaseo().hosts.list();
    this.self = { serverId: directory.self.serverId, label: directory.self.label || "this host" };
    const entries: HostEntry[] = [{ serverId: directory.self.serverId, label: this.self.label, self: true, status: "online", error: null }];
    for (const entry of directory.hosts) {
      if (entry.serverId === directory.self.serverId) continue;
      // Before the first handshake only the registration id is available for offline diagnostics.
      const serverId = entry.serverId ?? entry.registrationId;
      entries.push({ serverId, label: entry.label || entry.targetDescription || serverId, self: false, status: entry.enabled ? entry.status : "disabled", error: entry.error?.message ?? null });
    }
    return entries;
  }

  async entry(serverId: string): Promise<HostEntry | null> {
    return (await this.list()).find((entry) => entry.serverId === serverId) ?? null;
  }

  /** The API for a host: this plugin's own for this host, a cached host client for others. */
  async api(serverId: string): Promise<PaseoApi> {
    const paseo = this.host.requirePaseo();
    if (serverId === (await this.selfServerId())) return paseo;
    let client = this.clients.get(serverId);
    if (!client) {
      client = paseo.hosts.client(serverId) as Promise<PaseoApi>;
      client.catch(() => this.clients.delete(serverId));
      this.clients.set(serverId, client);
    }
    return client;
  }

  /** Runs work against an online host; a stale channel is dropped so the next call reconnects. */
  async use<T>(serverId: string, work: (api: PaseoApi) => Promise<T>, options: { checkOnline?: boolean } = {}): Promise<T> {
    if (options.checkOnline !== false) {
      const entry = await this.entry(serverId);
      if (!entry) throw new RemoteError("HOST_OFFLINE", `Host ${serverId} isn't registered on this Paseo. Add it with "paseo host add" on this machine.`);
      if (entry.status !== "online") throw new RemoteError("HOST_OFFLINE", `Host ${entry.label} is ${entry.status}${entry.error ? ` (${entry.error})` : ""}.`);
    }
    try {
      return await work(await this.api(serverId));
    } catch (error) {
      const kind = classifyRemoteError(error);
      if (kind === "transport" || kind === "host_offline") this.drop(serverId);
      throw error;
    }
  }
}
