import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { drawioBinary } from "./drawio-binary";
import { expectedManifest } from "./official-reference-cache";
import type { OfficialGeneratorControl } from "./official-reference-materialize-process";
import type { FixtureReadyCallback } from "./official-reference-materialize-events";
import { PipelineBudget } from "./fixture-pipeline-budget";
import { OfficialWorkerBudget } from "./official-worker-budget";
import { runFixturePipeline, type MaterializeOptions } from "./fixture-pipeline-orchestrator";

const outputRoot = path.resolve("tmp");
fs.mkdirSync(outputRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(outputRoot, "drawio-orchestrator-azure-"));
const evidence = path.join(root, "evidence");
const report = path.join(root, "report");
const stage = path.join(root, "stage");
const fixtures = path.resolve("tests/fixtures/drawio/official/templates/azure");
const drawioJs = path.resolve("vendor/drawio/32.8.0/drawio.min.js");
const baselineRoot = path.join(root, "legacy");
const official = path.join(baselineRoot, "official");
const binary = drawioBinary(process.env);

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function pixelsEqual(left: string, right: string): boolean {
  const result = Bun.spawnSync({ cmd: ["magick", "compare", "-metric", "RMSE", left, right, "null:"], stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 && result.stderr.toString().startsWith("0 ");
}

function metadata(): void {
  fs.mkdirSync(evidence);
  const manifest = expectedManifest(fixtures, drawioJs);
  fs.writeFileSync(path.join(evidence, "command.json"), JSON.stringify({ argv: process.argv }, null, 2));
  fs.writeFileSync(path.join(evidence, "environment.json"), JSON.stringify({ cwd: process.cwd(), platform: process.platform, arch: process.arch, bun: Bun.version }, null, 2));
  fs.writeFileSync(path.join(evidence, "source.json"), JSON.stringify({ drawioJs: manifest.drawioJs, fixtures: manifest.fixtures.map(({ input, inputSha256 }) => ({ input, inputSha256 })) }, null, 2));
  fs.writeFileSync(path.join(evidence, "binary.json"), JSON.stringify({ path: binary, sha256: sha256(binary) }, null, 2));
}

metadata();
process.on("exit", (code) => fs.writeFileSync(path.join(evidence, "exit-code"), String(code)));

async function replayOfficial(options: MaterializeOptions, onReady: FixtureReadyCallback, control: OfficialGeneratorControl) {
  const manifest = expectedManifest(options.fixtures, options.drawioJs);
  fs.mkdirSync(options.output, { recursive: true });
  for (const fixture of manifest.fixtures) {
    const slug = path.basename(fixture.input, ".drawio");
    for (const ext of ["svg", "png"]) fs.copyFileSync(path.join(official, `${slug}.${ext}`), path.join(options.output, `${slug}.${ext}`));
    await onReady(fixture, "cache", options.output);
  }
  await control.onOwnerReaped?.();
  await control.onCode?.(0);
  return { code: 0, published: true } as const;
}

describe("fixture pipeline orchestrator", () => {
  it("keeps the old two-fixture report contract with real raster and ImageMagick", async () => {
    const baseline = Bun.spawnSync({
      cmd: ["just", "drawio-compare-prebuilt", fixtures, "99", baselineRoot],
      env: { ...process.env, DRAWIO_BIN: binary, DRAWIO_FIXTURE_PIPELINE: "0", DRAWIO_REFERENCE_CACHE_ROOT: path.join(root, "legacy-cache") },
      stdout: "pipe", stderr: "pipe", timeout: 60_000,
    });
    if (baseline.exitCode !== 0) throw new Error(`existing compare failed: ${baseline.stderr.toString()}`);
    const budget = new PipelineBudget(
      { cpu: 4, memoryBytes: 4 * 1024 ** 3 },
      { candidate: { cpu: 1, memoryBytes: 1024 ** 3 }, official: { cpu: 1, memoryBytes: 1024 ** 3 }, raster: { cpu: 1, memoryBytes: 1024 ** 3 }, score: { cpu: 1, memoryBytes: 1024 ** 3 } },
    );
    const result = await runFixturePipeline({
      binary, materialize: { fixtures, output: path.join(root, "materialized"), drawioJs, resources: path.resolve("src/markdown/drawio_renderer/js_runtime/resources"), resourceManifest: path.resolve("src/markdown/drawio_renderer/js_runtime/resources/drawio-resource-manifest.json") },
      stageRoot: stage, reportOutputDir: report, budget, workerBudget: new OfficialWorkerBudget(budget), workerTarget: 1, crop: null, minScore: 99, baselines: [],
      runMaterialize: replayOfficial,
    });
    const oldReport = path.join(baselineRoot, "comparison");
    const oldScores = JSON.parse(fs.readFileSync(path.join(oldReport, "scores.json"), "utf8"));
    expect(result.report.scores).toEqual(oldScores);
    const { timings } = result;
    expect(timings.official).toEqual({ cache: 2, generated: 0 });
    expect(timings.stages.official.completed).toBe(1);
    for (const stage of ["candidate", "raster", "score"] as const) {
      expect(timings.stages[stage].completed).toBe(2);
      expect(timings.stages[stage].active).toBe(0);
    }
    expect(timings.cleanupMs).toBeGreaterThan(0);
    expect(timings.reportMs).toBeGreaterThan(0);
    expect(timings.elapsedMs).toBeGreaterThanOrEqual(timings.reportMs + timings.cleanupMs);
    expect(result.elapsedMs).toBe(timings.elapsedMs);
    expect(fs.readFileSync(path.join(report, "README.md"), "utf8")).toBe(fs.readFileSync(path.join(oldReport, "README.md"), "utf8"));
    expect(pixelsEqual(result.report.contactSheet, path.join(oldReport, "contact-sheet.png"))).toBe(true);
    expect(result.report.exitCode).toBe(0);
    expect(result.report.minimumScore).toBeGreaterThanOrEqual(99);
    expect(budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    expect(fs.existsSync(stage)).toBe(false);
    fs.writeFileSync(path.join(evidence, "result.json"), JSON.stringify({ scores: result.report.scores, minimumScore: result.report.minimumScore, reportEqual: true, contactPixelsEqual: true, elapsedMs: result.elapsedMs, budget: result.budget }, null, 2));
    fs.writeFileSync(path.join(evidence, "exit-code"), "0");
  }, 90_000);
  it("rejects managed path overlap and stage symlinks before creating output", async () => {
    const guardRoot = path.join(root, "guards");
    const budget = new PipelineBudget(
      { cpu: 4, memoryBytes: 4 * 1024 ** 3 },
      { candidate: { cpu: 1, memoryBytes: 1024 ** 3 }, official: { cpu: 1, memoryBytes: 1024 ** 3 }, raster: { cpu: 1, memoryBytes: 1024 ** 3 }, score: { cpu: 1, memoryBytes: 1024 ** 3 } },
    );
    const materializeOptions = { fixtures, output: path.join(guardRoot, "materialized"), drawioJs, resources: path.resolve("src/markdown/drawio_renderer/js_runtime/resources"), resourceManifest: path.resolve("src/markdown/drawio_renderer/js_runtime/resources/drawio-resource-manifest.json") };
    const common = { binary, materialize: materializeOptions, budget, workerBudget: new OfficialWorkerBudget(budget), crop: null, minScore: 99 };
    await expect(runFixturePipeline({ ...common, stageRoot: path.join(guardRoot, "stage"), reportOutputDir: path.join(guardRoot, "stage", "report") })).rejects.toThrow("overlaps");
    await expect(runFixturePipeline({ ...common, stageRoot: path.join(guardRoot, "protected", "stage"), reportOutputDir: path.join(guardRoot, "report-2"), protectedPaths: [path.join(guardRoot, "protected")] })).rejects.toThrow("overlaps");
    fs.mkdirSync(path.join(guardRoot, "protected"), { recursive: true });
    fs.symlinkSync(path.join(guardRoot, "protected"), path.join(guardRoot, "linked-stage"), "dir");
    await expect(runFixturePipeline({ ...common, stageRoot: path.join(guardRoot, "linked-stage"), reportOutputDir: path.join(guardRoot, "report") })).rejects.toThrow("symlink");
    fs.symlinkSync(path.join(guardRoot, "protected"), path.join(guardRoot, "alias"), "dir");
    await expect(runFixturePipeline({ ...common, stageRoot: path.join(guardRoot, "alias", "new-stage"), reportOutputDir: path.join(guardRoot, "report-3") })).rejects.toThrow("symlink");
    const oldRefs = process.env.CARGO_CAPACITY_PROTECTED_REFS;
    process.env.CARGO_CAPACITY_PROTECTED_REFS = JSON.stringify([path.join(guardRoot, "formal-protected")]);
    try {
      await expect(runFixturePipeline({ ...common, stageRoot: path.join(guardRoot, "formal-protected", "stage"), reportOutputDir: path.join(guardRoot, "report-4") })).rejects.toThrow("overlaps");
    } finally {
      if (oldRefs === undefined) delete process.env.CARGO_CAPACITY_PROTECTED_REFS;
      else process.env.CARGO_CAPACITY_PROTECTED_REFS = oldRefs;
    }
    expect(fs.existsSync(path.join(guardRoot, "report"))).toBe(false);
    fs.rmSync(guardRoot, { recursive: true, force: true });
  });
});
