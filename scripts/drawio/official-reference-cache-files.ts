import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Manifest } from "./official-reference-cache";

export function fileSha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function isExpectedCacheMiss(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isSafeFilePath(file: string): boolean {
  return file.length > 0 && path.basename(file) === file && file !== "." && file !== "..";
}

function ensureDirectory(directory: string, create: boolean): boolean {
  try {
    const status = fs.lstatSync(directory);
    return status.isDirectory() && !status.isSymbolicLink();
  } catch (error) {
    if (!isExpectedCacheMiss(error)) throw error;
    if (!create) return false;
    fs.mkdirSync(directory, { recursive: true });
    const status = fs.lstatSync(directory);
    return status.isDirectory() && !status.isSymbolicLink();
  }
}

function removeTemporary(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    if (!isExpectedCacheMiss(error)) throw error;
  }
}

function removeOutputFiles(output: string, files: Manifest["fixtures"][number]["files"]): void {
  for (const file of files) {
    if (isSafeFilePath(file.path)) removeTemporary(path.join(output, file.path));
  }
}

export function copyComplete(source: string, output: string, manifest: Manifest): boolean {
  const files = manifest.fixtures.flatMap((fixture) => fixture.files);
  const temporaryFiles: string[] = [];
  try {
    if (!ensureDirectory(output, true) || !ensureDirectory(source, false)) return false;
    if (files.some((file) => !isSafeFilePath(file.path))) return false;
    for (const file of files) {
      const target = path.join(output, file.path);
      const temporary = path.join(
        output,
        `.drawio-copy-${process.pid}-${crypto.randomUUID()}-${path.basename(file.path)}.tmp`,
      );
      temporaryFiles.push(temporary);
      fs.copyFileSync(path.join(source, file.path), temporary);
      fs.renameSync(temporary, target);
    }
    if (files.some((file) => fileSha256(path.join(output, file.path)) !== file.sha256)) {
      removeOutputFiles(output, files);
      return false;
    }
    return true;
  } catch (error) {
    if (ensureDirectory(output, false)) removeOutputFiles(output, files);
    if (!isExpectedCacheMiss(error)) throw error;
    return false;
  } finally {
    for (const temporary of temporaryFiles) removeTemporary(temporary);
  }
}

export function copyWithFallback(
  primary: string,
  fallback: string | null,
  output: string,
  manifest: Manifest,
): void {
  if (copyComplete(primary, output, manifest)) return;
  if (!fallback || !copyComplete(fallback, output, manifest)) {
    throw new Error("official output copy failed");
  }
}

export function ensureFreshOutput(output: string): void {
  try {
    fs.lstatSync(output);
    throw new Error(`output already exists: ${output}`);
  } catch (error) {
    if (!isExpectedCacheMiss(error)) throw error;
  }
}

export function publishSlot(
  root: string,
  slot: string,
  source: string,
  manifest: Manifest,
  temporaryRoot: string,
): boolean {
  const files = manifest.fixtures.flatMap((fixture) => fixture.files);
  if (!ensureDirectory(root, true) || !ensureDirectory(temporaryRoot, true)) return false;
  if (!ensureDirectory(slot, true) || files.some((file) => !isSafeFilePath(file.path))) return false;
  const temporaryFiles: string[] = [];
  try {
    for (const file of files) {
      const temporary = path.join(
        temporaryRoot,
        `.drawio-cache-${process.pid}-${crypto.randomUUID()}-${file.path}`,
      );
      fs.copyFileSync(path.join(source, file.path), temporary);
      temporaryFiles.push(temporary);
      fs.renameSync(temporary, path.join(slot, file.path));
    }
    const temporaryManifest = path.join(
      temporaryRoot,
      `.drawio-cache-${process.pid}-${crypto.randomUUID()}-manifest`,
    );
    temporaryFiles.push(temporaryManifest);
    fs.writeFileSync(temporaryManifest, `${JSON.stringify(manifest, null, 2)}\n`);
    fs.renameSync(temporaryManifest, path.join(slot, ".official-reference-manifest.json"));
    return true;
  } catch (error) {
    if (!isExpectedCacheMiss(error)) throw error;
    return false;
  } finally {
    for (const temporary of temporaryFiles) removeTemporary(temporary);
  }
}
