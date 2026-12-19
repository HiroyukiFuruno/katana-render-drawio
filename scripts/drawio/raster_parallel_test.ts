import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rasterizeDrawioSvgs } from "./raster_parallel";

function fixture(root: string, name: string): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, `<svg>${name}</svg>`);
  return file;
}

function fakeBinary(root: string): string {
  const file = path.join(root, "fake-raster.mjs");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
const input = args[args.indexOf("--input") + 1];
const output = args[args.indexOf("--output") + 1];
if (input.endsWith("fail.svg")) process.exit(7);
if (input.endsWith("slow.svg")) await new Promise((resolve) => setTimeout(resolve, 100));
fs.copyFileSync(input, output);
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

test("rasterizes unique SVG jobs with bounded workers", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-raster-"));
  try {
    const a = fixture(root, "a.svg");
    const b = fixture(root, "b.svg");
    const result = await rasterizeDrawioSvgs(
      [a, b].map((input) => ({ binary: fakeBinary(root), input, output: `${input}.png` })),
      2,
    );
    expect(result.ok).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(fs.readFileSync(`${a}.png`, "utf8")).toContain("a.svg");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stops queued jobs after a child failure and reaps active work", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-raster-failure-"));
  try {
    const jobs = ["fail.svg", "slow.svg", "queued.svg"].map((name) => {
      const input = fixture(root, name);
      return { binary: fakeBinary(root), input, output: `${input}.png` };
    });
    const result = await rasterizeDrawioSvgs(jobs, 2);
    expect(result.ok).toBe(false);
    expect(result.results.find((item) => item.input.endsWith("fail.svg"))).toMatchObject({
      status: "failed",
      exitCode: 7,
    });
    expect(result.results.find((item) => item.input.endsWith("slow.svg"))).toMatchObject({
      status: "success",
    });
    expect(result.results.find((item) => item.input.endsWith("queued.svg"))).toMatchObject({
      status: "not-started",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects duplicate slugs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-raster-duplicate-"));
  try {
    const first = fixture(root, "a.svg");
    const second = fixture(root, "a.svg");
    await expect(
      rasterizeDrawioSvgs(
        [
          { binary: fakeBinary(root), input: first, output: `${first}.png` },
          { binary: fakeBinary(root), input: second, output: `${second}.png` },
        ],
        1,
      ),
    ).rejects.toThrow("unique slugs");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
