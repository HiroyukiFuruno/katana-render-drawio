import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { officialGeneratorFingerprint } from "./official-generator-fingerprint";
import { fileSha256, isExpectedCacheMiss } from "./official-reference-cache-files";

export {
  copyComplete,
  copyWithFallback,
  ensureFreshOutput,
  fileSha256,
  isExpectedCacheMiss,
  publishSlot,
} from "./official-reference-cache-files";
export type FileRecord = { path: string; sha256: string };
export type FixtureRecord = {
  input: string;
  inputSha256: string;
  files: FileRecord[];
};
export type Manifest = {
  schema: "katana-drawio-official-reference-v1";
  drawioJs: { path: string; sha256: string };
  fixtures: FixtureRecord[];
};
export const SCHEMA = "katana-drawio-official-reference-v1" as const;
function isFile(file: string): boolean {
  try {
    const status = fs.lstatSync(file);
    return status.isFile() && !status.isSymbolicLink();
  } catch (error) {
    if (!isExpectedCacheMiss(error)) throw error;
    return false;
  }
}
export function expectedManifest(fixtures: string, drawioJs: string, names?: string[]): Manifest {
  return manifestSource(drawioJs).forDirectory(fixtures, names);
}

export function manifestSource(drawioJs: string) {
  const source = { path: path.relative(process.cwd(), drawioJs), sha256: fileSha256(drawioJs) };
  return {
    jsSha256: source.sha256,
    forDirectory: (fixtures: string, names?: string[]) => directoryManifest(fixtures, source, names),
  };
}

function directoryManifest(fixtures: string, source: FileRecord, names?: string[]): Manifest {
  const fixtureNames =
    names ??
    fs
      .readdirSync(fixtures)
      .filter((name) => name.endsWith(".drawio"))
      .sort();
  return {
    schema: SCHEMA,
    drawioJs: { ...source },
    fixtures: fixtureNames.map((name) => ({
      input: path.relative(process.cwd(), path.join(fixtures, name)),
      inputSha256: fileSha256(path.join(fixtures, name)),
      files: ["svg", "png"].map((ext) => ({
        path: `${path.basename(name, ".drawio")}.${ext}`,
        sha256: "",
      })),
    })),
  };
}

function isManifest(value: unknown): value is Manifest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Manifest;
  return (
    candidate.schema === SCHEMA &&
    !!candidate.drawioJs &&
    typeof candidate.drawioJs.sha256 === "string" &&
    Array.isArray(candidate.fixtures) &&
    candidate.fixtures.every(
      (fixture) =>
        fixture &&
        typeof fixture.input === "string" &&
        typeof fixture.inputSha256 === "string" &&
        Array.isArray(fixture.files) &&
        fixture.files.every(
          (file) => file && typeof file.path === "string" && typeof file.sha256 === "string",
        ),
    )
  );
}

export function complete(manifest: Manifest, expected: Manifest, root: string): boolean {
  if (!isManifest(manifest) || manifest.drawioJs.sha256 !== expected.drawioJs.sha256) return false;
  if (manifest.fixtures.length !== expected.fixtures.length) return false;
  return expected.fixtures.every((wanted) => {
    const saved = manifest.fixtures.find((fixture) => fixture.input === wanted.input);
    if (!saved || saved.inputSha256 !== wanted.inputSha256) return false;
    if (saved.files.length !== wanted.files.length) return false;
    const savedPaths = saved.files.map((file) => file.path).sort();
    const wantedPaths = wanted.files.map((file) => file.path).sort();
    if (new Set(savedPaths).size !== savedPaths.length) return false;
    if (savedPaths.join("\n") !== wantedPaths.join("\n")) return false;
    try {
      return saved.files.every((file) => {
        const target = path.join(root, file.path);
        return isFile(target) && fileSha256(target) === file.sha256;
      });
    } catch (error) {
      if (isExpectedCacheMiss(error)) return false;
      throw error;
    }
  });
}

export function readManifest(file: string): Manifest | null {
  let text: string;
  try {
    const status = fs.lstatSync(file);
    if (!status.isFile() || status.isSymbolicLink()) return null;
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (!isExpectedCacheMiss(error)) throw error;
    return null;
  }
  try {
    const value = JSON.parse(text) as Manifest;
    return isManifest(value) ? value : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function buildManifest(expected: Manifest, source: string): Manifest {
  return {
    ...expected,
    fixtures: expected.fixtures.map((fixture) => ({
      ...fixture,
      files: fixture.files.map((file) => ({
        ...file,
        sha256: fileSha256(path.join(source, file.path)),
      })),
    })),
  };
}

export function inputsUnchanged(before: Manifest, after: Manifest): boolean {
  return (
    before.drawioJs.sha256 === after.drawioJs.sha256 &&
    before.fixtures.length === after.fixtures.length &&
    before.fixtures.every((fixture) =>
      after.fixtures.some(
        (current) => current.input === fixture.input && current.inputSha256 === fixture.inputSha256,
      ),
    )
  );
}

function fixtureDirectoryKey(fixtures: string): string {
  const absolute = path.resolve(fixtures);
  const relative = path.relative(process.cwd(), absolute);
  // 検査ごとに変わる展開先だけを除き、作業領域の外は別の入力として扱う。
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    return absolute;
  }
  return relative || ".";
}

export function cacheRoot(fixtures: string, resourceIdentity = ""): string {
  const root =
    process.env.DRAWIO_REFERENCE_CACHE_ROOT ??
    path.join(process.cwd(), ".cache", "drawio-official");
  const directory = fixtureDirectoryKey(fixtures);
  const identity = crypto
    .createHash("sha256")
    .update(JSON.stringify([directory, resourceIdentity, officialGeneratorFingerprint()]))
    .digest("hex")
    .slice(0, 16);
  const name = path.basename(directory).replace(/[^A-Za-z0-9._-]+/g, "_");
  return path.join(root, `${name}-${identity}`);
}

export function cacheSlot(root: string, fixture: FixtureRecord): string {
  const name = path.basename(fixture.input, ".drawio").replace(/[^A-Za-z0-9._-]+/g, "_");
  const identity = crypto.createHash("sha256").update(fixture.input).digest("hex").slice(0, 16);
  return path.join(root, `${name}--${identity}`);
}
