import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildManifest,
  cacheSlot,
  materialize,
  publishSlot,
  expectedManifest,
} from "./official-reference-materialize";
import { cacheRoot } from "./official-reference-cache";
import { resourceFingerprint } from "./official-resource-fingerprint";

function testCacheRoot(fixtures: string, root: string): string {
  const manifest = path.join(root, "resources.json");
  fs.writeFileSync(manifest, JSON.stringify({ resources: [] }));
  return cacheRoot(fixtures, resourceFingerprint(root, manifest));
}

test("all cache hits notify from a verified stage before final output", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-materialize-ready-"));
  const previousCache = process.env.DRAWIO_REFERENCE_CACHE_ROOT;
  try {
    const fixtures = path.join(root, "fixtures");
    const source = path.join(root, "source");
    const drawioJs = path.join(root, "drawio.js");
    const output = path.join(root, "output");
    fs.mkdirSync(fixtures);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
    fs.writeFileSync(drawioJs, "drawio");
    fs.writeFileSync(path.join(source, "a.svg"), "svg");
    fs.writeFileSync(path.join(source, "a.png"), "png");
    process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(root, "cache");
    const expected = expectedManifest(fixtures, drawioJs);
    const rootCache = testCacheRoot(fixtures, root);
    const manifest = buildManifest(expected, source);
    expect(publishSlot(rootCache, cacheSlot(rootCache, expected.fixtures[0]!), source, manifest, root)).toBe(true);
    const ready: Array<{ source: string; stageExists: boolean; svg: string }> = [];
    const result = await materialize(
      { fixtures, output, drawioJs, resources: root, resourceManifest: path.join(root, "resources.json") },
      async (fixture, sourceName, stage) => {
        ready.push({
          source: sourceName,
          stageExists: fs.existsSync(stage),
          svg: fs.readFileSync(path.join(stage, fixture.files[0]!.path), "utf8"),
        });
      },
    );
    expect(result).toEqual({ code: 0, published: true });
    expect(process.exitCode).toBeUndefined();
    expect(ready).toEqual([{ source: "cache", stageExists: true, svg: "svg" }]);
    expect(fs.readFileSync(path.join(output, "a.svg"), "utf8")).toBe("svg");
  } finally {
    if (previousCache === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT;
    else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previousCache;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a verified-stage callback failure removes the stage", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-materialize-ready-"));
  const previousCache = process.env.DRAWIO_REFERENCE_CACHE_ROOT;
  try {
    const fixtures = path.join(root, "fixtures");
    const source = path.join(root, "source");
    const drawioJs = path.join(root, "drawio.js");
    fs.mkdirSync(fixtures);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
    fs.writeFileSync(drawioJs, "drawio");
    fs.writeFileSync(path.join(source, "a.svg"), "svg");
    fs.writeFileSync(path.join(source, "a.png"), "png");
    process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(root, "cache");
    const expected = expectedManifest(fixtures, drawioJs);
    const rootCache = testCacheRoot(fixtures, root);
    expect(publishSlot(rootCache, cacheSlot(rootCache, expected.fixtures[0]!), source, buildManifest(expected, source), root)).toBe(true);
    await expect(materialize({ fixtures, output: path.join(root, "output"), drawioJs, resources: root, resourceManifest: path.join(root, "resources.json") }, () => { throw new Error("consumer failure"); })).rejects.toThrow("consumer failure");
    expect(fs.readdirSync(root).filter((name) => name.startsWith(".drawio-official-")).length).toBe(0);
  } finally {
    if (previousCache === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT;
    else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previousCache;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("materialize retains stage until a real consumer process releases it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-materialize-ready-"));
  const previousCache = process.env.DRAWIO_REFERENCE_CACHE_ROOT;
  let consumerExit: number | null = null;
  try {
    const fixtures = path.join(root, "fixtures");
    const source = path.join(root, "source");
    const drawioJs = path.join(root, "drawio.js");
    fs.mkdirSync(fixtures);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
    fs.writeFileSync(drawioJs, "drawio");
    fs.writeFileSync(path.join(source, "a.svg"), "svg");
    fs.writeFileSync(path.join(source, "a.png"), "png");
    process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(root, "cache");
    const expected = expectedManifest(fixtures, drawioJs);
    const rootCache = testCacheRoot(fixtures, root);
    expect(publishSlot(rootCache, cacheSlot(rootCache, expected.fixtures[0]!), source, buildManifest(expected, source), root)).toBe(true);
    await materialize(
      { fixtures, output: path.join(root, "output"), drawioJs, resources: root, resourceManifest: path.join(root, "resources.json") },
      async (fixture, _source, stage) => {
        const file = path.join(stage, fixture.files[0]!.path);
        const consumer = spawn(process.execPath, ["-e", `const fs=require("node:fs");try{fs.readFileSync(${JSON.stringify(file)},"utf8");process.exit(0)}catch{process.exit(2)}`], { stdio: "ignore" });
        return { done: new Promise<void>((resolve, reject) => consumer.once("exit", (code) => { consumerExit = code; code === 0 ? resolve() : reject(new Error(`consumer exit ${code}`)); })) };
      },
    );
    expect(consumerExit).toBe(0);
  } finally {
    if (previousCache === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT;
    else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previousCache;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unresolved consumer lease retains the stage and its failure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-materialize-ready-"));
  const previousCache = process.env.DRAWIO_REFERENCE_CACHE_ROOT;
  try {
    const fixtures = path.join(root, "fixtures");
    const source = path.join(root, "source");
    const drawioJs = path.join(root, "drawio.js");
    fs.mkdirSync(fixtures);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(fixtures, "a.drawio"), "input");
    fs.writeFileSync(drawioJs, "drawio");
    fs.writeFileSync(path.join(source, "a.svg"), "svg");
    fs.writeFileSync(path.join(source, "a.png"), "png");
    process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(root, "cache");
    const expected = expectedManifest(fixtures, drawioJs);
    const rootCache = testCacheRoot(fixtures, root);
    expect(publishSlot(rootCache, cacheSlot(rootCache, expected.fixtures[0]!), source, buildManifest(expected, source), root)).toBe(true);
    await expect(materialize({ fixtures, output: path.join(root, "output"), drawioJs, resources: root, resourceManifest: path.join(root, "resources.json") }, () => ({ done: Promise.reject(new Error("consumer cleanup failed")) }))).rejects.toThrow("consumer cleanup failed");
    expect(fs.readdirSync(root).some((name) => name.startsWith(".drawio-official-"))).toBe(true);
  } finally {
    if (previousCache === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT;
    else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previousCache;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("abort rejects an unresolved lease while retaining its stage", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-materialize-ready-")); const previousCache = process.env.DRAWIO_REFERENCE_CACHE_ROOT;
  try {
    const fixtures = path.join(root, "fixtures"), source = path.join(root, "source"), drawioJs = path.join(root, "drawio.js");
    fs.mkdirSync(fixtures); fs.mkdirSync(source); fs.writeFileSync(path.join(fixtures, "a.drawio"), "input"); fs.writeFileSync(drawioJs, "drawio");
    fs.writeFileSync(path.join(source, "a.svg"), "svg"); fs.writeFileSync(path.join(source, "a.png"), "png");
    process.env.DRAWIO_REFERENCE_CACHE_ROOT = path.join(root, "cache"); const expected = expectedManifest(fixtures, drawioJs); const rootCache = testCacheRoot(fixtures, root);
    expect(publishSlot(rootCache, cacheSlot(rootCache, expected.fixtures[0]!), source, buildManifest(expected, source), root)).toBe(true);
    let release!: () => void; let started!: () => void; const began = new Promise<void>((resolve) => { started = resolve; }); const controller = new AbortController();
    const run = materialize({ fixtures, output: path.join(root, "output"), drawioJs, resources: root, resourceManifest: path.join(root, "resources.json") }, () => { started(); return { done: new Promise<void>((resolve) => { release = resolve; }) }; }, { signal: controller.signal });
    await began; controller.abort(); await expect(run).rejects.toThrow("lease aborted"); release();
    expect(fs.readdirSync(root).some((name) => name.startsWith(".drawio-official-"))).toBe(true);
  } finally { if (previousCache === undefined) delete process.env.DRAWIO_REFERENCE_CACHE_ROOT; else process.env.DRAWIO_REFERENCE_CACHE_ROOT = previousCache; fs.rmSync(root, { recursive: true, force: true }); }
});
