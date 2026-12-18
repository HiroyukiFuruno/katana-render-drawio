import { expect, test } from "bun:test";
import {
  FixturePipelineCoordinator,
} from "./fixture-pipeline-coordinator";
import { PipelineBudget, type StageCosts } from "./fixture-pipeline-budget";

const costs: StageCosts = {
  candidate: { cpu: 1, memoryBytes: 1 },
  official: { cpu: 1, memoryBytes: 1 },
  raster: { cpu: 1, memoryBytes: 1 },
  score: { cpu: 1, memoryBytes: 1 },
};

function coordinator() {
  return new FixturePipelineCoordinator(
    [
      { slug: "slow", inputSha256: "slow-sha" },
      { slug: "fast", inputSha256: "fast-sha" },
    ],
    new PipelineBudget({ cpu: 2, memoryBytes: 2 }, costs),
  );
}

test("requires both generation roles before raster and score", () => {
  const pipeline = coordinator();
  const candidate = pipeline.startGeneration("candidate");
  expect(candidate?.slug).toBe("fast");
  pipeline.completeGeneration(candidate!, "fast-sha");
  expect(pipeline.startRaster()).toBeNull();
  const official = pipeline.startGeneration("official");
  expect(official?.slug).toBe("fast");
  pipeline.completeGeneration(official!, "fast-sha");
  const raster = pipeline.startRaster();
  expect(raster?.slug).toBe("fast");
  expect(pipeline.startRaster()).toBeNull();
  expect(pipeline.startScore()).toBeNull();
  pipeline.completeRaster(raster!);
  const score = pipeline.startScore();
  expect(score?.slug).toBe("fast");
  pipeline.completeScore(score!);
  expect(pipeline.startScore()).toBeNull();
});

test("enforces the shared CPU and memory concurrency cap", () => {
  const pipeline = new FixturePipelineCoordinator(
    [
      { slug: "one", inputSha256: "one-sha" },
      { slug: "two", inputSha256: "two-sha" },
      { slug: "three", inputSha256: "three-sha" },
    ],
    new PipelineBudget({ cpu: 2, memoryBytes: 2 }, costs),
  );
  expect(pipeline.startGeneration("candidate")).not.toBeNull();
  expect(pipeline.startGeneration("candidate")).not.toBeNull();
  expect(pipeline.startGeneration("candidate")).toBeNull();
});

test("uses deterministic slug ordering and rejects invalid budget numbers", () => {
  const pipeline = new FixturePipelineCoordinator(
    [
      { slug: "Z", inputSha256: "z-sha" },
      { slug: "a", inputSha256: "a-sha" },
      { slug: "_", inputSha256: "underscore-sha" },
    ],
    new PipelineBudget({ cpu: 2, memoryBytes: 2 }, costs),
  );
  expect(() =>
    pipeline.validateInventory({
      candidate: ["a", "Z", "_"],
      official: ["_", "a", "Z"],
      raster: ["Z", "_", "a"],
      score: ["a", "_", "Z"],
    }),
  ).not.toThrow();

  for (const cpu of [NaN, Infinity, 1.5]) {
    expect(() => new PipelineBudget({ cpu, memoryBytes: 2 }, costs)).toThrow("capacity is invalid");
  }
  expect(() => new PipelineBudget({ cpu: 2, memoryBytes: 2.5 }, costs)).toThrow("capacity is invalid");
  expect(() =>
    new PipelineBudget({ cpu: 2, memoryBytes: 2 }, { ...costs, candidate: { cpu: 3, memoryBytes: 1 } }),
  ).toThrow("exceeds capacity");
  expect(() =>
    new PipelineBudget({ cpu: 2, memoryBytes: 2 }, { ...costs, official: { cpu: NaN, memoryBytes: 1 } }),
  ).toThrow("stage cost is invalid");
});

test("compares official inventory by slug and digest, not filename order", () => {
  const short = { slug: "data-flow", inputSha256: "short-sha" };
  const long = { slug: "data-flow-diagram-habit-tracker-app", inputSha256: "long-sha" };
  const pipeline = new FixturePipelineCoordinator([short, long], new PipelineBudget({ cpu: 2, memoryBytes: 2 }, costs));
  // The manifest sorts complete filenames, putting data-flow-diagram... before data-flow.drawio.
  expect(pipeline.matchesFixtures([long, short])).toBe(true);
  expect(pipeline.matchesFixtures([short, short])).toBe(false);
  expect(pipeline.matchesFixtures([short])).toBe(false);
  expect(pipeline.matchesFixtures([short, { ...long, slug: "unexpected" }])).toBe(false);
  expect(pipeline.matchesFixtures([short, { ...long, inputSha256: "changed" }])).toBe(false);
});

test("rejects duplicate, extra, missing, and failed results", () => {
  const pipeline = coordinator();
  const candidate = pipeline.startGeneration("candidate");
  pipeline.completeGeneration(candidate!, "fast-sha");
  expect(() => pipeline.completeGeneration(candidate!, "fast-sha")).toThrow();
  expect(() => pipeline.finalize()).toThrow();

  const inventoryPipeline = coordinator();
  expect(() =>
    inventoryPipeline.validateInventory({
      candidate: ["fast", "slow", "extra"],
      official: ["fast", "slow"],
      raster: ["fast", "slow"],
      score: ["fast", "slow"],
    }),
  ).toThrow("inventory mismatch");
  expect(() => inventoryPipeline.finalize()).toThrow();

  for (const candidate of [["fast"], ["fast", "fast", "slow"]]) {
    const invalid = coordinator();
    expect(() =>
      invalid.validateInventory({
        candidate,
        official: ["fast", "slow"],
        raster: ["fast", "slow"],
        score: ["fast", "slow"],
      }),
    ).toThrow("inventory mismatch");
  }

  const failed = coordinator();
  const ticket = failed.startGeneration("candidate");
  expect(() => failed.completeGeneration(ticket!, "fast-sha", false)).toThrow("generation failed");
  expect(() => failed.finalize()).toThrow("generation failed");
});

test("aborts an active ticket with its reason and returns the budget", () => {
  const budget = new PipelineBudget({ cpu: 2, memoryBytes: 2 }, costs);
  const pipeline = new FixturePipelineCoordinator(
    [{ slug: "fast", inputSha256: "fast-sha" }],
    budget,
  );
  expect(pipeline.hasPending("candidate")).toBe(true);
  const ticket = pipeline.startGeneration("candidate");
  expect(pipeline.hasPending("candidate")).toBe(false);
  pipeline.abort(ticket!, "candidate input disappeared");
  expect(budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  expect(() => pipeline.startGeneration("candidate")).toThrow("candidate input disappeared");
});

test("finalizes only when every expected score is complete and sorted", () => {
  const pipeline = coordinator();
  for (const role of ["candidate", "official"] as const) {
    for (;;) {
      const ticket = pipeline.startGeneration(role);
      if (ticket === null) break;
      pipeline.completeGeneration(ticket, `${ticket.slug}-sha`);
    }
  }
  for (;;) {
    const raster = pipeline.startRaster();
    if (raster === null) break;
    pipeline.completeRaster(raster);
  }
  for (;;) {
    const score = pipeline.startScore();
    if (score === null) break;
    pipeline.completeScore(score);
  }
  expect(pipeline.finalize()).toEqual(["fast", "slow"]);
});
