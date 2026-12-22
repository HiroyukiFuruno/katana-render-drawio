import fs from "node:fs";
import path from "node:path";
import type { CropRect } from "katana-render-validation/reference-score/reference_compare_options";
import type { DrawioReferenceScoreBaseline } from "./reference-score";
import { expectedManifest, materialize } from "./official-reference-materialize";
import { cacheRoot, fileSha256, type FixtureRecord, type Manifest } from "./official-reference-cache";
import { OfficialPoolDriver, type OfficialPoolDriverOptions } from "./official-pool-driver";
import type { FixtureReadySource } from "./official-reference-materialize-events";
import { OfficialWorkerBudget } from "./official-worker-budget";
import { CandidateGenerationAdapter, type CandidateFixture } from "./candidate-generation-adapter";
import { CandidateRenderDriver } from "./candidate-render-driver";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";
import { FixturePipelineCoordinator, type FixtureRef } from "./fixture-pipeline-coordinator";
import { FixtureRunMetrics } from "./fixture-run-metrics";
import { PipelineScheduler } from "./pipeline-scheduler";
import { RasterFixtureDriver, ScoreFixtureDriver, type ScoreTask } from "./fixture-stage-drivers";
import { writeFixtureScoreReport, type FixtureReportResult } from "./fixture-report-aggregator";
import { resourceFingerprint } from "./official-resource-fingerprint";

export type MaterializeOptions = Parameters<typeof materialize>[0];

export interface FixturePipelineOrchestratorOptions {
  binary: string;
  metrics?: FixtureRunMetrics;
  materialize: MaterializeOptions;
  stageRoot: string;
  reportOutputDir: string;
  protectedPaths?: readonly string[];
  budget: FixturePipelineCoordinator["budgetIdentity"];
  workerBudget: OfficialWorkerBudget;
  workerTarget?: number;
  runMaterialize?: OfficialPoolDriverOptions["runMaterialize"];
  crop: CropRect | null;
  minScore: number;
  baselines?: DrawioReferenceScoreBaseline[];
}

export interface FixturePipelineRunResult {
  report: FixtureReportResult;
  elapsedMs: number;
  timings: ReturnType<FixtureRunMetrics["snapshot"]>;
  budget: ReturnType<FixturePipelineOrchestratorOptions["budget"]["snapshot"]>;
}

function regular(file: string): void {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`official output is not regular: ${file}`);
}

function refs(manifest: Manifest): FixtureRef[] {
  return manifest.fixtures.map((fixture) => ({ slug: path.basename(fixture.input, ".drawio"), inputSha256: fixture.inputSha256 }));
}

function candidateFixture(fixture: FixtureRecord): CandidateFixture {
  return { slug: path.basename(fixture.input, ".drawio"), input: path.resolve(fixture.input), inputSha256: fixture.inputSha256 };
}

function overlaps(left: string, right: string): boolean {
  const a = path.resolve(left), b = path.resolve(right);
  return a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
}

function rejectSymlink(file: string, label: string): void {
  let current = path.resolve(file);
  for (;;) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`${label} must not be a symlink: ${current}`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function formalProtectedPaths(): string[] {
  const raw = process.env.CARGO_CAPACITY_PROTECTED_REFS;
  if (raw === undefined || raw === "") return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("protected refs environment is invalid JSON"); }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !path.isAbsolute(item))) {
    throw new Error("protected refs environment must be absolute paths");
  }
  return value as string[];
}

function validateManagedPaths(options: FixturePipelineOrchestratorOptions, cache: string): void {
  const reserved = [options.reportOutputDir, options.materialize.fixtures, options.materialize.output, cache, ...formalProtectedPaths(), ...(options.protectedPaths ?? [])];
  rejectSymlink(options.stageRoot, "pipeline stage");
  for (const target of reserved) rejectSymlink(target, "managed output");
  if (reserved.some((target) => overlaps(options.stageRoot, target))) throw new Error("pipeline stage overlaps a managed path");
  rejectSymlink(options.binary, "Draw.io binary");
}

function stageIdentity(stage: string): { dev: number; ino: number } {
  const stat = fs.lstatSync(stage);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`pipeline stage is not a managed directory: ${stage}`);
  return { dev: stat.dev, ino: stat.ino };
}

