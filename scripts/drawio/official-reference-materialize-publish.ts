import path from "node:path";
import type { FixtureRecord, Manifest } from "./official-reference-cache";
import {
  buildManifest,
  cacheSlot,
  copyComplete,
  copyWithFallback,
  publishSlot,
} from "./official-reference-cache";

export type CacheHit = { fixture: FixtureRecord; slot: string; manifest: Manifest };

export function publishGenerated(
  root: string,
  expected: Manifest,
  hits: readonly CacheHit[],
  missing: readonly FixtureRecord[],
  stagedOutput: string,
  output: string,
): void {
  for (const hit of hits) {
    if (!copyComplete(hit.slot, output, hit.manifest)) throw new Error("official cache changed during read");
  }
  for (const fixture of missing) {
    const manifest = buildManifest({ ...expected, fixtures: [fixture] }, stagedOutput);
    const slot = cacheSlot(root, fixture);
    const published = publishSlot(root, slot, stagedOutput, manifest, path.dirname(output));
    copyWithFallback(published ? slot : stagedOutput, published ? stagedOutput : null, output, manifest);
  }
}
