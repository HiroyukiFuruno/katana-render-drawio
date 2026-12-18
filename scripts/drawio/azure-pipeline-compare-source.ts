import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectedManifest, type Manifest } from "./official-reference-cache";

export type SourceSnapshot = Readonly<{
  files: ReadonlyArray<{ path: string; sha256: string }>;
  digest: string;
  inputs: ReadonlyArray<{ path: string; sha256: string }>;
  binary: { path: string; sha256: string };
  drawioJs: { path: string; sha256: string };
  nodeModules: ReadonlyArray<{ path: string; sha256: string }>;
  tools: ReadonlyArray<{ name: string; path: string; version: string }>;
}>;

export function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function sha256Text(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function trackedFiles(specs: string[]): string[] {
  const result = Bun.spawnSync(["git", "ls-files", "--", ...specs]);
  if (result.exitCode !== 0) throw new Error("git source manifest failed");
  return result.stdout.toString().trim().split("\n").filter(Boolean);
}

function filesUnder(relativeRoot: string, include: (relative: string) => boolean = () => true): string[] {
  const absoluteRoot = path.resolve(relativeRoot);
  const result: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`source closure contains symlink: ${absolute}`);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) {
        const relative = path.relative(process.cwd(), absolute);
        if (include(relative)) result.push(relative);
      }
    }
  };
  visit(absoluteRoot);
  return result;
}

function commandIdentity(name: string, executable: string, args: string[]): { name: string; path: string; version: string } {
  const result = Bun.spawnSync([executable, ...args]);
  if (result.exitCode !== 0) throw new Error(`${name} identity command failed`);
  return { name, path: executable, version: (result.stdout.toString() || result.stderr.toString()).trim() };
}

function chromiumIdentity(): { name: string; path: string; version: string } {
  const browserSpec = path.resolve("node_modules/playwright-core/browsers.json");
  const browsers = JSON.parse(fs.readFileSync(browserSpec, "utf8")) as { browsers: Array<{ name: string; revision: string }> };
  const revision = browsers.browsers.find((item) => item.name === "chromium-headless-shell")?.revision;
  if (revision === undefined) throw new Error("Chromium headless-shell revision is missing");
  const executable = path.join(os.homedir(), "Library/Caches/ms-playwright", `chromium_headless_shell-${revision}`, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
  return commandIdentity("chromium-headless-shell", executable, ["--version"]);
}

export function sourceSnapshot(
  entry: string,
  fixtures: string,
  drawioJs: string,
  binary: string,
  resources: string,
): SourceSnapshot {
  const resourceRoot = path.relative(process.cwd(), resources);
  const specs = [
    "scripts/drawio",
    resourceRoot,
    "vendor/drawio/32.8.0/drawio.min.js",
    "Justfile",
    "package.json",
    "bun.lock",
  ];
  const relativeEntry = path.relative(process.cwd(), entry);
  const relativeFiles = [...new Set([
    ...trackedFiles(specs),
    ...filesUnder("scripts/drawio"),
    ...filesUnder(resourceRoot),
    relativeEntry,
  ])].sort();
  const dependencyFiles = [
    "node_modules/katana-render-validation/package.json",
    "node_modules/katana-render-validation/scripts/validation-timing/measure.py",
    ...filesUnder("node_modules/katana-render-validation/scripts/browser", (file) => !file.endsWith("_test.ts")),
    ...filesUnder("node_modules/katana-render-validation/scripts/reference-score", (file) => !file.endsWith("_test.ts")),
    "node_modules/katana-render-validation/scripts/shared/cli-options.ts",
    "node_modules/playwright/package.json",
    "node_modules/playwright/index.mjs",
    "node_modules/playwright-core/package.json",
    "node_modules/playwright-core/browsers.json",
    "node_modules/playwright-core/index.mjs",
    "node_modules/playwright-core/index.js",
    "node_modules/playwright-core/lib/bootstrap.js",
    "node_modules/playwright-core/lib/coreBundle.js",
    "node_modules/playwright-core/lib/utilsBundle.js",
  ];
  const nodeModules = dependencyFiles.map((relative) => ({ path: path.resolve(relative), sha256: sha256(path.resolve(relative)) }));
  const files = relativeFiles.map((relative) => ({
    path: path.resolve(relative),
    sha256: sha256(path.resolve(relative)),
  }));
  const manifest: Manifest = expectedManifest(fixtures, drawioJs);
  const inputs = manifest.fixtures.map((fixture) => ({
    path: fixture.input,
    sha256: fixture.inputSha256,
  }));
  const tools = [
    commandIdentity("bun", process.execPath, ["--version"]),
    commandIdentity("magick", Bun.which("magick") ?? "magick", ["-version"]),
    chromiumIdentity(),
  ];
  const identity = JSON.stringify({ files, nodeModules, inputs, binary: { path: binary, sha256: sha256(binary) }, drawioJs: manifest.drawioJs, tools });
  const binaryIdentity = { path: binary, sha256: sha256(binary) };
  const drawioIdentity = { path: manifest.drawioJs.path, sha256: manifest.drawioJs.sha256 };
  return {
    files,
    inputs,
    binary: binaryIdentity,
    drawioJs: drawioIdentity,
    nodeModules,
    tools,
    digest: crypto.createHash("sha256").update(identity).digest("hex"),
  };
}

export function writeExclusive(file: string, value: string): void {
  fs.writeFileSync(file, value, { encoding: "utf8", flag: "wx" });
}

export function writeJsonExclusive(file: string, value: unknown): void {
  writeExclusive(file, `${JSON.stringify(value, null, 2)}\n`);
}
