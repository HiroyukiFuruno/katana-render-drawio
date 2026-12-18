import { expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { OfficialFixtureEventDecoder } from "./official-fixture-event-reader";
import {
  EVENT_EXPECTATIONS_ENV,
  EVENT_FD_ENV,
  EVENT_RUN_TOKEN_ENV,
  loadOfficialFixtureEventContext,
} from "./official-fixture-event-context";

const repositoryRoot = path.resolve(".");
const expectation = {
  slug: "fixture",
  inputPath: "fixtures/fixture.drawio",
};
const inputSource = "<mxfile>fixture</mxfile>";

type SetupState = {
  root: string;
  stage: string;
  registry: string;
  expectations: Array<typeof expectation & { inputSha256: string; inputFile: string }>;
};

function setup(count = 1): SetupState {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-event-context-"));
  const stage = path.join(root, "stage");
  const registry = path.join(root, "events.json");
  fs.mkdirSync(stage);
  const expectations = Array.from({ length: count }, (_, index) => {
    const slug = count === 1 ? "fixture" : `fixture-${index}`;
    const source = count === 1 ? inputSource : `<mxfile>${slug}</mxfile>`;
    const inputFile = path.join(root, `${slug}.drawio`);
    fs.writeFileSync(inputFile, source);
    return {
      slug,
      inputPath: `fixtures/${slug}.drawio`,
      inputSha256: crypto.createHash("sha256").update(source).digest("hex"),
      inputFile,
    };
  });
  fs.writeFileSync(
    registry,
    JSON.stringify({
      schema: "katana-drawio-official-fixture-events-v1",
      fixtures: expectations,
    }),
  );
  return { root, stage, registry, expectations };
}

function runnerFile(root: string): string {
  const file = path.join(root, "runner.ts");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import { renderOfficialFixtures } from ${JSON.stringify(path.join(repositoryRoot, "scripts/drawio/official-render-worker.ts"))};
import { loadOfficialFixtureEventContext } from ${JSON.stringify(path.join(repositoryRoot, "scripts/drawio/official-fixture-event-context.ts"))};
const stage = process.env.STAGE;
const inputRoot = process.env.INPUT_ROOT;
const count = Number(process.env.COUNT ?? "1");
if (!stage || !inputRoot) throw new Error("test paths missing");
const context = loadOfficialFixtureEventContext(stage);
const mode = process.env.MODE;
const fixtures = Array.from({ length: count }, (_, index) => {
  const slug = count === 1 ? "fixture" : "fixture-" + index;
  return { slug, source: fs.readFileSync(inputRoot + "/" + slug + ".drawio", "utf8") };
});
await renderOfficialFixtures({
  outputDir: stage, drawioJs: "drawio.js", resourcesDir: "resources", resourceManifest: "manifest",
  fixtures, parallelism: 1,
  rendererFactory: () => ({
    start: async () => {}, stop: async () => {},
    render: async (fixture) => {
      if (mode === "failure") throw new Error("render failure");
      fs.writeFileSync(stage + "/" + fixture.slug + ".svg", "svg");
      fs.writeFileSync(stage + "/" + fixture.slug + ".png", "png");
      if (mode === "input-tamper") fs.writeFileSync(inputRoot + "/fixture.drawio", "changed");
      if (mode === "stage-symlink") { fs.rmSync(stage + "/fixture.png"); fs.symlinkSync(inputRoot + "/fixture.drawio", stage + "/fixture.png"); }
    },
  }),
  onFixtureComplete: context?.notify,
});
context?.finish();
`,
  );
  return file;
}

async function run(mode: string, partial = false, count = 1, slowReader = false, closeReader = false) {
  const state = setup(count);
  const runner = runnerFile(state.root);
  const chunks: Buffer[] = [];
  const child = spawn(process.execPath, [runner], {
    env: {
      ...process.env,
      STAGE: state.stage,
      INPUT_ROOT: state.root,
      COUNT: String(count),
      MODE: mode,
      [EVENT_RUN_TOKEN_ENV]: "run-1",
      ...(partial
        ? {}
        : { [EVENT_FD_ENV]: "3", [EVENT_EXPECTATIONS_ENV]: state.registry }),
    },
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  const read = () => child.stdio[3]?.on("data", (chunk: Buffer) => chunks.push(chunk));
  if (closeReader) child.stdio[3]?.destroy();
  else if (slowReader) setTimeout(read, 50);
  else read();
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  return { ...state, output: Buffer.concat(chunks).toString("utf8"), exit };
}

test("normal CLI context stays disabled without event env", () => {
  const state = setup();
  try {
    expect(loadOfficialFixtureEventContext(state.stage, {})).toBeUndefined();
  } finally {
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});

test("real child writes a verified event only in complete mode", async () => {
  const state = await run("success");
  try {
    expect(state.exit.code).toBe(0);
    const decoder = new OfficialFixtureEventDecoder(
      "run-1",
      state.expectations.map(({ slug, inputPath, inputSha256: sha256 }) => ({ slug, inputPath, inputSha256: sha256 })),
    );
    const events = decoder.push(state.output);
    decoder.finish();
    expect(events).toHaveLength(1);
  } finally {
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});

test("drains many events with a delayed reader without mixing lines", async () => {
  const state = await run("success", false, 256, true);
  try {
    expect(state.exit.code).toBe(0);
    const decoder = new OfficialFixtureEventDecoder(
      "run-1",
      state.expectations.map(({ slug, inputPath, inputSha256: sha256 }) => ({ slug, inputPath, inputSha256: sha256 })),
    );
    const events = decoder.push(state.output);
    decoder.finish();
    expect(events).toHaveLength(256);
    expect(events.map((event) => event.sequence)).toEqual(Array.from({ length: 256 }, (_, i) => i + 1));
  } finally {
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});

test("rejects partial env and child/render or fixture/stage tampering", async () => {
  const partial = await run("success", true);
  expect(partial.exit.code).not.toBe(0);
  fs.rmSync(partial.root, { recursive: true, force: true });
  for (const mode of ["failure", "input-tamper", "stage-symlink"]) {
    const state = await run(mode);
    try {
      expect(state.exit.code).not.toBe(0);
      expect(state.output).toBe("");
    } finally {
      fs.rmSync(state.root, { recursive: true, force: true });
    }
  }
});

test("propagates EPIPE when the event reader closes", async () => {
  const state = await run("success", false, 1, false, true);
  try {
    expect(state.exit.code).not.toBe(0);
  } finally {
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
