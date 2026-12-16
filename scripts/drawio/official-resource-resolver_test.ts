import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OfficialDrawioResourceResolver } from "./official-resource-resolver";

const resourcesDir = path.resolve(
  "src/markdown/drawio_renderer/js_runtime/resources",
);
const manifestPath = path.join(resourcesDir, "drawio-resource-manifest.json");

describe("OfficialDrawioResourceResolver", () => {
  test("uses the pinned local icon for the official icon proxy URL", async () => {
    const resolver = new OfficialDrawioResourceResolver(resourcesDir, manifestPath);
    const icon = fs
      .readFileSync(
        path.join(
          resourcesDir,
          "data/icons/business-collection-2027/60/cart-9-128.png",
        ),
      )
      .toString("base64");

    const resolved = await resolver.resolveSvg(
      '<svg><image href="https://icons.diagrams.net/iconfinder/data/icons/business-collection-2027/60/cart-9-128.png"/></svg>',
    );

    expect(resolved).toContain(`href="data:image/png;base64,${icon}"`);
  });

  test("does not promote an invalid official icon URL to a local resource", async () => {
    const resolver = new OfficialDrawioResourceResolver(resourcesDir, manifestPath);
    const url =
      "https://icons.diagrams.net/iconfinder/data/icons/business-collection-2027/60/cart-9-128.png?unexpected=1";
    const resolved = await resolver.resolveSvg(`<svg><image href="${url}"/></svg>`);

    expect(resolved).toContain(`href="${url}"`);
  });

  test("maps versioned Arista URLs to original local SVG assets", async () => {
    const resolver = new OfficialDrawioResourceResolver(resourcesDir, manifestPath);
    const svg = await resolver.resolveSvg(
      '<svg><image href="https://icons.diagrams.net/assets/arista/14/DCS-7316.svg"/><a href="https://example.test/page">x</a></svg>',
    );

    expect(svg).toContain('href="data:image/svg+xml;base64,');
    expect(svg).toContain('href="https://example.test/page"');
  });

  test("uses the same pinned logo as native rendering for the discontinued JGraph URL", async () => {
    const resolver = new OfficialDrawioResourceResolver(resourcesDir, manifestPath);
    const original =
      '<svg><image href="http://www.jgraph.com/assets/img/drawlogo32.png"/><img src="https://www.jgraph.com/assets/img/drawlogo32.png"/></svg>';
    const logo = fs.readFileSync(path.join(resourcesDir, "images/drawlogo48.png")).toString("base64");
    const resolved = await resolver.resolveSvg(original);
    expect(resolved).toContain(`href="data:image/png;base64,${logo}"`);
    expect(resolved).toContain(`src="data:image/png;base64,${logo}"`);
  });
});
