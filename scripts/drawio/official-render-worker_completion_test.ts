import { expect, test } from "bun:test";
import { renderOfficialFixtures } from "./official-render-worker";
import type { DrawioRendererOptions } from "./official-renderer";

const rendererOptions: DrawioRendererOptions = {
  outputDir: "tmp/output",
  drawioJs: "tmp/drawio.js",
  resourcesDir: "tmp/resources",
  resourceManifest: "tmp/resources/manifest.json",
};

class RecordingRenderer {
  stopped = false;
  readonly rendered: string[] = [];

  async start(): Promise<void> {}

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async render(fixture: { slug: string }): Promise<void> {
    this.rendered.push(fixture.slug);
  }
}

test("notifies each fixture after render in completion order", async () => {
  const renderers: RecordingRenderer[] = [];
  const completed: string[] = [];
  await renderOfficialFixtures({
    ...rendererOptions,
    fixtures: ["a", "b", "c"].map((slug) => ({ slug, source: "" })),
    parallelism: 1,
    rendererFactory: () => {
      const renderer = new RecordingRenderer();
      renderers.push(renderer);
      return renderer;
    },
    onFixtureComplete: (fixture) => {
      expect(renderers[0]?.rendered).toContain(fixture.slug);
      completed.push(fixture.slug);
    },
  });
  expect(completed).toEqual(["a", "b", "c"]);
  expect(renderers.every((renderer) => renderer.stopped)).toBe(true);
});

test("closes all renderers when completion notification fails", async () => {
  const renderers: RecordingRenderer[] = [];
  await expect(
    renderOfficialFixtures({
      ...rendererOptions,
      fixtures: ["a", "b"].map((slug) => ({ slug, source: "" })),
      parallelism: 2,
      rendererFactory: () => {
        const renderer = new RecordingRenderer();
        renderers.push(renderer);
        return renderer;
      },
      onFixtureComplete: () => {
        throw new Error("completion notification failed");
      },
    }),
  ).rejects.toThrow("completion notification failed");
  expect(renderers).toHaveLength(2);
  expect(renderers.every((renderer) => renderer.stopped)).toBe(true);
});
