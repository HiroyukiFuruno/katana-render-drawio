import { CropRect } from "katana-render-validation/reference-score/reference_compare_options";
import { MagickOps } from "katana-render-validation/reference-score/reference_image_ops";
import type { ReferencePair } from "katana-render-validation/reference-score/reference_pair";
import { type DrawioReferenceScoreBaseline, DrawioReferenceScorer } from "./reference-score";

interface WorkerRequest {
  pair: ReferencePair;
  outputDir: string;
  crop: { x: number; y: number; width: number; height: number } | null;
  minScore: number;
  baselines: DrawioReferenceScoreBaseline[];
}

function readRequest(): WorkerRequest {
  const input = process.argv[2];
  if (input === undefined) throw new Error("score worker request is missing");
  const request = JSON.parse(input) as WorkerRequest;
  if (request.pair.slug.length === 0) throw new Error("score worker pair slug is empty");
  return request;
}

function run(request: WorkerRequest) {
  const crop =
    request.crop === null
      ? null
      : new CropRect(request.crop.x, request.crop.y, request.crop.width, request.crop.height);
  const magick = new MagickOps(request.outputDir, crop, "dark");
  const normalized = magick.renderPair(request.pair);
  const score = new DrawioReferenceScorer(magick, request.minScore, request.baselines).score([
    normalized,
  ])[0];
  if (score === undefined) throw new Error(`score is missing for ${request.pair.slug}`);
  process.stdout.write(JSON.stringify({ normalized, score }));
}

try {
  run(readRequest());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
