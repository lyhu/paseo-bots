import { randomUUID } from "node:crypto";
import {
  canMove,
  dedupeKeyOf,
  type AlertInput,
  type Attempt,
  type Candidate,
  type CoordinatorState,
  type Evidence,
  type Incident,
  type IncidentStage,
  type Observation,
  type OutboxEntry,
  type PublishRequest,
  type TestResult,
} from "../../shared/incident";
import type { CoordinatorStore } from "./coordinator-store";
import type { CiAdapter, DevelopmentExecutor, ProbeAdapter, ProbeSample, PublishAdapter } from "./adapters";

// What a coordinator does, in one sentence: turn an alert into one incident,
// record what the outside systems say as evidence, and keep a durable list of
// the side effects still owed so a restart or a repeated callback resumes the
// same work. It never invents a build result or a release outcome.

export class IncidentNotFoundError extends Error {
  constructor(readonly incidentId: string) {
    super(`No incident ${incidentId}`);
  }
}

export class IncidentStageError extends Error {
  constructor(readonly from: IncidentStage, readonly to: IncidentStage) {
    super(`An incident cannot move from ${from} to ${to} without an explicit reason`);
  }
}

/** A callback that carries an older version is describing a state we already replaced. */
export class IncidentStaleError extends Error {
  constructor(readonly incidentId: string, readonly expected: number, readonly actual: number) {
    super(`Incident ${incidentId} advanced to version ${actual}; the callback carried ${expected}`);
  }
}

export interface CoordinatorOptions {
  store: CoordinatorStore;
  development?: DevelopmentExecutor;
  ci?: CiAdapter;
  publish?: PublishAdapter;
  probe?: ProbeAdapter;
  /** Where a development branch starts when the incident has no production revision. */
  defaultBaseRef?: string | null;
  /** Queue a release as soon as a candidate passes testing. */
  autoPublish?: boolean;
  now?: () => string;
  /** How many failed outbox attempts before an entry waits for a human. */
  maxAttempts?: number;
}

export interface AlertOutcome {
  incident: Incident;
  created: boolean;
  /** The same delivery was already recorded; nothing changed. */
  duplicate: boolean;
}

export interface RunReport {
  executed: { id: string; action: OutboxEntry["action"]; outcome: "done" | "pending" | "failed"; reason: string | null }[];
  reconciled: { incidentId: string; status: PublishRequest["status"] }[];
}

const T = (now: () => string) => now();

function maxSeverity(a: Incident["severity"], b: Incident["severity"]): Incident["severity"] {
  const rank = { notice: 0, warning: 1, critical: 2 } as const;
  return rank[b] > rank[a] ? b : a;
}

/** The release identity for an incident and an artifact; a retry resolves to this, never to a second release. */
export function publishRequestId(incidentId: string, artifactDigest: string): string {
  return `pub_${incidentId}_${artifactDigest.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`;
}

export class FleetCoordinator {
  private readonly now: () => string;
  private readonly maxAttempts: number;

  constructor(private readonly options: CoordinatorOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.maxAttempts = options.maxAttempts ?? 3;
  }

  private get store(): CoordinatorStore {
    return this.options.store;
  }

  async incidents(): Promise<Incident[]> {
    return this.store.incidents();
  }

  async incident(id: string): Promise<Incident | null> {
    return this.store.incident(id);
  }

