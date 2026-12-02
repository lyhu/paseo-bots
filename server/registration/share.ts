import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { Library } from "../../shared/bot";
import { exportBot, exportTeam, importBot, importTeam } from "../share";
import { saveUpload } from "../uploads";
import { exportBotRpc, exportTeamRpc, importBotRpc, importTeamRpc, uploadRpc } from "../../shared/rpc";

export interface ShareRegistrationDeps {
  library: () => Promise<Library>;
}

/** bot/team 的导出导入与附件上传；导出需要当前 library。 */
export function registerShare(server: PluginServerContext, { library }: ShareRegistrationDeps): void {
  server.handle(exportBotRpc, async (input) => exportBot(input, await library()));
  server.handle(importBotRpc, importBot);
  server.handle(exportTeamRpc, async (input) => exportTeam(input, await library()));
  server.handle(importTeamRpc, importTeam);
  server.handle(uploadRpc, saveUpload);
}
