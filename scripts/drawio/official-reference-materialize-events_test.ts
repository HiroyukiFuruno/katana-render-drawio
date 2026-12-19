import { expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expectedManifest } from "./official-reference-materialize";
import {
  createEventRegistry,
  createGeneratedEventVerifier,
  notifyCacheFixtureReady,
} from "./official-reference-materialize-events";
import {
  OfficialFixtureEventWriter,
  type OfficialFixtureCompletionEvent,
} from "./official-fixture-event-writer";

function sha(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function event(slug: string, inputPath: string, inputSha256: string, svg: string, png: string) {
  const lines: string[] = [];
  const writer = new OfficialFixtureEventWriter("run-1", (line) => lines.push(line));
  await writer.write({ slug, inputPath, inputSha256, svgSha256: sha(svg), pngSha256: sha(png) });
  return JSON.parse(lines[0] as string) as OfficialFixtureCompletionEvent;
}

test("notifies the first verified fixture before the full inventory finishes", async () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".drawio-materialize-events-"));
  try {
    const fixturesDir = path.join(root, "fixtures");
    const output = path.join(root, "output");
    const js = path.join(root, "drawio.js");
    fs.mkdirSync(fixturesDir);
    fs.mkdirSync(output);
    fs.writeFileSync(js, "drawio");
    fs.writeFileSync(path.join(fixturesDir, "a.drawio"), "a");
    fs.writeFileSync(path.join(fixturesDir, "b.drawio"), "b");
    fs.writeFileSync(path.join(output, "a.svg"), "svg-a");
    fs.writeFileSync(path.join(output, "a.png"), "png-a");
    fs.writeFileSync(path.join(output, "b.svg"), "svg-b");
    fs.writeFileSync(path.join(output, "b.png"), "png-b");
    const expected = expectedManifest(fixturesDir, js);
    const received: string[] = [];
    const callback = createGeneratedEventVerifier(expected, expected.fixtures, output, async (fixture) => {
      received.push(fixture.input);
    });
    await callback.onEvent(await event("a", expected.fixtures[0]!.input, expected.fixtures[0]!.inputSha256, "svg-a", "png-a"));
    expect(received).toEqual([expected.fixtures[0]!.input]);
    await expect(callback.finish()).rejects.toThrow("incomplete");
    await callback.onEvent(await event("b", expected.fixtures[1]!.input, expected.fixtures[1]!.inputSha256, "svg-b", "png-b"));
    await callback.finish();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("final verification rejects stage corruption after provisional notification", async () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".drawio-materialize-events-"));
  try {
    const fixturesDir = path.join(root, "fixtures");
    const output = path.join(root, "output");
    const js = path.join(root, "drawio.js");
    fs.mkdirSync(fixturesDir);
    fs.mkdirSync(output);
    fs.writeFileSync(js, "drawio");
    fs.writeFileSync(path.join(fixturesDir, "a.drawio"), "a");
    fs.writeFileSync(path.join(output, "a.svg"), "svg-a");
    fs.writeFileSync(path.join(output, "a.png"), "png-a");
    const expected = expectedManifest(fixturesDir, js);
    const verifier = createGeneratedEventVerifier(expected, expected.fixtures, output);
    await verifier.onEvent(await event("a", expected.fixtures[0]!.input, expected.fixtures[0]!.inputSha256, "svg-a", "png-a"));
    fs.writeFileSync(path.join(output, "a.svg"), "changed");
    await expect(verifier.finish()).rejects.toThrow("output changed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("event registry is staged and binds original fixture identity", () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".drawio-materialize-events-"));
  try {
    const fixturesDir = path.join(root, "fixtures");
    const js = path.join(root, "drawio.js");
    fs.mkdirSync(fixturesDir);
    fs.writeFileSync(js, "drawio");
    fs.writeFileSync(path.join(fixturesDir, "a.drawio"), "a");
    const expected = expectedManifest(fixturesDir, js);
    const registry = createEventRegistry(root, expected.fixtures);
    const value = JSON.parse(fs.readFileSync(registry, "utf8")) as { fixtures: Array<{ inputFile: string }> };
    expect(path.isAbsolute(value.fixtures[0]?.inputFile ?? "")).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cache and generated notifications expose verified stage output in order", async () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".drawio-materialize-events-"));
  try {
    const fixturesDir = path.join(root, "fixtures");
    const output = path.join(root, "output");
    const js = path.join(root, "drawio.js");
    fs.mkdirSync(fixturesDir);
    fs.mkdirSync(output);
    fs.writeFileSync(js, "drawio");
    fs.writeFileSync(path.join(fixturesDir, "a.drawio"), "a");
    fs.writeFileSync(path.join(output, "a.svg"), "svg-a");
    fs.writeFileSync(path.join(output, "a.png"), "png-a");
    const expected = expectedManifest(fixturesDir, js);
    const ready: Array<[string, string, string]> = [];
    const callback = createGeneratedEventVerifier(expected, expected.fixtures, output, async (fixture, source, dir) => {
      ready.push([fixture.input, source, dir]);
    });
    await notifyCacheFixtureReady(async (fixture, source, dir) => {
      ready.push([fixture.input, source, dir]);
    }, expected.fixtures[0]!, output);
    await callback.onEvent(await event("a", expected.fixtures[0]!.input, expected.fixtures[0]!.inputSha256, "svg-a", "png-a"));
    await callback.finish();
    expect(ready).toEqual([
      [expected.fixtures[0]!.input, "cache", output],
      [expected.fixtures[0]!.input, "generated", output],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
