import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { notifyFixtureComplete } from "./render_parallel_completion";
import { renderDrawioFixtures } from "./render_parallel";

function fixture(root: string, name: string): string {
  const input = path.join(root, name);
  fs.writeFileSync(input, `<mxfile>${name}</mxfile>`);
  return input;
}

function fakeBinary(root: string): string {
  const binary = path.join(root, "fake-drawio.mjs");
  fs.writeFileSync(binary, `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
const input = args[args.indexOf("--input") + 1];
const output = args[args.indexOf("--output") + 1];
if (input.endsWith("fail.drawio")) process.exit(7);
if (input.endsWith("missing.drawio")) process.exit(0);
if (input.endsWith("directory.drawio")) { fs.mkdirSync(output); process.exit(0); }
if (input.endsWith("link.drawio")) { fs.writeFileSync(output + ".target", input); fs.symlinkSync(output + ".target", output); process.exit(0); }
if (input.endsWith("late.drawio")) await new Promise((resolve) => setTimeout(resolve, 80));
if (input.endsWith("slow.drawio")) await new Promise((resolve) => setTimeout(resolve, 5000));
fs.writeFileSync(output, input);
`);
  fs.chmodSync(binary, 0o755);
  return binary;
}

test("notifies successful fixtures in completion order after writing output", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-completion-order-"));
  try {
    const events: string[] = [];
    const result = await renderDrawioFixtures({
      binary: fakeBinary(root),
      inputs: [fixture(root, "late.drawio"), fixture(root, "fast.drawio")],
      outputDir: path.join(root, "output"),
      parallelism: 2,
      onFixtureComplete: (completed) => {
        expect(fs.statSync(completed.output).isFile()).toBe(true);
        events.push(path.basename(completed.input, ".drawio"));
      },
    });
    expect(result.ok).toBe(true);
    expect(events).toEqual(["fast", "late"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("does not notify failed or not-started fixtures", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-completion-failure-"));
  try {
    const events: string[] = [];
    const result = await renderDrawioFixtures({
      binary: fakeBinary(root),
      inputs: [fixture(root, "fail.drawio"), fixture(root, "slow.drawio"), fixture(root, "queued.drawio")],
      outputDir: path.join(root, "output"),
      parallelism: 2,
      onFixtureComplete: (completed) => events.push(completed.input),
    });
    expect(result.ok).toBe(false);
    expect(events).toEqual([]);
    expect(result.results.some((item) => item.status === "not-started")).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("marks missing, directory, and symlink outputs as failed", async () => {
  for (const name of ["missing.drawio", "directory.drawio", "link.drawio"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-completion-output-"));
    try {
      const result = await renderDrawioFixtures({
        binary: fakeBinary(root), inputs: [fixture(root, name)], outputDir: path.join(root, "output"), parallelism: 1,
      });
      expect(result.ok).toBe(false);
      expect(result.results[0]).toMatchObject({ status: "failed" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("propagates unexpected output I/O errors", async () => {
  await expect(
    notifyFixtureComplete(undefined, {
      input: "input.drawio", output: "\0invalid", status: "success", exitCode: 0, signal: null,
    }),
  ).rejects.toThrow();
});

test("stops and reaps active work when completion callback fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-completion-callback-"));
  try {
    await expect(
      renderDrawioFixtures({
        binary: fakeBinary(root),
        inputs: [fixture(root, "fast.drawio"), fixture(root, "slow.drawio"), fixture(root, "queued.drawio")],
        outputDir: path.join(root, "output"), parallelism: 2,
        onFixtureComplete: () => { throw new Error("completion callback failed"); },
      }),
    ).rejects.toThrow("completion callback failed");
    expect(fs.existsSync(path.join(root, "output", "queued.svg"))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
