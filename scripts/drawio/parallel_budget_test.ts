import { expect, test } from "bun:test";
import {
  AUTO_MEMORY_RESERVE_BYTES,
  calculateParallelism,
  parseDarwinMemoryFreePercentage,
  readSystemFreeMemoryBytes,
  resolveParallelism,
} from "./parallel_budget";

test("parses Darwin memory pressure output and uses total memory", () => {
  expect(parseDarwinMemoryFreePercentage("System-wide memory free percentage: 59%\n")).toBe(0.59);
  expect(
    readSystemFreeMemoryBytes(
      "darwin",
      32 * 1024 ** 3,
      1,
      () => "System-wide memory free percentage: 59%\n",
    ),
  ).toBe(32 * 1024 ** 3 * 0.59);
  expect(
    readSystemFreeMemoryBytes(
      "darwin",
      32 * 1024 ** 3,
      1,
      () => "System-wide memory free percentage: 1%\n",
    ),
  ).toBe(32 * 1024 ** 3 * 0.01);
});

test("rejects malformed pressure output and warns before fallback", () => {
  expect(() =>
    parseDarwinMemoryFreePercentage("System-wide memory free percentage: 101%\n"),
  ).toThrow("invalid");
  const warning = console.warn;
  let warned = false;
  console.warn = () => {
    warned = true;
  };
  try {
    expect(
      readSystemFreeMemoryBytes("darwin", 32, 7, () => {
        throw new Error("memory_pressure failed");
      }),
    ).toBe(7);
  } finally {
    console.warn = warning;
  }
  expect(warned).toBe(true);
  expect(readSystemFreeMemoryBytes("linux", 32, 7, () => "bad")).toBe(7);
});

test("calculates auto workers from CPU, memory, groups, and fixture count", () => {
  const inputs = {
    availableParallelism: 12,
    totalMemoryBytes: 96 * 1024 ** 3,
    freeMemoryBytes: AUTO_MEMORY_RESERVE_BYTES + 8 * 1024 ** 3,
    activeGroups: 2,
    fixtureCount: 20,
  };
  expect(calculateParallelism(inputs)).toBe(6);
  expect(resolveParallelism("auto", 20, inputs)).toBe(6);
  expect(resolveParallelism("4", 20, inputs)).toBe(4);
  expect(
    calculateParallelism({
      ...inputs,
      activeGroups: 1,
      freeMemoryBytes: AUTO_MEMORY_RESERVE_BYTES + 40 * 1024 ** 3,
    }),
  ).toBe(12);
  expect(
    calculateParallelism({
      ...inputs,
      freeMemoryBytes: AUTO_MEMORY_RESERVE_BYTES + 24 * 1024 ** 3,
    }),
  ).toBe(6);
  expect(calculateParallelism({ ...inputs, freeMemoryBytes: AUTO_MEMORY_RESERVE_BYTES + 1 })).toBe(
    1,
  );
  expect(() => calculateParallelism({ ...inputs, activeGroups: 0 })).toThrow("positive integer");
  expect(() => calculateParallelism({ ...inputs, activeGroups: 13 })).toThrow("CPU worker budget");
  expect(() => resolveParallelism("7", 20, inputs)).toThrow("auto limit");
  expect(() => calculateParallelism({ ...inputs, totalMemoryBytes: -1 })).toThrow("non-negative");
  expect(() => calculateParallelism({ ...inputs, freeMemoryBytes: -1 })).toThrow("non-negative");
});