  /**
   * Records one alert. Repeated alerts about the same symptom join the open
   * incident instead of opening another; the same delivery id is a no-op.
   */
  async ingestAlert(input: AlertInput): Promise<AlertOutcome> {
    const at = input.at ?? T(this.now);
    const dedupeKey = dedupeKeyOf(input);
    return this.store.change((state) => {
      const observation = (id: string): Observation => ({
        id,
        source: input.source,
        deliveryId: input.deliveryId ?? null,
        symptom: input.symptom,
        service: input.service ?? null,
        severity: input.severity,
        region: input.region ?? null,
        productionRevision: input.productionRevision ?? null,
        at,
      });
      const open = state.incidents.find((entry) => entry.dedupeKey === dedupeKey && entry.status === "open");
      if (open) {
        if (input.deliveryId && open.observations.some((entry) => entry.deliveryId === input.deliveryId)) {
          return { incident: { ...open }, created: false, duplicate: true };
        }
        open.observations.push(observation(`obs_${randomUUID()}`));
        open.severity = maxSeverity(open.severity, input.severity);
        if (input.service && !open.services.includes(input.service)) open.services.push(input.service);
        open.productionRevision = input.productionRevision ?? open.productionRevision;
        open.updatedAt = at;
        open.version += 1;
        return { incident: { ...open }, created: false, duplicate: false };
      }
      const incident: Incident = {
        id: `inc_${randomUUID()}`,
        projectKey: input.projectKey,
        environment: input.environment,
        title: input.symptom,
        stage: "detected",
        status: "open",
        severity: input.severity,
        services: input.service ? [input.service] : [],
        productionRevision: input.productionRevision ?? null,
        healthyDigest: null,
        dedupeKey,
        observations: [observation(`obs_${randomUUID()}`)],
        attempts: [],
        evidence: [],
        candidate: null,
        test: null,
        publish: null,
        blockedReason: null,
        nextAction: "归并告警并分派开发复现",
        owner: null,
        createdAt: at,
        updatedAt: at,
        version: 0,
      };
      state.incidents.push(incident);
      return { incident: { ...incident }, created: true, duplicate: false };
    });
  }

  /**
   * Moves an incident to a new stage. A move the state machine does not allow
   * needs a written reason; a callback carrying a stale version is rejected.
   */
  async transition(id: string, to: IncidentStage, options: { expectedVersion?: number; reason?: string; nextAction?: string | null } = {}): Promise<Incident> {
    return this.store.change((state) => {
      const incident = this.mustFind(state, id);
      if (options.expectedVersion !== undefined && options.expectedVersion !== incident.version) {
        throw new IncidentStaleError(id, options.expectedVersion, incident.version);
      }
      if (!canMove(incident.stage, to) && !options.reason) throw new IncidentStageError(incident.stage, to);
      incident.stage = to;
      incident.status = to === "closed" || to === "rolled-back" ? "closed" : "open";
      if (options.reason) this.addEvidence(incident, { kind: "note", summary: options.reason, source: "coordinator", value: null, url: null });
      if (options.nextAction !== undefined) incident.nextAction = options.nextAction;
      incident.blockedReason = to === "blocked" ? (options.reason ?? incident.blockedReason) : null;
      this.touch(incident);
      return { ...incident };
    });
  }

  /** Records the CI-built candidate; the incident waits for a test run of this exact artifact. */
  async recordCandidate(id: string, candidate: Candidate): Promise<Incident> {
    const incident = await this.store.change((state) => {
      const incident = this.mustFind(state, id);
      incident.candidate = candidate;
      if (candidate.ciUrl) this.addEvidence(incident, { kind: "ci", summary: `CI 产物 ${candidate.artifactDigest}`, value: candidate.commit, url: candidate.ciUrl, source: "ci" });
      if (incident.stage === "detected" || incident.stage === "developing") {
        incident.stage = "testing";
        incident.nextAction = `在 ${incident.environment} 测试制品 ${candidate.artifactDigest}`;
      }
      this.touch(incident);
      return { ...incident };
    });
    await this.enqueue(id, "request-test", { commit: candidate.commit, artifactDigest: candidate.artifactDigest });
    return (await this.incident(id)) ?? incident;
  }

