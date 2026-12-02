import type { PluginServerContext } from "@getpaseo/plugin/server";
import { deleteSkill, importSkills, readSkill, writeSkill } from "../library";
import { skillDeleteRpc, skillImportRpc, skillReadRpc, skillWriteRpc } from "../../shared/rpc";

/** 共享 skill library 的增删改查，直接转发给 library 模块。 */
export function registerLibrary(server: PluginServerContext): void {
  server.handle(skillImportRpc, importSkills);
  server.handle(skillReadRpc, readSkill);
  server.handle(skillWriteRpc, writeSkill);
  server.handle(skillDeleteRpc, deleteSkill);
}
