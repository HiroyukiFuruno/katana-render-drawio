import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const standaloneResources = "src/markdown/drawio_renderer/js_runtime/resources";
const legacyResources = "crates/katana-render-runtime/src/markdown/drawio_renderer/js_runtime/resources";
const scriptNames = ["resource-audit.ts", "resource-update.ts", "diagram-update.ts"];

test("resource maintenance defaults use the standalone repository layout", () => {
  for (const scriptName of scriptNames) {
    const source = fs.readFileSync(path.join(import.meta.dir, scriptName), "utf8");
    expect(source).toContain(standaloneResources);
    expect(source).not.toContain(legacyResources);
  }
});
