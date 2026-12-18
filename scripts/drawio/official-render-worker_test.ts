import { expect, test } from "bun:test";
import {
  calculateOfficialParallelism,
  OFFICIAL_WORKER_MEMORY_BYTES,
  renderOfficialFixtures,
  resolveOfficialParallelism,
} from "./official-render-worker";
import type { DrawioRendererOptions } from "./official-renderer";

const gibibyte = 1024 ** 3;

test("uses one GiB per official browser worker and active groups", () => {
  expect(
    calculateOfficialParallelism({
      availableParallelism: 12,
      totalMemoryBytes: 96 * gibibyte,
      freeMemoryBytes: 80 * gibibyte,
      activeGroups: 2,
      pipelineCount: 2,
      fixtureCount: 20,
    }),
  ).toBe(3);
  expect(OFFICIAL_WORKER_MEMORY_BYTES).toBe(gibibyte);
  expect(
    calculateOfficialParallelism({
      availableParallelism: 12,
      totalMemoryBytes: 96 * gibibyte,
      freeMemoryBytes: 1 * gibibyte,
      activeGroups: 2,
      pipelineCount: 2,
      fixtureCount: 20,
    }),
  ).toBe(1);
});

test("rejects explicit parallelism above the measured official limit", () => {
  const input = {
    availableParallelism: 8,
    totalMemoryBytes: 32 * gibibyte,
    freeMemoryBytes: 32 * gibibyte,
    activeGroups: 2,
    pipelineCount: 2,
  };
  expect(resolveOfficialParallelism("auto", 20, input)).toBe(2);
  expect(resolveOfficialParallelism("2", 20, input)).toBe(2);
  expect(() => resolveOfficialParallelism("3", 20, input)).toThrow("auto limit (2)");
});

const rendererOptions: DrawioRendererOptions = {
  outputDir: "tmp/output",
  drawioJs: "tmp/drawio.js",
  resourcesDir: "tmp/resources",
  resourceManifest: "tmp/resources/manifest.json",
};

class RecordingRenderer {
  started = false;
  stopped = false;
  readonly rendered: string[] = [];

  constructor(
    private readonly failStart = false,
    private readonly failRender = false,
    private readonly stopGate?: Promise<void>,
  ) {}

  async start(): Promise<void> {
    if (this.failStart) throw new Error("start failed");
    this.started = true;
  }

  async stop(): Promise<void> {
    await this.stopGate;
    this.stopped = true;
  }

  async render(fixture: { slug: string }): Promise<void> {
    this.rendered.push(fixture.slug);
    if (this.failRender) throw new Error("render failed");
  }
}

test("assigns fixtures dynamically and reuses one renderer per worker", async () => {
  const renderers: RecordingRenderer[] = [];
  await renderOfficialFixtures({
    ...rendererOptions,
    fixtures: ["a", "b", "c", "d", "e"].map((slug) => ({ slug, source: "" })),
    parallelism: 2,
    rendererFactory: () => {
      const renderer = new RecordingRenderer();
      renderers.push(renderer);
      return renderer;
    },
  });
  expect(renderers).toHaveLength(2);
  expect(renderers.every((renderer) => renderer.started && renderer.stopped)).toBe(true);
  expect(renderers.flatMap((renderer) => renderer.rendered).sort()).toEqual(["a", "b", "c", "d", "e"]);
});

test("closes all started renderers when a worker fails", async () => {
  const renderers: RecordingRenderer[] = [];
  let created = 0;
  await expect(
    renderOfficialFixtures({
      ...rendererOptions,
      fixtures: ["a", "b"].map((slug) => ({ slug, source: "" })),
      parallelism: 2,
      rendererFactory: () => {
        const renderer = new RecordingRenderer(created++ === 0, false);
        renderers.push(renderer);
        return renderer;
      },
    }),
  ).rejects.toThrow("start failed");
  expect(renderers).toHaveLength(2);
  expect(renderers.every((renderer) => renderer.stopped)).toBe(true);
});

test("closes all renderers when rendering fails", async () => {
  const renderers: RecordingRenderer[] = [];
  let created = 0;
  await expect(
    renderOfficialFixtures({
      ...rendererOptions,
      fixtures: ["a", "b"].map((slug) => ({ slug, source: "" })),
      parallelism: 2,
      rendererFactory: () => {
        const renderer = new RecordingRenderer(false, created++ === 0);
        renderers.push(renderer);
        return renderer;
      },
    }),
  ).rejects.toThrow("render failed");
  expect(renderers).toHaveLength(2);
  expect(renderers.every((renderer) => renderer.stopped)).toBe(true);
});

test("shares a delayed stop promise across concurrent shutdown callers", async () => {
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  const renderers: RecordingRenderer[] = [];
  let completed = false;
  const result = renderOfficialFixtures({
    ...rendererOptions,
    fixtures: ["a", "b"].map((slug) => ({ slug, source: "" })),
    parallelism: 2,
    rendererFactory: () => {
      const renderer = new RecordingRenderer(renderers.length === 0, false, stopGate);
      renderers.push(renderer);
      return renderer;
    },
  }).then(
    () => "resolved",
    () => "rejected",
  );
  while (renderers.length < 2) await Promise.resolve();
  result.then(() => {
    completed = true;
  });
  await Promise.resolve();
  expect(completed).toBe(false);
  releaseStop();
  expect(await result).toBe("rejected");
  expect(renderers.every((renderer) => renderer.stopped)).toBe(true);
});
