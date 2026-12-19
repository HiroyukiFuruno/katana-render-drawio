import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { ChildProcessOwner } from "./child_process_owner";
import { PipelineBudget } from "./fixture-pipeline-budget";
import { FixturePipelineCoordinator } from "./fixture-pipeline-coordinator";
import { PipelineScheduler, type SchedulerDriver } from "./pipeline-scheduler";

// Windows uses taskkill, not POSIX process groups or catchable SIGTERM.
test.skipIf(process.platform === "win32")("cancellation reaps a child that ignores TERM before the scheduler settles", async () => {
  const owner = new ChildProcessOwner();
  const costs = Object.fromEntries(
    ["candidate", "official", "raster", "score"].map((name) => [name, { cpu: 1, memoryBytes: 1 }]),
  ) as Record<"candidate" | "official" | "raster" | "score", { cpu: number; memoryBytes: number }>;
  const coordinator = new FixturePipelineCoordinator([{ slug: "fixture", inputSha256: "sha" }], new PipelineBudget({ cpu: 1, memoryBytes: 1 }, costs));
  const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  owner.add(child);
  let started = false;
  const driver: SchedulerDriver = {
    stage: "candidate",
    start() {
      if (started) return { kind: "exhausted" };
      started = true;
      return { kind: "started", task: { id: "child", value: null, completion: new Promise((resolve) => child.once("close", () => resolve())) } };
    },
    abort() { owner.terminate("SIGTERM"); },
  };
  let cleanup: Promise<void> | undefined;
  const scheduler = new PipelineScheduler(coordinator, [driver], () => { cleanup = owner.waitForAll(); });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", () => resolve());
      child.once("error", reject);
    });
    const result = scheduler.run().then(() => "resolved", () => "cancelled");
    scheduler.cancel("interrupted");
    const actual = await Promise.race([result, new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 4_500))]);
    expect(actual).toBe("cancelled");
    await cleanup;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid!, "SIGKILL"); } catch {}
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  }
}, 12_000);
