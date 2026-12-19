import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runOwnedProcessWithEvents } from "./generator_process_events";
import { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import { PipelineBudget, type StageCosts } from "./fixture-pipeline-budget";
import { expectedManifest } from "./official-reference-cache";
import { OfficialFixtureEventWriter } from "./official-fixture-event-writer";
import { OfficialPoolDriver } from "./official-pool-driver";
import { OfficialWorkerBudget } from "./official-worker-budget";
import { PipelineScheduler } from "./pipeline-scheduler";

const costs: StageCosts = {
  candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 10 },
  raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 },
};

function setup(count = 2) {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".official-pool-progress-"));
  const fixtures = path.join(root, "fixtures"); fs.mkdirSync(fixtures);
  for (let i = 0; i < count; i += 1) fs.writeFileSync(path.join(fixtures, `${String.fromCharCode(97 + i)}.drawio`), `${i}`);
  const drawioJs = path.join(root, "drawio.js"); fs.writeFileSync(drawioJs, "drawio");
  const materialize = { fixtures, output: path.join(root, "output"), drawioJs, resources: root, resourceManifest: path.join(root, "resources.json") };
  fs.writeFileSync(materialize.resourceManifest, '{"resources":[]}');
  return { root, materialize, expected: expectedManifest(fixtures, drawioJs) };
}

