import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PipelineBudget } from "./fixture-pipeline-budget";
import { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import { ChildProcessOwner } from "./child_process_owner";
import { PipelineScheduler } from "./pipeline-scheduler";
import { RasterFixtureDriver, ScoreFixtureDriver } from "./fixture-stage-drivers";
import { scoreDrawioPairs } from "./score_parallel";
import { frameNativePng } from "./frame_parallel";
import { MagickOps } from "katana-render-validation/reference-score/reference_image_ops";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const costs = {
  candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 1 },
  raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 },
};

function rasterBinary(root: string, slow = false): string {
  const binary = path.join(root, "raster.mjs");
  fs.writeFileSync(binary, `#!/usr/bin/env bun
import fs from "node:fs";
const a=process.argv, input=a[a.indexOf("--input")+1], output=a[a.indexOf("--output")+1];
if (${slow ? "true" : "false"}) await new Promise((resolve)=>setTimeout(resolve,5000));
if (input.endsWith("fail.svg")) process.exit(7);
fs.copyFileSync(process.env.DRAWIO_PNG, output);
`);
  fs.chmodSync(binary, 0o755);
  return binary;
}

function makeCase(root: string, slugs: string[]) {
  const inputDir = path.join(root, "svg"), officialDir = path.join(root, "official");
  fs.mkdirSync(inputDir); fs.mkdirSync(officialDir);
  fs.writeFileSync(path.join(root, "one.png"), PNG);
  const pairs = slugs.map((slug) => {
    const svg = path.join(inputDir, `${slug}.svg`), officialSvg = path.join(officialDir, `${slug}.svg`), officialPng = path.join(officialDir, `${slug}.png`);
    fs.writeFileSync(svg, `<svg>${slug}</svg>`); fs.writeFileSync(officialSvg, `<svg>${slug}</svg>`); fs.writeFileSync(officialPng, PNG);
    return { slug, inputSha256: `${slug}-sha`, svg, officialPng, officialSvg };
  });
  const budget = new PipelineBudget({ cpu: 1, memoryBytes: 1 }, costs);
  const coordinator = new FixturePipelineCoordinator(pairs.map(({ slug, inputSha256 }) => ({ slug, inputSha256 })), budget);
  for (const role of ["candidate", "official"] as const) {
    for (;;) {
      const ticket = coordinator.startGeneration(role);
      if (ticket === null) break;
      coordinator.completeGeneration(ticket, `${ticket.slug}-sha`);
    }
  }
  const rawDir = path.join(root, "raw"), scoreDir = path.join(root, "scores");
  const pairsForScore = pairs.map((item) => ({
    slug: item.slug, officialPath: item.officialPng, katanaPath: path.join(rawDir, `${item.slug}.png`),
    officialSvgPath: item.officialSvg, katanaSvgPath: item.svg,
  }));
  return { budget, coordinator, inputDir, rawDir, scoreDir, pairs: pairsForScore };
}

