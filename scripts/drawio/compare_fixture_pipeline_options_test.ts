import { expect, test } from "bun:test";
import { FixturePipelineBudget } from "./compare_fixture_pipeline_options";
import type { ParallelismInputs } from "./parallel_budget";

const gib = 1024 ** 3;
const stage = { cpu: 1, memoryBytes: gib };

function system(cpu: number, total: number, free: number): ParallelismInputs {
  return {
    availableParallelism: cpu,
    totalMemoryBytes: total * gib,
    freeMemoryBytes: free * gib,
    activeGroups: 1,
    fixtureCount: Number.MAX_SAFE_INTEGER,
  };
}

test("pipeline budget scales with CPU and the permitted memory pool", () => {
  const large = FixturePipelineBudget.create(stage, system(12, 96, 48));
  expect(large.budget.capacityLimit()).toEqual({ cpu: 4, memoryBytes: 32 * gib });
  expect(large.workerTarget).toBe(2);

  const small = FixturePipelineBudget.create(stage, system(2, 8, 6));
  expect(small.budget.capacityLimit()).toEqual({ cpu: 1, memoryBytes: 2 * gib });
  expect(small.workerTarget).toBe(1);
});

test("pipeline budget rejects insufficient memory and invalid stage costs", () => {
  expect(() => FixturePipelineBudget.create(stage, system(12, 96, 4))).toThrow(
    "insufficient resources",
  );
  expect(() => FixturePipelineBudget.create({ cpu: 0, memoryBytes: gib }, system(12, 96, 48)))
    .toThrow("stage cost is invalid");
});

test("an explicit renderer limit can only reduce the shared resource budget", () => {
  const host = system(12, 96, 48);
  expect(FixturePipelineBudget.create(stage, host, "1").budget.capacityLimit().cpu).toBe(1);
  expect(FixturePipelineBudget.create(stage, host, "12").budget.capacityLimit().cpu).toBe(4);
  expect(FixturePipelineBudget.create(stage, system(3, 7, 6), "2").budget.capacityLimit().cpu).toBe(1);
  for (const value of ["", "0", "-1", "1.1", "1e6", "NaN", " 2", "9007199254740992"]) {
    expect(() => FixturePipelineBudget.create(stage, host, value)).toThrow("DRAWIO_RENDER_JOBS");
  }
});
