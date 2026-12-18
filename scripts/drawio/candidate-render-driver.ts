import fs from "node:fs";
import path from "node:path";
import type { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";
import {
  CandidateGenerationAdapter,
  type CandidateGenerationJob,
} from "./candidate-generation-adapter";
import {
  PipelineScheduler,
  type ScheduledTask,
  type SchedulerDriver,
  type StageStartResult,
} from "./pipeline-scheduler";
import { notifyFixtureComplete } from "./render_parallel_completion";
import { runOne } from "./render_single";

export interface CandidateRenderOptions {
  binary: string;
  outputDir: string;
  coordinator: FixturePipelineCoordinator;
  adapter: CandidateGenerationAdapter;
  onFixtureComplete?: (job: CandidateGenerationJob) => void | Promise<void>;
  owner?: ChildProcessOwner;
}

export class CandidateRenderDriver implements SchedulerDriver<unknown> {
  readonly stage = "candidate" as const;
  private readonly aborted = new Set<string>();

  constructor(
    private readonly options: CandidateRenderOptions,
    private readonly owner: ChildProcessOwner,
  ) {
    fs.mkdirSync(options.outputDir, { recursive: true });
  }

  start(): StageStartResult<unknown> {
    const next = this.options.adapter.startNext();
    if (next.kind !== "started") return next;
    const job = next.job;
    const output = path.join(this.options.outputDir, `${job.slug}.svg`);
    const task: ScheduledTask<unknown> = {
      id: `candidate-${job.ticket.id}`,
      value: job,
      completion: this.render(`candidate-${job.ticket.id}`, job, output),
    };
    return { kind: "started", task };
  }

  abort(task: ScheduledTask<unknown>, reason: string): void {
    if (this.aborted.has(task.id)) return;
    this.aborted.add(task.id);
    try {
      this.options.adapter.abort(task.value as CandidateGenerationJob, reason);
    } finally {
      this.owner.terminate("SIGTERM");
    }
  }

  private async render(id: string, job: CandidateGenerationJob, output: string): Promise<void> {
    let outputChecked = false;
    let selfFailure = false;
    try {
      const result = await runOne(this.options.binary, job.input, output, this.owner);
      if (this.aborted.has(id)) return;
      const completed = await notifyFixtureComplete(undefined, result);
      outputChecked = true;
      if (completed.status === "failed") {
        const reason = completed.error ?? `candidate render failed: ${job.slug}`;
        selfFailure = true;
        this.aborted.add(id);
        try {
          this.options.adapter.abort(job, reason);
        } finally {
          this.owner.terminate("SIGTERM");
        }
        throw new Error(reason);
      }
      this.options.adapter.complete(completed);
      await this.options.onFixtureComplete?.(job);
    } catch (error) {
      if (this.aborted.has(id) && !selfFailure) return;
      if (selfFailure) throw error;
      this.aborted.add(id);
      if (!outputChecked) {
        const detail = error instanceof Error ? error.message : String(error);
        this.options.adapter.abort(job, `candidate output check failed: ${detail}`);
      }
      this.owner.terminate("SIGTERM");
      throw error;
    }
  }
}

export async function renderCandidateFixtures(options: CandidateRenderOptions): Promise<void> {
  fs.mkdirSync(options.outputDir, { recursive: true });
  const owner = options.owner ?? new ChildProcessOwner();
  const driver = new CandidateRenderDriver(options, owner);
  const scheduler = new PipelineScheduler(options.coordinator, [driver]);
  let interrupted: NodeJS.Signals | undefined;
  const removeSignalHandlers = installSignalHandlers(owner, (signal) => {
    interrupted = signal;
    owner.terminate(signal);
    scheduler.cancel(`candidate render interrupted by ${signal}`);
  });
  let failed = false;
  let failure: unknown;
  try {
    await scheduler.run();
    if (interrupted !== undefined) throw new Error(`candidate render interrupted by ${interrupted}`);
    options.adapter.assertComplete();
  } catch (error) {
    failed = true;
    failure = error;
  }
  let cleanupFailed = false;
  let cleanupFailure: unknown;
  try {
    if (interrupted !== undefined) owner.terminate(interrupted);
    await owner.waitForAll();
  } catch (error) {
    cleanupFailed = true;
    cleanupFailure = error;
  } finally {
    removeSignalHandlers();
  }
  if (failed && cleanupFailed) throw new AggregateError([failure, cleanupFailure], "candidate render and cleanup failed");
  if (failed) throw failure;
  if (cleanupFailed) throw cleanupFailure;
}
