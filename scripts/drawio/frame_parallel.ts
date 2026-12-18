import { execFileSync, spawn } from "node:child_process";
import { DRAWIO_COMPARISON_FRAME } from "./svg-capture";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";

export interface FrameJob {
  rawPng: string;
  output: string;
}

function frameArgs(job: FrameJob): string[] {
  const { padding, background } = DRAWIO_COMPARISON_FRAME;
  return [
    job.rawPng,
    "-background",
    background,
    "-alpha",
    "remove",
    "-alpha",
    "off",
    "-bordercolor",
    background,
    "-border",
    `${padding}x${padding}`,
    job.output,
  ];
}

export function frameNativePng(rawPng: string, output: string): void {
  execFileSync("magick", frameArgs({ rawPng, output }), { stdio: "inherit" });
}

export function frameNativePngOne(job: FrameJob, owner: ChildProcessOwner): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("magick", frameArgs(job), {
      stdio: ["ignore", "inherit", "pipe"],
      detached: process.platform !== "win32",
    });
    owner.add(child);
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        if (stderr.length > 0) process.stderr.write(stderr);
        resolve();
        return;
      }
      reject(new Error(`PNG frame failed for ${job.rawPng}: ${stderr.trim() || signal || code}`));
    });
  });
}

export async function frameNativePngs(jobs: FrameJob[], workers: number): Promise<void> {
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("workers must be a positive integer");
  }
  const owner = new ChildProcessOwner();
  let next = 0;
  let failure: unknown;
  const removeSignalHandlers = installSignalHandlers(owner, (signal) => {
    failure = new Error(`PNG frame workers interrupted by ${signal}`);
  });
  const worker = async () => {
    while (failure === undefined) {
      const index = next++;
      const job = jobs[index];
      if (job === undefined) return;
      try {
        await frameNativePngOne(job, owner);
      } catch (error) {
        failure = error;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, worker));
  } finally {
    await owner.waitForAll();
    removeSignalHandlers();
  }
  if (failure !== undefined) throw failure;
}
