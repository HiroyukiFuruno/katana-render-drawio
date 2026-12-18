import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PipelineBudget, type StageCosts } from "./fixture-pipeline-budget";
import { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import {
  CandidateGenerationAdapter,
  type CandidateFixture,
  type CandidateGenerationJob,
} from "./candidate-generation-adapter";

const costs: StageCosts = {
  candidate: { cpu: 1, memoryBytes: 1 }, official: { cpu: 1, memoryBytes: 1 },
  raster: { cpu: 1, memoryBytes: 1 }, score: { cpu: 1, memoryBytes: 1 },
};

function makeFixtures(root: string, slugs = ["fast", "slow"]): CandidateFixture[] {
  return slugs.map((slug) => {
    const input = path.join(root, `${slug}.drawio`);
    const contents = `<mxfile>${slug}</mxfile>`;
    fs.writeFileSync(input, contents);
    return { slug, input, inputSha256: createHash("sha256").update(contents).digest("hex") };
  });
}

function setup(capacity = 2) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-adapter-"));
  const fixtures = makeFixtures(root);
  const budget = new PipelineBudget({ cpu: capacity, memoryBytes: capacity }, costs);
  const coordinator = new FixturePipelineCoordinator(fixtures, budget);
  return { root, fixtures, budget, adapter: new CandidateGenerationAdapter(coordinator, fixtures) };
}

function result(input: string, status: "success" | "failed" = "success", signal: NodeJS.Signals | null = null) {
  return { input, output: `${input}.svg`, status, exitCode: status === "success" ? 0 : 7, signal } as const;
}

function start(adapter: CandidateGenerationAdapter): CandidateGenerationJob {
  const result = adapter.startNext();
  if (result.kind !== "started") throw new Error(`expected started, got ${result.kind}`);
  return result.job;
}

test("leases each coordinator ticket once and releases shared budget on completion", () => {
  const ctx = setup(1);
  try {
    const first = start(ctx.adapter);
    expect(ctx.budget.snapshot()).toEqual({ cpu: 1, memoryBytes: 1 });
    ctx.adapter.complete(result(first.input));
    expect(ctx.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
    const second = start(ctx.adapter);
    ctx.adapter.complete(result(second.input));
    ctx.adapter.assertComplete();
    expect(ctx.adapter.startNext()).toEqual({ kind: "exhausted" });
  } finally { fs.rmSync(ctx.root, { recursive: true, force: true }); }
});

test("rejects failed, interrupted, changed, missing, duplicated, and incomplete events", () => {
  const ctx = setup();
  try {
    const job = start(ctx.adapter);
    expect(() => ctx.adapter.complete(result(job.input, "failed"))).toThrow("did not succeed");
    expect(() => ctx.adapter.complete(result(path.join(ctx.root, "other.drawio")))).toThrow("not active");
  } finally { fs.rmSync(ctx.root, { recursive: true, force: true }); }

  const changed = setup();
  try {
    const job = start(changed.adapter);
    fs.writeFileSync(job.input, "changed");
    expect(() => changed.adapter.complete(result(job.input))).toThrow("digest mismatch");
    expect(changed.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { fs.rmSync(changed.root, { recursive: true, force: true }); }

  const interrupted = setup();
  try {
    const job = start(interrupted.adapter);
    expect(() => interrupted.adapter.complete(result(job.input, "success", "SIGTERM"))).toThrow("did not succeed");
  } finally { fs.rmSync(interrupted.root, { recursive: true, force: true }); }

  const missing = setup();
  try {
    const job = start(missing.adapter);
    fs.rmSync(job.input);
    expect(() => missing.adapter.complete(result(job.input))).toThrow();
    expect(missing.budget.snapshot()).toEqual({ cpu: 0, memoryBytes: 0 });
  } finally { fs.rmSync(missing.root, { recursive: true, force: true }); }

  const duplicate = setup();
  try {
    const job = start(duplicate.adapter);
    duplicate.adapter.complete(result(job.input));
    expect(() => duplicate.adapter.complete(result(job.input))).toThrow("duplicated");
    expect(() => duplicate.adapter.assertComplete()).toThrow("incomplete");
  } finally { fs.rmSync(duplicate.root, { recursive: true, force: true }); }
});

test("rejects invalid hashes and releases an unregistered ticket", () => {
  const invalid = setup();
  try {
    const bad = { ...invalid.fixtures[0]!, inputSha256: "not-a-sha" };
    const badCoordinator = new FixturePipelineCoordinator([bad], new PipelineBudget({ cpu: 1, memoryBytes: 1 }, costs));
    expect(() => new CandidateGenerationAdapter(badCoordinator, [bad])).toThrow("hash is invalid");
  } finally { fs.rmSync(invalid.root, { recursive: true, force: true }); }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-unregistered-"));
  try {
    const registered = makeFixtures(root);
    const extra = makeFixtures(root, ["zz-extra"])[0]!;
    const budget = new PipelineBudget({ cpu: 3, memoryBytes: 3 }, costs);
    const coordinator = new FixturePipelineCoordinator([...registered, extra], budget);
    const adapter = new CandidateGenerationAdapter(coordinator, registered);
    start(adapter);
    start(adapter);
    expect(() => adapter.startNext()).toThrow("not registered");
    expect(budget.snapshot()).toEqual({ cpu: 2, memoryBytes: 2 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("distinguishes a budget-blocked stage from an exhausted stage", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-candidate-blocked-"));
  try {
    const candidateFixtures = makeFixtures(root);
    const budget = new PipelineBudget({ cpu: 1, memoryBytes: 1 }, costs);
    const coordinator = new FixturePipelineCoordinator(candidateFixtures, budget);
    const adapter = new CandidateGenerationAdapter(coordinator, candidateFixtures);
    const official = coordinator.startGeneration("official")!;
    expect(adapter.startNext()).toEqual({ kind: "blocked" });
    coordinator.completeGeneration(official, candidateFixtures[0]!.inputSha256);
    expect(adapter.startNext().kind).toBe("started");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
