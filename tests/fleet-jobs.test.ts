import { describe, expect, it } from "vitest";
import { alertForJobFinding, alertForProbe, detectJobFindings, durationMs, parseJobCatalog, type JobDefinition } from "./support/jobs";
import { downSample, okSample } from "../server/fleet/simulated";

const NOW = "2026-01-01T12:00:00.000Z";
const minutesAgo = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

function job(patch: Partial<JobDefinition> = {}): JobDefinition {
  return {
    jobKey: "nightly-report",
    projectKey: "shop",
    environment: "prod",
    serverId: null,
    trigger: "daemon-schedule",
    triggerRef: null,
    cron: null,
    every: "1h",
    timezone: null,
    intervalMs: null,
    graceMs: null,
    owner: "ops",
    timeoutMs: null,
    overlap: "skip",
    expectedOutput: null,
    enabled: true,
    ...patch,
  };
}

describe("job catalog", () => {
  it("reads durations only in the documented form", () => {
    expect(durationMs("90s")).toBe(90_000);
    expect(durationMs("15m")).toBe(900_000);
    expect(durationMs("1h")).toBe(3_600_000);
    expect(durationMs("2d")).toBe(172_800_000);
    expect(durationMs(" 15M ")).toBe(900_000);
    expect(durationMs("0m")).toBeNull();
    expect(durationMs("5x")).toBeNull();
    expect(durationMs("hourly")).toBeNull();
  });

  it("parses a catalog from the manifest YAML subset and reports its problems", () => {
    const text = [
      "version: 1",
      "jobs:",
      "  - jobKey: nightly-report",
      "    projectKey: shop",
      "    environment: prod",
      "    trigger: daemon-schedule",
      "    every: 1h",
      "    owner: ops",
      "  - jobKey: external-probe",
      "    projectKey: shop",
      "    environment: prod",
      "    trigger: external",
      "  - jobKey: nightly-report",
      "    projectKey: shop",
      "    environment: prod",
      "    trigger: plugin-routine",
      "    every: sometimes",
    ].join("\n");
    const { catalog, issues } = parseJobCatalog(text);
    expect(catalog?.jobs).toHaveLength(3);
    expect(issues.some((issue) => issue.message.includes("重复的 jobKey"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("triggerRef"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("sometimes"))).toBe(true);
  });

  it("flags a missed run only after the interval and its grace", () => {
    const jobs = [job()];
    expect(detectJobFindings(jobs, { "nightly-report": minutesAgo(60) }, NOW)).toEqual([]);
    // 1h interval + 30m default grace: still on time at 90 minutes.
    expect(detectJobFindings(jobs, { "nightly-report": minutesAgo(90) }, NOW)).toEqual([]);
    const late = detectJobFindings(jobs, { "nightly-report": minutesAgo(120) }, NOW);
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ kind: "missed", jobKey: "nightly-report", overdueMs: 30 * 60_000 });
    expect(late[0]!.expectedAt).toBe(minutesAgo(60));
  });

  it("honours an explicit grace and skips disabled jobs", () => {
    const jobs = [job({ graceMs: 5 * 60_000 })];
    expect(detectJobFindings(jobs, { "nightly-report": minutesAgo(66) }, NOW)[0]?.kind).toBe("missed");
    expect(detectJobFindings([job({ enabled: false })], {}, NOW)).toEqual([]);
  });

  it("says never-run and unverifiable instead of assuming health", () => {
    const findings = detectJobFindings([job(), job({ jobKey: "no-interval", every: null, intervalMs: null })], {}, NOW);
    expect(findings.map((finding) => finding.kind)).toEqual(["never-run", "unverifiable"]);
    expect(alertForJobFinding(findings[0]!)).toMatchObject({ symptom: "定时任务从未成功：nightly-report", service: "nightly-report" });
    // An unverifiable job raises nothing: we cannot claim it is late.
    expect(alertForJobFinding(findings[1]!)).toBeNull();
  });

  it("keeps the same symptom for repeated misses so they merge", () => {
    const first = alertForJobFinding(detectJobFindings([job()], { "nightly-report": minutesAgo(200) }, NOW)[0]!)!;
    const second = alertForJobFinding(detectJobFindings([job()], { "nightly-report": minutesAgo(400) }, NOW)[0]!)!;
    expect(first.symptom).toBe(second.symptom);
  });
});

describe("probe alerts", () => {
  const target = { projectKey: "shop", environment: "prod", service: "checkout", region: "cn-east" };

  it("does not alert on ok or a maintenance window", () => {
    expect(alertForProbe(target, okSample(NOW))).toBeNull();
    expect(alertForProbe(target, { ...okSample(NOW), state: "maintenance" })).toBeNull();
  });

  it("separates a collector fault from a service outage", () => {
    const noData = alertForProbe(target, { state: "no-data", latencyP95Ms: null, errorRate: null, detail: "collector offline", sampledAt: NOW })!;
    expect(noData.symptom).toBe("采集无数据：checkout");
    expect(noData.severity).toBe("warning");

    const down = alertForProbe(target, downSample(NOW))!;
    expect(down.symptom).toBe("服务不可用：checkout");
    expect(down.severity).toBe("critical");
    expect(down.at).toBe(NOW);
  });
});
