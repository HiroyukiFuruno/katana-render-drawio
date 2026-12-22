import { expect, test } from "bun:test";
import reference from "./full-comparison-reference.json";
import { planComparison, validateReview } from "./full-comparison-plan";

const js = "vendor/drawio/32.8.0/drawio.min.js";
const resources = "src/markdown/drawio_renderer/js_runtime/resources";

test("full admission inspects every domain without reusing historical scores", () => {
  const result = planComparison(js, resources);
  expect(result.groups.length).toBe(25);
  expect(result.groups.reduce((sum, group) => sum + group.generate + group.cached, 0)).toBe(610);
  expect(result.reuseScores).toBe(false);
  expect(result.jsSha256).toHaveLength(64);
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
