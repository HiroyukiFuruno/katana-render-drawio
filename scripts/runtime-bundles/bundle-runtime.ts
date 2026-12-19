import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runRuntimeBundleProgram } from "katana-diagram-bridge-scripts/bundle/bundle-runtime";
import { sharedDomBundleFragments } from "katana-diagram-bridge-scripts/bundle/shared-dom-fragments";
import { DrawioRuntimeBundleDefinition } from "../../src/markdown/diagram_runtime/source/drawio/runtime_definition";

const root = fs.realpathSync(process.cwd());
const sharedBundle = inputDirectory("katana-diagram-bridge-scripts/bundle/bundle-runtime");
const sharedDom = inputDirectory("katana-diagram-bridge-scripts/dom/dom_layout.js");
const sharedBundleLogical = ownerRelative(sharedBundle);
const sharedBundleSources = fs.readdirSync(sharedBundle).sort().filter(
  (name) => /\.(?:ts|js)$/u.test(name) && !name.endsWith("_test.ts"),
).map((name) => `${sharedBundleLogical}/${name}`);

const bridgeProvenance = ownerRelative(fs.realpathSync(path.join(sharedDom, "provenance.json")));
await runRuntimeBundleProgram(root, process.argv.slice(2), {
  definitions: [DrawioRuntimeBundleDefinition.create(sharedDomBundleFragments(root))],
  generatedDirectory: "src/markdown/diagram_runtime/generated",
  classicGenerationControlInputs: [
    "package.json",
    "bun.lock",
    "scripts/runtime-bundles/bundle-runtime.ts",
    "src/markdown/diagram_runtime/source/drawio/runtime_definition.ts",
    "src/markdown/drawio_renderer/js_runtime_scripts.rs",
    bridgeProvenance,
    "node_modules/katana-render-validation/scripts/runtime-module-syntax/runtime_module_syntax.ts",
    "node_modules/katana-render-validation/scripts/native-build/file-records.ts",
    ...sharedBundleSources,
    ...[
      "rollup", "terser", "css-tree", "magic-string", "@swc/core",
      "@rollup/plugin-swc", "@rollup/plugin-commonjs", "@rollup/plugin-node-resolve",
      "acorn", "source-map-js", "zod", "acorn-loose", "acorn-walk",
      "katana-diagram-bridge-scripts", "katana-render-validation",
    ].map((name) => `node_modules/${name}/package.json`),
  ],
});

function inputDirectory(specifier: string): string {
  return path.dirname(fs.realpathSync(fileURLToPath(import.meta.resolve(specifier))));
}

function ownerRelative(file: string): string {
  const relative = path.relative(root, file);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Bridge input must remain inside the canonical owner root");
  }
  return relative.split(path.sep).join("/");
}
