import { PipelineBudget } from "./fixture-pipeline-budget";
import { OfficialWorkerBudget } from "./official-worker-budget";
import {
  AUTO_MEMORY_RESERVE_BYTES,
  calculateParallelism,
  type ParallelismInputs,
  systemParallelismInputs,
} from "./parallel_budget";

export type FixtureStageCost = { cpu: number; memoryBytes: number };
export class FixturePipelineBudget {
  static create(
    stage: FixtureStageCost,
    inputs: ParallelismInputs = systemParallelismInputs(Number.MAX_SAFE_INTEGER),
    requested = "auto",
  ) {
    // The full validation runs one domain at a time. Reject a config that
    // would silently multiply the measured per-domain budget.
    if ((process.env.DRAWIO_ACTIVE_GROUPS ?? "1") !== "1") {
      throw new Error("fixture pipeline requires FIXTURE_JOBS=1 (one fixture domain at a time)");
    }
    if (!Number.isSafeInteger(stage.cpu) || stage.cpu < 1 ||
        !Number.isSafeInteger(stage.memoryBytes) || stage.memoryBytes < 1) {
      throw new Error("fixture pipeline stage cost is invalid");
    }
    const memoryBytes = Math.floor(Math.min(
      inputs.totalMemoryBytes / 3,
      Math.max(0, inputs.freeMemoryBytes - AUTO_MEMORY_RESERVE_BYTES),
    ));
    const limit = requested === "auto" ? inputs.availableParallelism : Number(requested);
    if (requested !== "auto" && (!/^[1-9]\d*$/.test(requested) || !Number.isSafeInteger(limit))) {
      throw new Error("DRAWIO_RENDER_JOBS must be auto or a positive integer");
    }
    const cpu = Math.min(
      limit * stage.cpu,
      calculateParallelism(inputs),
      Math.max(1, Math.floor(inputs.availableParallelism / 3)),
      Math.floor(memoryBytes / stage.memoryBytes) * stage.cpu,
    );
    if (cpu < stage.cpu || memoryBytes < stage.memoryBytes) {
      throw new Error("insufficient resources for a fixture pipeline worker");
    }
    const budget = new PipelineBudget(
      { cpu, memoryBytes },
      { candidate: stage, official: stage, raster: stage, score: stage },
    );
    return {
      budget,
      workerBudget: new OfficialWorkerBudget(budget),
      workerTarget: Math.max(1, Math.floor(cpu / (2 * stage.cpu))),
    };
  }
}
