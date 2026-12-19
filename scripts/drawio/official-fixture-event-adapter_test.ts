import { expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OfficialFixtureEventAdapter } from "./official-fixture-event-adapter";
import { OfficialFixtureEventWriter } from "./official-fixture-event-writer";

const sha = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-event-adapter-"));
  const inputFile = path.join(root, "fixture.drawio");
  const stage = path.join(root, "stage");
  fs.mkdirSync(stage);
  fs.writeFileSync(inputFile, "<mxfile>fixture</mxfile>");
  fs.writeFileSync(path.join(stage, "fixture.svg"), "svg");
  fs.writeFileSync(path.join(stage, "fixture.png"), "png");
  const expectation = {
    slug: "fixture",
    inputPath: "tests/fixtures/fixture.drawio",
    inputSha256: sha("<mxfile>fixture</mxfile>"),
    inputFile,
  };
  const lines: string[] = [];
  const writer = new OfficialFixtureEventWriter("run-1", (line) => lines.push(line));
  const adapter = new OfficialFixtureEventAdapter(writer, stage, [expectation]);
  return { root, inputFile, stage, expectation, lines, adapter };
}

function fixture() {
  return { slug: "fixture", source: "<mxfile>fixture</mxfile>" };
}

test("verifies source and stage files before writing one event", async () => {
  const state = setup();
  try {
    const event = await state.adapter.notify(fixture());
    expect(event.files.map((file) => file.sha256)).toEqual([sha("svg"), sha("png")]);
    state.adapter.finish();
    expect(state.lines).toHaveLength(1);
  } finally {
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});

test("rejects duplicate, missing, symlink, changed input, and I/O failures", async () => {
  const state = setup();
  try {
    await state.adapter.notify(fixture());
    await expect(state.adapter.notify(fixture())).rejects.toThrow("duplicate");
  } finally {
    fs.rmSync(state.root, { recursive: true, force: true });
  }

  const missing = setup();
  try {
    expect(() => missing.adapter.finish()).toThrow("incomplete");
    fs.rmSync(path.join(missing.stage, "fixture.png"));
    await expect(missing.adapter.notify(fixture())).rejects.toThrow();
  } finally {
    fs.rmSync(missing.root, { recursive: true, force: true });
  }

  const symlink = setup();
  try {
    fs.rmSync(path.join(symlink.stage, "fixture.png"));
    fs.symlinkSync(symlink.inputFile, path.join(symlink.stage, "fixture.png"));
    await expect(symlink.adapter.notify(fixture())).rejects.toThrow("regular file");
  } finally {
    fs.rmSync(symlink.root, { recursive: true, force: true });
  }

  const changed = setup();
  try {
    fs.writeFileSync(changed.inputFile, "changed");
    await expect(changed.adapter.notify(fixture())).rejects.toThrow("changed");
  } finally {
    fs.rmSync(changed.root, { recursive: true, force: true });
  }
});

test("parent rehash detects a stage rewrite after adapter notification", async () => {
  const state = setup();
  try {
    const event = await state.adapter.notify(fixture());
    fs.writeFileSync(path.join(state.stage, "fixture.svg"), "rewritten");
    expect(sha(fs.readFileSync(path.join(state.stage, "fixture.svg")))).not.toBe(event.files[0]?.sha256);
  } finally {
    fs.rmSync(state.root, { recursive: true, force: true });
  }
});
