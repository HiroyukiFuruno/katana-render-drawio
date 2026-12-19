import fs from "node:fs";
import path from "node:path";
import type { CropRect } from "katana-render-validation/reference-score/reference_compare_options";
import { MagickOps } from "katana-render-validation/reference-score/reference_image_ops";
import type { ReferencePair } from "katana-render-validation/reference-score/reference_pair";
import type { DrawioReferenceScoreBaseline } from "./reference-score";
import { FixturePipelineCoordinator, type StageTicket } from "./fixture-pipeline-coordinator";
import { ChildProcessOwner } from "./child_process_owner";
import { rasterizeOne } from "./raster_parallel";
import { frameNativePngOne } from "./frame_parallel";
import { scoreOne, type ParallelScoreOptions, type ParallelScoreResult } from "./score_parallel";
import {
  type ScheduledTask,
  type SchedulerDriver,
  type StageStartResult,
} from "./pipeline-scheduler";

function regularFile(file: string): void {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`expected regular file: ${file}`);
}

function pngFile(file: string): void {
  regularFile(file);
  const header = fs.readFileSync(file).subarray(0, 8);
  if (!header.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error(`invalid PNG output: ${file}`);
}

export interface RasterTask {
  ticket: StageTicket;
  slug: string;
  input: string;
  rawOutput: string;
  output: string;
}

export interface RasterFixtureDriverOptions {
  binary: string;
  inputDir: string;
  outputDir: string;
  coordinator: FixturePipelineCoordinator;
  owner: ChildProcessOwner;
  onFixtureComplete?: (task: RasterTask) => void | Promise<void>;
}

export class RasterFixtureDriver implements SchedulerDriver<unknown> {
  readonly stage = "raster" as const;
  private readonly aborted = new Set<number>();
  private readonly released = new Set<number>();

  constructor(private readonly options: RasterFixtureDriverOptions) {
    fs.mkdirSync(options.outputDir, { recursive: true });
    fs.mkdirSync(path.join(options.outputDir, ".native-raw"), { recursive: true });
  }

  start(): StageStartResult<unknown> {
    if (!this.options.coordinator.hasPending("raster")) return { kind: "exhausted" };
    const ticket = this.options.coordinator.startRaster();
    if (ticket === null) return { kind: "blocked" };
    const task: RasterTask = {
      ticket, slug: ticket.slug,
      input: path.join(this.options.inputDir, `${ticket.slug}.svg`),
      rawOutput: path.join(this.options.outputDir, ".native-raw", `${ticket.slug}.png`),
      output: path.join(this.options.outputDir, `${ticket.slug}.png`),
    };
    return { kind: "started", task: { id: `raster-${ticket.id}`, value: task, completion: this.run(task) } };
  }

  abort(task: ScheduledTask<unknown>, reason: string): void {
    const value = task.value as RasterTask;
    if (this.aborted.has(value.ticket.id) || this.released.has(value.ticket.id)) return;
    this.aborted.add(value.ticket.id);
    try { this.options.coordinator.abort(value.ticket, reason); }
    finally { this.options.owner.terminate("SIGTERM"); }
  }

  private async run(task: RasterTask): Promise<void> {
    let selfFailure = false;
    try {
      regularFile(task.input);
      const result = await rasterizeOne({ binary: this.options.binary, input: task.input, output: task.rawOutput }, this.options.owner);
      if (this.aborted.has(task.ticket.id)) return;
      if (result.status !== "success") {
        selfFailure = true;
        const reason = result.error ?? `raster failed: ${task.slug}`;
        this.aborted.add(task.ticket.id);
        try { this.options.coordinator.abort(task.ticket, reason); }
        finally { this.options.owner.terminate("SIGTERM"); }
        throw new Error(reason);
      }
      pngFile(task.rawOutput);
      await frameNativePngOne({ rawPng: task.rawOutput, output: task.output }, this.options.owner);
      pngFile(task.output);
      this.options.coordinator.completeRaster(task.ticket);
      this.released.add(task.ticket.id);
      await this.options.onFixtureComplete?.(task);
    } catch (error) {
      if (this.aborted.has(task.ticket.id) && !selfFailure) return;
      if (selfFailure) throw error;
      this.aborted.add(task.ticket.id);
      if (!this.released.has(task.ticket.id)) this.options.coordinator.abort(task.ticket, `raster failed: ${task.slug}`);
      this.options.owner.terminate("SIGTERM");
      throw error;
    }
  }
}

export interface ScoreTask {
  ticket: StageTicket;
  pair: ReferencePair;
  outputDir: string;
}

export interface ScoreFixtureDriverOptions {
  pairs: readonly ReferencePair[];
  outputDir: string;
  crop: CropRect | null;
  minScore: number;
  baselines?: DrawioReferenceScoreBaseline[];
  coordinator: FixturePipelineCoordinator;
  owner: ChildProcessOwner;
  onFixtureComplete?: (task: ScoreTask, result: ParallelScoreResult) => void | Promise<void>;
}

export class ScoreFixtureDriver implements SchedulerDriver<unknown> {
  readonly stage = "score" as const;
  private readonly pairBySlug = new Map<string, ReferencePair>();
  private readonly aborted = new Set<number>();
  private readonly released = new Set<number>();

  constructor(private readonly options: ScoreFixtureDriverOptions) {
    fs.mkdirSync(options.outputDir, { recursive: true });
    for (const pair of options.pairs) {
      if (!pair.slug || this.pairBySlug.has(pair.slug)) throw new Error("score pairs must have unique slugs");
      this.pairBySlug.set(pair.slug, pair);
    }
  }

  start(): StageStartResult<unknown> {
    if (!this.options.coordinator.hasPending("score")) return { kind: "exhausted" };
    const ticket = this.options.coordinator.startScore();
    if (ticket === null) return { kind: "blocked" };
    const pair = this.pairBySlug.get(ticket.slug);
    if (pair === undefined) {
      this.options.coordinator.abort(ticket, `score pair is not registered: ${ticket.slug}`);
      throw new Error(`score pair is not registered: ${ticket.slug}`);
    }
    const task: ScoreTask = { ticket, pair, outputDir: path.join(this.options.outputDir, ticket.slug) };
    return { kind: "started", task: { id: `score-${ticket.id}`, value: task, completion: this.run(task) } };
  }

  abort(task: ScheduledTask<unknown>, reason: string): void {
    const value = task.value as ScoreTask;
    if (this.aborted.has(value.ticket.id) || this.released.has(value.ticket.id)) return;
    this.aborted.add(value.ticket.id);
    try { this.options.coordinator.abort(value.ticket, reason); }
    finally { this.options.owner.terminate("SIGTERM"); }
  }

  private async run(task: ScoreTask): Promise<void> {
    try {
      for (const file of [task.pair.officialPath, task.pair.katanaPath, task.pair.officialSvgPath, task.pair.katanaSvgPath]) regularFile(file);
      const workerOptions: ParallelScoreOptions = {
        pairs: [task.pair], outputDir: task.outputDir, crop: this.options.crop,
        minScore: this.options.minScore, workers: 1,
        ...(this.options.baselines === undefined ? {} : { baselines: this.options.baselines }),
      };
      new MagickOps(task.outputDir, this.options.crop, "dark").prepare();
      const result = await scoreOne(workerOptions, task.pair, this.options.owner);
      if (this.aborted.has(task.ticket.id)) return;
      for (const file of [result.normalized.officialCanvasPath, result.normalized.katanaCanvasPath, result.normalized.officialContentPath, result.normalized.katanaContentPath, result.normalized.pairImagePath]) regularFile(file);
      if (result.score.slug !== task.ticket.slug || result.normalized.pair.slug !== task.ticket.slug) throw new Error(`score slug mismatch: ${task.ticket.slug}`);
      this.options.coordinator.completeScore(task.ticket);
      this.released.add(task.ticket.id);
      await this.options.onFixtureComplete?.(task, result);
    } catch (error) {
      if (this.aborted.has(task.ticket.id)) return;
      this.aborted.add(task.ticket.id);
      if (!this.released.has(task.ticket.id)) this.options.coordinator.abort(task.ticket, `score failed: ${task.pair.slug}`);
      this.options.owner.terminate("SIGTERM");
      throw error;
    }
  }
}
