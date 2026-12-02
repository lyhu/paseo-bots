import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { MemoryJournal } from "../journal";
import { deleteLogDay, listLogDays, listMemory, readLogDay, readMemory } from "../memory";
import {
  memoryDeleteRpc,
  memoryJournalRpc,
  memoryListRpc,
  memoryLogDeleteRpc,
  memoryLogRpc,
  memoryReadRpc,
  memoryUndoRpc,
  memoryWriteRpc,
} from "../../shared/rpc";

export interface MemoryRegistrationDeps {
  journal: MemoryJournal;
}

/** memory 文件的读写走 journal，日志按天读取；投影形状留在本模块。 */
export function registerMemory(server: PluginServerContext, { journal }: MemoryRegistrationDeps): void {
  server.handle(memoryListRpc, ({ botId }) => listMemory(botId));
  server.handle(memoryReadRpc, ({ botId, name }) => readMemory(botId, name));
  server.handle(memoryWriteRpc, async ({ botId, name, text, expectedRevision }) => {
    await journal.write(botId, name, text, "app", expectedRevision);
    return { ok: true };
  });
  server.handle(memoryDeleteRpc, async ({ botId, name, expectedRevision }) => {
    await journal.write(botId, name, null, "app", expectedRevision);
    return { ok: true };
  });
  // 只有新建条目或写入前存在旧内容时才能撤销。
  server.handle(memoryJournalRpc, async ({ botId }) => ({
    entries: (await journal.list(botId)).map(({ before, ...entry }) => ({ ...entry, canUndo: entry.kind === "created" || before !== null })),
  }));
  server.handle(memoryUndoRpc, async ({ botId, id }) => {
    await journal.undo(botId, id);
    return { ok: true };
  });
  // 日志列表与当天正文合并成一个响应；未指定 day 时正文为 null。
  server.handle(memoryLogRpc, async ({ botId, day }) => ({ ...(await listLogDays(botId)), text: day ? (await readLogDay(botId, day)).text : null }));
  server.handle(memoryLogDeleteRpc, ({ botId, day }) => deleteLogDay(botId, day));
}
