import type { RoutineService } from "../routine-service";

// scoped routine 工具借用 host 的 scheduler；它们绝不自己创建 timer。这里只保存
// 当前挂载的 service，detach 时不会误删后来者的替换实例。

export class RoutineRegistry {
  private service: RoutineService | null = null;

  attach(service: RoutineService): () => void {
    this.service = service;
    return () => { if (this.service === service) this.service = null; };
  }

  require(): RoutineService {
    if (!this.service) throw new Error("The routine scheduler is not available. Reopen the Bots plugin and try again.");
    return this.service;
  }
}
