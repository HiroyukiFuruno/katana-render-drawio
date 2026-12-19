import fs from "node:fs";
import type { RenderResult } from "./render_parallel";

export type FixtureCompleteListener = (result: RenderResult) => void | Promise<void>;

function validateOutput(result: RenderResult): RenderResult {
  if (result.status !== "success") return result;
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(result.output);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ENOENT") {
      return { ...result, status: "failed", error: `render output is missing: ${result.output}` };
    }
    throw error;
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    return { ...result, status: "failed", error: `render output is not a regular file: ${result.output}` };
  }
  return result;
}

export async function notifyFixtureComplete(
  listener: FixtureCompleteListener | undefined,
  result: RenderResult,
): Promise<RenderResult> {
  const completed = validateOutput(result);
  if (listener !== undefined && completed.status === "success") {
    await listener(completed);
  }
  return completed;
}