  /** Records a test result. A pass is the only thing that makes a candidate releasable. */
  async recordTest(id: string, result: TestResult, options: { autoPublish?: boolean } = {}): Promise<Incident> {
    const incident = await this.store.change((state) => {
      const incident = this.mustFind(state, id);
      incident.test = result;
      this.addEvidence(incident, {
        kind: "test-report",
        summary: result.passed ? `测试通过：${result.runId}` : `测试失败：${result.runId}`,
        value: result.artifactDigest,
        url: result.reportUrl ?? result.logsUrl,
        source: "test",
      });
      this.finishAttempt(incident, result.attemptId, result.passed ? "succeeded" : "failed", result.passed ? "测试通过" : "测试失败");
      if (result.passed) {
        if (incident.stage === "detected" || incident.stage === "developing" || incident.stage === "testing") {
          incident.stage = "ready";
          incident.nextAction = "等待上线";
        }
      } else if (incident.stage === "detected" || incident.stage === "developing" || incident.stage === "testing") {
        incident.stage = "developing";
        incident.nextAction = "按测试报告修复后重新构建";
      }
      this.touch(incident);
      return { ...incident };
    });
    if (result.passed && (options.autoPublish ?? this.options.autoPublish)) {
      await this.requestPublish(id, "auto");
    }
    return (await this.incident(id)) ?? incident;
  }

  /**
   * Queues one release request. The request id is derived from the incident
   * and artifact, so calling this twice resolves to the same release.
   */
  async requestPublish(id: string, mode: PublishRequest["mode"], options: { approvalRef?: string } = {}): Promise<Incident> {
    const incident = await this.incident(id);
    if (!incident) throw new IncidentNotFoundError(id);
    if (!incident.test?.passed || !incident.candidate) {
      return this.transition(id, "blocked", { reason: "没有通过测试的候选制品，不能发起上线" });
    }
    const requestId = publishRequestId(incident.id, incident.candidate.artifactDigest);
    const current = incident.publish;
    if (current && current.requestId === requestId && current.status !== "rejected" && current.status !== "failed") {
      return incident;
    }
    await this.store.change((state) => {
      const target = this.mustFind(state, id);
      target.publish = {
        requestId,
        artifactDigest: incident.candidate!.artifactDigest,
        fromDigest: target.healthyDigest ?? target.productionRevision ?? null,
        mode,
        approvalRef: options.approvalRef ?? null,
        status: "pending",
        deploymentId: null,
        requestedAt: T(this.now),
        resolvedAt: null,
        lastCheckedAt: null,
        detail: null,
      };
      if (target.stage === "ready" || target.stage === "testing") target.stage = "publishing";
      target.nextAction = "发布请求已登记，等待发布系统受理";
      this.touch(target);
    });
    await this.enqueue(id, "request-publish", { requestId });
    return (await this.incident(id))!;
  }

  /**
   * Executes every pending outbox entry once. Entries are idempotent by their
   * stable key, so calling this again after a crash repeats no side effect.
   */
  async run(): Promise<RunReport> {
    const reconciled = await this.reconcilePublishes();
    const pending = await this.store.pendingOutbox();
    const executed: RunReport["executed"] = [];
    for (const entry of pending) {
      const outcome = await this.executeEntry(entry);
      executed.push({ id: entry.id, action: entry.action, outcome: outcome.outcome, reason: outcome.reason });
    }
    return { executed, reconciled };
  }

  /**
   * Closes the loop when a release dispatch was not answered: asks the release
   * system for the request's current state. An unknown answer stays pending
   * and is asked again later; it never becomes a second release.
   */
  async reconcilePublishes(): Promise<RunReport["reconciled"]> {
    const publish = this.options.publish;
    if (!publish) return [];
    const incidents = await this.store.incidents();
    const waiting = incidents.filter((entry) => entry.publish && ["pending", "unknown", "accepted"].includes(entry.publish.status));
    const reconciled: RunReport["reconciled"] = [];
    for (const incident of waiting) {
      const request = incident.publish!;
      const lookup = await publish.getRequest(request.requestId).catch(() => null);
      if (!lookup) continue;
      const updated = await this.store.change((state) => {
        const target = this.mustFind(state, incident.id);
        const request = target.publish;
        if (!request) return null;
        if (request.status === lookup.status) {
          target.publish = { ...request, lastCheckedAt: T(this.now) };
          return { ...target };
        }
        request.status = lookup.status;
        request.deploymentId = lookup.deploymentId ?? request.deploymentId;
        request.detail = lookup.detail;
        request.lastCheckedAt = T(this.now);
        if (lookup.status !== "unknown") request.resolvedAt = T(this.now);
        if (lookup.status === "succeeded") {
          target.stage = "observing";
          target.status = "open";
          target.nextAction = "灰度观察：等待拨测与指标确认";
          target.healthyDigest = target.productionRevision ?? target.healthyDigest;
          this.addEvidence(target, { kind: "publish", summary: `发布成功 ${request.deploymentId ?? request.requestId}`, value: request.artifactDigest, url: null, source: "publish" });
        } else if (lookup.status === "rejected" || lookup.status === "failed") {
          target.stage = "blocked";
          target.status = "open";
          target.blockedReason = lookup.detail ?? `发布${lookup.status === "rejected" ? "被拒绝" : "失败"}`;
          target.nextAction = "人工确认发布失败原因";
          this.addEvidence(target, { kind: "publish", summary: `发布${lookup.status === "rejected" ? "被拒绝" : "失败"}：${request.requestId}`, value: null, url: null, source: "publish" });
        }
        this.touch(target);
        return { ...target };
      });
      if (updated) reconciled.push({ incidentId: incident.id, status: updated.publish!.status });
    }
    return reconciled;
  }

