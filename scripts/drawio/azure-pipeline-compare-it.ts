import fs from "node:fs";
import path from "node:path";
import { drawioBinary } from "./drawio-binary";
import { PipelineBudget } from "./fixture-pipeline-budget";
import { OfficialWorkerBudget } from "./official-worker-budget";
import { runFixturePipeline } from "./fixture-pipeline-orchestrator";
import { monitorProcess } from "./azure-pipeline-compare-monitor";
import { sha256Text, sourceSnapshot, writeExclusive, writeJsonExclusive, type SourceSnapshot } from "./azure-pipeline-compare-source";
import { compareRuns } from "./azure-pipeline-compare-result";

const fixtures = path.resolve("tests/fixtures/drawio/official/templates/azure");
const binary = drawioBinary(process.env);
const drawioJs = path.resolve("vendor/drawio/32.8.0/drawio.min.js");
const resources = path.resolve("src/markdown/drawio_renderer/js_runtime/resources");
const entry = path.resolve(import.meta.dir, "azure-pipeline-compare-it.ts");
const minScore = "99";
const workerTarget = "2";

type Run = {
  name: string;
  argv: string[];
  output: string;
  cache: string;
  evidence: string;
  env: Record<string, string>;
};

function argument(args: string[], name: string): string {
  const index = args.indexOf(name);
  const value = args[index + 1];
  if (index < 0 || value === undefined) throw new Error(`missing ${name}`);
  return value;
}

function pathArgument(args: string[], name: string): string {
  return path.resolve(argument(args, name));
}

function envFor(cache: string): Record<string, string> {
  return {
    DRAWIO_REFERENCE_CACHE_ROOT: cache,
    DRAWIO_ACTIVE_GROUPS: "1",
    DRAWIO_REFERENCE_JOBS: workerTarget,
    DRAWIO_RENDER_JOBS: workerTarget,
    DRAWIO_BIN: binary,
  };
}

function assertAbsent(paths: string[]): void {
  for (const value of paths) if (fs.existsSync(value)) throw new Error(`run path exists: ${value}`);
}

async function runNew(args: string[]): Promise<void> {
  const output = pathArgument(args, "--output");
  const cache = pathArgument(args, "--cache");
  const fixtureDir = pathArgument(args, "--fixtures");
  const runBinary = pathArgument(args, "--binary");
  const runDrawioJs = pathArgument(args, "--drawio-js");
  const runResources = pathArgument(args, "--resources");
  const runMinScore = Number(argument(args, "--min-score"));
  const runWorkerTarget = Number(argument(args, "--worker-target"));
  process.env.DRAWIO_REFERENCE_CACHE_ROOT = cache;
  if (fs.existsSync(cache) && fs.readdirSync(cache).length > 0) throw new Error(`cache is not empty: ${cache}`);
  const budget = new PipelineBudget(
    { cpu: 4, memoryBytes: 4 * 1024 ** 3 },
    {
      candidate: { cpu: 1, memoryBytes: 1024 ** 3 },
      official: { cpu: 1, memoryBytes: 1024 ** 3 },
      raster: { cpu: 1, memoryBytes: 1024 ** 3 },
      score: { cpu: 1, memoryBytes: 1024 ** 3 },
    },
  );
  await runFixturePipeline({
    binary: runBinary,
    materialize: {
      fixtures: fixtureDir,
      output: path.join(output, "materialized"),
      drawioJs: runDrawioJs,
      resources: runResources,
      resourceManifest: path.join(runResources, "drawio-resource-manifest.json"),
    },
    stageRoot: path.join(output, "stage"),
    reportOutputDir: path.join(output, "comparison"),
    budget,
    workerBudget: new OfficialWorkerBudget(budget),
    workerTarget: runWorkerTarget,
    crop: null,
    minScore: runMinScore,
    baselines: [],
  });
}

