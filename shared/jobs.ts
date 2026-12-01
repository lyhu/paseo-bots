import { z } from "zod";
import { parseManifestYaml } from "./fleet-yaml";
import type { AlertInput, ProbeSample } from "./incident";

// The job catalog says what should run where and how often. The watchdog reads
// it next to the last success each job reported, and turns the difference into
// findings a coordinator can ingest as alerts. It never guesses an interval:
// a job without one is "unverifiable", not healthy.

export const JOB_INTERVAL_UNITS = ["s", "m", "h", "d"] as const;

/** "90s", "15m", "1h", "2d". Returns null for anything else. */
export function durationMs(text: string): number | null {
  const match = /^(\d+)\s*([smhd])$/i.exec(text.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase() as (typeof JOB_INTERVAL_UNITS)[number];
  const scale = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return value > 0 ? value * scale : null;
}

export const JobDefinitionSchema = z.object({
  jobKey: z.string().min(1).max(200),
  projectKey: z.string().min(1).max(80),
  environment: z.string().min(1).max(80),
  serverId: z.string().max(200).nullable().default(null),
  /** The single owner of the trigger; a job with two triggers runs twice. */
  trigger: z.enum(["daemon-schedule", "plugin-routine", "external"]),
  triggerRef: z.string().max(300).nullable().default(null),
  /** Display cadence. Detection uses every/intervalMs, never this. */
  cron: z.string().max(200).nullable().default(null),
  every: z.string().max(40).nullable().default(null),
  timezone: z.string().max(100).nullable().default(null),
  /** Detection interval. Null means the catalog cannot verify this job. */
  intervalMs: z.number().int().positive().nullable().default(null),
  /** Extra time allowed after the expected trigger before a run counts as missed. */
  graceMs: z.number().int().min(0).nullable().default(null),
  owner: z.string().max(200).nullable().default(null),
  timeoutMs: z.number().int().positive().nullable().default(null),
  overlap: z.enum(["skip", "queue", "allow"]).default("skip"),
  expectedOutput: z.string().max(500).nullable().default(null),
  enabled: z.boolean().default(true),
});
export type JobDefinition = z.infer<typeof JobDefinitionSchema>;

export const JobCatalogSchema = z.object({
  version: z.literal(1),
  jobs: z.array(JobDefinitionSchema),
});
export type JobCatalog = z.infer<typeof JobCatalogSchema>;

export interface JobCatalogIssue { severity: "error" | "warning"; message: string; jobKey: string }

export function parseJobCatalog(text: string): { catalog: JobCatalog | null; issues: JobCatalogIssue[] } {
  let raw: unknown;
  try {
    raw = parseManifestYaml(text);
  } catch (error) {
    return { catalog: null, issues: [{ severity: "error", message: error instanceof Error ? error.message : String(error), jobKey: "" }] };
  }
  const parsed = JobCatalogSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      catalog: null,
      issues: parsed.error.issues.map((issue) => ({ severity: "error" as const, message: `${issue.path.join(".") || "(root)"}: ${issue.message}`, jobKey: "" })),
    };
  }
  return { catalog: parsed.data, issues: validateJobCatalog(parsed.data) };
}

export function validateJobCatalog(catalog: JobCatalog): JobCatalogIssue[] {
  const issues: JobCatalogIssue[] = [];
  const seen = new Set<string>();
  for (const job of catalog.jobs) {
    if (seen.has(job.jobKey)) issues.push({ severity: "error", message: `重复的 jobKey：${job.jobKey}`, jobKey: job.jobKey });
    seen.add(job.jobKey);
    if (job.trigger === "external" && !job.triggerRef) {
      issues.push({ severity: "warning", message: "外部触发的任务没有 triggerRef，无法核对归属", jobKey: job.jobKey });
    }
    if (job.every && durationMs(job.every) === null) {
      issues.push({ severity: "warning", message: `every "${job.every}" 无法解析，漏跑检测将不可用`, jobKey: job.jobKey });
    }
    if (!job.intervalMs && !(job.every && durationMs(job.every))) {
      issues.push({ severity: "warning", message: "没有 every 或 intervalMs，漏跑检测将标记为无法核实", jobKey: job.jobKey });
    }
  }
  return issues;
}

export type JobFindingKind = "missed" | "never-run" | "unverifiable";

export interface JobFinding {
  kind: JobFindingKind;
  jobKey: string;
  projectKey: string;
  environment: string;
  owner: string | null;
  expectedAt: string | null;
  lastSuccess: string | null;
  overdueMs: number | null;
  detail: string;
}

/** The interval the catalog states, or the one its `every` implies. */
export function jobIntervalMs(job: JobDefinition): number | null {
  return job.intervalMs ?? (job.every ? durationMs(job.every) : null);
}

