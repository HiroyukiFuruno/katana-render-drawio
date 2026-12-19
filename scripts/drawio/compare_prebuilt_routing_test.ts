import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("comparison recipe selects the pipeline by default and preserves baseline routing", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-recipe-routing-"));
  const marker = path.join(directory, "selected");
  const bun = path.join(directory, "bun");
  const bash = path.join(directory, "bash");
  fs.writeFileSync(bun, '#!/bin/sh\nprintf pipeline > "$DRAWIO_ROUTING_MARKER"\n');
  fs.writeFileSync(
    bash,
    '#!/bin/sh\nif [ "$1" = "scripts/drawio/compare_prebuilt.sh" ]; then\n  printf legacy > "$DRAWIO_ROUTING_MARKER"\nelse\n  exec /bin/bash "$@"\nfi\n',
  );
  fs.chmodSync(bun, 0o755);
  fs.chmodSync(bash, 0o755);

  function route(setting: string | undefined, baseline: string): string {
    const environment = {
      ...process.env,
      PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
      DRAWIO_ROUTING_MARKER: marker,
    };
    if (setting === undefined) delete environment.DRAWIO_FIXTURE_PIPELINE;
    else environment.DRAWIO_FIXTURE_PIPELINE = setting;
    fs.rmSync(marker, { force: true });
    const result = Bun.spawnSync(
      ["just", "drawio-compare-prebuilt", "fixtures", "99", "output", baseline],
      { env: environment, stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return fs.readFileSync(marker, "utf8");
  }

  try {
    expect(route(undefined, "")).toBe("pipeline");
    expect(route("0", "")).toBe("legacy");
    expect(route(undefined, "baseline.json")).toBe("legacy");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the full comparison defaults to one domain and preserves the configured value", () => {
  const environment = { ...process.env };
  delete environment.FIXTURE_JOBS;
  delete environment.JOBS;
  const defaults = Bun.spawnSync(["just", "--evaluate", "DRAWIO_FULL_FIXTURE_JOBS"], { env: environment });
  expect(defaults.exitCode).toBe(0);
  expect(defaults.stdout.toString().trim()).toBe("1");

  environment.JOBS = "3";
  const reference = Bun.spawnSync(["just", "--evaluate", "FIXTURE_JOBS"], { env: environment });
  expect(reference.exitCode).toBe(0);
  expect(reference.stdout.toString().trim()).toBe("3");

  environment.FIXTURE_JOBS = "3";
  const explicit = Bun.spawnSync(["just", "--evaluate", "DRAWIO_FULL_FIXTURE_JOBS"], { env: environment });
  expect(explicit.exitCode).toBe(0);
  expect(explicit.stdout.toString().trim()).toBe("3");
});
