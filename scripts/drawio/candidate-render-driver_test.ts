import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PipelineBudget } from "./fixture-pipeline-budget";
import { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import { CandidateGenerationAdapter, type CandidateFixture } from "./candidate-generation-adapter";
import { ChildProcessOwner } from "./child_process_owner";
import { PipelineScheduler } from "./pipeline-scheduler";
import { CandidateRenderDriver, renderCandidateFixtures } from "./candidate-render-driver";

const costs = {
  candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 1 },
  raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 },
};

function fakeBinary(root: string): string {
  const binary = path.join(root, "fake-drawio.mjs");
  fs.writeFileSync(binary, `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2), input = args[args.indexOf("--input") + 1], output = args[args.indexOf("--output") + 1];
if (process.env.DRAWIO_CHILD_PID_FILE) fs.writeFileSync(process.env.DRAWIO_CHILD_PID_FILE, String(process.pid));
if (input.endsWith("fail.drawio")) process.exit(7);
const delay = input.endsWith("order-slow.drawio") ? 80 : (input.endsWith("slow.drawio") || input.endsWith("queued.drawio") ? 5000 : 0);
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
fs.writeFileSync(output, input);
`);
  fs.chmodSync(binary, 0o755);
  return binary;
}

function fixtures(root: string, slugs: string[]): CandidateFixture[] {
  return slugs.map((slug) => {
    const input = path.join(root, `${slug}.drawio`);
    const contents = `<mxfile>${slug}</mxfile>`;
    fs.writeFileSync(input, contents);
    return { slug, input, inputSha256: createHash("sha256").update(contents).digest("hex") };
  });
}

function setup(root: string, slugs: string[], capacity: number) {
  const entries = fixtures(root, slugs);
  const budget = new PipelineBudget({ cpu: capacity, memoryBytes: capacity }, costs);
  const coordinator = new FixturePipelineCoordinator(entries, budget);
  return { budget, coordinator, adapter: new CandidateGenerationAdapter(coordinator, entries) };
}

class CleanupFailingOwner extends ChildProcessOwner {
  override async waitForAll(): Promise<void> {
    await super.waitForAll();
    throw new Error("cleanup failed");
  }
}

test("renders two fixtures in completion order and releases budget", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-driver-order-"));
  try {
    const ctx = setup(root, ["order-slow", "fast"], 2);
    const events: string[] = [];
    await renderCandidateFixtures({
      binary: fakeBinary(root), outputDir: path.join(root, "output"), ...ctx,
      onFixtureComplete: (job) => { events.push(job.slug); },
    });
    expect(events).toEqual(["fast", "order-slow"]);
    expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    expect(fs.statSync(path.join(root, "output", "fast.svg")).isFile()).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("stops failed children and returns every started ticket", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-driver-failure-"));
  try {
    const ctx = setup(root, ["fail", "slow", "queued"], 2);
    await expect(renderCandidateFixtures({ binary: fakeBinary(root), outputDir: path.join(root, "output"), ...ctx })).rejects.toThrow();
    expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    expect(fs.existsSync(path.join(root, "output", "slow.svg"))).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("preserves fixture failure and cleanup failure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-driver-cleanup-"));
  try {
    const ctx = setup(root, ["fail"], 1);
    try {
      await renderCandidateFixtures({
        binary: fakeBinary(root), outputDir: path.join(root, "output"), owner: new CleanupFailingOwner(), ...ctx,
      });
      throw new Error("driver unexpectedly succeeded");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors.map((item) => String(item))).toEqual([
        expect.stringContaining("candidate render failed"),
        "Error: cleanup failed",
      ]);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("exports a driver for a caller-owned shared scheduler", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-driver-shared-"));
  try {
    const ctx = setup(root, ["fast"], 1);
    const owner = new ChildProcessOwner();
    const driver = new CandidateRenderDriver({ binary: fakeBinary(root), outputDir: path.join(root, "output"), ...ctx }, owner);
    await new PipelineScheduler(ctx.coordinator, [driver]).run();
    await owner.waitForAll();
    ctx.adapter.assertComplete();
    expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("interrupts a real child, reaps it, and releases its ticket", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-driver-int-"));
  try {
    const input = fixtures(root, ["slow"])[0]!;
    const binary = fakeBinary(root), pidFile = path.join(root, "child.pid"), resultFile = path.join(root, "result.json");
    const helper = path.join(root, "helper.ts");
    fs.writeFileSync(helper, `
import fs from "node:fs";
import { createHash } from "node:crypto";
import { PipelineBudget } from ${JSON.stringify(path.resolve("scripts/drawio/fixture-pipeline-budget.ts"))};
import { FixturePipelineCoordinator } from ${JSON.stringify(path.resolve("scripts/drawio/fixture-pipeline-coordinator.ts"))};
import { CandidateGenerationAdapter } from ${JSON.stringify(path.resolve("scripts/drawio/candidate-generation-adapter.ts"))};
import { renderCandidateFixtures } from ${JSON.stringify(path.resolve("scripts/drawio/candidate-render-driver.ts"))};
const input = process.argv[2], contents = fs.readFileSync(input), fixture = { slug: "slow", input, inputSha256: createHash("sha256").update(contents).digest("hex") };
const budget = new PipelineBudget({ cpu: 1, memoryBytes: 1 }, { candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 1 }, raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 } });
const coordinator = new FixturePipelineCoordinator([fixture], budget), adapter = new CandidateGenerationAdapter(coordinator, [fixture]);
try { await renderCandidateFixtures({ binary: process.argv[3], outputDir: process.argv[4], coordinator, adapter }); fs.writeFileSync(process.argv[5], JSON.stringify({ ok: true, budget: budget.snapshot() })); }
catch (error) { fs.writeFileSync(process.argv[5], JSON.stringify({ ok: false, error: String(error), budget: budget.snapshot() })); process.exitCode = 1; }
`);
    const child = spawn(process.execPath, [helper, input.input, binary, path.join(root, "output"), resultFile], {
      env: { ...process.env, DRAWIO_CHILD_PID_FILE: pidFile }, stdio: "ignore",
    });
    for (let attempt = 0; attempt < 200 && !fs.existsSync(pidFile); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(pidFile)).toBe(true);
    expect(child.kill("SIGTERM")).toBe(true);
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8")) as { ok: boolean; error: string; budget: { cpu: number; memoryBytes: number } };
    expect(result.ok).toBe(false);
    expect(result.error).toContain("interrupted");
    expect(result.budget).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
