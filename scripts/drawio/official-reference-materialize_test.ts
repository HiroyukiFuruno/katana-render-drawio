import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildManifest,
  cacheSlot,
  complete,
  copyWithFallback,
  ensureFreshOutput,
  expectedManifest,
  inputsUnchanged,
  publishSlot,
} from "./official-reference-materialize";

test("the cache slot key binds one fixture input and the Draw.io JS", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-reference-"));
  const fixtures = path.join(root, "fixtures");
  const js = path.join(root, "drawio.js");
  fs.mkdirSync(fixtures);
  fs.writeFileSync(path.join(fixtures, "a.drawio"), "a");
  fs.writeFileSync(path.join(fixtures, "b.drawio"), "b");
  fs.writeFileSync(js, "drawio");
  const expected = expectedManifest(fixtures, js);
  const first = cacheSlot(root, expected.fixtures[0]);
  const second = cacheSlot(root, expected.fixtures[1]);
  const changedInput = { ...expected.fixtures[0], input: "other/a.drawio" };
  expect(first).not.toBe(second);
  expect(cacheSlot(root, changedInput)).not.toBe(first);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a corrupt slot is repaired without retaining a corrupt copy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-reference-"));
  const fixtures = path.join(root, "fixtures");
  const source = path.join(root, "source");
  const js = path.join(root, "drawio.js");
  fs.mkdirSync(fixtures);
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
  fs.writeFileSync(js, "drawio");
  fs.writeFileSync(path.join(source, "a.svg"), "svg");
  fs.writeFileSync(path.join(source, "a.png"), "png");
  const expected = expectedManifest(fixtures, js);
  const manifest = buildManifest(expected, source);
  const slot = cacheSlot(root, expected.fixtures[0]);
  fs.mkdirSync(slot, { recursive: true });
  fs.writeFileSync(path.join(slot, "a.png"), "broken");
  expect(publishSlot(root, slot, source, manifest, root)).toBe(true);
  expect(complete(manifest, manifest, slot)).toBe(true);
  expect(fs.readdirSync(root).some((name) => name.includes(".corrupt-"))).toBe(false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a symlinked slot is rejected without writing outside the cache root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-reference-"));
  const fixtures = path.join(root, "fixtures");
  const source = path.join(root, "source");
  const outside = path.join(root, "outside");
  const js = path.join(root, "drawio.js");
  fs.mkdirSync(fixtures);
  fs.mkdirSync(source);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
  fs.writeFileSync(js, "drawio");
  fs.writeFileSync(path.join(source, "a.svg"), "svg");
  fs.writeFileSync(path.join(source, "a.png"), "png");
  const expected = expectedManifest(fixtures, js);
  const manifest = buildManifest(expected, source);
  const slot = cacheSlot(root, expected.fixtures[0]);
  fs.symlinkSync(outside, slot, "dir");
  expect(publishSlot(root, slot, source, manifest, root)).toBe(false);
  expect(fs.readdirSync(outside)).toEqual([]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("concurrent publishers leave a complete slot", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-reference-"));
  const fixtures = path.join(root, "fixtures");
  const source = path.join(root, "source");
  const js = path.join(root, "drawio.js");
  const manifestFile = path.join(root, "manifest.json");
  fs.mkdirSync(fixtures);
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
  fs.writeFileSync(js, "drawio");
  fs.writeFileSync(path.join(source, "a.svg"), "svg");
  fs.writeFileSync(path.join(source, "a.png"), "png");
  const expected = expectedManifest(fixtures, js);
  const manifest = buildManifest(expected, source);
  const slot = cacheSlot(root, expected.fixtures[0]);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const worker = `
    import fs from "node:fs";
    import { publishSlot } from ${JSON.stringify(path.join(import.meta.dir, "official-reference-materialize.ts"))};
    const [cacheRoot, cacheSlot, sourceDir, manifestPath, temporaryRoot] = process.argv.slice(1);
    const value = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    process.exitCode = publishSlot(cacheRoot, cacheSlot, sourceDir, value, temporaryRoot) ? 0 : 1;
  `;
  const publishers = [1, 2].map(() =>
    Bun.spawn([process.execPath, "-e", worker, root, slot, source, manifestFile, root], {
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
  const exitCodes = await Promise.all(publishers.map((publisher) => publisher.exited));
  expect(exitCodes.some((code) => code === 0)).toBe(true);
  expect(complete(manifest, expected, slot)).toBe(true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("unexpected cache I/O is not downgraded to a cache miss", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-reference-"));
  const fixtures = path.join(root, "fixtures");
  const output = path.join(root, "output");
  const js = path.join(root, "drawio.js");
  fs.mkdirSync(fixtures);
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
  fs.writeFileSync(js, "drawio");
  fs.writeFileSync(path.join(output, "a.svg"), "svg");
  fs.writeFileSync(path.join(output, "a.png"), "png");
  const expected = expectedManifest(fixtures, js);
  const manifest = buildManifest(expected, output);
  const readFile = fs.readFileSync;
  fs.readFileSync = (() => {
    throw Object.assign(new Error("simulated cache I/O failure"), { code: "EIO" });
  }) as typeof fs.readFileSync;
  try {
    expect(() => complete(manifest, expected, output)).toThrow();
  } finally {
    fs.readFileSync = readFile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("manifest and output hashes reject corruption, changes, and missing fallback", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-reference-"));
  const fixtures = path.join(root, "fixtures");
  const js = path.join(root, "drawio.js");
  const output = path.join(root, "slot");
  fs.mkdirSync(fixtures);
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
  fs.writeFileSync(js, "drawio");
  fs.writeFileSync(path.join(output, "a.svg"), "svg");
  fs.writeFileSync(path.join(output, "a.png"), "png");
  const expected = expectedManifest(fixtures, js);
  const manifest = buildManifest(expected, output);
  expect(complete(manifest, expected, output)).toBe(true);
  const duplicate = {
    ...manifest,
    fixtures: [
      {
        ...manifest.fixtures[0],
        files: [manifest.fixtures[0].files[0], manifest.fixtures[0].files[0]],
      },
    ],
  };
  expect(complete(duplicate, expected, output)).toBe(false);
  fs.writeFileSync(path.join(output, "a.png"), "changed");
  expect(complete(manifest, expected, output)).toBe(false);
  fs.writeFileSync(path.join(output, "a.png"), "png");
  fs.writeFileSync(path.join(fixtures, "a.drawio"), "changed");
  const changed = expectedManifest(fixtures, js);
  expect(complete(manifest, changed, output)).toBe(false);
  expect(inputsUnchanged(expected, changed)).toBe(false);
  fs.writeFileSync(js, "new drawio");
  const changedJs = expectedManifest(fixtures, js);
  expect(cacheSlot(root, changedJs.fixtures[0])).toBe(cacheSlot(root, expected.fixtures[0]));
  expect(complete(manifest, changedJs, output)).toBe(false);
  expect(
    complete({ schema: "katana-drawio-official-reference-v1" } as never, expected, output),
  ).toBe(false);
  expect(() =>
    copyWithFallback(path.join(root, "missing"), null, path.join(root, "new-output"), manifest),
  ).toThrow();
  expect(() => ensureFreshOutput(output)).toThrow();
  fs.rmSync(root, { recursive: true, force: true });
});