async function spawnRun(run: Run, source: SourceSnapshot): Promise<number> {
  fs.mkdirSync(run.evidence, { recursive: true });
  assertAbsent([path.join(run.evidence, "argv.json"), path.join(run.evidence, "preflight.json"), path.join(run.evidence, "stdout.log"), path.join(run.evidence, "stderr.log")]);
  writeJsonExclusive(path.join(run.evidence, "argv.json"), { argv: run.argv });
  writeJsonExclusive(path.join(run.evidence, "preflight.json"), { cwd: process.cwd(), argv: run.argv, env: run.env, source });
  const stdout = path.join(run.evidence, "stdout.log");
  const stderr = path.join(run.evidence, "stderr.log");
  const stdoutFd = fs.openSync(stdout, "wx");
  let stderrFd: number | undefined;
  try {
    stderrFd = fs.openSync(stderr, "wx");
  } catch (error) {
    fs.closeSync(stdoutFd);
    throw error;
  }
  const child = Bun.spawn(run.argv, {
    cwd: process.cwd(),
    env: { ...process.env, ...run.env },
    stdout: stdoutFd,
    stderr: stderrFd,
  });
  const started = Date.now();
  const done = child.exited.then(() => undefined);
  const monitor = monitorProcess(child.pid, path.join(run.evidence, "process-samples.json"), done);
  const code = await child.exited;
  await monitor;
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);
  writeJsonExclusive(path.join(run.evidence, "timing.json"), { startedAt: new Date(started).toISOString(), elapsedMs: Date.now() - started, exit: code });
  writeExclusive(path.join(run.evidence, "exit-code"), String(code));
  return code;
}

async function runHarness(args: string[]): Promise<void> {
  const root = pathArgument(args, "--root");
  assertAbsent([root]);
  fs.mkdirSync(path.join(root, "evidence"), { recursive: true });
  const source = sourceSnapshot(entry, fixtures, drawioJs, binary, resources);
  const entryText = fs.readFileSync(entry, "utf8");
  writeExclusive(path.join(root, "evidence/source-entry.ts"), entryText);
  writeExclusive(path.join(root, "evidence/source-entry.sha256"), `${sha256Text(entryText)}\n`);
  writeJsonExclusive(path.join(root, "evidence/source.json"), source);
  const oldOutput = path.join(root, "old");
  const newOutput = path.join(root, "new");
  const oldCache = path.join(root, "cache-old");
  const newCache = path.join(root, "cache-new");
  const oldEnv = envFor(oldCache);
  const newEnv = envFor(newCache);
  const oldArgv = ["/bin/bash", path.resolve("scripts/drawio/compare_prebuilt.sh"), fixtures, minScore, oldOutput, "", binary];
  const newArgv = [
    process.execPath, entry, "--mode", "new", "--fixtures", fixtures,
    "--output", newOutput, "--cache", newCache, "--binary", binary,
    "--drawio-js", drawioJs, "--resources", resources,
    "--worker-target", workerTarget, "--min-score", minScore,
  ];
  const runs: Run[] = [
    {
      name: "old",
      argv: oldArgv,
      output: oldOutput,
      cache: oldCache,
      evidence: path.join(root, "evidence/old"),
      env: oldEnv,
    },
    {
      name: "new",
      argv: newArgv,
      output: newOutput,
      cache: newCache,
      evidence: path.join(root, "evidence/new"),
      env: newEnv,
    },
  ];
  const orderedRuns = args.includes("--new-first") ? [...runs].reverse() : runs;
  writeJsonExclusive(path.join(root, "evidence/run-order.json"), orderedRuns.map(({ name }) => name));
  for (const run of orderedRuns) {
    if (sourceSnapshot(entry, fixtures, drawioJs, binary, resources).digest !== source.digest) throw new Error(`inputs changed before ${run.name} run`);
    assertAbsent([run.output, run.cache]);
    const code = await spawnRun(run, source);
    if (code !== 0) throw new Error(`${run.name} exited ${code}`);
    if (sourceSnapshot(entry, fixtures, drawioJs, binary, resources).digest !== source.digest) throw new Error(`inputs changed during ${run.name} run`);
  }
  compareRuns(root, path.join(root, "evidence"), fixtures, drawioJs);
}

async function main(): Promise<void> {
  const modeIndex = process.argv.indexOf("--mode");
  if (modeIndex < 0 || process.argv[modeIndex + 1] === undefined) return;
  const mode = process.argv[modeIndex + 1];
  if (mode === "new") return runNew(process.argv.slice(2));
  if (mode === "harness") return runHarness(process.argv.slice(2));
}

if (import.meta.main) await main();
