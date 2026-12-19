import { spawn } from "node:child_process";
import type { ChildProcessOwner } from "./child_process_owner";

export type RenderStatus = "success" | "failed" | "not-started";
export interface RenderResult {
  input: string;
  output: string;
  status: RenderStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

export function runOne(
  binary: string,
  input: string,
  output: string,
  owner: ChildProcessOwner,
): Promise<RenderResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, ["render", "--input", input, "--output", output], {
      shell: false,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    owner.add(child);
    let spawnError: string | undefined;
    child.once("error", (error) => { spawnError = error.message; });
    child.once("close", (exitCode, signal) => {
      const failed = spawnError !== undefined || exitCode !== 0;
      resolve({
        input, output, status: failed ? "failed" : "success", exitCode, signal,
        ...(spawnError === undefined ? {} : { error: spawnError }),
      });
    });
  });
}
