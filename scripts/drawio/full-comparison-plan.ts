import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import reference from "./full-comparison-reference.json";
import { officialGeneratorFingerprint } from "./official-generator-fingerprint";
import { cacheRoot, fileSha256, manifestSource } from "./official-reference-cache";
import { partitionCache } from "./official-reference-materialize";
import { resourceFingerprint } from "./official-resource-fingerprint";

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function validateReview(review: typeof reference) {
  const { analysis, target, previous, domains } = review;
  for (const run of [target, previous]) {
    if (!Number.isSafeInteger(run.elapsedSeconds) || run.elapsedSeconds <= 0 ||
        Date.parse(run.finish) - Date.parse(run.start) !== run.elapsedSeconds * 1000) {
      throw new Error("invalid previous Draw.io measurement");
    }
  }
  if (previous.elapsedSeconds <= target.elapsedSeconds || previous.scoresSha256 !== target.scoresSha256) {
    throw new Error("different scores or missing regression between the archived runs");
  }
  if (![analysis.cause, analysis.change, analysis.rerun].every((s) => typeof s === "string" && s.trim()) ||
      !/^https:\/\/github\.com\/HiroyukiFuruno\/katana-render-drawio\/issues\/\d+#issuecomment-\d+$/.test(analysis.evidence)) {
    throw new Error("missing full comparison analysis or decision");
  }
  const rows = Object.values(domains);
  const validNumber = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (rows.length !== 25 || rows.some((row) =>
    !validNumber(row.count) || !validNumber(row.elapsedMs) || row.elapsedMs > previous.elapsedSeconds * 1000 ||
    !Number.isFinite(row.minimum) || row.minimum < 99 || row.minimum > 100
  ) || rows.reduce((n, row) => n + row.count, 0) !== 610) {
    throw new Error("incomplete previous Draw.io scores or durations");
  }
  // 過去の2ジョブの添付zipをGitHubのdigestと照合して得た測定値。現候補の合否には使わない。
  const { fixturesSha256, jsSha256 } = review;
  const receipt = sha256({ target, previous, fixturesSha256, jsSha256, domains });
  if (receipt !== "de8c25dcb4e8fea9dceff49dc4efaddd8b4dc9c27614c44c6df838a238c53e63") {
    throw new Error("full comparison data does not match the verified GitHub artifacts");
  }
}

export function planComparison(js: string, resources: string, review = reference) {
  validateReview(review);
  const start = Date.now();
  const resourceId = resourceFingerprint(resources, path.join(resources, "drawio-resource-manifest.json"));
  const root = "tests/fixtures/drawio";
  const inputs = new Bun.Glob("**/*.drawio").scanSync({ cwd: root, onlyFiles: true });
  const files = [...inputs].filter((file) => !file.startsWith("representative/")).sort();
  const folders = new Set(files.map((file) => path.dirname(file)));
  const ids: [string, string][] = [];
  const source = manifestSource(js);
  const groups = [...folders].map((folder) => {
    const key = folder.replaceAll("/", "-");
    const previous = review.domains[key as keyof typeof review.domains];
    const dir = path.resolve(root, folder);
    const expected = source.forDirectory(dir);
    if (!previous || previous.count !== expected.fixtures.length) {
      throw new Error(`stale Draw.io review for ${key}`);
    }
    for (const fixture of expected.fixtures) ids.push([fixture.input, fixture.inputSha256]);
    const { hits, missing } = partitionCache(expected, cacheRoot(dir, resourceId));
    return { key, count: previous.count, cached: hits.length, generate: missing.length, manifestSha256: sha256(expected) };
  });
  if (new Set(groups.map((g) => g.key)).size !== 25 || groups.length !== 25 || ids.length !== 610 ||
      sha256(ids.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) !== review.fixturesSha256) {
    throw new Error("full comparison inventory changed since review");
  }
  const { jsSha256 } = source;
  return {
    start, platform: process.platform, arch: process.arch, bun: Bun.version,
    generatorSha256: officialGeneratorFingerprint(),
    review, resourceId, jsSha256, sameOfficialVersion: jsSha256 === review.jsSha256,
    reuseScores: false, groups, preflightMs: Date.now() - start,
  };
}

if (import.meta.main) {
  const [output, js, resources, binary] = Bun.argv.slice(2);
  if (!output || !js || !resources || !binary) throw new Error("expected output, JS, resources and binary");
  const plan = { ...planComparison(js, resources), binarySha256: fileSha256(binary) };
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, "full-plan.json"), JSON.stringify(plan, null, 2) + "\n", { flag: "wx" });
  console.log("Prior comparison", plan.review.previous.job, plan.review.previous.elapsedSeconds, plan.review.analysis);
  console.log("Official cache eligible", plan.groups.reduce((n, group) => n + group.cached, 0), "/", 610);
}