  /**
   * Records a probe sample. Only "ok" closes an incident; "down"/"degraded"
   * rolls back to the last healthy artifact; "no-data" is a collector fault
   * and blocks the incident instead of pretending the service is down.
   */
  async observe(id: string, sample: ProbeSample, service: string | null = null): Promise<Incident> {
    const incident = await this.store.change((state) => {
      const incident = this.mustFind(state, id);
      this.addEvidence(incident, {
        kind: "probe",
        summary: `拨测 ${sample.state}${sample.detail ? `：${sample.detail}` : ""}`,
        value: sample.latencyP95Ms === null ? null : `p95=${sample.latencyP95Ms}ms`,
        url: null,
        source: "probe",
      });
      // A production probe only says something about a release we are watching,
      // or about an incident a collector fault left blocked. Anything else is
      // recorded as evidence and left alone.
      if (incident.stage !== "observing" && incident.stage !== "rolled-back" && incident.stage !== "blocked") {
        this.touch(incident);
        return { ...incident };
      }
      if (sample.state === "ok") {
        incident.stage = "closed";
        incident.status = "closed";
        incident.nextAction = null;
        incident.blockedReason = null;
        state.jobSuccess[`${incident.projectKey}|${incident.environment}|${service ?? "-"}`] = sample.sampledAt;
      } else if (sample.state === "no-data") {
        incident.stage = "blocked";
        incident.blockedReason = "采集无数据：这是采集链路问题，不能据此认定服务故障";
        incident.nextAction = "排查采集与拨测链路";
      } else if (sample.state === "maintenance") {
        // A planned window is not a regression; keep observing.
        incident.stage = "observing";
        incident.nextAction = "维护窗口内继续观察";
      } else if (incident.stage === "rolled-back") {
        // A rollback already ran; a second one needs a human.
        incident.stage = "blocked";
        incident.blockedReason = "回滚后拨测仍未恢复，需要人工判断止损方式";
        incident.nextAction = "人工处置：继续回滚更早版本或扩大排查范围";
      } else {
        const target = incident.healthyDigest;
        if (target) {
          incident.stage = "observing";
          incident.nextAction = `回滚到 ${target}`;
          this.addEvidence(incident, { kind: "rollback", summary: `观察未通过，回滚到 ${target}`, value: target, url: null, source: "probe" });
          this.enqueueIn(state, incident, "rollback", { targetDigest: target, deploymentId: incident.publish?.deploymentId ?? null });
        } else {
          incident.stage = "blocked";
          incident.blockedReason = "观察未通过，但没有已知健康的回滚目标";
          incident.nextAction = "人工决定止损方式";
        }
      }
      this.touch(incident);
      return { ...incident };
    });
    return (await this.incident(id)) ?? incident;
  }

  /** Queues one action, once per stable key. */
  async enqueue(id: string, action: OutboxEntry["action"], payload: Record<string, unknown>, key = `${id}:${action}`): Promise<OutboxEntry> {
    return this.store.change((state) => {
      const incident = this.mustFind(state, id);
      return this.enqueueIn(state, incident, action, payload, key);
    });
  }

