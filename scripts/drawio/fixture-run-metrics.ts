import { createHash } from "node:crypto";
import type { Manifest } from "./official-reference-cache";
import type { FixtureReadySource } from "./official-reference-materialize-events";
import { FixturePipelineTiming } from "./fixture-pipeline-timing";

export class FixtureRunMetrics {
  readonly jobs = new FixturePipelineTiming();
  readonly official = { cache: 0, generated: 0 };
  private readonly startedAt = performance.now();
  private inputs?: { fixtureCount: number; manifestSha256: string; resourcesSha256: string; jsSha256: string };
  private reportMs = 0;
  private cleanupMs = 0;

  bind(manifest: Manifest, resourcesSha256: string): void {
    this.inputs = {
      fixtureCount: manifest.fixtures.length,
      manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
      resourcesSha256,
      jsSha256: manifest.drawioJs.sha256,
    };
  }

  ready(source: FixtureReadySource): void {
    this.official[source] += 1;
  }

  time<T>(step: "reportMs" | "cleanupMs", action: () => T): T {
    const start = performance.now();
    try {
      return action();
    } finally {
      this[step] += performance.now() - start;
    }
  }

  snapshot() {
    return {
      elapsedMs: performance.now() - this.startedAt,
      reportMs: this.reportMs,
      cleanupMs: this.cleanupMs,
      inputs: this.inputs,
      official: { ...this.official },
      ...this.jobs.snapshot(),
    };
  }

  validate(count: number): void {
    const { stages } = this.jobs.snapshot();
    if (!count || count !== this.inputs?.fixtureCount || count !== this.official.cache + this.official.generated) {
      throw new Error("fixture count does not match input and official timing inventory");
    }
    // 公式だけは分類内の全入力をまとめた一つのジョブとして実行する。
    for (const [name, stage] of Object.entries(stages)) {
      const expected = name === "official" ? 1 : count;
      if (stage.started !== expected || stage.completed !== expected || stage.active || stage.aborted || stage.failed) {
        throw new Error(`incomplete timing for ${name}`);
      }
    }
  }
}
