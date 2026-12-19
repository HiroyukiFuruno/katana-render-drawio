import fs from "node:fs";
import path from "node:path";
import { FixturePipelineBudget, type FixtureStageCost } from "./compare_fixture_pipeline_options";
import { runFixturePipeline } from "./fixture-pipeline-orchestrator";
import { assertFreshDrawioOutput } from "./svg-capture";

const args = process.argv.slice(2);
if (args.length !== 6 || args.some((value) => value.length === 0)) {
  throw new Error("expected fixtures, minimum score, output, binary, official JS and resources");
}
const [fixtureArg, threshold, outputArg, binaryArg, jsArg, resourceArg] = args as [string, string, string, string, string, string];
const [fixtures, output, binary, drawioJs, resources] = [fixtureArg, outputArg, binaryArg, jsArg, resourceArg].map((value) => path.resolve(value)) as [string, string, string, string, string];
const minScore = Number(threshold);
if (!/^\d+(?:\.\d+)?$/.test(threshold) || minScore < 99 || minScore > 100) {
  throw new Error("fixture pipeline requires a minimum score from 99 to 100");
}
const peak: FixtureStageCost = { cpu: 1, memoryBytes: 1024 ** 3 };
const { budget, workerBudget, workerTarget } = FixturePipelineBudget.create(peak);
assertFreshDrawioOutput(output);
const result = await runFixturePipeline({
  binary,
  materialize: {
    fixtures,
    output: path.join(output, "official"),
    drawioJs,
    resources,
    resourceManifest: path.join(resources, "drawio-resource-manifest.json"),
  },
  stageRoot: path.join(output, "stage"),
  reportOutputDir: path.join(output, "comparison"),
  budget, workerBudget, workerTarget,
  crop: null,
  minScore,
  baselines: [],
});
const evidence = { elapsedMs: result.elapsedMs, fixtureCount: result.report.scores.length, minimumScore: result.report.minimumScore, exitCode: result.report.exitCode, remainingBudget: result.budget };
fs.writeFileSync(path.join(output, "pipeline-summary.json"), JSON.stringify(evidence, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify(evidence));
process.exitCode = result.report.exitCode;
