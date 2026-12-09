import fs from "node:fs";
import { runRuntimeBundleProgram } from "katana-diagram-bridge-scripts/bundle/bundle-runtime";
import { sharedDomBundleFragments } from "katana-diagram-bridge-scripts/bundle/shared-dom-fragments";
import { DrawioRuntimeBundleDefinition } from "../../src/markdown/diagram_runtime/source/drawio/runtime_definition";

const sharedBundle = "node_modules/katana-diagram-bridge-scripts/scripts/bundle";
const sharedBundleSources = fs.readdirSync(sharedBundle).sort().filter(
  (name) => /\.(?:ts|js)$/u.test(name) && !name.endsWith("_test.ts"),
).map((name) => `${sharedBundle}/${name}`);

const root = process.cwd();
await runRuntimeBundleProgram(root, process.argv.slice(2), {
  definitions: [DrawioRuntimeBundleDefinition.create(sharedDomBundleFragments(root))],
  generatedDirectory: "src/markdown/diagram_runtime/generated",
  classicGenerationControlInputs: [
    "package.json",
    "bun.lock",
    "scripts/runtime-bundles/bundle-runtime.ts",
    "src/markdown/diagram_runtime/source/drawio/runtime_definition.ts",
    "src/markdown/drawio_renderer/js_runtime_scripts.rs",
    "node_modules/katana-diagram-bridge-scripts/scripts/dom/provenance.json",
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