test("keeps candidate, official, and raster within one shared ledger", () => {
  const state = setup(); const budget = new PipelineBudget({ cpu: 3, memoryBytes: 12 }, costs);
  try {
    const coordinator = new FixturePipelineCoordinator(state.expected.fixtures.map((f) => ({ slug: path.basename(f.input, ".drawio"), inputSha256: f.inputSha256 })), budget, "official");
    const pool = new OfficialWorkerBudget(budget); const driverOptions = { coordinator, workerBudget: pool, materialize: state.materialize, runMaterialize: async () => {} };
    const driver = new OfficialPoolDriver(driverOptions); expect(driver.stage).toBe("official");
    expect(() => new OfficialPoolDriver({ ...driverOptions, workerBudget: new OfficialWorkerBudget(new PipelineBudget({ cpu: 3, memoryBytes: 12 }, costs)) })).toThrow("share one budget");
    const candidateA = coordinator.startGeneration("candidate")!; const candidateB = coordinator.startGeneration("candidate")!;
    coordinator.completeGeneration(candidateA, state.expected.fixtures[0]!.inputSha256);
    const token = pool.reserve(1, "official")![0]!; const official = coordinator.startGeneration("official")!;
    coordinator.completeGeneration(official, state.expected.fixtures[0]!.inputSha256);
    const raster = coordinator.startRaster()!;
    expect(budget.snapshot()).toEqual({ cpu: 3, memoryBytes: 12 });
    coordinator.completeRaster(raster); token.cancelBeforeStart(); coordinator.abort(candidateB, "test cleanup");
    expect(budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { fs.rmSync(state.root, { recursive: true, force: true }); }
});

test("rejects a manifest fixture set mismatch before reserving or ticketing", () => {
  const state = setup(2); const budget = new PipelineBudget({ cpu: 3, memoryBytes: 12 }, costs);
  try {
    const coordinator = new FixturePipelineCoordinator([{ slug: "a", inputSha256: state.expected.fixtures[0]!.inputSha256 }], budget, "official");
    const driver = new OfficialPoolDriver({ coordinator, workerBudget: new OfficialWorkerBudget(budget), materialize: state.materialize, runMaterialize: async () => {} });
    expect(() => driver.start()).toThrow("manifest"); expect(budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { fs.rmSync(state.root, { recursive: true, force: true }); }
});

test("binds official tickets by slug when filename sorting differs from slug sorting", async () => {
  const state = setup(0);
  const budget = new PipelineBudget({ cpu: 4, memoryBytes: 40 }, costs);
  try {
    fs.writeFileSync(path.join(state.materialize.fixtures, "data-flow.drawio"), "short");
    fs.writeFileSync(path.join(state.materialize.fixtures, "data-flow-diagram.drawio"), "long");
    const expected = expectedManifest(state.materialize.fixtures, state.materialize.drawioJs);
    const coordinator = new FixturePipelineCoordinator(expected.fixtures.map((fixture) => ({
      slug: path.basename(fixture.input, ".drawio"), inputSha256: fixture.inputSha256,
    })), budget, "official");
    const driver = new OfficialPoolDriver({
      coordinator, workerBudget: new OfficialWorkerBudget(budget), materialize: state.materialize,
      hostWorkerLimit: () => 1,
      runMaterialize: async (_options, ready, control) => {
        for (const fixture of expected.fixtures) await ready(fixture, "generated", state.materialize.output);
        await control.onOwnerReaped?.();
        return { code: 0, published: true };
      },
    });
    const run = driver.start();
    if (run.kind !== "started") throw new Error("official pool did not start");
    await run.task.completion;
    expect(coordinator.inventory().official).toEqual(["data-flow", "data-flow-diagram"]);
    expect(budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { fs.rmSync(state.root, { recursive: true, force: true }); }
});

test("wakes raster while the official child is still alive", async () => {
  const state = setup(1); const gate = path.join(state.root, "raster.ready"); const budget = new PipelineBudget({ cpu: 3, memoryBytes: 12 }, costs);
  const coordinator = new FixturePipelineCoordinator([{ slug: "a", inputSha256: state.expected.fixtures[0]!.inputSha256 }], budget, "official");
  const candidate = coordinator.startGeneration("candidate")!; coordinator.completeGeneration(candidate, state.expected.fixtures[0]!.inputSha256);
  let rasterStarted = false;
  const official = new OfficialPoolDriver({
    coordinator, workerBudget: new OfficialWorkerBudget(budget), materialize: state.materialize, workerTarget: 1,
    runMaterialize: async (options, onReady, control) => {
      fs.mkdirSync(options.output, { recursive: true }); let line = "";
      const fixture = expectedManifest(options.fixtures, options.drawioJs).fixtures[0]!;
      const writer = new OfficialFixtureEventWriter(control.runToken!, (value) => { line = value; });
      await writer.write({ slug: "a", inputPath: fixture.input, inputSha256: fixture.inputSha256, svgSha256: "b".repeat(64), pngSha256: "c".repeat(64) });
      const script = `const fs=require("node:fs");fs.writeSync(3,${JSON.stringify(line)});const w=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(w);process.exit(0);}},5);`;
      const eventOptions = { runToken: control.runToken!, expectations: [{ slug: "a", inputPath: fixture.input, inputSha256: fixture.inputSha256 }], onEvent: async () => { await onReady(fixture, "generated", options.output); }, ...(control.onOwnerReaped === undefined ? {} : { onOwnerReaped: control.onOwnerReaped }) };
      await runOwnedProcessWithEvents([process.execPath, "-e", script], process.cwd(), eventOptions);
      await control.onCode?.(0);
    },
  });
  let rasterDone = false;
  const rasterDriver = { stage: "raster" as const, start: () => {
    if (rasterDone) return { kind: "exhausted" as const };
    const ticket = coordinator.startRaster(); if (ticket === null) return { kind: "blocked" as const };
    rasterStarted = true; fs.writeFileSync(gate, "ready");
    return { kind: "started" as const, task: { id: `raster-${ticket.id}`, value: null as never, completion: Promise.resolve().then(() => { coordinator.completeRaster(ticket); rasterDone = true; }) } };
  }, abort: () => {} };
  try { await new PipelineScheduler(coordinator, [official, rasterDriver]).run(); expect(rasterStarted).toBe(true); expect(budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 }); }
  finally { fs.rmSync(state.root, { recursive: true, force: true }); }
});
