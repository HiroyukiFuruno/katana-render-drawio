import type { FixturePipelineCoordinator, PipelineStage } from "./fixture-pipeline-coordinator";

export interface ScheduledTask<T = unknown> {
  id: string;
  value: T;
  completion: Promise<void>;
}

export type StageStartResult<T> =
  | { kind: "started"; task: ScheduledTask<T> }
  | { kind: "blocked" }
  | { kind: "exhausted" };

export interface SchedulerDriver<T = unknown> {
  stage: PipelineStage;
  start(): StageStartResult<T>;
  abort(task: ScheduledTask<T>, reason: string): void;
}

interface ActiveTask<T> {
  driver: SchedulerDriver<T>;
  task: ScheduledTask<T>;
}

export class PipelineScheduler<T = unknown> {
  private readonly active = new Map<string, ActiveTask<T>>();
  private readonly aborting = new Set<string>();
  private readonly unsubscribe: () => void;
  private runPromise: Promise<void> | undefined;
  private failure: unknown;
  private stopping = false;
  private cursor = 0;
  private wakeVersion = 0;
  private wakeWaiter: (() => void) | undefined;

  constructor(
    coordinator: FixturePipelineCoordinator,
    private readonly drivers: readonly SchedulerDriver<T>[],
    private readonly onStopping: () => void = () => {},
  ) {
    if (drivers.length === 0) throw new Error("pipeline scheduler requires a driver");
    if (new Set(drivers.map((driver) => driver.stage)).size !== drivers.length) {
      throw new Error("pipeline scheduler stages must be unique");
    }
    this.unsubscribe = coordinator.onBudgetReleased(() => this.signalWake());
  }

  run(): Promise<void> {
    return (this.runPromise ??= this.drive());
  }

  cancel(reason: string): void {
    if (reason.length === 0) throw new Error("pipeline scheduler cancellation reason is required");
    this.fail(new Error(reason));
  }

  private async drive(): Promise<void> {
    try {
      while (true) {
        if (this.stopping) {
          this.abortActive(this.failureMessage());
          if (this.active.size === 0) throw this.finalFailure();
          await this.waitForWake(this.wakeVersion);
          continue;
        }
        const wakeVersion = this.wakeVersion;
        const round = this.startRound();
        if (this.failure !== undefined) continue;
        if (round.exhausted === this.drivers.length && this.active.size === 0) return;
        if (!round.progress) await this.waitForWake(wakeVersion);
      }
    } finally {
      this.unsubscribe();
    }
  }

  private startRound(): { progress: boolean; exhausted: number } {
    const first = this.cursor;
    let progress = false;
    let exhausted = 0;
    for (let offset = 0; offset < this.drivers.length; offset += 1) {
      const driver = this.drivers[(first + offset) % this.drivers.length]!;
      let result: StageStartResult<T>;
      try {
        result = driver.start();
      } catch (error) {
        this.fail(error);
        break;
      }
      if (result.kind === "started") {
        progress = true;
        try {
          this.track(driver, result.task);
        } catch (error) {
          this.fail(error);
          break;
        }
      } else if (result.kind === "exhausted") {
        exhausted += 1;
      }
    }
    if (progress) this.cursor = (first + 1) % this.drivers.length;
    return { progress, exhausted };
  }

  private track(driver: SchedulerDriver<T>, task: ScheduledTask<T>): void {
    if (this.active.has(task.id)) {
      driver.abort(task, `duplicate scheduled task: ${task.id}`);
      throw new Error(`duplicate scheduled task: ${task.id}`);
    }
    this.active.set(task.id, { driver, task });
    task.completion.then(
      () => this.settle(task.id),
      (error) => this.settle(task.id, error, true),
    );
  }

  private settle(id: string, error?: unknown, rejected = false): void {
    if (!this.active.delete(id)) return;
    this.aborting.delete(id);
    if (rejected) this.fail(error);
    else this.signalWake();
  }

  private fail(error: unknown): void {
    if (this.failure === undefined) this.failure = error === undefined ? new Error("scheduled task rejected without a reason") : error;
    const firstStop = !this.stopping;
    this.stopping = true;
    this.abortActive(this.failureMessage());
    if (firstStop) {
      try { this.onStopping(); } catch (cleanupError) { this.cleanupFailures.push(cleanupError); }
    }
    this.signalWake();
  }

  private abortActive(reason: string): void {
    for (const [id, active] of this.active) {
      if (this.aborting.has(id)) continue;
      this.aborting.add(id);
      try {
        active.driver.abort(active.task, reason);
      } catch (error) {
        this.cleanupFailures.push(error);
      }
    }
  }

  private readonly cleanupFailures: unknown[] = [];

  private finalFailure(): unknown {
    const failures = this.failure === undefined ? [] : [this.failure, ...this.cleanupFailures];
    if (failures.length === 1) return failures[0];
    return new AggregateError(failures, this.failureMessage());
  }

  private failureMessage(): string {
    return this.failure instanceof Error ? this.failure.message : String(this.failure ?? "pipeline stopped");
  }

  private signalWake(): void {
    this.wakeVersion += 1;
    this.wakeWaiter?.();
    this.wakeWaiter = undefined;
  }

  private async waitForWake(version: number): Promise<void> {
    await new Promise<void>((resolve) => {
      if (version !== this.wakeVersion) resolve();
      else this.wakeWaiter = resolve;
    });
  }
}
