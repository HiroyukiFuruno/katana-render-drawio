import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertFreshDrawioOutput } from "./svg-capture";

interface CompareRecipes {
  fullDomains: string[];
  ciDomain: string;
  ciHasBaseline: boolean;
}

function recipeBody(source: string, header: string, nextHeader: string): string {
  const start = source.indexOf(header);
  const end = source.indexOf(nextHeader, start);
  if (start < 0 || end < 0) {
    throw new Error(`Unsupported Draw.io recipe layout: ${header}`);
  }
  return source.slice(start, end);
}

function validateManagedOutput(managed: string, ciOwner: string): void {
  if (
    !managed.includes('output={{quote("tmp/" + prefix + ".")}}') ||
    !managed.includes("crypto.randomUUID()") ||
    !ciOwner.includes('output={{quote(run_root + "/representative")}}')
  )
    throw new Error("Draw.io CI output must be a new managed representative child directory");
}

function readCompareRecipes(source: string): CompareRecipes {
  const full = recipeBody(
    source,
    "drawio-compare-full min_score='99':",
    "# Compare a Draw.io domain",
  );
  const fullOwner = recipeBody(
    source,
    "drawio-compare-full-owned min_score output:",
    "# Render Draw.io fixtures",
  );
  if (
    !full.includes(
      "just drawio-managed-compare drawio-full krr-drawio-full drawio-compare-full-owned {{quote(min_score)}}",
    ) ||
    !fullOwner.includes("just drawio-compare-full-loop {{quote(min_score)}} {{quote(output)}}")
  ) {
    throw new Error("Draw.io full compare must delegate through the managed full-loop recipe");
  }
  const fullLoopStart = source.indexOf("drawio-compare-full-loop min_score output:");
  const fullLoopEnd = source.indexOf("[private]\ndrawio-compare-full-owned", fullLoopStart);
  if (fullLoopStart < 0 || fullLoopEnd < 0) {
    throw new Error("Unsupported Draw.io full-loop recipe layout");
  }
  const fullLoop = source.slice(fullLoopStart, fullLoopEnd);
  if (
    !fullLoop.includes(
      "bun test --path-ignore-patterns 'tmp/**' ./scripts/drawio/full_compare_inventory_test.ts",
    )
  ) {
    throw new Error("Draw.io full-loop must check the fixture inventory before execution");
  }
  const list = fullLoop.match(/printf '%s\\n' \\\n([\s\S]*?)\n\s*\| xargs/);
  if (list?.[1] === undefined) {
    throw new Error("Unsupported Draw.io full-domain list syntax");
  }
  const fullDomains = [...list[1].matchAll(/^\s*"\$root\/([^"\n]+)" \\$/gm)].map(
    (match) => match[1] ?? "",
  );
  if (fullDomains.length === 0 || fullDomains.some((domain) => domain.length === 0)) {
    throw new Error("Draw.io full-domain list is empty or malformed");
  }

  const ci = recipeBody(source, "drawio-compare-ci min_score='99':", "# Compare basic Draw.io");
  if (
    !/just drawio-managed-compare drawio-ci krr-drawio-ci drawio-compare-ci-owned \{\{quote\(min_score\)\}\}/.test(
      ci,
    )
  ) {
    throw new Error("Draw.io CI recipe must delegate through the managed owner wrapper");
  }
  const managed = recipeBody(
    source,
    "drawio-managed-compare family prefix owner_recipe min_score:",
    "[private]\ndrawio-compare-ci-owned",
  );
  if (
    !managed.includes("managed_validation_output") ||
    !/--family \{\{quote\(family\)\}\} --output "\$output" -- just \{\{quote\(owner_recipe\)\}\} \{\{quote\(min_score\)\}\} "\$output"/.test(
      managed,
    )
  ) {
    throw new Error("Draw.io managed wrapper must invoke the selected owner recipe");
  }
  const ciOwner = recipeBody(
    source,
    "drawio-compare-ci-owned min_score run_root:",
    "drawio-compare-full-prebuilt min_score:",
  );
  const ciCall = ciOwner.match(
    /just drawio-compare-prebuilt (tests\/fixtures\/drawio\/[^\s]+) \{\{quote\(min_score\)\}\} "\$output" (tests\/fixtures\/drawio\/[^\s]+)/,
  );
  if (ciCall?.[1] === undefined || ciCall[2] === undefined) {
    throw new Error("Unsupported Draw.io owner CI compare command");
  }
  validateManagedOutput(managed, ciOwner);
  const prebuilt = recipeBody(
    source,
    "drawio-compare-prebuilt fixtures min_score='99'",
    "# Compare representative Draw.io",
  );
  const compareScript = fs.readFileSync(
    path.join(path.resolve("."), "scripts/drawio/compare_prebuilt.sh"),
    "utf8",
  );
  if (
    !prebuilt.includes("bash scripts/drawio/compare_prebuilt.sh") ||
    !compareScript.includes('candidate-svg-rasterize.ts --binary "$drawio_bin"') ||
    !compareScript.includes("reference-compare.ts") ||
    !compareScript.includes('candidate-svg-rasterize.ts --assert-output "$output"') ||
    !fullLoop.includes('"$3/$output_slug"')
  ) {
    throw new Error(
      "Draw.io comparison recipes do not use the owner rasterizer, fresh output guard, and score path",
    );
  }
  return {
    fullDomains,
    ciDomain: path.posix.relative("tests/fixtures/drawio", ciCall[1]),
    ciHasBaseline: ciCall[2] === "tests/fixtures/drawio/representative/score-baseline.json",
  };
}

