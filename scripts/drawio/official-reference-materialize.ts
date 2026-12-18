import fs from "node:fs";
import path from "node:path";
import { getOptionValue, printHelpIfRequested } from "./cli-options";
import type { FixtureRecord, Manifest } from "./official-reference-cache";
import {
  buildManifest,
  cacheRoot,
  cacheSlot,
  complete,
  copyComplete,
  copyWithFallback,
  ensureFreshOutput,
  expectedManifest,
  inputsUnchanged,
  publishSlot,
  readManifest,
} from "./official-reference-cache";
import { expandHome } from "./official-renderer";
import {
  createEventRegistry,
  createFixtureReadyCollector,
  FixtureReadyLeaseFailure,
  notifyCacheFixtureReady,
  type FixtureReadyCallback,
} from "./official-reference-materialize-events";
import { runOfficialGenerator, type OfficialGeneratorControl } from "./official-reference-materialize-process";
import { isOfficialFixtureCleanupFailure } from "./official-fixture-event-process";
import { publishGenerated, type CacheHit } from "./official-reference-materialize-publish";
export type OfficialMaterializeResult = Readonly<{ code: number; published: boolean }>;

function parseArguments(argv: string[]) {
  const fixtures = path.resolve(getOptionValue(argv, "--fixtures", "tests/fixtures/drawio/basic"));
  const output = path.resolve(getOptionValue(argv, "--output", path.join(fixtures, "official")));
  if (!argv.includes("--output") || output === path.join(fixtures, "official")) {
    throw new Error("--output must be an explicit non-official directory");
  }
  ensureFreshOutput(output);
  const drawioJs = path.resolve(
    expandHome(
      getOptionValue(argv, "--drawio-js", process.env.DRAWIO_JS ?? "~/.local/katana/drawio.min.js"),
    ),
  );
  const resources = path.resolve(
    getOptionValue(argv, "--resources", "src/markdown/drawio_renderer/js_runtime/resources"),
  );
  const resourceManifest = path.resolve(
    getOptionValue(
      argv,
      "--resource-manifest",
      path.join(resources, "drawio-resource-manifest.json"),
    ),
  );
  return { fixtures, output, drawioJs, resources, resourceManifest };
}
export function partitionCache(expected: Manifest, root: string) {
  const hits: CacheHit[] = [];
  const missing: FixtureRecord[] = [];
  for (const fixture of expected.fixtures) {
    const slot = cacheSlot(root, fixture);
    const manifest = readManifest(path.join(slot, ".official-reference-manifest.json"));
    if (manifest && complete(manifest, { ...expected, fixtures: [fixture] }, slot)) {
      hits.push({ fixture, slot, manifest });
    } else {
      missing.push(fixture);
    }
  }
  return { hits, missing };
}
export async function materialize(
  options: ReturnType<typeof parseArguments>,
  onReady?: FixtureReadyCallback,
  control?: OfficialGeneratorControl,
): Promise<OfficialMaterializeResult> {
  const expected = expectedManifest(options.fixtures, options.drawioJs);
  const root = cacheRoot(options.fixtures);
  const readiness = createFixtureReadyCollector(onReady, control?.signal);
  fs.mkdirSync(path.dirname(options.output), { recursive: true });
  let { hits, missing } = partitionCache(expected, root);
  if (
    missing.length === 0 &&
    inputsUnchanged(expected, expectedManifest(options.fixtures, options.drawioJs))
  ) {
    if (onReady === undefined) {
      const failedHits = hits.filter((hit) => !copyComplete(hit.slot, options.output, hit.manifest));
      if (failedHits.length === 0) return { code: 0, published: true };
      missing = failedHits.map((hit) => hit.fixture);
      hits = hits.filter((hit) => !failedHits.includes(hit));
    } else {
      const stage = fs.mkdtempSync(path.join(path.dirname(options.output), ".drawio-official-"));
      const stagedOutput = path.join(stage, "output");
      let stageCleanupSafe = true;
      let primaryFailure: unknown;
      try {
        for (const hit of hits) {
          if (!copyComplete(hit.slot, stagedOutput, hit.manifest))
            throw new Error("official cache changed during read");
          await notifyCacheFixtureReady(readiness.callback, hit.fixture, stagedOutput);
        }
        await readiness.wait();
        if (!inputsUnchanged(expected, expectedManifest(options.fixtures, options.drawioJs))) throw new Error("Draw.io JS or fixture input changed during official generation");
        for (const hit of hits) {
          if (!copyComplete(hit.slot, options.output, hit.manifest))
            throw new Error("official cache changed during read");
        }
        return { code: 0, published: true };
      } catch (error) {
        primaryFailure = error;
        stageCleanupSafe = !isOfficialFixtureCleanupFailure(error) && !(error instanceof FixtureReadyLeaseFailure);
        if (!stageCleanupSafe) console.error(`Draw.io official generation retained for cleanup review: ${stage}`);
        throw error;
      } finally {
        try {
          await readiness.wait();
        } catch (error) {
          stageCleanupSafe = false;
          if (primaryFailure !== undefined) throw new AggregateError([primaryFailure, error], "official stage consumer cleanup failed");
          throw error;
        }
        if (stageCleanupSafe) fs.rmSync(stage, { recursive: true, force: true });
      }
    }
  }
  const stage = fs.mkdtempSync(path.join(path.dirname(options.output), ".drawio-official-"));
  const stagedFixtures = path.join(stage, "fixtures");
  const stagedOutput = path.join(stage, "output");
  let stageCleanupSafe = true;
  let primaryFailure: unknown;
  try {
    fs.mkdirSync(stagedFixtures);
    for (const fixture of missing) {
      const name = path.basename(fixture.input);
      fs.copyFileSync(path.join(options.fixtures, name), path.join(stagedFixtures, name));
    }
    const eventRegistry = createEventRegistry(stage, missing);
    for (const hit of hits) {
      if (!copyComplete(hit.slot, stagedOutput, hit.manifest)) throw new Error("official cache changed during read");
      await notifyCacheFixtureReady(readiness.callback, hit.fixture, stagedOutput);
    }
    const generation = await runOfficialGenerator(
      stagedFixtures,
      stagedOutput,
      options.drawioJs,
      options.resources,
      options.resourceManifest,
      expected,
      missing,
      eventRegistry,
      readiness.callback,
      control,
    );
    if (generation.code !== 0) { await readiness.wait(); return { code: generation.code, published: false }; }
    const current = expectedManifest(options.fixtures, options.drawioJs);
    if (!inputsUnchanged(expected, current))
      throw new Error("Draw.io JS or fixture input changed during official generation");
    await readiness.wait();
    await generation.verify();
    await publishGenerated(root, expected, hits, missing, stagedOutput, options.output);
    return { code: 0, published: true };
  } catch (error) {
    primaryFailure = error;
    stageCleanupSafe = !isOfficialFixtureCleanupFailure(error) && !(error instanceof FixtureReadyLeaseFailure);
    if (!stageCleanupSafe) {
      console.error(`Draw.io official generation retained for cleanup review: ${stage}`);
    }
    throw error;
  } finally {
    try {
      await readiness.wait();
    } catch (error) {
      stageCleanupSafe = false;
      if (primaryFailure !== undefined) throw new AggregateError([primaryFailure, error], "official stage consumer cleanup failed");
      throw error;
    }
    if (stageCleanupSafe) fs.rmSync(stage, { recursive: true, force: true });
  }
}
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const usage =
    "Usage: bun run scripts/drawio/official-reference-materialize.ts --fixtures DIR --output DIR --drawio-js FILE --resources DIR --resource-manifest FILE";
  if (printHelpIfRequested(argv, usage)) return;
  const result = await materialize(parseArguments(argv));
  if (result.code !== 0) process.exitCode = result.code;
}
export {
  buildManifest,
  cacheSlot,
  complete,
  copyWithFallback,
  ensureFreshOutput,
  expectedManifest,
  inputsUnchanged,
  publishSlot,
};
if (import.meta.main)
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
