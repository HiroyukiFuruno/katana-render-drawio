import { expect, test } from "bun:test";
import type { PipelineStage } from "./fixture-pipeline-coordinator";
import type { ScheduledTask, SchedulerDriver, StageStartResult } from "./pipeline-scheduler";
import { FixturePipelineTiming } from "./fixture-pipeline-timing";

interface ControlledTask {
  task: ScheduledTask<string>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

class ControlledDriver implements SchedulerDriver<string> {
  readonly tasks: ControlledTask[] = [];
  abortCalls = 0;
  mode: "task" | "blocked" | "exhausted" | "throw" = "task";
  originalCompletion: Promise<void> | undefined;
  private nextId = 0;

  constructor(readonly stage: PipelineStage) {}

  start(): StageStartResult<string> {
    if (this.mode === "blocked") return { kind: "blocked" };
    if (this.mode === "exhausted") return { kind: "exhausted" };
    if (this.mode === "throw") throw new Error("start failed");
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const completion = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    this.originalCompletion = completion;
    const task = { id: `candidate-${this.nextId++}`, value: "fixture", completion };
    this.tasks.push({ task, resolve, reject });
    return { kind: "started", task };
  }

  abort(_task: ScheduledTask<string>, _reason: string): void {
    this.abortCalls += 1;
  }
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function context() {
  let time = 0;
  const timing = new FixturePipelineTiming(() => time);
  const driver = new ControlledDriver("candidate");
  return { timing, driver, advance: (ms: number) => { time += ms; } };
}

test("counts only started tasks and preserves the task object", () => {
  const ctx = context();
  const wrapped = ctx.timing.wrap(ctx.driver);
  ctx.driver.mode = "blocked";
  expect(wrapped.start()).toEqual({ kind: "blocked" });
  ctx.driver.mode = "exhausted";
  expect(wrapped.start()).toEqual({ kind: "exhausted" });
  ctx.driver.mode = "task";
  const result = wrapped.start();
  expect(result.kind).toBe("started");
  expect(result.kind === "started" && result.task).toBe(ctx.driver.tasks[0]!.task);
  if (result.kind === "started") expect(result.task.completion).toBe(ctx.driver.originalCompletion);
  expect(ctx.timing.snapshot().stages.candidate).toMatchObject({ started: 1, active: 1 });
});

test("tracks the peak across candidate and raster stages", async () => {
  let time = 0;
  const timing = new FixturePipelineTiming(() => time);
  const candidate = new ControlledDriver("candidate");
  const raster = new ControlledDriver("raster");
  const candidateTask = timing.wrap(candidate).start();
  const rasterTask = timing.wrap(raster).start();
  expect(timing.snapshot().peakActive).toBe(2);
  time = 5;
  candidate.tasks[0]!.resolve();
  await flush();
  expect(timing.snapshot().peakActive).toBe(2);
  time = 8;
  raster.tasks[0]!.resolve();
  await flush();
  expect(candidateTask.kind).toBe("started");
  expect(rasterTask.kind).toBe("started");
  expect(timing.snapshot().stages.candidate.active).toBe(0);
  expect(timing.snapshot().stages.raster.active).toBe(0);
});

test("measures concurrent completion and synchronous start failure", async () => {
  const ctx = context();
  const wrapped = ctx.timing.wrap(ctx.driver);
  const first = wrapped.start();
  ctx.advance(10);
  const second = wrapped.start();
  ctx.advance(5);
  ctx.driver.tasks[0]!.resolve();
  await flush();
  ctx.advance(7);
  ctx.driver.tasks[1]!.resolve();
  await flush();
  ctx.driver.mode = "throw";
  ctx.advance(3);
  expect(() => wrapped.start()).toThrow("start failed");
  expect(first.kind).toBe("started");
  expect(second.kind).toBe("started");
  expect(ctx.timing.snapshot().stages.candidate).toEqual({
    started: 2, completed: 2, failed: 1, aborted: 0, peakActive: 2, active: 0, totalMs: 15 + 12,
  });
  expect(ctx.timing.snapshot().peakActive).toBe(2);
});

test("counts rejection as failed and abort exactly once even when completion resolves", async () => {
  const ctx = context();
  const wrapped = ctx.timing.wrap(ctx.driver);
  const rejected = wrapped.start();
  expect(rejected.kind).toBe("started");
  ctx.advance(4);
  ctx.driver.tasks[0]!.reject(new Error("task failed"));
  if (rejected.kind === "started") await expect(rejected.task.completion).rejects.toThrow("task failed");

  const aborted = wrapped.start();
  expect(aborted.kind).toBe("started");
  ctx.advance(6);
  if (aborted.kind === "started") {
    wrapped.abort(aborted.task, "cancelled");
    wrapped.abort(aborted.task, "cancelled again");
    expect(ctx.timing.snapshot().stages.candidate).toMatchObject({ active: 1, aborted: 0 });
  }
  ctx.advance(4);
  ctx.driver.tasks[1]!.resolve();
  if (aborted.kind === "started") await aborted.task.completion;
  expect(ctx.driver.abortCalls).toBe(2);
  expect(ctx.timing.snapshot().stages.candidate).toEqual({
    started: 2, completed: 0, failed: 1, aborted: 1, peakActive: 1, active: 0, totalMs: 14,
  });
});
