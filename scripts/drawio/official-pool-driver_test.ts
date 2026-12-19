import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runOwnedProcessWithEvents } from "./generator_process_events";
import { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import { PipelineBudget, type StageCosts } from "./fixture-pipeline-budget";
import { buildManifest, cacheRoot, cacheSlot, expectedManifest, publishSlot } from "./official-reference-cache";
import { OfficialFixtureEventWriter } from "./official-fixture-event-writer";
import { OfficialPoolDriver, type OfficialPoolDriverOptions } from "./official-pool-driver";
import { OfficialWorkerBudget } from "./official-worker-budget";
import { PipelineScheduler } from "./pipeline-scheduler";
import { resourceFingerprint } from "./official-resource-fingerprint";
const costs: StageCosts = {
  candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 10 },
  raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 },
};
type Runner = NonNullable<OfficialPoolDriverOptions["runMaterialize"]>;
function setup(count: number) {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".official-pool-test-"));
  const fixtures = path.join(root, "fixtures");
  fs.mkdirSync(fixtures, { recursive: true });
  for (let index = 0; index < count; index += 1) fs.writeFileSync(path.join(fixtures, `${String.fromCharCode(97 + index)}.drawio`), `fixture-${index}`);
  const drawioJs = path.join(root, "drawio.js");
  fs.writeFileSync(drawioJs, "drawio");
  const materialize = { fixtures, output: path.join(root, "output"), drawioJs, resources: root, resourceManifest: path.join(root, "resources.json") };
  fs.writeFileSync(materialize.resourceManifest, '{"resources":[]}');
  const expected = expectedManifest(fixtures, drawioJs);
  return { root, fixtures, materialize, expected };
}
function seedHit(state: ReturnType<typeof setup>, index: number): void {
  const fixture = state.expected.fixtures[index]!;
  const source = path.join(state.root, `cache-source-${index}`);
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, `${path.basename(fixture.input, ".drawio")}.svg`), "svg");
  fs.writeFileSync(path.join(source, `${path.basename(fixture.input, ".drawio")}.png`), "png");
  const root = cacheRoot(state.fixtures, resourceFingerprint(state.materialize.resources, state.materialize.resourceManifest));
  const slot = cacheSlot(root, fixture);
  const manifest = buildManifest({ ...state.expected, fixtures: [fixture] }, source);
  expect(publishSlot(root, slot, source, manifest, state.root)).toBe(true);
}
function runnerFor(state: ReturnType<typeof setup>, fail = false, observed?: { workerCount?: number }): Runner {
  return async (options, onReady, control) => {
    observed && (observed.workerCount = control.workerCount);
    const expected = expectedManifest(options.fixtures, options.drawioJs);
    const hits = new Set(partitionHitInputs(expected, options.fixtures, resourceFingerprint(options.resources, options.resourceManifest)));
    const generated = expected.fixtures.filter((fixture) => !hits.has(fixture.input));
    const leases = [] as Promise<void>[];
    for (const fixture of expected.fixtures) {
      if (hits.has(fixture.input)) {
        const lease = await onReady(fixture, "cache", cacheSlot(cacheRoot(options.fixtures, resourceFingerprint(options.resources, options.resourceManifest)), fixture));
        if (lease) leases.push(lease.done);
      }
    }
    fs.mkdirSync(options.output, { recursive: true });
    const lines: string[] = [];
    const writer = new OfficialFixtureEventWriter(control.runToken!, (line) => { lines.push(line); });
    for (const fixture of generated) {
      const slug = path.basename(fixture.input, ".drawio");
      fs.writeFileSync(path.join(options.output, `${slug}.svg`), "svg");
      fs.writeFileSync(path.join(options.output, `${slug}.png`), "png");
      await writer.write({ slug, inputPath: fixture.input, inputSha256: fixture.inputSha256, svgSha256: "b".repeat(64), pngSha256: "c".repeat(64) });
    }
    if (generated.length > 0) {
      const script = `const fs=require("node:fs");${lines.map((line) => `fs.writeSync(3,${JSON.stringify(line)});`).join("")}${fail ? "process.exitCode=7;" : ""}`;
      const code = await runOwnedProcessWithEvents([process.execPath, "-e", script], process.cwd(), {
        runToken: control.runToken!, expectations: generated.map((fixture) => ({ slug: path.basename(fixture.input, ".drawio"), inputPath: fixture.input, inputSha256: fixture.inputSha256 })),
        onEvent: async (event) => {
          const fixture = generated.find((item) => path.basename(item.input, ".drawio") === event.slug)!;
          const lease = await onReady(fixture, "generated", options.output);
          if (lease) leases.push(lease.done);
        }, onOwnerReaped: control.onOwnerReaped,
      });
      await control.onCode?.(code);
    }
    await Promise.all(leases);
  };
}
function partitionHitInputs(expected: ReturnType<typeof expectedManifest>, fixtures: string, resourceId: string): string[] {
  const root = cacheRoot(fixtures, resourceId);
  return expected.fixtures.filter((fixture) => fs.existsSync(path.join(cacheSlot(root, fixture), ".official-reference-manifest.json"))).map((fixture) => fixture.input);
}
function driver(state: ReturnType<typeof setup>, runner: Runner, workerTarget?: number, downstream = { cpu: 0, memoryBytes: 0 }, capacity = { cpu: 4, memoryBytes: 40 }) {
  const budget = new PipelineBudget(capacity, costs);
  const coordinator = new FixturePipelineCoordinator(state.expected.fixtures.map((fixture) => ({ slug: path.basename(fixture.input, ".drawio"), inputSha256: fixture.inputSha256 })), budget, "official");
  return { budget, coordinator, driver: new OfficialPoolDriver({ coordinator, workerBudget: new OfficialWorkerBudget(budget, downstream), materialize: state.materialize, workerTarget, hostWorkerLimit: () => Number.MAX_SAFE_INTEGER, runMaterialize: runner }) };
}
test("rejects zero workers when a cache miss needs a browser", () => {
  const state = setup(1);
  const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT;
  process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache");
  try {
    const value = driver(state, runnerFor(state), 0);
    expect(() => value.driver.start()).toThrow("positive");
    expect(value.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
test("automatically limits an unspecified pool to available ledger capacity", async () => {
  const state = setup(5); const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT; process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache");
  try {
    const observed: { workerCount?: number } = {}; const value = driver(state, runnerFor(state, false, observed)); const result = value.driver.start();
    await (result as Extract<typeof result, { kind: "started" }>).task.completion;
    expect(observed.workerCount).toBe(4);
    expect(value.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
test("startup failure aborts acquired logical tickets and preserves the original error", () => {
  const state = setup(2); const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT; process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache");
  try {
    const budget = new PipelineBudget({ cpu: 4, memoryBytes: 40 }, costs); const aborted: number[] = []; let calls = 0;
    const coordinator = { generationIsLogical: true, budgetIdentity: budget, matchesFixtures: () => true, hasPending: () => true, startGeneration: (stage: "official") => {
      calls += 1; if (calls > 1) throw new Error("ticket start failed"); return { id: -1, stage, slug: "a" };
    }, abort: (ticket: { id: number }) => { aborted.push(ticket.id); } } as unknown as FixturePipelineCoordinator;
    const value = new OfficialPoolDriver({ coordinator, workerBudget: new OfficialWorkerBudget(budget), materialize: state.materialize, runMaterialize: runnerFor(state) });
    expect(() => value.start()).toThrow("ticket start failed");
    expect(aborted).toEqual([-1]); expect(budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
test("reuses one real child for two fixtures and releases all pool tokens", async () => {
  const state = setup(2); const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT; process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache");
  try {
    const value = driver(state, runnerFor(state), 2);
    const result = value.driver.start(); expect(result.kind).toBe("started");
    await (result as Extract<typeof result, { kind: "started" }>).task.completion;
    expect(value.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    expect(value.coordinator.inventory().official).toEqual(["a", "b"]);
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
test("wakes a blocked mixed hit/miss pool without exceeding downstream reserve", async () => {
  const state = setup(2); const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT; process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache"); seedHit(state, 0);
  try {
    const value = driver(state, runnerFor(state), 1, { cpu: 1, memoryBytes: 10 }, { cpu: 2, memoryBytes: 21 });
    const blocker = value.budget.tryAcquire("raster", "occupied"); expect(blocker).not.toBeNull();
    const run = new PipelineScheduler(value.coordinator, [value.driver]).run();
    await Promise.resolve(); expect(value.budget.snapshot()).toEqual({ cpu: 1, memoryBytes: 1 });
    value.budget.release(blocker!); await run;
    expect(value.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    expect(value.coordinator.inventory().official).toEqual(["a", "b"]);
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
test("propagates a real producer failure after owner recovery", async () => {
  const state = setup(1); const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT; process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache");
  try {
    const value = driver(state, runnerFor(state, true), 1); const result = value.driver.start();
    await expect((result as Extract<typeof result, { kind: "started" }>).task.completion).rejects.toThrow("generator failed");
    expect(value.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    expect(value.coordinator.inventory().official).toEqual(["a"]);
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
test("rejects a successful materialize result that did not publish output", async () => {
  const state = setup(1); const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT; process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache");
  try {
    const runner: Runner = async (options, onReady, control) => { const fixture = expectedManifest(options.fixtures, options.drawioJs).fixtures[0]!; await onReady(fixture, "generated", options.output); await control.onOwnerReaped?.(); return { code: 0, published: false }; };
    const value = driver(state, runner, 1); const result = value.driver.start();
    await expect((result as Extract<typeof result, { kind: "started" }>).task.completion).rejects.toThrow("publication state is inconsistent");
    expect(value.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous; fs.rmSync(state.root, { recursive: true, force: true }); }
});
test("consumer failure propagates while the real child is reaped and output remains", async () => {
  const state = setup(1); const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT; process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(state.root, "cache");
  try {
    const runner: Runner = async (options, onReady, control) => {
      const expected = expectedManifest(options.fixtures, options.drawioJs).fixtures[0]!;
      let rejectLease!: (error: Error) => void;
      const lease = { done: new Promise<void>((_, reject) => { rejectLease = reject; }) };
      const ready = async () => { return (await onReady(expected, "generated", options.output), lease); };
      fs.mkdirSync(options.output, { recursive: true });
      const writer = new OfficialFixtureEventWriter(control.runToken!, (line) => { return void line; });
      const event = await writer.write({ slug: "a", inputPath: expected.input, inputSha256: expected.inputSha256, svgSha256: "b".repeat(64), pngSha256: "c".repeat(64) });
      const script = `require("node:fs").writeSync(3,${JSON.stringify(`${JSON.stringify(event)}\n`)});`;
      await runOwnedProcessWithEvents([process.execPath, "-e", script], process.cwd(), { runToken: control.runToken!, expectations: [{ slug: "a", inputPath: expected.input, inputSha256: expected.inputSha256 }], onEvent: ready, onOwnerReaped: control.onOwnerReaped });
      await control.onCode?.(0); rejectLease(new Error("consumer failed")); await lease.done;
    };
    const value = driver(state, runner, 1); const result = value.driver.start();
    await expect((result as Extract<typeof result, { kind: "started" }>).task.completion).rejects.toThrow("consumer failed");
    expect(value.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    expect(fs.existsSync(state.materialize.output)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