test("runs fixture raster then isolated score and preserves score rows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-stage-driver-real-"));
  const oldPng = process.env.DRAWIO_PNG;
  try {
    process.env.DRAWIO_PNG = path.join(root, "one.png");
    const ctx = makeCase(root, ["a", "b"]);
    const owner = new ChildProcessOwner();
    const raster = new RasterFixtureDriver({ binary: rasterBinary(root), inputDir: ctx.inputDir, outputDir: ctx.rawDir, coordinator: ctx.coordinator, owner });
    const rows: Record<string, number> = {};
    const score = new ScoreFixtureDriver({ pairs: ctx.pairs, outputDir: ctx.scoreDir, crop: null, minScore: 100, coordinator: ctx.coordinator, owner, onFixtureComplete: (task, result) => { rows[task.pair.slug] = result.score.score; } });
    await new PipelineScheduler(ctx.coordinator, [raster, score]).run();
    await owner.waitForAll();
    const expectedDir = path.join(root, "expected");
    new MagickOps(expectedDir, null, "dark").prepare();
    const expected = await scoreDrawioPairs({ pairs: ctx.pairs, outputDir: expectedDir, crop: null, minScore: 100, workers: 1 });
    expect(Object.entries(rows).sort()).toEqual(expected.map((item) => [item.score.slug, item.score.score]).sort());
    expect(fs.statSync(path.join(ctx.rawDir, "a.png")).isFile()).toBe(true);
    const expectedFrame = path.join(root, "expected-frame.png");
    frameNativePng(path.join(ctx.rawDir, ".native-raw", "a.png"), expectedFrame);
    expect(new MagickOps(root, null, "dark").compareNormalizedError("RMSE", path.join(ctx.rawDir, "a.png"), expectedFrame)).toBe(0);
    expect(fs.existsSync(path.join(ctx.scoreDir, "a", "pairs", "b.png"))).toBe(false);
    expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { if (oldPng === undefined) delete process.env.DRAWIO_PNG; else process.env.DRAWIO_PNG = oldPng; fs.rmSync(root, { recursive: true, force: true }); }
});

test("returns raster failure and cancellation tickets", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-stage-driver-failure-"));
  const oldPng = process.env.DRAWIO_PNG;
  try {
    process.env.DRAWIO_PNG = path.join(root, "one.png");
    const failed = makeCase(root, ["fail"]);
    const owner = new ChildProcessOwner();
    const driver = new RasterFixtureDriver({ binary: rasterBinary(root), inputDir: failed.inputDir, outputDir: failed.rawDir, coordinator: failed.coordinator, owner });
    await expect(new PipelineScheduler(failed.coordinator, [driver]).run()).rejects.toThrow();
    await owner.waitForAll();
    expect(failed.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });

    const frameRoot = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-stage-driver-frame-"));
    try {
      process.env.DRAWIO_PNG = path.join(frameRoot, "one.png");
      const frameFailed = makeCase(frameRoot, ["framefail"]);
      fs.mkdirSync(frameFailed.rawDir, { recursive: true });
      fs.mkdirSync(path.join(frameFailed.rawDir, "framefail.png"));
      const frameOwner = new ChildProcessOwner();
      const frameDriver = new RasterFixtureDriver({ binary: rasterBinary(frameRoot), inputDir: frameFailed.inputDir, outputDir: frameFailed.rawDir, coordinator: frameFailed.coordinator, owner: frameOwner });
      await expect(new PipelineScheduler(frameFailed.coordinator, [frameDriver]).run()).rejects.toThrow();
      await frameOwner.waitForAll();
      expect(frameFailed.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    } finally { fs.rmSync(frameRoot, { recursive: true, force: true }); }

    const cancelRoot = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-stage-driver-cancel-"));
    fs.copyFileSync(path.join(root, "one.png"), path.join(cancelRoot, "one.png"));
    process.env.DRAWIO_PNG = path.join(cancelRoot, "one.png");
    const cancelled = makeCase(cancelRoot, ["slow"]);
    const cancelOwner = new ChildProcessOwner();
    const cancelDriver = new RasterFixtureDriver({ binary: rasterBinary(root, true), inputDir: cancelled.inputDir, outputDir: cancelled.rawDir, coordinator: cancelled.coordinator, owner: cancelOwner });
    const scheduler = new PipelineScheduler(cancelled.coordinator, [cancelDriver]);
    const run = scheduler.run();
    await Promise.resolve();
    scheduler.cancel("fixture raster cancelled");
    await expect(run).rejects.toThrow("fixture raster cancelled");
    await cancelOwner.waitForAll();
    expect(cancelled.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    fs.rmSync(cancelRoot, { recursive: true, force: true });
  } finally { if (oldPng === undefined) delete process.env.DRAWIO_PNG; else process.env.DRAWIO_PNG = oldPng; fs.rmSync(root, { recursive: true, force: true }); }
});
