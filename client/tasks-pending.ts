// 任务编排列表的纯函数：只做过滤与排序，不读取存储，也不依赖 React。
// 输入使用结构化最小字段，调用方直接传入 shared/tasks 里的 Task 与 Gate；
// 这样界面与测试共用同一套判定，且不把 RPC 细节带进纯逻辑。

const ATTENTION_STATUSES = new Set(["failed", "blocked", "waiting-gate"]);

/** 界面关注的 Task 字段；其余字段保持调用方的原始类型。 */
export interface AttentionTask {
  taskId: string;
  status: string;
  updatedAt: string | null;
}

/** 界面关注的 Gate 字段；其余字段保持调用方的原始类型。 */
export interface PendingGate {
  gateId: string;
  status: string;
  createdAt: string | null;
}

/** 返回毫秒时间；缺失或无法解析的时间排在最后。 */
function timeOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/** 新→旧；缺失时间排最后；完全相同时用 id 稳定排序。 */
function newestFirst(a: string | null | undefined, b: string | null | undefined): number {
  const at = timeOf(a);
  const bt = timeOf(b);
  if (at === bt) return 0;
  if (at === null) return 1;
  if (bt === null) return -1;
  return bt - at;
}

/**
 * 只保留需要用户关注的任务：失败、阻塞、等待决策。
 * 其余状态（排队、运行中、已完成等）由协调器自行推进，不该占据收件箱。
 */
export function attentionTasks<T extends AttentionTask>(tasks: readonly T[] | null | undefined): T[] {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter((task) => ATTENTION_STATUSES.has(task.status))
    .sort((a, b) => newestFirst(a.updatedAt, b.updatedAt) || a.taskId.localeCompare(b.taskId));
}

/**
 * 只保留仍待回答的 Gate；已回答、已过期、已取消的都不能再出现在列表里。
 * 最新的排最前，方便处理刚被问到的决策。
 */
export function pendingGates<T extends PendingGate>(gates: readonly T[] | null | undefined): T[] {
  if (!Array.isArray(gates)) return [];
  return gates
    .filter((gate) => gate.status === "pending")
    .sort((a, b) => newestFirst(a.createdAt, b.createdAt) || a.gateId.localeCompare(b.gateId));
}
