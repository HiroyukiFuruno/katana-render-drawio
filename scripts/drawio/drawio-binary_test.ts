import path from "node:path";
import { expect, test } from "bun:test";
import { drawioBinary } from "./drawio-binary";

test("selects the workspace debug build by default", () => {
  expect(drawioBinary({})).toBe(path.resolve("target/debug/drawio"));
});

test("uses the isolated Cargo target even when the workspace has another build", () => {
  for (const dir of ["tmp/validation-scratch/run", path.resolve("tmp/isolated target")]) {
    expect(drawioBinary({ CARGO_TARGET_DIR: dir })).toBe(path.resolve(dir, "debug", "drawio"));
  }
});

test("an explicit executable takes precedence over the Cargo target", () => {
  const env = { DRAWIO_BIN: "bin/selected", CARGO_TARGET_DIR: "other" };
  expect(drawioBinary(env)).toBe(path.resolve("bin/selected"));
});