  private enqueueIn(state: CoordinatorState, incident: Incident, action: OutboxEntry["action"], payload: Record<string, unknown>, key = `${incident.id}:${action}`): OutboxEntry {
    const existing = state.outbox.find((entry) => entry.key === key);
    if (existing) return { ...existing };
    const at = T(this.now);
    const entry: OutboxEntry = {
      id: `ob_${randomUUID()}`,
      incidentId: incident.id,
      action,
      key,
      payload,
      status: "pending",
      attempts: 0,
      createdAt: at,
      updatedAt: at,
      lastError: null,
    };
    state.outbox.push(entry);
    return { ...entry };
  }

  private async executeEntry(entry: OutboxEntry): Promise<{ outcome: RunReport["executed"][number]["outcome"]; reason: string | null }> {
    try {
      switch (entry.action) {
        case "dispatch-development":
          await this.dispatchDevelopment(entry);
          break;
        case "request-test":
          await this.requestTest(entry);
          break;
        case "request-publish":
          await this.dispatchPublish(entry);
          break;
        case "reconcile-publish":
          await this.options.publish?.getRequest(String(entry.payload.requestId));
          break;
        case "rollback":
          await this.rollback(entry);
          break;
        case "probe":
          await this.probe(entry);
          break;
      }
      await this.settle(entry, "done", null);
      return { outcome: "done", reason: null };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const settled = await this.settle(entry, "failed", reason);
      return { outcome: settled, reason };
    }
  }

  private async dispatchDevelopment(entry: OutboxEntry): Promise<void> {
    const executor = this.options.development;
    if (!executor) throw new Error("No development executor is configured");
    const incident = await this.incident(entry.incidentId);
    if (!incident) throw new IncidentNotFoundError(entry.incidentId);
    // Persist the attempt before the hand-off: a crash leaves a queued attempt
    // the next run can recognise, instead of dispatching a second agent.
    const attempt = await this.beginAttempt(entry, "development", "已交给开发执行器");
    if (attempt.status !== "queued") return;
    const branch = `fix/${incident.id}`;
    const result = await executor.dispatch({
      incidentId: incident.id,
      projectKey: incident.projectKey,
      environment: incident.environment,
      baseRef: incident.productionRevision ?? this.options.defaultBaseRef ?? null,
      branch,
      worktreeSlug: null,
      prompt: [
        `线上告警：${incident.title}`,
        `项目 ${incident.projectKey}，环境 ${incident.environment}，服务 ${incident.services.join("、") || "未指明"}。`,
        `在 ${branch} 上复现并修复，提交后把 commit 与 CI 链接回报给协调 Bot。`,
      ].join("\n"),
    });
    await this.store.change((state) => {
      const incident = this.mustFind(state, entry.incidentId);
      const current = incident.attempts.find((item) => item.id === entry.key);
      if (current) {
        current.status = "running";
        current.agentId = result.agentId;
        current.summary = result.detail;
      }
      incident.stage = incident.stage === "detected" ? "developing" : incident.stage;
      incident.nextAction = "等待开发提交与 CI 产物";
      this.touch(incident);
    });
  }