/**
 * Compares each enabled job with the last success recorded for its key. A run
 * counts as missed only after the interval plus its grace has passed; a job
 * with no interval is reported as unverifiable instead of assumed healthy.
 */
export function detectJobFindings(jobs: JobDefinition[], lastSuccess: Record<string, string>, nowIso: string, options: { defaultGraceRatio?: number } = {}): JobFinding[] {
  const now = Date.parse(nowIso);
  if (Number.isNaN(now)) throw new Error(`Not a timestamp: ${nowIso}`);
  const ratio = options.defaultGraceRatio ?? 0.5;
  const findings: JobFinding[] = [];
  for (const job of jobs) {
    if (!job.enabled) continue;
    const interval = jobIntervalMs(job);
    const last = lastSuccess[job.jobKey] ?? null;
    if (!interval) {
      findings.push({ kind: "unverifiable", jobKey: job.jobKey, projectKey: job.projectKey, environment: job.environment, owner: job.owner, expectedAt: null, lastSuccess: last, overdueMs: null, detail: "清单没有给出可核实的运行间隔" });
      continue;
    }
    if (!last) {
      findings.push({ kind: "never-run", jobKey: job.jobKey, projectKey: job.projectKey, environment: job.environment, owner: job.owner, expectedAt: null, lastSuccess: null, overdueMs: null, detail: `尚未记录到成功运行（期望间隔 ${Math.round(interval / 60_000)} 分钟）` });
      continue;
    }
    const lastAt = Date.parse(last);
    if (Number.isNaN(lastAt)) continue;
    const grace = job.graceMs ?? Math.round(interval * ratio);
    const deadline = lastAt + interval + grace;
    if (now <= deadline) continue;
    findings.push({
      kind: "missed",
      jobKey: job.jobKey,
      projectKey: job.projectKey,
      environment: job.environment,
      owner: job.owner,
      expectedAt: new Date(lastAt + interval).toISOString(),
      lastSuccess: last,
      overdueMs: now - deadline,
      detail: `上次成功 ${last}，按 ${Math.round(interval / 60_000)} 分钟间隔应在 ${new Date(lastAt + interval).toISOString()} 运行`,
    });
  }
  return findings;
}

/**
 * The alert a missed or never-run job raises, so the coordinator can open an
 * incident from a schedule problem rather than only from a monitor. The
 * symptom is stable per job, so repeats merge instead of opening new incidents.
 */
export function alertForJobFinding(finding: JobFinding): AlertInput | null {
  if (finding.kind === "unverifiable") return null;
  const minutes = finding.overdueMs === null ? null : Math.round(finding.overdueMs / 60_000);
  return {
    source: "watchdog",
    projectKey: finding.projectKey,
    environment: finding.environment,
    symptom: finding.kind === "missed" ? `定时任务漏跑：${finding.jobKey}` : `定时任务从未成功：${finding.jobKey}`,
    service: finding.jobKey,
    severity: "warning",
    at: undefined,
    payload: {
      jobKey: finding.jobKey,
      owner: finding.owner,
      expectedAt: finding.expectedAt,
      lastSuccess: finding.lastSuccess,
      overdueMinutes: minutes,
    },
  };
}

/**
 * The alert a probe sample raises. "no-data" says the collector is broken, not
 * that the service is down; both are alerts, with different symptoms so they
 * do not merge into one incident.
 */
export function alertForProbe(input: { projectKey: string; environment: string; service: string | null; region?: string | null; productionRevision?: string | null }, sample: ProbeSample): AlertInput | null {
  if (sample.state === "ok" || sample.state === "maintenance") return null;
  const service = input.service ?? "-";
  if (sample.state === "no-data") {
    return {
      source: "probe",
      projectKey: input.projectKey,
      environment: input.environment,
      symptom: `采集无数据：${service}`,
      service: input.service ?? undefined,
      severity: "warning",
      region: input.region ?? undefined,
      productionRevision: input.productionRevision ?? undefined,
      at: sample.sampledAt,
      payload: { probeState: sample.state, detail: sample.detail },
    };
  }
  return {
    source: "probe",
    projectKey: input.projectKey,
    environment: input.environment,
    symptom: `${sample.state === "down" ? "服务不可用" : "服务劣化"}：${service}`,
    service: input.service ?? undefined,
    severity: sample.state === "down" ? "critical" : "warning",
    region: input.region ?? undefined,
    productionRevision: input.productionRevision ?? undefined,
    at: sample.sampledAt,
    payload: { probeState: sample.state, latencyP95Ms: sample.latencyP95Ms, errorRate: sample.errorRate, detail: sample.detail },
  };
}
