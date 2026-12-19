import fs from "node:fs";
import path from "node:path";
import { boundedMap } from "katana-render-validation/reference-score/bounded-map";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";
import { resolveParallelism, systemParallelismInputs } from "./parallel_budget";
import { notifyFixtureComplete, type FixtureCompleteListener } from "./render_parallel_completion";
import { runOne, type RenderResult } from "./render_single";
export type { RenderResult, RenderStatus } from "./render_single";

export interface RenderOptions {
  binary: string;
  inputs: string[];
  outputDir: string;
  parallelism: number;
  onFixtureComplete?: FixtureCompleteListener;
}
export interface RenderBatchResult {
  results: RenderResult[];
  ok: boolean;
  interrupted?: NodeJS.Signals;
}
function validate(options: RenderOptions): void {
  if (!options.binary || options.binary.includes("\0"))
    throw new Error("binary must be a non-empty path");
  if (!Number.isInteger(options.parallelism) || options.parallelism < 1) {
    throw new Error("parallelism must be a positive integer");
  }
  if (options.inputs.length === 0) throw new Error("at least one Draw.io input is required");
  const slugs = options.inputs.map((input) => {
    if (path.extname(input) !== ".drawio")
      throw new Error(`Draw.io input must end with .drawio: ${input}`);
    return path.basename(input, ".drawio");
  });
  if (new Set(slugs).size !== slugs.length)
    throw new Error("Draw.io inputs must have unique slugs");
}

export async function renderDrawioFixtures(options: RenderOptions): Promise<RenderBatchResult> {
  validate(options);
  fs.mkdirSync(options.outputDir, { recursive: true });
  const owner = new ChildProcessOwner();
  let interrupted: NodeJS.Signals | undefined;
  const terminateChildren = (signal: NodeJS.Signals): void => {
    owner.terminate(signal);
  };
  const stopForSignal = (signal: NodeJS.Signals): void => {
    interrupted = signal;
    terminateChildren(signal);
  };
  const removeSignalHandlers = installSignalHandlers(owner, stopForSignal);
  let results: Array<RenderResult | undefined>;
  try {
    const batch = await boundedMap(
      options.inputs,
      options.parallelism,
      async (input) => {
        const output = path.join(options.outputDir, `${path.basename(input, ".drawio")}.svg`);
        const result = await runOne(options.binary, input, output, owner);
        try {
          const completed = await notifyFixtureComplete(options.onFixtureComplete, result);
          if (completed.status === "failed") terminateChildren("SIGTERM");
          return completed;
        } catch (error) {
          terminateChildren("SIGTERM");
          throw error;
        }
      },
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
    const input = options.inputs[index];
    if (input === undefined) throw new Error(`render input missing at index ${index}`);
    return {
      input,
      output: path.join(options.outputDir, `${path.basename(input, ".drawio")}.svg`),
      status: "not-started" as const,
      exitCode: null,
      signal: null,
      error: "not started after an earlier failure",
    };
  });
  return {
    results: completed,
    ok: !interrupted && completed.every((result) => result.status === "success"),
    ...(interrupted === undefined ? {} : { interrupted }),
  };
}

function option(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  const value = index < 0 ? undefined : argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
  return value;
}

function validateArguments(argv: string[]): void {
  const allowed = new Set(["--binary", "--fixtures", "--output", "--parallel"]);
  if (argv.length !== 8 || argv.some((value, index) => index % 2 === 0 && !allowed.has(value))) {
    throw new Error("Expected --binary, --fixtures, --output, and --parallel options");
  }
  const flags = argv.filter((_, index) => index % 2 === 0);
  if (
    new Set(flags).size !== flags.length ||
    argv.some((value, index) => index % 2 === 1 && value.startsWith("--"))
  ) {
    throw new Error("Each option must have exactly one value");
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  validateArguments(argv);
  const binary = path.resolve(option(argv, "--binary"));
  const fixtures = path.resolve(option(argv, "--fixtures"));
  const outputDir = path.resolve(option(argv, "--output"));
  const inputs = fs
    .readdirSync(fixtures)
    .filter((name) => name.endsWith(".drawio"))
    .sort()
    .map((name) => path.join(fixtures, name));
  const requestedParallelism = option(argv, "--parallel");
  const parallelism = resolveParallelism(
    requestedParallelism,
    inputs.length,
    systemParallelismInputs(inputs.length),
  );
  console.error(
    `Draw.io render: fixtures=${inputs.length} parallel=${parallelism} mode=${requestedParallelism === "auto" ? "auto" : "explicit"}`,
  );
  reportResult(await renderDrawioFixtures({ binary, inputs, outputDir, parallelism }));
}

function reportResult(result: RenderBatchResult): void {
  if (!result.ok) {
    for (const failure of result.results.filter((item) => item.status !== "success"))
      console.error(
        `${failure.input}: ${failure.error ?? `exit ${failure.exitCode ?? failure.signal}`}`,
      );
    process.exitCode =
      result.interrupted === "SIGINT"
        ? 130
        : result.interrupted === "SIGTERM"
          ? 143
          : result.interrupted === "SIGHUP"
            ? 129
            : 1;
  }
}

if (import.meta.main) await main();
