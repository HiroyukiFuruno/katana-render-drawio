import { expect, test } from "bun:test";
import { ChildProcessOwner } from "./child_process_owner";
import { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import { PipelineBudget, type StageCosts } from "./fixture-pipeline-budget";
import { runOwnedProcessWithEvents } from "./generator_process_events";
import { OfficialWorkerBudget, type BrowserWorkerToken } from "./official-worker-budget";
import { OfficialFixtureEventWriter } from "./official-fixture-event-writer";
import { PipelineScheduler } from "./pipeline-scheduler";

async function eventLine(suffix = ""): Promise<string[]> {
  const lines: string[] = [];
  const writer = new OfficialFixtureEventWriter("run-1", (line) => lines.push(line));
  await writer.write({ slug: "fixture", inputPath: "fixture.drawio", inputSha256: "a".repeat(64), svgSha256: "b".repeat(64), pngSha256: "c".repeat(64) });
  return [process.execPath, "-e", `const fs=require("node:fs");fs.writeSync(3,${JSON.stringify(lines[0])});${suffix}`];
}

const costs: StageCosts = {
  candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 10 },
  raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 },
};
const budget = () => new PipelineBudget({ cpu: 4, memoryBytes: 40 }, costs);

test("uses the existing ledger and reserves downstream capacity atomically", () => {
  const shared = budget();
  shared.tryAcquire("candidate", "candidate-1");
  const pool = new OfficialWorkerBudget(shared, { cpu: 1, memoryBytes: 10 });
  const tokens = pool.reserve(2, "pool");
  expect(tokens).toHaveLength(2);
  expect(pool.reserve(1, "blocked")).toBeNull();
  expect(shared.snapshot()).toEqual({ cpu: 3, memoryBytes: 21 });
  tokens!.forEach((token) => token.cancelBeforeStart());
  expect(shared.snapshot()).toEqual({ cpu: 1, memoryBytes: 1 });
});

