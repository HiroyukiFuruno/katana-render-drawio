import { expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { officialGeneratorFingerprint } from "./official-generator-fingerprint";
import { cacheRoot } from "./official-reference-cache";

function cacheHash(key: string, resource: string): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([key, resource, officialGeneratorFingerprint()]))
    .digest("hex")
    .slice(0, 16);
}

test("the local cache key is bound to the official producer, independently of the browser", () => {
  const dir = path.join("tests", "fixtures", "drawio", "basic");
  const resource = "b".repeat(64);
  const actual = path.basename(cacheRoot(dir, resource));
  expect(actual).toBe(`basic-${cacheHash(dir, resource)}`);
});

test("the cache key is stable across equivalent cwd-relative and absolute fixture paths", () => {
  const fixture = path.join("tests", "fixtures", "drawio", "basic");
  const resource = "c".repeat(64);
  const fixtureAbsolute = path.resolve(fixture);
  const modulePath = path.resolve("scripts/drawio/official-reference-cache.ts");
  const script = `
    import path from "node:path";
    import { cacheRoot } from ${JSON.stringify(modulePath)};
    const fixture = ${JSON.stringify(fixture)};
    const resource = ${JSON.stringify(resource)};
    console.log(path.basename(cacheRoot(path.resolve(fixture), resource)));
  `;
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: path.resolve("scripts/drawio"),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  const key = path.basename(cacheRoot(fixture, resource));
  expect(child.stdout.toString().trim()).toBe(key);
  expect(path.basename(cacheRoot(fixtureAbsolute, resource))).toBe(key);
  expect(path.basename(cacheRoot(path.join("other", "basic"), resource))).not.toBe(key);
});

test("external fixture roots remain absolute and distinct despite similar prefixes or basenames", () => {
  const resource = "d".repeat(64);
  const externalParent = path.resolve(`${process.cwd()}-other`);
  const external = path.join(externalParent, "basic");
  const otherParent = path.resolve(`${process.cwd()}-other-2`);
  const other = path.join(otherParent, "basic");
  expect(path.basename(cacheRoot(external, resource))).toBe(
    `basic-${cacheHash(external, resource)}`,
  );
  expect(path.basename(cacheRoot(external, resource))).not.toBe(
    path.basename(cacheRoot(other, resource)),
  );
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