function fixtureDomains(root: string): string[] {
  const domains: string[] = [];
  const visit = (directory: string) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name.endsWith(".drawio"))) {
      domains.push(path.relative(root, directory).split(path.sep).join("/"));
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        visit(path.join(directory, entry.name));
      }
    }
  };
  visit(root);
  return domains.sort();
}

test("the actual full and CI recipes cover every Draw.io fixture domain exactly once", () => {
  const repositoryRoot = path.resolve(".");
  const fixtureRoot = path.join(repositoryRoot, "tests/fixtures/drawio");
  const recipes = readCompareRecipes(
    fs.readFileSync(path.join(repositoryRoot, "Justfile"), "utf8"),
  );
  const discovered = fixtureDomains(fixtureRoot);
  const combined = [...recipes.fullDomains, recipes.ciDomain];
  const fullCount = recipes.fullDomains.reduce(
    (total, domain) =>
      total +
      fs
        .readdirSync(path.join(fixtureRoot, domain))
        .filter((fileName) => fileName.endsWith(".drawio")).length,
    0,
  );
  const ciCount = fs
    .readdirSync(path.join(fixtureRoot, recipes.ciDomain))
    .filter((fileName) => fileName.endsWith(".drawio")).length;

  expect(new Set(combined).size).toBe(combined.length);
  expect([...combined].sort()).toEqual(discovered);
  expect(fullCount).toBe(610);
  expect(recipes.ciDomain).toBe("representative");
  expect(ciCount).toBe(20);
  expect(fullCount + ciCount).toBe(630);
  expect(recipes.ciHasBaseline).toBe(true);
  expect(fs.existsSync(path.join(fixtureRoot, "representative/score-baseline.json"))).toBe(true);
});

test("the prebuilt recipe accepts a new CI child output and rejects an existing one", () => {
  const repositoryRoot = path.resolve(".");
  const recipes = readCompareRecipes(
    fs.readFileSync(path.join(repositoryRoot, "Justfile"), "utf8"),
  );
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-ci-output-"));
  const output = path.join(runRoot, recipes.ciDomain);
  try {
    expect(fs.existsSync(runRoot)).toBe(true);
    expect(fs.existsSync(output)).toBe(false);
    expect(() => assertFreshDrawioOutput(output)).not.toThrow();
    fs.mkdirSync(output);
    expect(() => assertFreshDrawioOutput(output)).toThrow(
      `Draw.io comparison output already exists: ${output}`,
    );
  } finally {
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});
