import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { FleetApplyResultSchema, FleetPlanResultSchema } from "../fleet";

const FleetEndpoints = z.record(z.string().min(1).max(200), z.string().min(1).max(500)).default({});
const FleetPlanIssues = z.array(z.object({ severity: z.enum(["error", "warning"]), address: z.string(), message: z.string() }));

/**
 * Reads the daemons a manifest names and reports what would change. Endpoints
 * arrive with the call because the manifest never holds a host or a credential.
 */
export const fleetPlanRpc = defineRpc({
  name: "bots.fleet.plan",
  input: z.object({ manifest: z.string().min(1).max(1_000_000), endpoints: FleetEndpoints }),
  output: z.object({ plan: FleetPlanResultSchema.nullable(), issues: FleetPlanIssues }),
});

/** Executes a plan's creates and updates. `confirm` makes the write deliberate. */
export const fleetApplyRpc = defineRpc({
  name: "bots.fleet.apply",
  input: z.object({ manifest: z.string().min(1).max(1_000_000), endpoints: FleetEndpoints, confirm: z.literal(true) }),
  output: z.object({ applied: FleetApplyResultSchema.nullable(), issues: FleetPlanIssues }),
});
