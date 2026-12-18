import { PipelineBudget } from "./fixture-pipeline-budget";
import { OfficialWorkerBudget } from "./official-worker-budget";

export type FixtureStageCost = { cpu: number; memoryBytes: number };
export class FixturePipelineBudget {
  static create(stage: FixtureStageCost) {
    // The full validation runs one domain at a time. Reject a config that
    // would silently multiply the measured per-domain budget.
    if ((process.env.DRAWIO_ACTIVE_GROUPS ?? "1") !== "1") {
      throw new Error("fixture pipeline requires FIXTURE_JOBS=1 (one fixture domain at a time)");
    }
    const budget = new PipelineBudget(
      { cpu: 4, memoryBytes: 4 * 1024 ** 3 },
      { candidate: stage, official: stage, raster: stage, score: stage },
    );
    return { budget, workerBudget: new OfficialWorkerBudget(budget), workerTarget: 2 };
  }
}
