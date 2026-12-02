import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseManifest, validateManifest, dependencyOrder, FleetBindingSchema } from "../shared/fleet";
import { parseJobCatalog } from "./support/jobs";

const skillDir = join(import.meta.dirname, "..", "skills", "paseo-env-bootstrap");

describe("environment manifest", () => {
  it("parses the shipped example without issues", async () => {
    const text = await readFile(join(skillDir, "environment.example.yaml"), "utf8");
    const { manifest, issues } = parseManifest(text);
    expect(issues).toEqual([]);
    expect(manifest).not.toBeNull();
    const environments = manifest!.projects[0]!.environments;
    expect(environments.map((entry) => entry.environment)).toEqual(["dev", "test", "prod"]);
    expect(environments[0]!.instances[0]!.serverId).toBe("example-dev");
    expect(environments[2]!.publish?.mode).toBe("manual");
  });

  it("rejects an endpoint placed on the environment instead of an instance", async () => {
    const text = [
      "apiVersion: fleet/v1",
      "manifestRevision: r2",
      "projects:",
      "  - projectKey: shop",
      "    owner: ops",
      "    environments:",
      "      - environment: dev",
      "        purpose: 修复",
      "        policyRef: dev-write",
      "        endpointRef: somewhere",
      "        serverId: dev-1",
      "        rootPath: /srv/dev",
    ].join("\n");
    const { manifest, issues } = parseManifest(text);
    expect(manifest).toBeNull();
    expect(issues.length).toBeGreaterThan(0);
  });

  it("reports a missing dependency and a dependency cycle", () => {
    const missing = {
      apiVersion: "fleet/v1" as const,
      manifestRevision: "r3",
      externalDependencies: [],
      projects: [
        { projectKey: "a", owner: "ops", dependsOn: ["ghost"], externalDependencies: [], environments: [{ environment: "dev", purpose: "x", policyRef: "p", instances: [{ serverId: "s", endpointRef: "e", rootPath: "/r", workspaces: [], schedules: [] }] }] },
      ],
    };
    expect(validateManifest(missing as never).some((issue) => issue.message.includes("ghost"))).toBe(true);

    const cyclic = {
      ...missing,
      projects: [
        { ...missing.projects[0]!, projectKey: "a", dependsOn: ["b"] },
        { ...missing.projects[0]!, projectKey: "b", dependsOn: ["a"] },
      ],
    };
    expect(validateManifest(cyclic as never).some((issue) => issue.message.includes("cycle"))).toBe(true);
    expect(() => dependencyOrder(cyclic as never)).toThrow();
  });
});

describe("fleet receipts", () => {
  const identity = {
    manifestRevision: "r1",
    projectKey: "checkout",
    environment: "dev",
    serverId: "srv-dev",
    endpointRef: "paseo-dev",
    kind: "schedule" as const,
    key: "daily",
    resourceId: "sch_1",
    path: null,
    verifiedAt: "2026-01-01T00:00:00.000Z",
  };

  it("reads identity-only receipts and legacy receipts with a fingerprint", () => {
    expect(FleetBindingSchema.safeParse(identity).success).toBe(true);
    expect(FleetBindingSchema.safeParse({ ...identity, fingerprint: "fp:0123456789abcdef" }).success).toBe(true);
  });
});

describe("job catalog example", () => {
  it("parses the shipped example without errors", async () => {
    const text = await readFile(join(skillDir, "jobs.example.yaml"), "utf8");
    const { catalog, issues } = parseJobCatalog(text);
    expect(catalog?.jobs).toHaveLength(2);
    expect(issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(issues.filter((issue) => issue.severity === "warning")).toEqual([]);
  });
});
