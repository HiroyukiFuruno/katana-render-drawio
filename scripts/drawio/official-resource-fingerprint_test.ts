import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildManifest, cacheRoot, cacheSlot, expectedManifest, publishSlot } from "./official-reference-cache";
import { partitionCache } from "./official-reference-materialize";
import { resourceFingerprint } from "./official-resource-fingerprint";

test("resource bytes and manifest changes select a different official cache", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-resource-identity-"));
  try {
    const manifest = path.join(root, "manifest.json");
    const image = path.join(root, "image.png");
    fs.writeFileSync(manifest, JSON.stringify({ resources: [{ logicalPath: "image.png" }] }));
    fs.writeFileSync(image, "first");
    const fixtures = path.join(root, "fixtures");
    const generated = path.join(root, "generated");
    fs.mkdirSync(fixtures);
    fs.mkdirSync(generated);
    fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
    fs.writeFileSync(path.join(root, "drawio.js"), "drawio");
    fs.writeFileSync(path.join(generated, "a.svg"), "svg");
    fs.writeFileSync(path.join(generated, "a.png"), "png");
    const expected = expectedManifest(fixtures, path.join(root, "drawio.js"));
    const first = resourceFingerprint(root, manifest);
    const firstCache = path.join(root, "cache", first);
    expect(publishSlot(firstCache, cacheSlot(firstCache, expected.fixtures[0]!), generated, buildManifest(expected, generated), root)).toBe(true);
    expect(partitionCache(expected, firstCache).hits).toHaveLength(1);
    expect(resourceFingerprint(root, manifest)).toBe(first);
    fs.writeFileSync(image, "second");
    const second = resourceFingerprint(root, manifest);
    expect(second).not.toBe(first);
    expect(partitionCache(expected, path.join(root, "cache", second)).missing).toHaveLength(1);
    expect(cacheRoot("fixtures", second)).not.toBe(cacheRoot("fixtures", first));
    fs.writeFileSync(manifest, JSON.stringify({ resources: [{ logicalPath: "image.png" }], version: 2 }));
    expect(resourceFingerprint(root, manifest)).not.toBe(second);
    fs.writeFileSync(manifest, JSON.stringify({ resources: [{ logicalPath: "../outside" }] }));
    expect(() => resourceFingerprint(root, manifest)).toThrow("unsafe");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
