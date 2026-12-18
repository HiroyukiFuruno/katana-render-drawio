import os from "node:os";
import { boundedMap } from "katana-render-validation/reference-score/bounded-map";
import { readSystemFreeMemoryBytes } from "katana-render-validation/reference-score/parallel-budget";
import type {
  DrawioRendererOptions,
  DrawioRenderFixture,
} from "./official-renderer";
import { OfficialDrawioRenderer } from "./official-renderer";

export const OFFICIAL_WORKER_MEMORY_BYTES = 1 * 1024 ** 3;
export const OFFICIAL_MEMORY_RESERVE_BYTES = 4 * 1024 ** 3;
export const OFFICIAL_PIPELINE_COUNT = 2;

export interface OfficialParallelismInputs {
  availableParallelism: number;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  activeGroups: number;
  pipelineCount: number;
  fixtureCount: number;
}

function positive(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
}

export function calculateOfficialParallelism(input: OfficialParallelismInputs): number {
  positive(input.availableParallelism, "availableParallelism");
  positive(input.activeGroups, "activeGroups");
  positive(input.pipelineCount, "pipelineCount");
  positive(input.fixtureCount, "fixtureCount");
  if (input.activeGroups > input.availableParallelism)
    throw new Error("activeGroups must not exceed the CPU worker budget");
  if (!Number.isFinite(input.totalMemoryBytes) || input.totalMemoryBytes < 0)
    throw new Error("totalMemoryBytes must be non-negative");
  if (!Number.isFinite(input.freeMemoryBytes) || input.freeMemoryBytes < 0)
    throw new Error("freeMemoryBytes must be non-negative");
  const cpu = Math.max(
    1,
    Math.floor(input.availableParallelism / (input.activeGroups * input.pipelineCount)),
  );
  const totalPool = Math.min(
    input.totalMemoryBytes / 3,
    Math.max(0, input.freeMemoryBytes - OFFICIAL_MEMORY_RESERVE_BYTES),
  );
  const pool = totalPool / input.pipelineCount;
  const memory = Math.max(
    1,
    Math.floor(pool / (OFFICIAL_WORKER_MEMORY_BYTES * input.activeGroups)),
  );
  return Math.min(input.fixtureCount, cpu, memory);
}

export function resolveOfficialParallelism(
  requested: string,
  fixtureCount: number,
  input: Omit<OfficialParallelismInputs, "fixtureCount">,
): number {
  positive(fixtureCount, "fixtureCount");
  const limit = calculateOfficialParallelism({ ...input, fixtureCount: Number.MAX_SAFE_INTEGER });
  if (requested === "auto") return Math.min(fixtureCount, limit);
  const value = Number(requested);
  positive(value, "parallelism");
  if (value > limit) throw new Error(`parallelism must not exceed auto limit (${limit})`);
  return Math.min(fixtureCount, value);
}

function activeGroups(): number {
  const value = process.env.DRAWIO_ACTIVE_GROUPS;
  if (value === undefined) return 1;
  const count = Number(value);
  positive(count, "DRAWIO_ACTIVE_GROUPS");
  return count;
}

export function systemOfficialParallelismInputs(fixtureCount: number): OfficialParallelismInputs {
  return {
    availableParallelism: os.availableParallelism(),
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: readSystemFreeMemoryBytes(),
    activeGroups: activeGroups(),
    pipelineCount: OFFICIAL_PIPELINE_COUNT,
    fixtureCount,
  };
}

interface RendererLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  render(fixture: DrawioRenderFixture): Promise<void>;
}

export type OfficialFixtureCompleteCallback = (
  fixture: DrawioRenderFixture,
) => void | Promise<void>;

export interface OfficialRenderWorkerOptions extends DrawioRendererOptions {
  fixtures: DrawioRenderFixture[];
  parallelism: number;
  rendererFactory?: (options: DrawioRendererOptions) => RendererLike;
  onFixtureComplete?: OfficialFixtureCompleteCallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function renderOfficialFixtures(options: OfficialRenderWorkerOptions): Promise<void> {
  if (!Number.isInteger(options.parallelism) || options.parallelism < 1)
    throw new Error("parallelism must be a positive integer");
  if (options.fixtures.length === 0) throw new Error("at least one Draw.io fixture is required");

  const createRenderer =
    options.rendererFactory ?? ((rendererOptions) => new OfficialDrawioRenderer(rendererOptions));
  const renderers = new Set<RendererLike>();
  const starts = new Map<RendererLike, Promise<void>>();
  const stops = new Map<RendererLike, Promise<void>>();
  const failures: unknown[] = [];
  let failed = false;
  let next = 0;

  const close = async (renderer: RendererLike): Promise<void> => {
    const existing = stops.get(renderer);
    if (existing !== undefined) return existing;
    const stopping = (async () => {
      await starts.get(renderer)?.catch(() => undefined);
      await renderer.stop();
    })();
    stops.set(renderer, stopping);
    return stopping;
  };
  const closeAll = async (): Promise<void> => {
    const results = await Promise.allSettled([...renderers].map((renderer) => close(renderer)));
    for (const result of results) if (result.status === "rejected") failures.push(result.reason);
  };
  const worker = async (): Promise<void> => {
    const renderer = createRenderer(options);
    renderers.add(renderer);
    try {
      const start = renderer.start();
      starts.set(renderer, start);
      await start;
      while (!failed) {
        const fixture = options.fixtures[next++];
        if (fixture === undefined) return;
        await renderer.render(fixture);
        await options.onFixtureComplete?.(fixture);
        console.log(`updated ${fixture.slug}`);
      }
    } catch (error) {
      failed = true;
      failures.push(error);
      await closeAll();
      throw error;
    } finally {
      try {
        await close(renderer);
      } catch (error) {
        failures.push(error);
        if (!failed) throw error;
      }
    }
  };

  try {
    const workerIds = Array.from(
      { length: Math.min(options.parallelism, options.fixtures.length) },
      (_, index) => index,
    );
    await boundedMap(workerIds, workerIds.length, () => worker(), () => false, () => !failed);
  } catch (error) {
    failed = true;
    if (!failures.includes(error)) failures.unshift(error);
    await closeAll();
    if (failures.length > 1) {
      console.error(failures.slice(1).map(errorMessage).join("\n"));
    }
    throw error;
  } finally {
    await closeAll();
  }
}
