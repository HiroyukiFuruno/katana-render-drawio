import { expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { officialGeneratorFingerprint } from "./official-generator-fingerprint";
import { cacheRoot } from "./official-reference-cache";

test("the local cache key is bound to the official producer, independently of the browser", () => {
  const id = (...inputs: string[]) =>
    crypto.createHash("sha256").update(JSON.stringify(inputs)).digest("hex").slice(0, 16);
  const dir = path.resolve("tests/fixtures/drawio/basic");
  const resource = "b".repeat(64);
  const actual = path.basename(cacheRoot(dir, resource));
  expect(actual).not.toBe(`basic-${id(dir, resource)}`);
  expect(actual).toBe(`basic-${id(dir, resource, officialGeneratorFingerprint())}`);
});

test("CI restore and save use the same generator as the local cache", () => {
  const workflow = fs.readFileSync(".github/workflows/drawio.yml", "utf8");
  const script = "scripts/drawio/official-generator-fingerprint.ts";
  const command = Bun.spawnSync([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  expect(command.exitCode).toBe(0);
  expect(command.stdout.toString().trim()).toBe(officialGeneratorFingerprint());
  expect(workflow).toContain(`digest="$(bun ${script})"`);
  const key = workflow.match(/^ +key: (drawio-.*)$/m)?.[1];
  const prefix = workflow.match(/^ +restore-keys: \|\n +(drawio-.*)$/m)?.[1];
  expect(prefix).toContain("${{ steps.generator.outputs.sha256 }}");
  expect(prefix).toContain("drawio.min.js");
  expect(prefix).toContain("resources/**");
  expect(key).toBe(prefix + "${{ hashFiles('tests/fixtures/drawio/**/*.drawio') }}");
  expect(key).not.toContain("bun.lock");
});
