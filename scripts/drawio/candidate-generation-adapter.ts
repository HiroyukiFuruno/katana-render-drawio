import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RenderResult } from "./render_parallel";
import {
  FixturePipelineCoordinator,
  type FixtureRef,
  type StageTicket,
} from "./fixture-pipeline-coordinator";

export interface CandidateFixture extends FixtureRef {
  input: string;
}

export interface CandidateGenerationJob extends CandidateFixture {
  ticket: StageTicket;
}

export type CandidateStartResult =
  | { kind: "started"; job: CandidateGenerationJob }
  | { kind: "blocked" }
  | { kind: "exhausted" };

const sha256Pattern = /^[0-9a-f]{64}$/;

function inputSha256(input: string): string {
  return createHash("sha256").update(fs.readFileSync(input)).digest("hex");
}

export class CandidateGenerationAdapter {
  private readonly fixtures = new Map<string, CandidateFixture>();
  private readonly active = new Map<string, CandidateGenerationJob>();
  private readonly completed = new Set<string>();

  constructor(
    private readonly coordinator: FixturePipelineCoordinator,
    fixtures: readonly CandidateFixture[],
  ) {
    if (fixtures.length === 0) throw new Error("candidate adapter requires fixtures");
    for (const fixture of fixtures) {
      if (!fixture.slug || !fixture.input || !sha256Pattern.test(fixture.inputSha256)) {
        throw new Error("candidate adapter fixture hash is invalid");
      }
      if (this.fixtures.has(fixture.slug)) throw new Error("candidate adapter fixtures must have unique identity");
      this.fixtures.set(fixture.slug, fixture);
    }
  }

  startNext(): CandidateStartResult {
    if (!this.coordinator.hasPending("candidate")) return { kind: "exhausted" };
    const ticket = this.coordinator.startGeneration("candidate");
    if (ticket === null) return { kind: "blocked" };
    const fixture = this.fixtures.get(ticket.slug);
    if (fixture === undefined) {
      this.coordinator.abort(ticket, `candidate fixture is not registered: ${ticket.slug}`);
      throw new Error(`candidate fixture is not registered: ${ticket.slug}`);
    }
    const job = { ...fixture, ticket };
    this.active.set(job.slug, job);
    return { kind: "started", job };
  }

  complete(result: RenderResult): void {
    const slug = path.basename(result.input, ".drawio");
    if (this.completed.has(slug)) throw new Error(`candidate completion is duplicated: ${slug}`);
    const job = this.active.get(slug);
    if (job === undefined || path.resolve(job.input) !== path.resolve(result.input)) {
      const reason = `candidate completion is not active: ${slug}`;
      if (job !== undefined) this.abort(job, reason);
      throw new Error(reason);
    }
    if (result.status !== "success" || result.exitCode !== 0 || result.signal !== null) {
      const reason = `candidate render did not succeed: ${result.input}`;
      this.abort(job, reason);
      throw new Error(reason);
    }
    let actualSha256: string;
    try {
      actualSha256 = inputSha256(job.input);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.abort(job, `candidate input read failed: ${detail}`);
      throw error;
    }
    if (actualSha256 !== job.inputSha256) {
      const reason = `candidate input digest mismatch: ${slug}`;
      this.abort(job, reason);
      throw new Error(reason);
    }
    try {
      this.coordinator.completeGeneration(job.ticket, actualSha256);
    } catch (error) {
      this.active.delete(slug);
      throw error;
    }
    this.active.delete(slug);
    this.completed.add(slug);
  }

  assertComplete(): void {
    if (this.active.size > 0 || this.completed.size !== this.fixtures.size) {
      throw new Error("candidate generation is incomplete");
    }
  }

  abort(job: CandidateGenerationJob, reason: string): void {
    this.active.delete(job.slug);
    this.coordinator.abort(job.ticket, reason);
  }
}
