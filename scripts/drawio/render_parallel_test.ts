import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderDrawioFixtures } from "./render_parallel";
function fixture(root: string, name: string): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, `<mxfile>${name}</mxfile>`);
  return file;
}
function fakeBinary(root: string): string {
  const file = path.join(root, "fake-drawio.mjs");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
const input = args[args.indexOf("--input") + 1];
const output = args[args.indexOf("--output") + 1];
if (input.endsWith("fail.drawio")) process.exit(7);
if (process.env.DRAWIO_CHILD_PID_FILE) fs.writeFileSync(process.env.DRAWIO_CHILD_PID_FILE, String(process.pid));
if (process.env.DRAWIO_EXIT_ZERO_ON_TERM) process.on("SIGTERM", () => process.exit(0));
if (input.endsWith("slow.drawio")) await new Promise((resolve) => setTimeout(resolve, 5000));
fs.writeFileSync(output, input);
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}
test("renders each fixture with bounded workers and stable slug outputs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-parallel-"));
  try {
    const inputs = [fixture(root, "b.drawio"), fixture(root, "a.drawio")];
    const outputDir = path.join(root, "output");
    const result = await renderDrawioFixtures({
      binary: fakeBinary(root),
      inputs,
      outputDir,
      parallelism: 2,
    });
    expect(result.ok).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(result.results.map((item) => item.output).sort()).toEqual([
      path.join(outputDir, "a.svg"),
      path.join(outputDir, "b.svg"),
    ]);
    expect(fs.readFileSync(path.join(outputDir, "a.svg"), "utf8")).toBe(inputs[1]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("stops active and queued work after a failure while preserving results", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-parallel-failure-"));
  try {
    const inputs = [
      fixture(root, "fail.drawio"),
      fixture(root, "slow.drawio"),
      fixture(root, "queued.drawio"),
    ];
    const result = await renderDrawioFixtures({
      binary: fakeBinary(root),
      inputs,
      outputDir: path.join(root, "output"),
      parallelism: 2,
    });
    expect(result.ok).toBe(false);
    expect(result.results.find((item) => item.input.endsWith("fail.drawio"))).toMatchObject({
      status: "failed",
      exitCode: 7,
    });
    expect(result.results.find((item) => item.input.endsWith("slow.drawio"))).toMatchObject({
      status: "failed",
      signal: "SIGTERM",
    });
    expect(result.results.find((item) => item.input.endsWith("queued.drawio"))).toMatchObject({
      status: "not-started",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("rejects invalid worker and fixture arguments", async () => {
  const options = { binary: "drawio", inputs: ["one.drawio"], outputDir: "tmp", parallelism: 1 };
  await expect(renderDrawioFixtures({ ...options, parallelism: 0 })).rejects.toThrow(
    "positive integer",
  );
  await expect(renderDrawioFixtures({ ...options, inputs: ["one.svg"] })).rejects.toThrow(
    "end with .drawio",
  );
  await expect(
    renderDrawioFixtures({ ...options, inputs: ["one.drawio", "one.drawio"] }),
  ).rejects.toThrow("unique slugs");
});

test("reaps render children before the outer process exits on SIGTERM", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-parallel-signal-"));
  try {
    const input = fixture(root, "slow.drawio");
    const pidFile = path.join(root, "child.pid");
    const resultFile = path.join(root, "result.json");
    const helper = path.join(root, "helper.ts");
    fs.writeFileSync(
      helper,
      `
import fs from "node:fs";
import { renderDrawioFixtures } from ${JSON.stringify(path.resolve("scripts/drawio/render_parallel.ts"))};
const result = await renderDrawioFixtures({ binary: process.argv[2], inputs: [process.argv[3]], outputDir: process.argv[4], parallelism: 1 });
fs.writeFileSync(process.argv[5], JSON.stringify(result));
`,
    );
    const child = spawn(
      process.execPath,
      [helper, fakeBinary(root), input, path.join(root, "output"), resultFile],
      {
        env: { ...process.env, DRAWIO_CHILD_PID_FILE: pidFile },
        stdio: "ignore",
      },
    );
    for (let attempt = 0; attempt < 200 && !fs.existsSync(pidFile); attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(pidFile)).toBe(true);
    expect(child.kill("SIGTERM")).toBe(true);
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8")) as {
      ok: boolean;
      interrupted?: string;
      results: Array<{ signal: string | null }>;
    };
    expect(result.ok).toBe(false);
    expect(result.interrupted).toBe("SIGTERM");
    expect(result.results[0]?.signal).toBe("SIGTERM");
    expect(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0)).toThrow();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keeps interruption failure when a child exits zero after SIGTERM", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-parallel-zero-term-"));
  try {
    const input = fixture(root, "slow.drawio");
    const pidFile = path.join(root, "child.pid");
    const resultFile = path.join(root, "result.json");
    const helper = path.join(root, "helper.ts");
    fs.writeFileSync(
      helper,
      `
import fs from "node:fs";
import { renderDrawioFixtures } from ${JSON.stringify(path.resolve("scripts/drawio/render_parallel.ts"))};
const result = await renderDrawioFixtures({ binary: process.argv[2], inputs: [process.argv[3]], outputDir: process.argv[4], parallelism: 1 });
fs.writeFileSync(process.argv[5], JSON.stringify(result));
`,
    );
    const child = spawn(
      process.execPath,
      [helper, fakeBinary(root), input, path.join(root, "output"), resultFile],
      {
        env: { ...process.env, DRAWIO_CHILD_PID_FILE: pidFile, DRAWIO_EXIT_ZERO_ON_TERM: "1" },
        stdio: "ignore",
      },
    );
    for (let attempt = 0; attempt < 200 && !fs.existsSync(pidFile); attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(child.kill("SIGTERM")).toBe(true);
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8")) as {
      ok: boolean;
      interrupted?: string;
      results: Array<{ status: string; exitCode: number | null }>;
    };
    expect(result.ok).toBe(false);
    expect(result.interrupted).toBe("SIGTERM");
    expect(result.results[0]).toMatchObject({
      status: "failed",
      exitCode: 0,
      error: expect.stringContaining("output is missing"),
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
