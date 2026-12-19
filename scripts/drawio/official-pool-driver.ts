import crypto from "node:crypto";
import path from "node:path";
import type { FixturePipelineCoordinator, StageTicket } from "./fixture-pipeline-coordinator";
import type { SchedulerDriver, ScheduledTask, StageStartResult } from "./pipeline-scheduler";
import {
  expectedManifest,
  materialize,
  partitionCache,
} from "./official-reference-materialize";
import { cacheRoot } from "./official-reference-cache";
import { resourceFingerprint } from "./official-resource-fingerprint";
import type {
  FixtureReadyCallback,
  FixtureReadyLease,
  FixtureReadySource,
} from "./official-reference-materialize-events";
import type { OfficialGeneratorControl } from "./official-reference-materialize-process";
import { OfficialWorkerBudget, type BrowserWorkerToken } from "./official-worker-budget";
import { resolveOfficialParallelism, systemOfficialParallelismInputs } from "./official-render-worker";
import type { OfficialMaterializeResult } from "./official-reference-materialize";

type MaterializeOptions = Parameters<typeof materialize>[0];

export interface OfficialPoolTask {
  readonly controller: AbortController;
  readonly tickets: readonly StageTicket[];
  readonly tokens: readonly BrowserWorkerToken[];
}

export interface OfficialPoolDriverOptions {
  readonly coordinator: FixturePipelineCoordinator;
  readonly workerBudget: OfficialWorkerBudget;
  readonly materialize: MaterializeOptions;
  readonly workerTarget?: number;
  readonly hostWorkerLimit?: (fixtureCount: number) => number;
  readonly runMaterialize?: (
    options: MaterializeOptions,
    onReady: FixtureReadyCallback,
    control: OfficialGeneratorControl,
  ) => Promise<void | OfficialMaterializeResult>;
  readonly onFixtureReady?: (
    fixture: Parameters<FixtureReadyCallback>[0],
    source: FixtureReadySource,
    outputDir: string,
  ) => void | FixtureReadyLease | Promise<void | FixtureReadyLease>;
}

export class OfficialPoolDriver implements SchedulerDriver<OfficialPoolTask> {
  readonly stage = "official" as const;
  private running = false;

  constructor(private readonly options: OfficialPoolDriverOptions) {
    if (!options.coordinator.generationIsLogical) {
      throw new Error("official pool requires logical generation state");
    }
    if (!options.workerBudget.usesBudget(options.coordinator.budgetIdentity)) {
      throw new Error("official pool and coordinator must share one budget");
    }
  }

  start(): StageStartResult<OfficialPoolTask> {
    if (this.running || !this.options.coordinator.hasPending("official")) return { kind: "exhausted" };
    const expected = expectedManifest(this.options.materialize.fixtures, this.options.materialize.drawioJs);
    const refs = expected.fixtures.map((fixture) => ({ slug: path.basename(fixture.input, ".drawio"), inputSha256: fixture.inputSha256 }));
    if (!this.options.coordinator.matchesFixtures(refs)) throw new Error("official manifest does not match pipeline fixtures");
    const materializeOptions = this.options.materialize;
    const resourceId = resourceFingerprint(materializeOptions.resources, materializeOptions.resourceManifest);
    const { missing } = partitionCache(expected, cacheRoot(materializeOptions.fixtures, resourceId));
    const hostLimit = missing.length === 0 ? 0 : this.options.hostWorkerLimit?.(missing.length) ?? resolveOfficialParallelism("auto", missing.length, systemOfficialParallelismInputs(missing.length));
    const count = missing.length === 0 ? 0 : Math.min(this.options.workerTarget ?? missing.length, hostLimit, missing.length);
    if (count < 0 || !Number.isSafeInteger(count)) throw new Error("official worker target is invalid");
    if (missing.length > 0 && count === 0) throw new Error("official worker target must be positive for cache misses");
    const tokens = this.options.workerBudget.reserveAtMost(count, crypto.randomUUID());
    if (tokens === null) return { kind: "blocked" };
    const tickets: StageTicket[] = [];
    try {
      for (const _fixture of expected.fixtures) {
        const ticket = this.options.coordinator.startGeneration("official");
        if (ticket === null) throw new Error("official fixture ticket was unavailable");
        tickets.push(ticket);
      }
      const bySlug = new Map(tickets.map((ticket) => [ticket.slug, ticket]));
      const entries = expected.fixtures.map((fixture): [string, { ticket: StageTicket; inputSha256: string }] => {
        const slug = path.basename(fixture.input, ".drawio");
        const ticket = bySlug.get(slug);
        if (ticket === undefined) throw new Error(`official fixture ticket is missing: ${slug}`);
        return [fixture.input, { ticket, inputSha256: fixture.inputSha256 }];
      });
      this.running = true;
      const controller = new AbortController();
      const task: OfficialPoolTask = { controller, tickets, tokens };
      return { kind: "started", task: { id: `official-pool-${tickets[0]?.id ?? "empty"}`, value: task, completion: this.run(task, entries) } };
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      for (const ticket of tickets) {
        try { this.options.coordinator.abort(ticket, "official pool startup failed"); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
      }
      for (const token of tokens) {
        try { token.cancelBeforeStart(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
      }
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], "official pool startup cleanup failed");
      throw error;
    }
  }

  abort(task: ScheduledTask<OfficialPoolTask>, reason: string): void {
    if (reason.length === 0) throw new Error("official pool abort reason is required");
    task.value.controller.abort(reason);
  }

  private async run(task: OfficialPoolTask, ticketEntries: readonly [string, { ticket: StageTicket; inputSha256: string }][]): Promise<void> {
    const pending = new Map(ticketEntries);
    let code = 0;
    const ready: FixtureReadyCallback = async (fixture, source, outputDir) => {
      const entry = pending.get(fixture.input);
      if (entry === undefined) throw new Error(`unexpected official fixture: ${fixture.input}`);
      if (entry.inputSha256 !== fixture.inputSha256) throw new Error(`official input digest mismatch: ${fixture.input}`);
      const lease = await this.options.onFixtureReady?.(fixture, source, outputDir);
      pending.delete(fixture.input);
      this.options.coordinator.completeGeneration(entry.ticket, fixture.inputSha256);
      return lease;
    };
    const control: OfficialGeneratorControl = {
      workerCount: task.tokens.length,
      runToken: crypto.randomUUID(),
      signal: task.controller.signal,
      onCode: (value) => { code = value; },
    };
    try {
      const runMaterialize = this.options.runMaterialize ?? materialize;
      const operation = (onOwnerReaped: () => void | Promise<void>): Promise<void | OfficialMaterializeResult> =>
        runMaterialize(this.options.materialize, ready, { ...control, onOwnerReaped });
      const result = task.tokens.length > 0
        ? await this.options.workerBudget.runOwned(task.tokens, operation)
        : await runMaterialize(this.options.materialize, ready, control);
      if (result !== undefined) {
        if ((result.code === 0) !== result.published) {
          throw new Error("official materialize result publication state is inconsistent");
        }
        code = result.code;
      }
      if (code !== 0) throw new Error(`official pool exited with code ${code}`);
      if (pending.size > 0) throw new Error("official pool fixture inventory is incomplete");
    } catch (error) {
      this.options.coordinator.failPipeline(error instanceof Error ? error.message : String(error));
      for (const { ticket } of pending.values()) this.options.coordinator.abort(ticket, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.running = false;
    }
  }
}
