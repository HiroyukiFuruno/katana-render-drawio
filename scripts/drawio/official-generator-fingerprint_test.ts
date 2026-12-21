import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { officialGeneratorFingerprint } from "./official-generator-fingerprint";

const OFFICIAL_FILES = [
  "official-renderer.ts",
  "official-resource-resolver.ts",
  "official-runtime-determinism.ts",
  "official-source-fonts.ts",
  "svg-capture.ts",
];

function fixtureRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-generator-fingerprint-"));
  for (const fileName of OFFICIAL_FILES) {
    fs.writeFileSync(path.join(root, fileName), `${fileName}:first\n`);
  }
  fs.writeFileSync(path.join(root, "unrelated.ts"), "unrelated:first\n");
  return root;
}

test("fingerprint is stable and includes official implementation names and bytes", () => {
  const root = fixtureRoot();
  try {
    const first = officialGeneratorFingerprint(root);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(officialGeneratorFingerprint(root)).toBe(first);

    for (const name of OFFICIAL_FILES) {
      const file = path.join(root, name);
      const original = fs.readFileSync(file);
      fs.writeFileSync(file, "changed\n");
      expect(officialGeneratorFingerprint(root)).not.toBe(first);
      fs.writeFileSync(file, original);
      expect(officialGeneratorFingerprint(root)).toBe(first);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignores files outside the official renderer implementation", () => {
  const root = fixtureRoot();
  try {
    const first = officialGeneratorFingerprint(root);
    for (const name of ["unrelated.ts", "bun.lock", "font.woff2", "score_worker.ts"]) {
      fs.writeFileSync(path.join(root, name), "unrelated:changed\n");
    }
    expect(officialGeneratorFingerprint(root)).toBe(first);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects an incomplete official renderer fixture", () => {
  const root = fixtureRoot();
  try {
    fs.rmSync(path.join(root, "svg-capture.ts"));
    expect(() => officialGeneratorFingerprint(root)).toThrow("svg-capture.ts");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
