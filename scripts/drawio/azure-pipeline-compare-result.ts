import fs from "node:fs";
import path from "node:path";
import { expectedManifest } from "./official-reference-cache";
import { sha256, writeJsonExclusive } from "./azure-pipeline-compare-source";

function imageRmse(left: string, right: string): string {
  const result = Bun.spawnSync(
    ["magick", "compare", "-metric", "RMSE", left, right, "null:"],
    { stdout: "pipe", stderr: "pipe" },
  );
  return (result.stderr.toString() || result.stdout.toString()).trim();
}

export function compareRuns(
  root: string,
  evidence: string,
  fixtures: string,
  drawioJs: string,
): void {
  const oldDir = path.join(root, "old");
  const newDir = path.join(root, "new");
  const oldScore = fs.readFileSync(path.join(oldDir, "comparison/scores.json"), "utf8");
  const newScore = fs.readFileSync(path.join(newDir, "comparison/scores.json"), "utf8");
  if (oldScore !== newScore) throw new Error("score rows differ");
  const scoreRows = JSON.parse(newScore) as Array<{ score: number; passed: boolean }>;
  const manifest = expectedManifest(fixtures, drawioJs);
  const officialSha256: Record<string, string> = {};
  const frameRmse: Record<string, string> = {};
  for (const fixture of manifest.fixtures) {
    const slug = path.basename(fixture.input, ".drawio");
    for (const ext of ["svg", "png"]) {
      const oldFile = path.join(oldDir, "official", `${slug}.${ext}`);
      const newFile = path.join(newDir, "materialized", `${slug}.${ext}`);
      if (sha256(oldFile) !== sha256(newFile)) throw new Error(`official ${slug}.${ext} differs`);
      officialSha256[`${slug}.${ext}`] = sha256(newFile);
    }
    frameRmse[slug] = imageRmse(
      path.join(oldDir, "rendered-native", `${slug}.png`),
      path.join(newDir, "comparison/work", `${slug}-candidate-raw-padded.png`),
    );
    if (frameRmse[slug] !== "0 (0)") throw new Error(`candidate pixels differ: ${slug}`);
  }
  const oldReport = fs.readFileSync(path.join(oldDir, "comparison/README.md"), "utf8");
  const newReport = fs.readFileSync(path.join(newDir, "comparison/README.md"), "utf8");
  if (oldReport !== newReport) throw new Error("report differs");
  const contactRmse = imageRmse(
    path.join(oldDir, "comparison/contact-sheet.png"),
    path.join(newDir, "comparison/contact-sheet.png"),
  );
  if (contactRmse !== "0 (0)") throw new Error("contact sheet differs");
  writeJsonExclusive(path.join(evidence, "comparison.json"), {
    scoreRows,
    minimumScore: Math.min(...scoreRows.map((row) => row.score)),
    allPassed: scoreRows.every((row) => row.passed),
    officialSha256,
    frameRmse,
    contactRmse,
    scoresEqual: true,
    reportEqual: true,
  });
}
