import { spawn } from "node:child_process";
import path from "node:path";
import { boundedMap } from "katana-render-validation/reference-score/bounded-map";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";

export interface RasterJob {
  binary: string;
  input: string;
  output: string;
}

export interface RasterResult {
  input: string;
  output: string;
  status: "success" | "failed" | "not-started";
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

export interface RasterBatchResult {
  results: RasterResult[];
  ok: boolean;
  interrupted?: NodeJS.Signals;
}

function validate(jobs: RasterJob[], workers: number): void {
  if (!Number.isInteger(workers) || workers < 1)
    throw new Error("workers must be a positive integer");
  if (jobs.length === 0) throw new Error("at least one raster job is required");
  const slugs = jobs.map((job) => path.basename(job.input, path.extname(job.input)));
  if (new Set(slugs).size !== slugs.length) throw new Error("raster jobs must have unique slugs");
  if (new Set(jobs.map((job) => path.resolve(job.output))).size !== jobs.length)
    throw new Error("raster jobs must have unique outputs");
  for (const job of jobs) {
    if (!job.binary || !job.input || !job.output) throw new Error("raster job paths are required");
    if (path.extname(job.input) !== ".svg")
      throw new Error(`raster input must be SVG: ${job.input}`);
  }
}

export function rasterizeOne(job: RasterJob, owner: ChildProcessOwner): Promise<RasterResult> {
  return new Promise((resolve) => {
    const child = spawn(job.binary, ["rasterize", "--input", job.input, "--output", job.output], {
      stdio: ["ignore", "inherit", "inherit"],
      detached: process.platform !== "win32",
    });
    owner.add(child);
    let spawnError: string | undefined;
    child.once("error", (error) => {
      spawnError = error.message;
    });
    child.once("close", (exitCode, signal) => {
      resolve({
        input: job.input,
        output: job.output,
        status: spawnError !== undefined || exitCode !== 0 ? "failed" : "success",
        exitCode,
        signal,
        ...(spawnError === undefined ? {} : { error: spawnError }),
      });
    });
  });
}

export function rasterJobsFromSlugs(
  binary: string,
  inputDir: string,
  outputDir: string,
  slugs: string[],
): RasterJob[] {
  return slugs.map((slug) => ({
    binary,
    input: path.join(inputDir, `${slug}.svg`),
    output: path.join(outputDir, `${slug}.png`),
  }));
}

export async function rasterizeDrawioSvgs(
  jobs: RasterJob[],
  workers: number,
): Promise<RasterBatchResult> {
  validate(jobs, workers);
  const owner = new ChildProcessOwner();
  let interrupted: NodeJS.Signals | undefined;
  const removeSignalHandlers = installSignalHandlers(owner, (signal) => {
    interrupted = signal;
  });
  let results: Array<RasterResult | undefined>;
  try {
    const batch = await boundedMap(
      jobs,
      workers,
      (job) => rasterizeOne(job, owner),
      (result) => result.status === "failed",
      () => interrupted === undefined,
    );
    results = batch.results;
  } finally {
    await owner.waitForAll();
    removeSignalHandlers();
  }
  const completed = results.map((result, index) => {
    if (result !== undefined) return result;
    const job = jobs[index];
    if (job === undefined) throw new Error(`raster job missing at index ${index}`);
    return {
      input: job.input,
      output: job.output,
      status: "not-started" as const,
      exitCode: null,
      signal: null,
      error: "not started after an earlier failure or interruption",
    };
  });
  return {
    results: completed,
    ok: !interrupted && completed.every((result) => result.status === "success"),
    ...(interrupted === undefined ? {} : { interrupted }),
  };
}