  private async requestTest(entry: OutboxEntry): Promise<void> {
    const ci = this.options.ci;
    if (!ci) throw new Error("No CI adapter is configured");
    const commit = String(entry.payload.commit ?? "");
    if (!commit) throw new Error("The outbox entry has no commit to test");
    const attempt = await this.beginAttempt(entry, "test", `等待 CI 结果 ${commit}`);
    if (attempt.status !== "queued") return;
    const result = await ci.result(commit);
    if (!result) throw new Error(`CI has no result for ${commit} yet`);
    await this.store.change((state) => {
      const incident = this.mustFind(state, entry.incidentId);
      const current = incident.attempts.find((item) => item.id === entry.key);
      if (current) {
        current.status = result.passed ? "succeeded" : "failed";
        current.endedAt = T(this.now);
        current.summary = result.passed ? "CI 通过" : "CI 失败";
      }
      if (result.pipelineUrl) this.addEvidence(incident, { kind: "ci", summary: `CI ${result.passed ? "通过" : "失败"}`, value: commit, url: result.pipelineUrl, source: "ci" });
      if (result.passed && result.artifactDigest) {
        incident.candidate = {
          commit,
          artifactDigest: result.artifactDigest,
          branch: null,
          prUrl: null,
          ciUrl: result.pipelineUrl,
          at: T(this.now),
        };
        // A late CI answer must not pull an incident back from ready or later.
        if (incident.stage === "detected" || incident.stage === "developing") incident.stage = "testing";
        if (incident.stage === "testing") incident.nextAction = `测试制品 ${result.artifactDigest}`;
      } else if (!result.passed && (incident.stage === "detected" || incident.stage === "developing" || incident.stage === "testing")) {
        incident.stage = "developing";
        incident.nextAction = "CI 失败，按流水线日志修复";
      }
      this.touch(incident);
    });
  }

  private async dispatchPublish(entry: OutboxEntry): Promise<void> {
    const publish = this.options.publish;
    if (!publish) throw new Error("No publish adapter is configured");
    const incident = await this.incident(entry.incidentId);
    if (!incident) throw new IncidentNotFoundError(entry.incidentId);
    const request = incident.publish;
    if (!request) throw new Error("The incident has no saved release request");
    if (request.status === "accepted" || request.status === "succeeded") return;
    // The request summary was saved before this call. If it is already waiting
    // for an answer, ask the release system instead of sending it again.
    if (request.status === "pending" && request.lastCheckedAt) {
      const lookup = await publish.getRequest(request.requestId);
      if (lookup) {
        await this.applyLookup(incident.id, lookup);
        return;
      }
    }
    const dispatch = await publish.request({
      requestId: request.requestId,
      artifactDigest: request.artifactDigest,
      environment: incident.environment,
      fromDigest: request.fromDigest,
    });
    await this.applyLookup(incident.id, { ...dispatch, status: dispatch.status });
  }

  private async rollback(entry: OutboxEntry): Promise<void> {
    const publish = this.options.publish;
    if (!publish) throw new Error("No publish adapter is configured");
    const incident = await this.incident(entry.incidentId);
    if (!incident) throw new IncidentNotFoundError(entry.incidentId);
    const deploymentId = String(entry.payload.deploymentId ?? incident.publish?.deploymentId ?? "");
    if (!deploymentId) throw new Error("The incident has no deployment to roll back");
    const targetDigest = entry.payload.targetDigest === null ? null : String(entry.payload.targetDigest ?? incident.healthyDigest ?? "");
    const dispatch = await publish.rollback({ requestId: `${entry.incidentId}:rollback`, deploymentId, targetDigest });
    await this.store.change((state) => {
      const incident = this.mustFind(state, entry.incidentId);
      this.addEvidence(incident, {
        kind: "rollback",
        summary: `回滚${dispatch.status === "accepted" ? "请求已受理" : dispatch.status === "rejected" ? "被拒绝" : "结果未知"}${dispatch.detail ? `：${dispatch.detail}` : ""}`,
        value: targetDigest,
        url: null,
        source: "publish",
      });
      if (dispatch.status === "accepted") {
        incident.stage = "rolled-back";
        incident.status = "closed";
        incident.nextAction = "回滚后重新拨测确认";
        this.enqueueIn(state, incident, "probe", { reason: "post-rollback" }, `${incident.id}:probe:post-rollback`);
      } else if (dispatch.status === "rejected") {
        incident.stage = "blocked";
        incident.blockedReason = dispatch.detail ?? "回滚被发布系统拒绝";
        incident.nextAction = "人工执行回滚";
      } else {
        incident.stage = "blocked";
        incident.blockedReason = "回滚结果未知，先向发布系统核对";
        incident.nextAction = "核对回滚请求状态";
      }
      this.touch(incident);
    });
  }

