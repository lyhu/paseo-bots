import { parseManifest, type FleetApplyResult, type FleetPlanResult } from "../../shared/fleet";
import { applyFleet, planFleet } from "./bootstrap";
import { PaseoCli } from "./cli";
import { FleetStateStore } from "./state";

// What the RPC entry points call: parse the manifest, check the daemons, and
// only write when the caller confirmed. The endpoint map arrives with the
// request, so hosts and credentials never enter the manifest or the receipt.

export interface FleetRequest { manifest: string; endpoints: Record<string, string> }
export interface FleetPlanResponse { plan: FleetPlanResult | null; issues: { severity: "error" | "warning"; address: string; message: string }[] }

function target(request: FleetRequest): PaseoCli {
  return new PaseoCli({ hosts: request.endpoints });
}

export async function planFleetRequest(request: FleetRequest): Promise<FleetPlanResponse> {
  const { manifest, issues } = parseManifest(request.manifest);
  if (!manifest) return { plan: null, issues };
  // A broken manifest is not partially applied: errors stop before any read.
  if (issues.some((issue) => issue.severity === "error")) return { plan: null, issues };
  try {
    const plan = await planFleet(manifest, target(request), new FleetStateStore());
    return { plan, issues };
  } catch (error) {
    return { plan: null, issues: [...issues, { severity: "error", address: "plan", message: error instanceof Error ? error.message : String(error) }] };
  }
}

export async function applyFleetRequest(request: FleetRequest): Promise<{ applied: FleetApplyResult | null; issues: FleetPlanResponse["issues"] }> {
  const planned = await planFleetRequest(request);
  if (!planned.plan) return { applied: null, issues: planned.issues };
  const { manifest } = parseManifest(request.manifest);
  if (!manifest) return { applied: null, issues: planned.issues };
  try {
    return { applied: await applyFleet(manifest, planned.plan, target(request), new FleetStateStore()), issues: planned.issues };
  } catch (error) {
    return { applied: null, issues: [...planned.issues, { severity: "error", address: "apply", message: error instanceof Error ? error.message : String(error) }] };
  }
}
