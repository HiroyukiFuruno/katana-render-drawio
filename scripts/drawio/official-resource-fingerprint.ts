import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function resourceFingerprint(resources: string, manifestPath: string): string {
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifest: unknown = JSON.parse(manifestBytes.toString("utf8"));
  if (
    typeof manifest !== "object" || manifest === null ||
    !("resources" in manifest) || !Array.isArray(manifest.resources)
  ) {
    throw new Error("invalid Draw.io resource manifest");
  }
  const hash = crypto.createHash("sha256").update(manifestBytes);
  const root = path.resolve(resources);
  const paths = new Set<string>();
  for (const entry of manifest.resources) {
    if (typeof entry !== "object" || entry === null || typeof entry.logicalPath !== "string") {
      throw new Error("invalid Draw.io resource path");
    }
    const relative = entry.logicalPath;
    const file = path.resolve(root, relative);
    if (!file.startsWith(`${root}${path.sep}`) || paths.has(relative)) {
      throw new Error("unsafe or duplicate Draw.io resource path");
    }
    paths.add(relative);
    hash.update(JSON.stringify(relative));
    hash.update(crypto.createHash("sha256").update(fs.readFileSync(file)).digest());
  }
  return hash.digest("hex");
}