  private async probe(entry: OutboxEntry): Promise<void> {
    const probe = this.options.probe;
    if (!probe) throw new Error("No probe adapter is configured");
    const incident = await this.incident(entry.incidentId);
    if (!incident) throw new IncidentNotFoundError(entry.incidentId);
    const sample = await probe.check({
      projectKey: incident.projectKey,
      environment: incident.environment,
      service: incident.services[0] ?? null,
    });
    await this.observe(incident.id, sample);
  }

  private async applyLookup(incidentId: string, lookup: { status: "accepted" | "rejected" | "succeeded" | "failed" | "unknown"; deploymentId: string | null; detail: string | null }): Promise<void> {
    await this.store.change((state) => {
      const incident = this.mustFind(state, incidentId);
      const request = incident.publish;
      if (!request) return;
      request.status = lookup.status;
      request.deploymentId = lookup.deploymentId ?? request.deploymentId;
      request.detail = lookup.detail;
      request.lastCheckedAt = T(this.now);
      if (lookup.status === "accepted") {
        request.resolvedAt = T(this.now);
        incident.stage = "publishing";
        incident.nextAction = "发布已受理，等待发布完成回执";
      } else if (lookup.status === "unknown") {
        incident.nextAction = "发布结果未知，向发布系统核对后再决定";
      } else if (lookup.status === "succeeded") {
        request.resolvedAt = T(this.now);
        incident.stage = "observing";
        incident.nextAction = "灰度观察：等待拨测与指标确认";
      } else {
        request.resolvedAt = T(this.now);
        incident.stage = "blocked";
        incident.status = "open";
        incident.blockedReason = lookup.detail ?? `发布${lookup.status === "rejected" ? "被拒绝" : "失败"}`;
        incident.nextAction = "人工确认发布失败原因";
      }
      this.touch(incident);
    });
  }

  private async settle(entry: OutboxEntry, status: "done" | "failed", error: string | null): Promise<"done" | "pending" | "failed"> {
    return this.store.change((state) => {
      const target = state.outbox.find((item) => item.id === entry.id);
      if (!target) return status;
      target.attempts += 1;
      target.updatedAt = T(this.now);
      target.lastError = error;
      if (status === "done") {
        target.status = "done";
        return "done";
      }
      // A retryable failure stays pending until the attempt budget runs out;
      // then it waits for a human instead of hammering the outside system.
      if (target.attempts >= this.maxAttempts) {
        target.status = "failed";
        return "failed";
      }
      target.status = "pending";
      return "pending";
    });
  }

  /** Saves an attempt before the outside call; a repeated run skips one already handed off. */
  private async beginAttempt(entry: OutboxEntry, kind: Attempt["kind"], summary: string): Promise<Attempt> {
    return this.store.change((state) => {
      const incident = this.mustFind(state, entry.incidentId);
      const existing = incident.attempts.find((item) => item.id === entry.key);
      if (existing) return { ...existing };
      const at = T(this.now);
      const attempt: Attempt = {
        id: entry.key,
        kind,
        status: "queued",
        targetEnvironment: incident.environment,
        serverId: null,
        agentId: null,
        startedAt: at,
        endedAt: null,
        summary,
      };
      incident.attempts.push(attempt);
      return { ...attempt };
    });
  }

  private finishAttempt(incident: Incident, attemptId: string, status: Attempt["status"], summary: string): void {
    const attempt = incident.attempts.find((item) => item.id === attemptId);
    if (!attempt) return;
    attempt.status = status;
    attempt.summary = summary;
    attempt.endedAt = T(this.now);
  }

  private addEvidence(incident: Incident, evidence: Omit<Evidence, "id" | "at">): void {
    incident.evidence.push({ id: `ev_${randomUUID()}`, at: T(this.now), ...evidence });
    if (incident.evidence.length > 200) incident.evidence.splice(0, incident.evidence.length - 200);
  }

  private touch(incident: Incident): void {
    incident.updatedAt = T(this.now);
    incident.version += 1;
  }

  private mustFind(state: CoordinatorState, id: string): Incident {
    const incident = state.incidents.find((entry) => entry.id === id);
    if (!incident) throw new IncidentNotFoundError(id);
    return incident;
  }
}
