import type { CiAdapter, CiResult, DevelopmentExecutor, DevelopmentInput, ProbeAdapter, PublishAdapter, PublishDispatch, PublishLookup } from "./adapters";
import type { ProbeSample } from "../../shared/incident";

// Deterministic stand-ins for CI, CD and monitoring, so the whole incident path
// can be drilled and tested without a real deployment. They record what they
// were asked, and only report what a test explicitly settled: the coordinator
// still decides nothing on its own.

export class SimulatedCi implements CiAdapter {
  results = new Map<string, CiResult>();

  /** What a pipeline would publish when it finishes for a commit. */
  build(commit: string, result: Omit<CiResult, "commit">): void {
    this.results.set(commit, { commit, ...result });
  }

  async result(commit: string): Promise<CiResult | null> {
    return this.results.get(commit) ?? null;
  }
}

export class SimulatedDevelopment implements DevelopmentExecutor {
  dispatches: DevelopmentInput[] = [];

  constructor(private readonly ci: SimulatedCi, private readonly options: { commit: string; artifactDigest: string; passed?: boolean; pipelineUrl?: string | null } = { commit: "commit-1", artifactDigest: "sha256:candidate" }) {}

  async dispatch(input: DevelopmentInput): Promise<{ agentId: string | null; detail: string }> {
    this.dispatches.push(input);
    // A developer commits; the pipeline builds the commit.
    this.ci.build(this.options.commit, {
      passed: this.options.passed ?? true,
      artifactDigest: this.options.passed === false ? null : this.options.artifactDigest,
      pipelineUrl: this.options.pipelineUrl ?? null,
      reportUrl: null,
    });
    return { agentId: `agent_${this.dispatches.length}`, detail: "模拟开发会话已提交修复" };
  }
}

export class SimulatedPublish implements PublishAdapter {
  dispatches: { requestId: string; artifactDigest: string; environment: string; fromDigest: string | null }[] = [];
  rollbacks: { requestId: string; deploymentId: string; targetDigest: string | null }[] = [];
  requests = new Map<string, PublishLookup>();
  /** "unknown" models a release gateway whose answer was lost. */
  dispatchMode: "accepted" | "unknown" | "rejected" = "accepted";
  rollbackMode: "accepted" | "unknown" | "rejected" = "accepted";

  async request(input: { requestId: string; artifactDigest: string; environment: string; fromDigest: string | null }): Promise<PublishDispatch> {
    this.dispatches.push(input);
    if (this.dispatchMode === "rejected") return { status: "rejected", deploymentId: null, detail: "模拟：发布策略拒绝" };
    if (this.dispatchMode === "unknown") return { status: "unknown", deploymentId: null, detail: "模拟：网关超时" };
    const deploymentId = `dep_${this.dispatches.length}`;
    this.requests.set(input.requestId, { status: "accepted", deploymentId, detail: null });
    return { status: "accepted", deploymentId, detail: null };
  }

  async getRequest(requestId: string): Promise<PublishLookup | null> {
    return this.requests.get(requestId) ?? null;
  }

  async rollback(input: { requestId: string; deploymentId: string; targetDigest: string | null }): Promise<PublishDispatch> {
    this.rollbacks.push(input);
    if (this.rollbackMode === "accepted") this.requests.set(input.requestId, { status: "succeeded", deploymentId: input.deploymentId, detail: "模拟：已回滚" });
    return { status: this.rollbackMode, deploymentId: input.deploymentId, detail: this.rollbackMode === "accepted" ? "模拟：已回滚" : null };
  }

  /** What a CD webhook reports for a request it accepted earlier. */
  settle(requestId: string, status: "succeeded" | "failed", detail: string | null = null): void {
    const current = this.requests.get(requestId);
    this.requests.set(requestId, { status, deploymentId: current?.deploymentId ?? null, detail });
  }
}

export class SimulatedProbe implements ProbeAdapter {
  /** Samples are returned in order; the last one repeats. */
  timeline: ProbeSample[] = [];
  calls = 0;

  constructor(timeline: ProbeSample[] = []) {
    this.timeline = timeline;
  }

  async check(): Promise<ProbeSample> {
    const sample = this.timeline[Math.min(this.calls, this.timeline.length - 1)] ?? okSample();
    this.calls += 1;
    return { ...sample };
  }
}

export function okSample(at = new Date().toISOString()): ProbeSample {
  return { state: "ok", latencyP95Ms: 120, errorRate: 0.001, detail: null, sampledAt: at };
}

export function downSample(at = new Date().toISOString(), detail = "模拟：5xx 上升"): ProbeSample {
  return { state: "down", latencyP95Ms: 2_000, errorRate: 0.4, detail, sampledAt: at };
}

export interface SimulatedWorld {
  ci: SimulatedCi;
  development: SimulatedDevelopment;
  publish: SimulatedPublish;
  probe: SimulatedProbe;
}

export function simulatedWorld(options: { commit: string; artifactDigest: string; probe?: ProbeSample[] } = { commit: "commit-1", artifactDigest: "sha256:candidate" }): SimulatedWorld {
  const ci = new SimulatedCi();
  return {
    ci,
    development: new SimulatedDevelopment(ci, options),
    publish: new SimulatedPublish(),
    probe: new SimulatedProbe(options.probe ?? [okSample()]),
  };
}