export async function runFixturePipeline(options: FixturePipelineOrchestratorOptions): Promise<FixturePipelineRunResult> {
  const metrics = options.metrics ?? new FixtureRunMetrics();
  const resources = resourceFingerprint(options.materialize.resources, options.materialize.resourceManifest);
  const cache = cacheRoot(options.materialize.fixtures, resources);
  validateManagedPaths(options, cache);
  if (fs.existsSync(options.stageRoot)) throw new Error(`pipeline stage output already exists: ${options.stageRoot}`);
  const manifest = expectedManifest(options.materialize.fixtures, options.materialize.drawioJs);
  metrics.bind(manifest, resources);
  const fixtureRefs = refs(manifest);
  fs.mkdirSync(options.stageRoot, { recursive: true });
  const identity = stageIdentity(options.stageRoot);
  const candidateDir = path.join(options.stageRoot, "candidate");
  const officialDir = path.join(options.stageRoot, "official-retained");
  const rasterDir = path.join(options.stageRoot, "raster");
  const scoreDir = path.join(options.stageRoot, "score");
  fs.mkdirSync(officialDir);
  const coordinator = new FixturePipelineCoordinator(fixtureRefs, options.budget, "official");
  const adapter = new CandidateGenerationAdapter(coordinator, manifest.fixtures.map(candidateFixture));
  const owner = new ChildProcessOwner();
  const scoreResults = new Map<string, import("./score_parallel").ParallelScoreResult>();
  const onOfficialReady = async (fixture: Parameters<NonNullable<Parameters<typeof materialize>[1]>>[0], source: FixtureReadySource, outputDir: string): Promise<void> => {
    const slug = path.basename(fixture.input, ".drawio");
    const targetSvg = path.join(officialDir, `${slug}.svg`), targetPng = path.join(officialDir, `${slug}.png`);
    if (fs.existsSync(targetSvg) || fs.existsSync(targetPng)) throw new Error(`official fixture is duplicated: ${slug}`);
    const sourceSvg = path.join(outputDir, `${slug}.svg`), sourcePng = path.join(outputDir, `${slug}.png`);
    regular(sourceSvg); regular(sourcePng);
    if (fileSha256(path.resolve(fixture.input)) !== fixture.inputSha256) throw new Error(`official input digest mismatch: ${slug}`);
    fs.copyFileSync(sourceSvg, targetSvg); fs.copyFileSync(sourcePng, targetPng);
    if (fileSha256(sourceSvg) !== fileSha256(targetSvg) || fileSha256(sourcePng) !== fileSha256(targetPng)) throw new Error(`official output digest mismatch: ${slug}`);
    metrics.ready(source);
  };
  const pairs = fixtureRefs.map((fixture) => ({ slug: fixture.slug, officialPath: path.join(officialDir, `${fixture.slug}.png`), katanaPath: path.join(rasterDir, `${fixture.slug}.png`), officialSvgPath: path.join(officialDir, `${fixture.slug}.svg`), katanaSvgPath: path.join(candidateDir, `${fixture.slug}.svg`) }));
  const candidate = new CandidateRenderDriver({ binary: options.binary, outputDir: candidateDir, coordinator, adapter }, owner);
  const officialOptions = { coordinator, workerBudget: options.workerBudget, materialize: options.materialize, onFixtureReady: onOfficialReady };
  const officialWithRunner = options.runMaterialize === undefined ? officialOptions : { ...officialOptions, runMaterialize: options.runMaterialize };
  const official = new OfficialPoolDriver(options.workerTarget === undefined ? officialWithRunner : { ...officialWithRunner, workerTarget: options.workerTarget });
  const raster = new RasterFixtureDriver({ binary: options.binary, inputDir: candidateDir, outputDir: rasterDir, coordinator, owner });
  const scoreOptions = { pairs, outputDir: scoreDir, crop: options.crop, minScore: options.minScore, coordinator, owner, onFixtureComplete: (task: ScoreTask, result: import("./score_parallel").ParallelScoreResult) => { scoreResults.set(task.pair.slug, result); } };
  const score = new ScoreFixtureDriver(options.baselines === undefined ? scoreOptions : { ...scoreOptions, baselines: options.baselines });
  let cleanup: Promise<{ error?: unknown }> | undefined;
  const beginCleanup = () => {
    cleanup ??= owner.waitForAll().then(() => ({}), (error: unknown) => ({ error }));
  };
  const scheduler = new PipelineScheduler(coordinator, [
    metrics.jobs.wrap(candidate),
    metrics.jobs.wrap(official),
    metrics.jobs.wrap(raster),
    metrics.jobs.wrap(score),
  ], beginCleanup);
  const removeSignals = installSignalHandlers(owner, (signal) => {
    const reason = `fixture pipeline interrupted by ${signal}`;
    scheduler.cancel(reason);
  });
  try {
    await scheduler.run();
    coordinator.validateInventory(coordinator.inventory());
    coordinator.finalize();
    await owner.waitForAll();
    const report = metrics.time("reportMs", () => writeFixtureScoreReport({
      pairs,
      results: pairs.map((pair) => scoreResults.get(pair.slug)!),
      stageOutputDir: scoreDir,
      reportOutputDir: options.reportOutputDir,
      crop: options.crop,
    }));
    metrics.validate(report.scores.length);
    const current = stageIdentity(options.stageRoot);
    if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("pipeline stage identity changed before cleanup");
    metrics.time("cleanupMs", () => fs.rmSync(options.stageRoot, { recursive: true, force: true }));
    const timings = metrics.snapshot();
    return { report, timings, elapsedMs: timings.elapsedMs, budget: options.budget.snapshot() };
  } catch (error) {
    owner.terminate("SIGTERM");
    beginCleanup();
    const cleanupResult = await cleanup!;
    if ("error" in cleanupResult) throw new AggregateError([error, cleanupResult.error], "fixture pipeline cleanup failed");
    throw error;
  } finally {
    removeSignals();
  }
}
