import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repositoryRoot = path.resolve(".");
const justPath = Bun.which("just");
if (justPath === null) throw new Error("just is required for timing contract tests");
const stages = [
  "drawio-render-prebuilt",
  "drawio-reference-output",
  "drawio-candidate-rasterize",
  "drawio-reference-compare",
];

function writeExecutable(file: string, source: string): void {
  fs.writeFileSync(file, `#!/bin/sh\nset -eu\n${source}\n`, { mode: 0o755 });
}

function fixture(): { root: string; log: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-timing-unit-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const justfile = fs.readFileSync(path.join(repositoryRoot, "Justfile"), "utf8");
  const start = justfile.indexOf("drawio-compare-prebuilt fixtures min_score='99'");
  const end = justfile.indexOf("# Compare representative Draw.io", start);
  const recipe = justfile.slice(start, end).replace(/\bjust /g, "drawio-stage ");
  fs.writeFileSync(path.join(root, "Justfile"), `DRAWIO_BIN := "stub"\nDRAWIO_JS := "stub.js"\nDRAWIO_RESOURCE_DIR := "stub-resources"\n${recipe}`);
  fs.mkdirSync(path.join(root, "scripts/drawio"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "scripts/drawio/compare_prebuilt.sh"),
    fs
      .readFileSync(path.join(repositoryRoot, "scripts/drawio/compare_prebuilt.sh"), "utf8")
      .replace(/\bjust /g, "drawio-stage "),
    { mode: 0o755 },
  );
  const measure = path.join(
    root,
    "node_modules/katana-render-validation/scripts/validation-timing/measure.py",
  );
  fs.mkdirSync(path.dirname(measure), { recursive: true });
  fs.copyFileSync(
    path.join(
      repositoryRoot,
      "node_modules/katana-render-validation/scripts/validation-timing/measure.py",
    ),
    measure,
  );
  fs.mkdirSync(path.join(root, "fixtures"));
  fs.writeFileSync(path.join(root, "fixtures/example.drawio"), "fixture\n");
  fs.writeFileSync(path.join(root, "fixtures/second example.drawio"), "second\n");
  const log = path.join(root, "stages.log");
  writeExecutable(
    path.join(bin, "drawio-stage"),
    `printf '%s DRAWIO_ACTIVE_GROUPS=%s\\n' "$*" "\${DRAWIO_ACTIVE_GROUPS:-unset}" >> "$DRAWIO_STAGE_LOG"
        stage="$1"
        output=""
        for value in "$@"; do output="$value"; done
        if [ -n "\${DRAWIO_SYNC_LOG:-}" ] && { [ "\${stage}" = "drawio-render-prebuilt" ] || [ "\${stage}" = "drawio-reference-output" ]; }; then
          printf '%s\n' "\${stage}" >> "$DRAWIO_SYNC_LOG"
          while [ "$(wc -l < "$DRAWIO_SYNC_LOG")" -lt 2 ]; do sleep 0.01; done
        fi
        if [ "\${DRAWIO_SLEEP_STAGE:-}" = "both" ] && { [ "\${stage}" = "drawio-render-prebuilt" ] || [ "\${stage}" = "drawio-reference-output" ]; }; then sleep 0.25; fi
        if [ "\${stage}" = "\${DRAWIO_FAIL_STAGE:-}" ]; then exit 7; fi
        mkdir -p "$output"`,
  );
  writeExecutable(
    path.join(bin, "bun"),
    `last=""
        assert=0
        binary=0
        for value in "$@"; do
          last="$value"
          [ "$value" = "--assert-output" ] && assert=1
          [ "$value" = "--binary" ] && binary=1
        done
        if [ "$assert" -eq 1 ] && [ -e "$last" ]; then exit 9; fi
        if [ "$binary" -eq 1 ] && [ "\${DRAWIO_FAIL_RASTER:-}" = 1 ]; then exit 17; fi`,
  );
  return { root, log };
}

function run(root: string, log: string, failStage?: string, sync = false, failRaster = false) {
  const output = path.join(root, "output");
  const result = Bun.spawnSync({
    cmd: [
      justPath,
      "--justfile",
      path.join(root, "Justfile"),
      "drawio-compare-prebuilt",
      "fixtures",
      "99",
      output,
    ],
    cwd: root,
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`,
      DRAWIO_ACTIVE_GROUPS: "1",
      DRAWIO_FIXTURE_PIPELINE: "0",
      DRAWIO_STAGE_LOG: log,
      ...(sync ? { DRAWIO_SYNC_LOG: path.join(root, "sync.log") } : {}),
      ...(failStage === undefined ? {} : { DRAWIO_FAIL_STAGE: failStage }),
      ...(failRaster ? { DRAWIO_FAIL_RASTER: "1" } : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { result, output };
}

function records(output: string, count = stages.length): Record<string, unknown>[] {
  const timing = path.join(output, "timing");
  return stages
    .slice(0, count)
    .map((_, index) =>
      JSON.parse(
        fs.readFileSync(
          path.join(
            timing,
            `0${index + 1}-${index === 3 ? "score" : ["render", "reference", "rasterize"][index]}.json`,
          ),
          "utf8",
        ),
      ),
    );
}

test("compare-prebuilt records four named successful stages", () => {
  const { root, log } = fixture();
  try {
    const { result, output } = run(root, log, undefined, true);
    expect(result.exitCode).toBe(0);
    const expected = ["fixtures/example.drawio", "fixtures/second example.drawio"]
      .map((name) =>
        Bun.spawnSync({ cmd: ["shasum", "-a", "256", name], cwd: root }).stdout.toString(),
      )
      .join("");
    expect(fs.readFileSync(path.join(output, "timing/fixture-inputs.sha256"), "utf8")).toBe(
      expected,
    );
    expect(records(output).map((record) => record.check_id)).toEqual(stages);
    expect(records(output).map((record) => record.exit_code)).toEqual([0, 0, 0, 0]);
    const logLines = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(logLines).toHaveLength(2);
    expect(stages.slice(0, 2).every((stage) => logLines.some((line) => line.includes(stage)))).toBe(
      true,
    );
    expect(logLines.find((line) => line.includes(stages[0]))).toContain("DRAWIO_ACTIVE_GROUPS=2");
    expect(logLines.find((line) => line.includes(stages[1]))).toContain("DRAWIO_ACTIVE_GROUPS=1");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed measured child preserves its exit and stops later stages", () => {
  const { root, log } = fixture();
  try {
    const { result, output } = run(root, log, stages[1]);
    expect(result.exitCode).not.toBe(0);
    expect(records(output, 2).map((record) => record.check_id)).toEqual(stages.slice(0, 2));
    expect(records(output, 2)[1]?.exit_code).toBe(7);
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
    expect(fs.existsSync(path.join(output, "timing/03-rasterize.json"))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a raster failure preserves its exit and skips score", () => {
  const { root, log } = fixture();
  try {
    const { result, output } = run(root, log, undefined, false, true);
    expect(result.exitCode).toBe(17);
    expect(fs.existsSync(path.join(output, "timing/03-rasterize.json"))).toBe(true);
    expect(fs.existsSync(path.join(output, "timing/04-score.json"))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the fresh-output guard rejects an existing output before timing", () => {
  const { root, log } = fixture();
  try {
    const first = run(root, log);
    expect(first.result.exitCode).toBe(0);
    const second = run(root, log);
    expect(second.result.exitCode).not.toBe(0);
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
