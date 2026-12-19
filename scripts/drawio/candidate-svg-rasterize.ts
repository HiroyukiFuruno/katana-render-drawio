import fs from "node:fs";
import path from "node:path";
import { frameNativePngs } from "./frame_parallel";
import { resolveParallelism, systemParallelismInputs } from "./parallel_budget";
import { rasterizeDrawioSvgs, rasterJobsFromSlugs } from "./raster_parallel";
import { assertFreshDrawioOutput, assertMatchingDrawioSlugs } from "./svg-capture";

interface Options {
  binary: string;
  fixtures: string;
  candidateSvg: string;
  official: string;
  output: string;
}

const Options = {
  read(argv: string[], flag: string): string {
    const index = argv.indexOf(flag);
    const value = index < 0 ? undefined : argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return path.resolve(value);
  },

  parse(argv: string[]): Options {
    return {
      binary: Options.read(argv, "--binary"),
      fixtures: Options.read(argv, "--fixtures"),
      candidateSvg: Options.read(argv, "--candidate-svg"),
      official: Options.read(argv, "--official"),
      output: Options.read(argv, "--output"),
    };
  },
};

class CandidateSvgRasterizer {
  constructor(private readonly options: Options) {}

  async run() {
    const fixtureSlugs = this.slugs(this.options.fixtures, ".drawio");
    const officialSvgSlugs = this.slugs(this.options.official, ".svg");
    const officialPngSlugs = this.slugs(this.options.official, ".png");
    assertMatchingDrawioSlugs(
      fixtureSlugs,
      this.slugs(this.options.candidateSvg, ".svg"),
      officialSvgSlugs,
      officialPngSlugs,
    );
    assertFreshDrawioOutput(this.options.output);
    fs.mkdirSync(this.options.output);
    const rawOutput = path.join(this.options.output, ".native-raw");
    for (const slug of fixtureSlugs) {
      const input = path.join(this.options.candidateSvg, `${slug}.svg`);
      // Keep the candidate SVG byte-for-byte intact; only the PNG is produced by KRR.
      fs.copyFileSync(
        input,
        path.join(this.options.output, `${slug}.svg`),
        fs.constants.COPYFILE_EXCL,
      );
    }
    const requested = process.env.DRAWIO_RASTER_JOBS ?? "auto";
    const workers = resolveParallelism(
      requested,
      fixtureSlugs.length,
      systemParallelismInputs(fixtureSlugs.length),
    );
    fs.mkdirSync(rawOutput);
    const result = await rasterizeDrawioSvgs(
      rasterJobsFromSlugs(this.options.binary, this.options.output, rawOutput, fixtureSlugs),
      workers,
    );
    if (!result.ok) {
      const failures = result.results.filter((item) => item.status !== "success");
      throw new Error(`Draw.io native rasterizer failed: ${JSON.stringify(failures)}`);
    }
    this.assertExactSlugs(fixtureSlugs, this.slugs(rawOutput, ".png"), "native PNG");
    await frameNativePngs(
      fixtureSlugs.map((slug) => ({
        rawPng: path.join(rawOutput, `${slug}.png`),
        output: path.join(this.options.output, `${slug}.png`),
      })),
      workers,
    );
    assertMatchingDrawioSlugs(
      fixtureSlugs,
      this.slugs(this.options.output, ".svg"),
      officialSvgSlugs,
      this.slugs(this.options.output, ".png"),
    );
  }

  private slugs(directory: string, extension: string): string[] {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
      .map((entry) => entry.name.slice(0, -extension.length))
      .sort();
  }

  private assertExactSlugs(expected: string[], actual: string[], role: string): void {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      throw new Error(`${role} inventory does not match Draw.io fixtures`);
    }
  }
}

export { frameNativePng } from "./frame_parallel";

async function main() {
  const argv = process.argv.slice(2);
  const assertOutputIndex = argv.indexOf("--assert-output");
  if (assertOutputIndex >= 0) {
    const output = argv[assertOutputIndex + 1];
    if (
      assertOutputIndex !== 0 ||
      argv.length !== 2 ||
      output === undefined ||
      output.startsWith("--")
    ) {
      throw new Error("Invalid arguments for --assert-output");
    }
    assertFreshDrawioOutput(path.resolve(output));
    return;
  }
  await new CandidateSvgRasterizer(Options.parse(argv)).run();
}

if (import.meta.main) await main();