test("all-hit path reserves no browser token", () => {
  const shared = budget();
  expect(new OfficialWorkerBudget(shared).reserve(0, "")).toEqual([]);
  expect(shared.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
});

test("starts all tokens atomically and rejects duplicate, foreign, or fake tokens", async () => {
  const first = new OfficialWorkerBudget(budget());
  const second = new OfficialWorkerBudget(budget());
  const token = first.reserve(1, "first")![0]!;
  const foreign = second.reserve(1, "second")![0]!;
  await expect(first.runOwned([token, token], async () => 0)).rejects.toThrow("duplicate");
  await expect(first.runOwned([foreign], async () => 0)).rejects.toThrow("another budget");
  const fake = { id: "fake", owner: "fake", cancelBeforeStart: () => {} } as BrowserWorkerToken;
  await expect(first.runOwned([fake], async () => 0)).rejects.toThrow("another budget");
  await first.runOwned([token], async (onOwnerReaped) => {
    expect(() => token.cancelBeforeStart()).toThrow("already running");
    await onOwnerReaped();
    return 0;
  });
  foreign.cancelBeforeStart();
});

test("worker release wakes a scheduler blocked on the shared ledger", async () => {
  const shared = new PipelineBudget({ cpu: 1, memoryBytes: 10 }, costs);
  const coordinator = new FixturePipelineCoordinator([{ slug: "a", inputSha256: "a" }], shared);
  const pool = new OfficialWorkerBudget(shared);
  const tokens = pool.reserve(1, "pool")!;
  let started = false;
  const driver = {
    stage: "candidate" as const,
    start: () => {
      if (!coordinator.hasPending("candidate")) return { kind: "exhausted" as const };
      const ticket = coordinator.startGeneration("candidate");
      if (ticket === null) return { kind: "blocked" as const };
      started = true;
      return { kind: "started" as const, task: { id: "candidate-a", value: ticket, completion: Promise.resolve().then(() => coordinator.completeGeneration(ticket, "a")) } };
    },
    abort: () => {},
  };
  const run = new PipelineScheduler(coordinator, [driver]).run();
  await Promise.resolve();
  expect(started).toBe(false);
  await pool.runOwned(tokens, async (onOwnerReaped) => { await onOwnerReaped(); return 0; });
  await run;
  expect(started).toBe(true);
});

test("real owned child releases multiple worker tokens only after owner reap", async () => {
  const shared = budget();
  const pool = new OfficialWorkerBudget(shared);
  const tokens = pool.reserve(2, "pool")!;
  const code = await pool.runOwned(tokens, async (onOwnerReaped) =>
    runOwnedProcessWithEvents(await eventLine(), process.cwd(), {
      runToken: "run-1", expectations: [{ slug: "fixture", inputPath: "fixture.drawio", inputSha256: "a".repeat(64) }],
      onEvent: () => {}, onOwnerReaped,
    }),
  );
  expect(code).toBe(0);
  expect(shared.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
});

test("child failure still releases tokens after successful owner recovery", async () => {
  const shared = budget();
  const pool = new OfficialWorkerBudget(shared);
  const tokens = pool.reserve(2, "pool")!;
  await expect(pool.runOwned(tokens, async (onOwnerReaped) =>
    runOwnedProcessWithEvents(await eventLine("process.exitCode=7;"), process.cwd(), {
      runToken: "run-1", expectations: [{ slug: "fixture", inputPath: "fixture.drawio", inputSha256: "a".repeat(64) }],
      onEvent: () => {}, onOwnerReaped,
    }),
  )).rejects.toThrow("generator failed");
  expect(shared.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
});

test("cleanup failure leaves all tokens reserved", async () => {
  const original = ChildProcessOwner.prototype.waitForAll;
  ChildProcessOwner.prototype.waitForAll = async () => { throw new Error("owner cleanup failed"); };
  const shared = budget();
  const pool = new OfficialWorkerBudget(shared);
  const tokens = pool.reserve(2, "pool")!;
  try {
    await expect(pool.runOwned(tokens, async (onOwnerReaped) =>
      runOwnedProcessWithEvents(await eventLine(), process.cwd(), {
        runToken: "run-1", expectations: [{ slug: "fixture", inputPath: "fixture.drawio", inputSha256: "a".repeat(64) }],
        onEvent: () => {}, onOwnerReaped,
      }),
    )).rejects.toThrow("processing and cleanup failed");
    expect(shared.snapshot().cpu).toBe(2);
  } finally {
    ChildProcessOwner.prototype.waitForAll = original;
  }
});

test("rejects invalid values and owner reap without an owned operation", async () => {
  expect(() => new PipelineBudget({ cpu: 0, memoryBytes: 1 }, costs)).toThrow();
  expect(() => new OfficialWorkerBudget(budget(), { cpu: 5, memoryBytes: 0 })).toThrow();
  const shared = budget();
  const pool = new OfficialWorkerBudget(shared);
  expect(() => pool.reserve(-1, "pool")).toThrow();
  const tokens = pool.reserve(1, "pool")!;
  await expect(pool.runOwned(tokens, async () => 0)).rejects.toThrow("without owner reap");
});

test("rejects partial or mixed-owner token transitions atomically", async () => {
  const pool = new OfficialWorkerBudget(budget());
  const tokens = pool.reserve(2, "run")!;
  tokens[1]!.cancelBeforeStart();
  await expect(pool.runOwned(tokens, async () => 0)).rejects.toThrow("reserved and share one owner");
  tokens[0]!.cancelBeforeStart();
  const first = pool.reserve(1, "first")![0]!;
  const second = pool.reserve(1, "second")![0]!;
  await expect(pool.runOwned([first, second], async () => 0)).rejects.toThrow("reserved and share one owner");
  first.cancelBeforeStart(); second.cancelBeforeStart();
});
