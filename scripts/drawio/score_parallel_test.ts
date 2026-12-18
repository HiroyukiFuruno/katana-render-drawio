import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MagickOps } from "katana-render-validation/reference-score/reference_image_ops";
import type { ReferencePair } from "katana-render-validation/reference-score/reference_pair";
import { DrawioReferenceScorer } from "./reference-score";
import { parseWorkerResult, scoreDrawioPairs, validateScorePairs } from "./score_parallel";

function pair(slug: string): ReferencePair {
  return {
    slug,
    officialPath: `/official/${slug}.png`,
    katanaPath: `/katana/${slug}.png`,
    officialSvgPath: `/official/${slug}.svg`,
    katanaSvgPath: `/katana/${slug}.svg`,
  };
}

test("accepts unique pairs and a positive worker count", () => {
  expect(() => validateScorePairs([pair("b"), pair("a")], 2)).not.toThrow();
});

test("rejects duplicate slugs before starting workers", () => {
  expect(() => validateScorePairs([pair("a"), pair("a")], 2)).toThrow("unique slugs");
});

test("rejects a non-positive worker count before starting workers", () => {
  expect(() => validateScorePairs([pair("a")], 0)).toThrow("positive integer");
});

test("rejects a worker result whose slug differs from the requested pair", () => {
  expect(() =>
    parseWorkerResult(
      { normalized: { pair: { slug: "other" } }, score: { slug: "other" } },
      "expected",
    ),
  ).toThrow("slug mismatch");
});

test("matches the sequential scorer for a real PNG pair", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-score-parallel-"));
  try {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const official = path.join(root, "official.png");
    const candidate = path.join(root, "candidate.png");
    fs.writeFileSync(official, png);
    fs.writeFileSync(candidate, png);
    const referencePair = { ...pair("same"), officialPath: official, katanaPath: candidate };
    const parallelDir = path.join(root, "parallel");
    new MagickOps(parallelDir, null, "dark").prepare();
    const parallel = await scoreDrawioPairs({
      pairs: [referencePair],
      outputDir: parallelDir,
      crop: null,
      minScore: 99,
      workers: 1,
    });
    const sequentialMagick = new MagickOps(path.join(root, "sequential"), null, "dark");
    sequentialMagick.prepare();
    const normalized = sequentialMagick.renderPair(referencePair);
    const sequential = new DrawioReferenceScorer(sequentialMagick, 99).score([normalized])[0];
    expect(parallel[0]?.score).toEqual(sequential);
    expect(
      sequentialMagick.compareNormalizedError(
        "RMSE",
        parallel[0]?.normalized.pairImagePath as string,
        path.join(root, "sequential", "pairs", "same.png"),
      ),
    ).toBe(0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("waits for an already-started worker after a sibling failure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-score-reap-"));
  try {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const good = path.join(root, "good.png");
    fs.writeFileSync(good, png);
    const outputDir = path.join(root, "parallel");
    new MagickOps(outputDir, null, "dark").prepare();
    const badPair = {
      ...pair("bad"),
      officialPath: path.join(root, "missing.png"),
      katanaPath: good,
    };
    const goodPair = { ...pair("good"), officialPath: good, katanaPath: good };
    await expect(
      scoreDrawioPairs({
        pairs: [badPair, goodPair],
        outputDir,
        crop: null,
        minScore: 99,
        workers: 2,
      }),
    ).rejects.toThrow("score worker failed for bad");
    expect(fs.existsSync(path.join(outputDir, "pairs", "good.png"))).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
