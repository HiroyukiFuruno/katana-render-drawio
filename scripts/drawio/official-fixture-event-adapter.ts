import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DrawioRenderFixture } from "./official-renderer";
import {
  isSafeRelativePath,
  isSafeSlug,
  isSha256,
  type OfficialFixtureCompletionEvent,
  type OfficialFixtureEventWriter,
} from "./official-fixture-event-writer";

export type OfficialFixtureEventExpectation = Readonly<{
  slug: string;
  inputPath: string;
  inputSha256: string;
  inputFile: string;
}>;

function digest(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function readRegularFile(file: string, label: string): Buffer {
  const status = fs.lstatSync(file);
  if (!status.isFile() || status.isSymbolicLink()) throw new Error(`${label} is not a regular file`);
  return fs.readFileSync(file);
}

function validateExpectation(item: OfficialFixtureEventExpectation): void {
  if (!isSafeSlug(item.slug) || !isSafeRelativePath(item.inputPath) || !isSha256(item.inputSha256)) {
    throw new Error("invalid official fixture event expectation");
  }
  if (!path.isAbsolute(item.inputFile)) throw new Error("official fixture input file must be absolute");
}

export class OfficialFixtureEventAdapter {
  private readonly expectations: Map<string, OfficialFixtureEventExpectation>;
  private readonly seen = new Set<string>();

  constructor(
    private readonly writer: OfficialFixtureEventWriter,
    private readonly stageOutputDir: string,
    expectations: readonly OfficialFixtureEventExpectation[],
  ) {
    if (!path.isAbsolute(stageOutputDir)) throw new Error("official fixture stage must be absolute");
    const stage = fs.lstatSync(stageOutputDir);
    if (!stage.isDirectory() || stage.isSymbolicLink()) throw new Error("official fixture stage is not a directory");
    this.expectations = new Map(expectations.map((item): [string, OfficialFixtureEventExpectation] => [item.slug, item]));
    expectations.forEach(validateExpectation);
    if (this.expectations.size !== expectations.length) throw new Error("duplicate official fixture expectation");
  }

  notify = async (fixture: DrawioRenderFixture): Promise<OfficialFixtureCompletionEvent> => {
    const expected = this.expectations.get(fixture.slug);
    if (expected === undefined || this.seen.has(fixture.slug)) throw new Error(`unexpected or duplicate official fixture: ${fixture.slug}`);
    const input = readRegularFile(expected.inputFile, "official fixture input");
    const source = Buffer.from(fixture.source, "utf8");
    const inputSha256 = digest(input);
    if (inputSha256 !== expected.inputSha256 || !input.equals(source)) throw new Error(`official fixture input changed: ${fixture.slug}`);
    const svg = readRegularFile(path.join(this.stageOutputDir, `${fixture.slug}.svg`), "official fixture SVG");
    const png = readRegularFile(path.join(this.stageOutputDir, `${fixture.slug}.png`), "official fixture PNG");
    const event = await this.writer.write({
      slug: fixture.slug,
      inputPath: expected.inputPath,
      inputSha256: expected.inputSha256,
      svgSha256: digest(svg),
      pngSha256: digest(png),
    });
    this.seen.add(fixture.slug);
    return event;
  };

  finish(): void {
    if (this.seen.size !== this.expectations.size) throw new Error("official fixture completion inventory is incomplete");
  }
}
