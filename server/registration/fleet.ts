import type { PluginServerContext } from "@getpaseo/plugin/server";
import { applyFleetRequest, planFleetRequest } from "../fleet/service";
import { fleetApplyRpc, fleetPlanRpc } from "../../shared/rpc";

/** fleet manifest 的规划与应用，纯请求转发。 */
export function registerFleet(server: PluginServerContext): void {
  server.handle(fleetPlanRpc, ({ manifest, endpoints }) => planFleetRequest({ manifest, endpoints }));
  server.handle(fleetApplyRpc, ({ manifest, endpoints }) => applyFleetRequest({ manifest, endpoints }));
}
