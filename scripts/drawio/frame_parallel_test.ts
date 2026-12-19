import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MagickOps } from "katana-render-validation/reference-score/reference_image_ops";
import { frameNativePng, frameNativePngs } from "./frame_parallel";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

test("parallel frame output matches the existing sequential frame", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-frame-parallel-"));
  try {
    const raw = path.join(root, "raw.png");
    fs.writeFileSync(raw, png);
    const sequential = path.join(root, "sequential.png");
    const parallel = path.join(root, "parallel.png");
    frameNativePng(raw, sequential);
    await frameNativePngs([{ rawPng: raw, output: parallel }], 2);
    const magick = new MagickOps(root, null, "dark");
    expect(magick.compareNormalizedError("RMSE", sequential, parallel)).toBe(0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("waits for started frame workers after one input fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-frame-reap-"));
  try {
    const raw = path.join(root, "raw.png");
    fs.writeFileSync(raw, png);
    await expect(
      frameNativePngs(
        [
          { rawPng: path.join(root, "missing.png"), output: path.join(root, "bad.png") },
          { rawPng: raw, output: path.join(root, "good.png") },
        ],
        2,
      ),
    ).rejects.toThrow("PNG frame failed");
    expect(fs.existsSync(path.join(root, "good.png"))).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a non-positive frame worker count", async () => {
  await expect(frameNativePngs([], 0)).rejects.toThrow("positive integer");
});
