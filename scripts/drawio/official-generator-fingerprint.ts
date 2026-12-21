import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const OFFICIAL_RENDERER_FILES = [
  "official-renderer.ts",
  "official-resource-resolver.ts",
  "official-runtime-determinism.ts",
  "official-source-fonts.ts",
  "svg-capture.ts",
] as const;

export function officialGeneratorFingerprint(root = import.meta.dir): string {
  const rendererRoot = path.resolve(root);
  const hash = createHash("sha256");
  for (const fileName of OFFICIAL_RENDERER_FILES) {
    const filePath = path.join(rendererRoot, fileName);
    if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`official renderer implementation is missing: ${fileName}`);
    }
    hash.update(fileName, "utf8");
    hash.update("\0", "utf8");
    hash.update(fs.readFileSync(filePath));
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

if (import.meta.main) {
  console.log(officialGeneratorFingerprint());
}
