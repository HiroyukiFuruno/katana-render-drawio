import fs from "node:fs";
import path from "node:path";
import type { CropRect } from "katana-render-validation/reference-score/reference_compare_options";
import { MagickOps, type NormalizedPair } from "katana-render-validation/reference-score/reference_image_ops";
import type { ReferencePair } from "katana-render-validation/reference-score/reference_pair";
import { ReferenceCompareReport, ReferenceCompareReportLabels } from "katana-render-validation/reference-score/reference_report";
import { DrawioReferenceScores, type DrawioReferenceScoreRow } from "./reference-score";
import type { ParallelScoreResult } from "./score_parallel";
import { assertFreshDrawioOutput } from "./svg-capture";

export interface FixtureReportOptions {
  pairs: readonly ReferencePair[];
  results: readonly ParallelScoreResult[];
  stageOutputDir: string;
  reportOutputDir: string;
  crop: CropRect | null;
}

export interface FixtureReportResult {
  normalized: NormalizedPair[];
  scores: DrawioReferenceScoreRow[];
  contactSheet: string;
  minimumScore: number;
  exitCode: 0 | 1;
}

function regularFile(file: string): void {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`expected regular file: ${file}`);
}

function outside(file: string, root: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    throw new Error(`stage output must be outside report output: ${file}`);
  }
}

function inside(file: string, root: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`result is outside stage output: ${file}`);
  }
}

function sameSlugs(expected: readonly string[], actual: readonly string[], role: string): void {
  const sort = (values: readonly string[]) => [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (JSON.stringify(sort(expected)) !== JSON.stringify(sort(actual))) {
    throw new Error(`fixture report ${role} inventory mismatch`);
  }
}

function samePair(expected: ReferencePair, actual: ReferencePair): boolean {
  return expected.slug === actual.slug && ["officialPath", "katanaPath", "officialSvgPath", "katanaSvgPath"].every((key) => {
    const field = key as keyof ReferencePair;
    return path.resolve(expected[field]) === path.resolve(actual[field]);
  });
}

function validate(options: FixtureReportOptions): Map<string, ParallelScoreResult> {
  if (options.pairs.length === 0) throw new Error("fixture report requires pairs");
  const pairSlugs = options.pairs.map((pair) => pair.slug);
  if (new Set(pairSlugs).size !== pairSlugs.length) throw new Error("fixture report pairs must be unique");
  const pairBySlug = new Map(options.pairs.map((pair) => [pair.slug, pair]));
  const results = new Map<string, ParallelScoreResult>();
  const workRoots = new Set<string>();
  for (const result of options.results) {
    const slug = result.score.slug;
    if (!slug || results.has(slug)) throw new Error(`fixture report result is duplicated: ${slug}`);
    if (result.normalized.pair.slug !== slug) throw new Error(`fixture report result slug mismatch: ${slug}`);
    const expectedPair = pairBySlug.get(slug);
    if (expectedPair === undefined || !samePair(expectedPair, result.normalized.pair)) throw new Error(`fixture report input mismatch: ${slug}`);
    results.set(slug, result);
    const workRoot = path.resolve(path.dirname(result.normalized.officialCanvasPath));
    if (workRoots.has(workRoot)) throw new Error(`fixture report stage outputs are not isolated: ${workRoot}`);
    workRoots.add(workRoot);
    for (const file of [result.normalized.officialCanvasPath, result.normalized.katanaCanvasPath, result.normalized.officialContentPath, result.normalized.katanaContentPath, result.normalized.pairImagePath]) {
      regularFile(file);
      inside(file, options.stageOutputDir);
      outside(file, options.reportOutputDir);
    }
  }
  sameSlugs(pairSlugs, [...results.keys()], "score");
  return results;
}

function copyResult(result: ParallelScoreResult, reportDir: string): NormalizedPair {
  const work = path.join(reportDir, "work");
  const sourceWork = path.dirname(result.normalized.officialCanvasPath);
  const workFiles = fs.readdirSync(sourceWork, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  for (const name of workFiles) {
    const source = path.join(sourceWork, name);
    regularFile(source);
    const target = path.join(work, name);
    if (fs.existsSync(target)) throw new Error(`fixture report output collision: ${name}`);
    fs.copyFileSync(source, target);
  }
  const targets = [
    path.join(work, path.basename(result.normalized.officialCanvasPath)),
    path.join(work, path.basename(result.normalized.katanaCanvasPath)),
    path.join(work, path.basename(result.normalized.officialContentPath)),
    path.join(work, path.basename(result.normalized.katanaContentPath)),
    path.join(reportDir, "pairs", `${result.score.slug}.png`),
  ];
  if (new Set(targets).size !== targets.length) throw new Error(`fixture report output collision: ${result.score.slug}`);
  if (fs.existsSync(targets[4]!)) throw new Error(`fixture report output collision: ${targets[4]}`);
  fs.copyFileSync(result.normalized.pairImagePath, targets[4]!);
  return {
    pair: result.normalized.pair,
    officialCanvasPath: targets[0]!,
    katanaCanvasPath: targets[1]!,
    officialContentPath: targets[2]!,
    katanaContentPath: targets[3]!,
    pairImagePath: targets[4]!,
  };
}

export function writeFixtureScoreReport(options: FixtureReportOptions): FixtureReportResult {
  const results = validate(options);
  const pairs = [...options.pairs].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  assertFreshDrawioOutput(options.reportOutputDir);
  const magick = new MagickOps(options.reportOutputDir, options.crop, "dark");
  magick.prepare();
  // prepare() must precede copying so a stale report cannot be mixed with current rows.
  const normalized = pairs.map((pair) => copyResult(results.get(pair.slug) as ParallelScoreResult, options.reportOutputDir));
  const scores = pairs.map((pair) => results.get(pair.slug)!.score);
  for (const result of normalized) {
    for (const file of [result.officialCanvasPath, result.katanaCanvasPath, result.officialContentPath, result.katanaContentPath, result.pairImagePath]) regularFile(file);
  }
  const contactSheet = magick.renderContactSheet(normalized.map((result) => result.pairImagePath));
  new ReferenceCompareReport(options.reportOutputDir, ReferenceCompareReportLabels.drawio()).write(pairs, scores, contactSheet);
  return {
    normalized,
    scores,
    contactSheet,
    minimumScore: DrawioReferenceScores.minimum(scores),
    exitCode: scores.every((score) => score.passed) ? 0 : 1,
  };
}
