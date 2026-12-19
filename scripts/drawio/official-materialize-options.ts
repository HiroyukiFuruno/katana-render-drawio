import path from "node:path";
import { getOptionValue } from "./cli-options";
import { ensureFreshOutput } from "./official-reference-cache";
import { expandHome } from "./official-renderer";

export function parseMaterializeArguments(argv: string[]) {
  const fixtures = path.resolve(getOptionValue(argv, "--fixtures", "tests/fixtures/drawio/basic"));
  const output = path.resolve(getOptionValue(argv, "--output", path.join(fixtures, "official")));
  if (!argv.includes("--output") || output === path.join(fixtures, "official")) {
    throw new Error("--output must be an explicit non-official directory");
  }
  ensureFreshOutput(output);
  const drawioJs = path.resolve(expandHome(
    getOptionValue(argv, "--drawio-js", process.env.DRAWIO_JS ?? "~/.local/katana/drawio.min.js"),
  ));
  const resources = path.resolve(
    getOptionValue(argv, "--resources", "src/markdown/drawio_renderer/js_runtime/resources"),
  );
  const resourceManifest = path.resolve(
    getOptionValue(argv, "--resource-manifest", path.join(resources, "drawio-resource-manifest.json")),
  );
  return { fixtures, output, drawioJs, resources, resourceManifest };
}
