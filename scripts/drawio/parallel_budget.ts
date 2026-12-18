import {
  type ParallelismInputs,
  resolveParallelism as resolveSharedParallelism,
  systemParallelismInputs as sharedSystemParallelismInputs,
} from "katana-render-validation/reference-score/parallel-budget";

export type { ParallelismInputs } from "katana-render-validation/reference-score/parallel-budget";
export {
  calculateParallelism,
  MEMORY_RESERVE_BYTES as AUTO_MEMORY_RESERVE_BYTES,
  parseDarwinMemoryFreePercentage,
  readSystemFreeMemoryBytes,
  WORKER_MEMORY_BYTES as AUTO_WORKER_MEMORY_BYTES,
} from "katana-render-validation/reference-score/parallel-budget";

function activeGroups(): number {
  const value = process.env.DRAWIO_ACTIVE_GROUPS;
  if (value === undefined) return 1;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1)
    throw new Error("DRAWIO_ACTIVE_GROUPS must be a positive integer");
  return count;
}

export function resolveParallelism(
  requested: string,
  fixtureCount: number,
  input: Omit<ParallelismInputs, "fixtureCount" | "activeGroups"> & { activeGroups?: number },
): number {
  return resolveSharedParallelism(requested, fixtureCount, {
    ...input,
    activeGroups: input.activeGroups ?? activeGroups(),
  });
}

export function systemParallelismInputs(fixtureCount: number): ParallelismInputs {
  return sharedSystemParallelismInputs(fixtureCount, activeGroups());
}
