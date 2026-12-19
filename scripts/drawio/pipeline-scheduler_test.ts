import { expect, test } from "bun:test";
import { PipelineBudget, type StageTicket } from "./fixture-pipeline-budget";
import {
  FixturePipelineCoordinator,
  type GenerationRole,
  type PipelineStage,
} from "./fixture-pipeline-coordinator";
import {
  PipelineScheduler,
  type ScheduledTask,
  type SchedulerDriver,
  type StageStartResult,
} from "./pipeline-scheduler";

const costs = {
  candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 1 },
  raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 },
};

interface Pending {
  ticket: StageTicket;
  task: ScheduledTask<string>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

class ControlledDriver implements SchedulerDriver<string> {
  readonly active: Pending[] = [];
  startCalls = 0;
  throwOnAbort = false;

  constructor(
    private readonly coordinator: FixturePipelineCoordinator,
    readonly stage: GenerationRole,
  ) {}

  start(): StageStartResult<string> {
    this.startCalls += 1;
    if (!this.coordinator.hasPending(this.stage)) return { kind: "exhausted" };
    const ticket = this.coordinator.startGeneration(this.stage);
    if (ticket === null) return { kind: "blocked" };
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const completion = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    const task = { id: `${this.stage}-${ticket.id}`, value: ticket.slug, completion };
    this.active.push({ ticket, task, resolve, reject });
    return { kind: "started", task };
  }

  completeNext(): void {
    const pending = this.active.shift();
    if (pending === undefined) throw new Error("no pending task");
    this.coordinator.completeGeneration(pending.ticket, `${pending.ticket.slug}-sha`);
    pending.resolve();
  }

  failNext(error: unknown): void {
    const pending = this.active.shift();
    if (pending === undefined) throw new Error("no pending task");
    this.coordinator.abort(pending.ticket, error instanceof Error ? error.message : "task failed");
    pending.reject(error);
  }

  abort(task: ScheduledTask<string>, reason: string): void {
    const index = this.active.findIndex((pending) => pending.task.id === task.id);
    if (index < 0) return;
    const [pending] = this.active.splice(index, 1);
    this.coordinator.abort(pending!.ticket, reason);
    pending!.resolve();
    if (this.throwOnAbort) throw new Error("cleanup failed");
  }
}

function setup(capacity = 1, slugs = ["fast", "slow"]) {
  const budget = new PipelineBudget({ cpu: capacity, memoryBytes: capacity }, costs);
  const coordinator = new FixturePipelineCoordinator(
    slugs.map((slug) => ({ slug, inputSha256: `${slug}-sha` })),
    budget,
  );
  const candidate = new ControlledDriver(coordinator, "candidate");
  const official = new ControlledDriver(coordinator, "official");
  return { coordinator, budget, candidate, official, scheduler: new PipelineScheduler(coordinator, [candidate, official]) };
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test("wakes blocked stages on release without polling or exceeding shared budget", async () => {
  const ctx = setup(1);
  const run = ctx.scheduler.run();
  expect(ctx.candidate.active).toHaveLength(1);
  const blockedCalls = ctx.official.startCalls;
  await tick();
  expect(ctx.official.startCalls).toBe(blockedCalls);
  ctx.candidate.completeNext();
  await tick();
  expect(ctx.official.active).toHaveLength(1);
  ctx.official.completeNext();
  await tick();
  ctx.candidate.completeNext();
  await tick();
  ctx.official.completeNext();
  await run;
  expect(ctx.candidate.active).toHaveLength(0);
  expect(ctx.official.active).toHaveLength(0);
});

test("propagates task callback failure and reaps other active tickets", async () => {
  const ctx = setup(2, ["only"]);
  const run = ctx.scheduler.run();
  await tick();
  ctx.candidate.failNext(new Error("render callback failed"));
  await expect(run).rejects.toThrow("render callback failed");
  expect(ctx.candidate.active).toHaveLength(0);
  expect(ctx.official.active).toHaveLength(0);
});

test("treats an undefined rejection as failure", async () => {
  const ctx = setup(2, ["only"]);
  const run = ctx.scheduler.run();
  await tick();
  ctx.candidate.failNext(undefined);
  await expect(run).rejects.toThrow("without a reason");
  expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
});

test("preserves the task failure and cleanup failure together", async () => {
  const ctx = setup(2, ["only"]);
  ctx.official.throwOnAbort = true;
  const run = ctx.scheduler.run();
  await tick();
  ctx.candidate.failNext(new Error("task failed"));
  try {
    await run;
    throw new Error("scheduler unexpectedly succeeded");
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((item) => String(item))).toEqual([
      "Error: task failed",
      "Error: cleanup failed",
    ]);
  }
  expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
});

test("cancellation stops new starts and returns active tickets", async () => {
  const ctx = setup(2, ["only"]);
  const run = ctx.scheduler.run();
  await tick();
  ctx.scheduler.cancel("user cancelled");
  await expect(run).rejects.toThrow("user cancelled");
  expect(ctx.candidate.active).toHaveLength(0);
  expect(ctx.official.active).toHaveLength(0);
  expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
});

test("handles simultaneous completion of different stages", async () => {
  const ctx = setup(2, ["only"]);
  const run = ctx.scheduler.run();
  await tick();
  ctx.candidate.completeNext();
  ctx.official.completeNext();
  await run;
  expect(ctx.candidate.active).toHaveLength(0);
  expect(ctx.official.active).toHaveLength(0);
});
