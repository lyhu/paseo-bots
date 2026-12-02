import type { PaseoApi } from "../paseo";

// Paseo 只在 RPC handler 与 lifecycle hook 里把 API 交给插件。server 自己持有的 SDK 连接
// 在没有 app 打开时提供初始 API，插件会话在首次使用时接管。这里只记录当前连接与失败原因。

export type PaseoListener = (paseo: PaseoApi) => void;

export class PaseoConnection {
  private api: PaseoApi | null = null;
  private readonly listeners = new Set<PaseoListener>();
  private borrowed = false;
  bootstrapError: string | null = null;

  attach(paseo: PaseoApi, fallback = false): void {
    if (fallback && this.borrowed) return;
    this.borrowed ||= !fallback;
    this.bootstrapError = null;
    if (this.api === paseo) return;
    this.api = paseo;
    for (const listener of this.listeners) listener(paseo);
  }

  onAttach(listener: PaseoListener): () => void {
    this.listeners.add(listener);
    if (this.api) listener(this.api);
    return () => { this.listeners.delete(listener); };
  }

  /** 是否已经拿到插件会话提供的 API（而不是 server 自建的 fallback 连接）。 */
  get hasPluginApi(): boolean { return this.borrowed; }

  get paseo(): PaseoApi | null {
    return this.api;
  }

  /** 当前 Paseo API；未连接时抛出 agent 能展示的错误（bootstrap 失败原因优先）。 */
  requirePaseo(): PaseoApi {
    if (!this.api) throw new Error(this.bootstrapError ?? "Paseo is still connecting. Try again shortly.");
    return this.api;
  }
}
