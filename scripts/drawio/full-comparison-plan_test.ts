import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import reference from "./full-comparison-reference.json";
import { planComparison, validateReview } from "./full-comparison-plan";
import { expectedManifest, manifestSource } from "./official-reference-cache";

const js = "vendor/drawio/32.8.0/drawio.min.js";
const resources = "src/markdown/drawio_renderer/js_runtime/resources";

test("full admission inspects every domain without reusing historical scores", () => {
  const previous = process.env.DRAWIO_REFERENCE_CACHE_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-plan-"));
  try {
    process.env.DRAWIO_REFERENCE_CACHE_ROOT = root;
    const result = planComparison(js, resources);
    expect(result.groups.length).toBe(25);
    expect(result.groups.reduce((sum, group) => sum + group.generate, 0)).toBe(610);
    expect(result.groups.every((group) => group.cached === 0)).toBe(true);
    expect(result.reuseScores).toBe(false);
    expect(result.jsSha256).toHaveLength(64);
  } finally {
    if (previous === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT;
    else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("each plan reads the current renderer once and hashes its fixtures independently", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-source-"));
  try {
    const renderer = path.join(root, "drawio.js");
    const input = path.join(root, "input.drawio");
    fs.writeFileSync(renderer, "first");
    fs.writeFileSync(input, "before");
    const source = manifestSource(renderer);
    const first = source.forDirectory(root);
    expect(first).toEqual(expectedManifest(root, renderer));
    fs.writeFileSync(renderer, "second");
    fs.writeFileSync(input, "after");
    const second = source.forDirectory(root);
    expect(second.drawioJs).toEqual(first.drawioJs);
    expect(second.fixtures).not.toEqual(first.fixtures);
    expect(expectedManifest(root, renderer).drawioJs.sha256).not.toBe(source.jsSha256);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a review cannot replace missing or failed measurements with totals", () => {
  for (const broken of [{ elapsedSeconds: -1 }, { start: "" }, { elapsedSeconds: 1 }]) {
    const review = { ...reference, previous: { ...reference.previous, ...broken } };
    expect(() => validateReview(review)).toThrow("measurement");
  }
  for (const broken of [{ count: 1 }, { minimum: 98.999 }, { elapsedMs: 0 }, { minimum: NaN }]) {
    const review = structuredClone(reference);
    Object.assign(review.domains.basic, broken);
    expect(() => validateReview(review)).toThrow("incomplete");
  }
});

test("elapsed time alone is not a decision to pay the cost of another full comparison", () => {
  for (const key of ["cause", "change", "rerun", "evidence"] as const) {
    const review = structuredClone(reference);
    review.analysis[key] = " ";
    expect(() => validateReview(review)).toThrow("decision");
  }
});

test("the review cannot be applied to other inputs of the same size", () => {
  const review = { ...reference, fixturesSha256: "0".repeat(64) };
  expect(() => planComparison(js, resources, review)).toThrow("verified GitHub artifacts");
});

test("a valid-looking reference to other sources, scores or jobs is not the verified receipt", () => {
  for (const key of ["target", "previous"] as const) {
    for (const change of [
      { source: "a".repeat(40) },
      { artifactSha256: "b".repeat(64) },
      { artifact: 123 },
      { job: reference[key].job + "0" },
    ]) {
      const review = structuredClone(reference);
      Object.assign(review[key], change);
      expect(() => validateReview(review)).toThrow("verified GitHub artifacts");
    }
  }
  expect(() => validateReview({ ...reference, target: reference.previous })).toThrow("missing regression");
  const review = structuredClone(reference);
  review.domains.basic.minimum = 99.75;
  expect(() => validateReview(review)).toThrow("verified GitHub artifacts");
});
