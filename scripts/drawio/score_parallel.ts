import { spawn } from "node:child_process";
import { boundedMap } from "katana-render-validation/reference-score/bounded-map";
import type { CropRect } from "katana-render-validation/reference-score/reference_compare_options";
import type { NormalizedPair } from "katana-render-validation/reference-score/reference_image_ops";
import type { ReferencePair } from "katana-render-validation/reference-score/reference_pair";
import type { DrawioReferenceScoreBaseline, DrawioReferenceScoreRow } from "./reference-score";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";

export interface ParallelScoreOptions {
  pairs: ReferencePair[];
  outputDir: string;
  crop: CropRect | null;
  minScore: number;
  baselines?: DrawioReferenceScoreBaseline[];
  workers: number;
}

export interface ParallelScoreResult {
  normalized: NormalizedPair;
  score: DrawioReferenceScoreRow;
}

export function validateScorePairs(pairs: ReferencePair[], workers: number): void {
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("workers must be a positive integer");
  }
  const slugs = pairs.map((pair) => pair.slug);
  if (new Set(slugs).size !== slugs.length) {
    throw new Error("score pairs must have unique slugs");
  }
}

function requestFor(options: ParallelScoreOptions, pair: ReferencePair): string {
  return JSON.stringify({
    pair,
    outputDir: options.outputDir,
    crop: options.crop,
    minScore: options.minScore,
    baselines: options.baselines ?? [],
  });
}

export function parseWorkerResult(value: unknown, expectedSlug: string): ParallelScoreResult {
  if (
    typeof value !== "object" ||
    value === null ||
    !("normalized" in value) ||
    !("score" in value)
  ) {
    throw new Error("worker result must contain normalized and score");
  }
  const result = value as { normalized: { pair?: { slug?: unknown } }; score: { slug?: unknown } };
  if (result.normalized.pair?.slug !== expectedSlug || result.score.slug !== expectedSlug) {
    throw new Error(`worker result slug mismatch for ${expectedSlug}`);
  }
  return value as ParallelScoreResult;
}

export function scoreOne(
  options: ParallelScoreOptions,
  pair: ReferencePair,
  owner: ChildProcessOwner,
): Promise<ParallelScoreResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [`${import.meta.dir}/score_worker.ts`, requestFor(options, pair)],
      { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
    );
    owner.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(`score worker failed for ${pair.slug}: ${stderr.trim() || signal || code}`),
        );
        return;
      }
      try {
        resolve(parseWorkerResult(JSON.parse(stdout), pair.slug));
      } catch (error) {
        reject(new Error(`score worker returned invalid JSON for ${pair.slug}: ${String(error)}`));
      }
    });
  });
}

export async function scoreDrawioPairs(
  options: ParallelScoreOptions,
): Promise<ParallelScoreResult[]> {
  validateScorePairs(options.pairs, options.workers);
  const owner = new ChildProcessOwner();
  let interrupted: Error | undefined;
  const removeSignalHandlers = installSignalHandlers(owner, (signal) => {
    interrupted = new Error(`score workers interrupted by ${signal}`);
  });
  let results: Array<ParallelScoreResult | undefined>;
  try {
    const batch = await boundedMap(
      options.pairs,
      options.workers,
      (pair) => scoreOne(options, pair, owner),
      () => false,
      () => interrupted === undefined,
    );
    results = batch.results;
  } catch (error) {
    if (interrupted !== undefined) throw interrupted;
    throw error;
  } finally {
    await owner.waitForAll();
    removeSignalHandlers();
  }
  if (interrupted !== undefined) throw interrupted;
  return results.map((result, index) => {
    if (result === undefined) throw new Error(`score result is missing at index ${index}`);
    return result;
  });
}
