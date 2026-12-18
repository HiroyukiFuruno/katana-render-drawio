import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReferencePair } from "katana-render-validation/reference-score/reference_pair";
import { MagickOps } from "katana-render-validation/reference-score/reference_image_ops";
import { ReferenceCompareReport, ReferenceCompareReportLabels } from "katana-render-validation/reference-score/reference_report";
import { scoreDrawioPairs } from "./score_parallel";
import { writeFixtureScoreReport } from "./fixture-report-aggregator";

const azure = "tests/fixtures/drawio/official/templates/azure/official";
const floorplan = path.join(azure, "azure_1.png");

function pairs(): ReferencePair[] {
  return [
    { slug: "azure_2", officialPath: path.join(azure, "azure_2.png"), katanaPath: floorplan, officialSvgPath: path.join(azure, "azure_2.svg"), katanaSvgPath: path.join(azure, "azure_2.svg") },
  ];
}

async function score(root: string) {
  const output = path.join(root, "stage");
  new MagickOps(output, null, "dark").prepare();
  return { output, results: await scoreDrawioPairs({ pairs: pairs(), outputDir: output, crop: null, minScore: 99, workers: 1 }) };
}

test("matches the existing report contract with real ImageMagick outputs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-report-"));
  try {
    const oldDir = path.join(root, "old"), stage = await score(root), oldOps = new MagickOps(oldDir, null, "dark");
    oldOps.prepare();
    const oldResults = await scoreDrawioPairs({ pairs: pairs(), outputDir: oldDir, crop: null, minScore: 99, workers: 1 });
    const oldContact = oldOps.renderContactSheet(oldResults.map((result) => result.normalized.pairImagePath));
    new ReferenceCompareReport(oldDir, ReferenceCompareReportLabels.drawio()).write(pairs(), oldResults.map((result) => result.score), oldContact);
    const report = path.join(root, "report");
    const actual = writeFixtureScoreReport({ pairs: pairs(), results: stage.results, stageOutputDir: stage.output, reportOutputDir: report, crop: null });
    expect(fs.readFileSync(path.join(report, "scores.json"), "utf8")).toBe(fs.readFileSync(path.join(oldDir, "scores.json"), "utf8"));
    expect(fs.readFileSync(path.join(report, "README.md"), "utf8")).toBe(fs.readFileSync(path.join(oldDir, "README.md"), "utf8"));
    expect(actual.minimumScore).toBe(Math.min(...oldResults.map((result) => result.score.score)));
    expect(actual.exitCode).toBe(1);
    expect(new MagickOps(report, null, "dark").compareNormalizedError("RMSE", actual.contactSheet, oldContact)).toBe(0);
    for (const slug of ["azure_2"]) {
      expect(fs.statSync(path.join(report, "pairs", `${slug}.png`)).isFile()).toBe(true);
      expect(new MagickOps(report, null, "dark").compareNormalizedError("RMSE", path.join(report, "pairs", `${slug}.png`), path.join(oldDir, "pairs", `${slug}.png`))).toBe(0);
    }
    expect(fs.readdirSync(path.join(report, "work")).sort()).toEqual(fs.readdirSync(path.join(oldDir, "work")).sort());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("rejects incomplete, duplicate, extra, and colliding result inventories before reporting", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-report-invalid-"));
  try {
    const stage = await score(root);
    const expectRejected = (results: typeof stage.results, name: string) => {
      const report = path.join(root, name);
      expect(() => writeFixtureScoreReport({ pairs: pairs(), results, stageOutputDir: stage.output, reportOutputDir: report, crop: null })).toThrow();
      expect(fs.existsSync(path.join(report, "scores.json"))).toBe(false);
    };
    expectRejected([], "missing");
    expectRejected([...stage.results, stage.results[0]!], "duplicate");
    const extra = { ...stage.results[0]!, normalized: { ...stage.results[0]!.normalized, pair: { ...stage.results[0]!.normalized.pair, slug: "extra" } }, score: { ...stage.results[0]!.score, slug: "extra" } };
    expectRejected([extra], "extra");
    const wrongInput = { ...stage.results[0]!, normalized: { ...stage.results[0]!.normalized, pair: { ...stage.results[0]!.normalized.pair, officialPath: path.join(azure, "azure_1.png") } } };
    expectRejected([wrongInput], "input-mismatch");
    const collision = { ...stage.results[0]!, normalized: { ...stage.results[0]!.normalized, katanaCanvasPath: stage.results[0]!.normalized.officialCanvasPath, officialContentPath: stage.results[0]!.normalized.officialCanvasPath, katanaContentPath: stage.results[0]!.normalized.officialCanvasPath } };
    expectRejected([collision], "collision");
    const occupied = path.join(root, "occupied");
    fs.mkdirSync(occupied);
    fs.writeFileSync(path.join(occupied, "sentinel"), "keep");
    expect(() => writeFixtureScoreReport({ pairs: pairs(), results: stage.results, stageOutputDir: stage.output, reportOutputDir: occupied, crop: null })).toThrow("already exists");
    expect(fs.readFileSync(path.join(occupied, "sentinel"), "utf8")).toBe("keep");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
