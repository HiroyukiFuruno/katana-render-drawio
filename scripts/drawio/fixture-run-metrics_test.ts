import { expect, test } from "bun:test";
import type { PipelineStage } from "./fixture-pipeline-coordinator";
import { FixtureRunMetrics } from "./fixture-run-metrics";
import { SCHEMA } from "./official-reference-cache";

async function completedRun(missing?: PipelineStage) {
  const metrics = new FixtureRunMetrics();
  metrics.bind({
    schema: SCHEMA,
    drawioJs: { path: "drawio.js", sha256: "a".repeat(64) },
    fixtures: ["a", "b"].map(input => ({ input, inputSha256: input.repeat(64), files: [] })),
  }, "c".repeat(64));
  for (const stage of ["official", "candidate", "raster", "score"] as const) {
    if (stage === missing) continue;
    const driver = metrics.jobs.wrap({
      stage,
      start: () => ({ kind: "started", task: { id: stage, value: stage, completion: Promise.resolve() } }),
      abort: () => { throw new Error("unexpected cancellation"); },
    });
    for (let i = 0; i < (stage === "official" ? 1 : 2); i++) {
      const started = driver.start();
      if (started.kind !== "started") throw new Error("expected job to start");
      await started.task.completion;
    }
  }
  metrics.ready("cache");
  metrics.ready("generated");
  return metrics;
}

test("one official job can deliver both cached and newly generated images", async () => {
  const metrics = await completedRun();
  metrics.validate(2);
  const result = metrics.snapshot();
  expect(result.inputs?.jsSha256).toBe("a".repeat(64));
  expect(result.official).toEqual({ cache: 1, generated: 1 });
  expect(result.stages.official.completed).toBe(1);
  expect(result.stages.candidate.completed).toBe(2);
  expect(() => metrics.validate(1)).toThrow("fixture count");
  metrics.ready("cache");
  expect(() => metrics.validate(2)).toThrow("fixture count");
  expect(result.official.cache).toBe(1);
});

for (const stage of ["official", "candidate", "raster", "score"] as const) {
  test(`missing ${stage} timing blocks a successful report`, async () => {
    const run = await completedRun(stage);
    expect(() => run.validate(2)).toThrow(`incomplete timing for ${stage}`);
  });
}
