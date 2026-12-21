import type { PipelineStage } from "./fixture-pipeline-coordinator";
import type {
  ScheduledTask,
  SchedulerDriver,
  StageStartResult,
} from "./pipeline-scheduler";

export interface PipelineStageTiming {
  started: number;
  completed: number;
  failed: number;
  aborted: number;
  peakActive: number;
  active: number;
  totalMs: number;
}

export interface FixturePipelineTimingSnapshot {
  peakActive: number;
  stages: Record<PipelineStage, PipelineStageTiming>;
}

interface TaskObservation {
  stage: PipelineStage;
  startedAt: number;
  outcome: "active" | "completed" | "failed" | "aborted";
  abortRequested: boolean;
}

const stages: readonly PipelineStage[] = ["candidate", "official", "raster", "score"];

function emptyStage(): PipelineStageTiming {
  return {
    started: 0,
    completed: 0,
    failed: 0,
    aborted: 0,
    peakActive: 0,
    active: 0,
    totalMs: 0,
  };
}

export class FixturePipelineTiming {
  private readonly stageStats = new Map<PipelineStage, PipelineStageTiming>(
    stages.map((stage) => [stage, emptyStage()]),
  );
  private readonly observations = new WeakMap<object, TaskObservation>();
  private active = 0;
  private peakActive = 0;

  constructor(private readonly now: () => number = () => performance.now()) {}

  wrap<T>(driver: SchedulerDriver<T>): SchedulerDriver<T> {
    return {
      stage: driver.stage,
      start: () => this.start(driver),
      abort: (task, reason) => this.abort(driver, task, reason),
    };
  }

  snapshot(): FixturePipelineTimingSnapshot {
    return {
      peakActive: this.peakActive,
      stages: Object.fromEntries(
        stages.map((stage) => [stage, { ...this.stageStats.get(stage)! }]),
      ) as Record<PipelineStage, PipelineStageTiming>,
    };
  }

  private start<T>(driver: SchedulerDriver<T>): StageStartResult<T> {
    const startedAt = this.now();
    let result: StageStartResult<T>;
    try {
      result = driver.start();
    } catch (error) {
      this.finishStartFailure(driver.stage, startedAt);
      throw error;
    }
    if (result.kind !== "started") return result;

    const stats = this.stageStats.get(driver.stage)!;
    stats.started += 1;
    stats.active += 1;
    this.active += 1;
    stats.peakActive = Math.max(stats.peakActive, stats.active);
    this.peakActive = Math.max(this.peakActive, this.active);
    const observation: TaskObservation = {
      stage: driver.stage, startedAt, outcome: "active", abortRequested: false,
    };
    const task = result.task;
    this.observations.set(task, observation);
    void task.completion.then(
      () => {
        this.settle(observation, "completed");
      },
      () => {
        this.settle(observation, "failed");
      },
    );
    return result;
  }

  private abort<T>(driver: SchedulerDriver<T>, task: ScheduledTask<T>, reason: string): void {
    const observation = this.observations.get(task);
    if (observation?.outcome === "active") observation.abortRequested = true;
    driver.abort(task, reason);
  }

  private finishStartFailure(stage: PipelineStage, startedAt: number): void {
    const stats = this.stageStats.get(stage)!;
    stats.failed += 1;
    stats.totalMs += this.now() - startedAt;
  }

  private settle(observation: TaskObservation, outcome: Exclude<TaskObservation["outcome"], "active">): void {
    if (observation.outcome !== "active") return;
    const settledOutcome = observation.abortRequested ? "aborted" : outcome;
    observation.outcome = settledOutcome;
    const stats = this.stageStats.get(observation.stage)!;
    stats.active -= 1;
    this.active -= 1;
    stats[settledOutcome] += 1;
    stats.totalMs += this.now() - observation.startedAt;
  }
}
